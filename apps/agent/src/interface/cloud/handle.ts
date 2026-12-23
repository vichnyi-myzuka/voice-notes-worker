import { safeEqual, verifyAccess } from "@voice-notes/core";
import type { AccessEnv, CloudEnv } from "../../env";

// СПАЙК: хмарні сесії Claude (маршрути claude.ai, див. docs/cloud-sessions.md). Воркер запускає сесію через API-тригер маршруту,
// а хук `Stop` у репозиторії (.claude/settings.json) шле відповідь агента назад. Події лежать у пам'яті ізолята (для заміру
// затримки цього досить; після перезапуску воркера зникають).
//
//   GET  /api/cloud/fire?text=…   (Access) → запускає сесію: {session_id, url, ms}
//   GET  /api/cloud/events        (Access) → останні події: запуск і хуки з часом від запуску
//   POST /device/cloud/hook       (x-secret: CLOUD_HOOK_SECRET) → приймає тіло хука як є; /device/* стоїть повз Access (ADR 0003)
export const CLOUD_API_PATH = "/api/cloud/";
export const CLOUD_HOOK_PATH = "/device/cloud/hook";

const MAX_EVENTS = 50;
const MAX_BODY = 100_000;
const MAX_KEEP = 4000;

type CloudEvent = { type: "fire" | "hook"; at: number; sinceFireMs?: number; data: unknown };
const events: CloudEvent[] = [];
let lastFireAt = 0;

const json = (body: unknown, status = 200) => Response.json(body, { status, headers: { "cache-control": "no-store" } });

function record(event: CloudEvent): void {
	events.push(event);
	if (events.length > MAX_EVENTS) events.shift();
	console.log("cloud", event.type, JSON.stringify(event).slice(0, 500));
}

export async function handleCloud(req: Request, env: AccessEnv & CloudEnv): Promise<Response> {
	const url = new URL(req.url);

	if (url.pathname === CLOUD_HOOK_PATH) {
		if (!env.CLOUD_HOOK_SECRET) return json({ error: "CLOUD_HOOK_SECRET is not configured" }, 503);
		if (!(await safeEqual(req.headers.get("x-secret") ?? "", env.CLOUD_HOOK_SECRET))) return json({ error: "forbidden" }, 403);
		if (req.method !== "POST") return json({ error: "method not allowed" }, 405);
		const raw = (await req.text()).slice(0, MAX_BODY);
		let data: unknown = raw;
		try {
			data = JSON.parse(raw);
		} catch {
			// не JSON: лишаємо текстом
		}
		const at = Date.now();
		// Окремий рядок: ключі тіла хука і текст останньої відповіді агента (якщо є), бо record() обрізає лог до 500 символів
		if (data && typeof data === "object") {
			const body = data as Record<string, unknown>;
			const last = body.last_assistant_message;
			console.log("cloud hook keys", Object.keys(body).join(","), "last_assistant_message:", typeof last === "string" ? last.slice(0, 1000) : "(немає)");
		}
		record({ type: "hook", at, sinceFireMs: lastFireAt ? at - lastFireAt : undefined, data: JSON.stringify(data).slice(0, MAX_KEEP) });
		return json({ ok: true });
	}

	if (!env.LOCAL_DEV) {
		if (!env.ACCESS_TEAM_DOMAIN || !env.ACCESS_AUD) return new Response("Access is not configured", { status: 503 });
		if (!(await verifyAccess(req, { teamDomain: env.ACCESS_TEAM_DOMAIN, aud: env.ACCESS_AUD }))) return new Response("Forbidden", { status: 403 });
	}

	if (url.pathname === `${CLOUD_API_PATH}events` && req.method === "GET") return json({ events });

	if (url.pathname === `${CLOUD_API_PATH}fire` && req.method === "GET") {
		if (!env.CLAUDE_ROUTINE_URL || !env.CLAUDE_ROUTINE_TOKEN) return json({ error: "CLAUDE_ROUTINE_URL / CLAUDE_ROUTINE_TOKEN are not configured" }, 503);
		const text = url.searchParams.get("text")?.trim();
		if (!text) return json({ error: "text is required" }, 400);
		const started = Date.now();
		const res = await fetch(env.CLAUDE_ROUTINE_URL, {
			method: "POST",
			headers: {
				authorization: `Bearer ${env.CLAUDE_ROUTINE_TOKEN}`,
				"anthropic-beta": "experimental-cc-routine-2026-04-01",
				"anthropic-version": "2023-06-01",
				"content-type": "application/json",
			},
			body: JSON.stringify({ text }),
		});
		const ms = Date.now() - started;
		const body = await res.json<{ claude_code_session_id?: string; claude_code_session_url?: string }>().catch(() => ({}) as Record<string, unknown>);
		if (!res.ok) return json({ error: "fire failed", status: res.status, body, ms }, 502);
		lastFireAt = Date.now();
		const out = { session_id: body.claude_code_session_id, url: body.claude_code_session_url, ms };
		record({ type: "fire", at: lastFireAt, data: out });
		return json(out);
	}

	return json({ error: "not found" }, 404);
}
