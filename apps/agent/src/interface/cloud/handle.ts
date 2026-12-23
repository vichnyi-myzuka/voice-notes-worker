import { safeEqual, verifyAccess } from "@voice-notes/core";
import type { AccessEnv, CloudEnv } from "../../env";
import type { CloudEvent, CloudLogStore } from "../../infrastructure/cloud";

// СПАЙК: хмарні сесії Claude (маршрути claude.ai, див. docs/cloud-sessions.md). Воркер запускає сесію через API-тригер маршруту,
// а хук `Stop` у репозиторії (.claude/hooks/cloud-stop.sh) шле відповідь агента назад. Події лежать у Durable Object `CloudLog`.
//
//   GET  /api/cloud/fire?text=…   (Access) → запускає сесію: {ref, session_id, url, ms}
//   GET  /api/cloud/events        (Access) → останні події: запуски і хуки (хук зіставлено з запуском за ref)
//   POST /device/cloud/hook       (x-secret: CLOUD_HOOK_SECRET, x-cloud-ref) → приймає тіло хука; /device/* стоїть повз Access (ADR 0003)
//
// Зіставлення: `session_id` у тілі хука — внутрішній UUID сесії, не `cse_…` з відповіді `fire`, тому воркер дописує в текст запуску
// `cloud-ref:<ref>`, а хук знаходить цей рядок у транскрипті сесії і передає заголовком `x-cloud-ref`.
export const CLOUD_API_PATH = "/api/cloud/";
export const CLOUD_HOOK_PATH = "/device/cloud/hook";

const MAX_BODY = 100_000;
const MAX_KEEP = 4000;
const REF_RE = /^[a-z0-9]{6,32}$/;

const json = (body: unknown, status = 200) => Response.json(body, { status, headers: { "cache-control": "no-store" } });

const newRef = () => crypto.randomUUID().replaceAll("-", "").slice(0, 12);

// Текст запуску: запит власника і рядок кореляції (його не треба виконувати, лише лишити в транскрипті)
export const fireText = (text: string, ref: string) => `${text}\n\ncloud-ref:${ref}`;

async function record(log: CloudLogStore, event: CloudEvent): Promise<void> {
	console.log("cloud", event.type, JSON.stringify(event).slice(0, 500));
	await log.add(event);
}

export async function handleCloud(req: Request, env: AccessEnv & CloudEnv, log: CloudLogStore): Promise<Response> {
	const url = new URL(req.url);

	if (url.pathname === CLOUD_HOOK_PATH) {
		if (!env.CLOUD_HOOK_SECRET) return json({ error: "CLOUD_HOOK_SECRET is not configured" }, 503);
		if (!(await safeEqual(req.headers.get("x-secret") ?? "", env.CLOUD_HOOK_SECRET))) return json({ error: "forbidden" }, 403);
		if (req.method !== "POST") return json({ error: "method not allowed" }, 405);
		const raw = (await req.text()).slice(0, MAX_BODY);
		let body: Record<string, unknown> = {};
		try {
			const parsed: unknown = JSON.parse(raw);
			if (parsed && typeof parsed === "object") body = parsed as Record<string, unknown>;
		} catch {
			// не JSON: лишаємо сирий текст нижче
		}
		const at = Date.now();
		const header = req.headers.get("x-cloud-ref")?.trim() ?? "";
		const ref = REF_RE.test(header) ? header : undefined;
		const fire = ref ? (await log.list()).find((e) => e.type === "fire" && e.ref === ref) : undefined;
		const last = body.last_assistant_message;
		await record(log, {
			type: "hook",
			at,
			ref,
			sinceFireMs: fire ? at - fire.at : undefined,
			data: {
				session_id: body.session_id,
				stop_hook_active: body.stop_hook_active,
				last_assistant_message: typeof last === "string" ? last.slice(0, MAX_KEEP) : undefined,
				keys: Object.keys(body),
				raw: Object.keys(body).length ? undefined : raw.slice(0, MAX_KEEP),
			},
		});
		return json({ ok: true, matched: Boolean(fire) });
	}

	if (!env.LOCAL_DEV) {
		if (!env.ACCESS_TEAM_DOMAIN || !env.ACCESS_AUD) return new Response("Access is not configured", { status: 503 });
		if (!(await verifyAccess(req, { teamDomain: env.ACCESS_TEAM_DOMAIN, aud: env.ACCESS_AUD }))) return new Response("Forbidden", { status: 403 });
	}

	if (url.pathname === `${CLOUD_API_PATH}events` && req.method === "GET") return json({ events: await log.list() });

	if (url.pathname === `${CLOUD_API_PATH}fire` && req.method === "GET") {
		if (!env.CLAUDE_ROUTINE_URL || !env.CLAUDE_ROUTINE_TOKEN) return json({ error: "CLAUDE_ROUTINE_URL / CLAUDE_ROUTINE_TOKEN are not configured" }, 503);
		const text = url.searchParams.get("text")?.trim();
		if (!text) return json({ error: "text is required" }, 400);
		const ref = newRef();
		const started = Date.now();
		const res = await fetch(env.CLAUDE_ROUTINE_URL, {
			method: "POST",
			headers: {
				authorization: `Bearer ${env.CLAUDE_ROUTINE_TOKEN}`,
				"anthropic-beta": "experimental-cc-routine-2026-04-01",
				"anthropic-version": "2023-06-01",
				"content-type": "application/json",
			},
			body: JSON.stringify({ text: fireText(text, ref) }),
		});
		const ms = Date.now() - started;
		const body = await res.json<{ claude_code_session_id?: string; claude_code_session_url?: string }>().catch(() => ({}) as Record<string, unknown>);
		if (!res.ok) return json({ error: "fire failed", status: res.status, body, ms }, 502);
		const out = { ref, session_id: body.claude_code_session_id, url: body.claude_code_session_url, ms };
		await record(log, { type: "fire", at: Date.now(), ref, data: out });
		return json(out);
	}

	return json({ error: "not found" }, 404);
}
