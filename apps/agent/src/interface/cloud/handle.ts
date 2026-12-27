import { safeEqual, verifyAccess } from "@voice-notes/core";
import { toDeviceId } from "../../application/device";
import type { AccessEnv, CloudEnv } from "../../env";
import type { CloudAccountApi, CloudCalendar, CloudEvent, CloudLive, CloudLogStore, CloudSilpo, CloudTodoist, NewSessionInput } from "../../infrastructure/cloud";
import { CALENDAR_LOGIN_PATH, CLOUD_SILPO_PATH, TODOIST_LOGIN_PATH } from "../../infrastructure/logins";
import { handleProjects } from "./projects";

// СПАЙК: хмарні сесії Claude (маршрути claude.ai, див. docs/cloud-sessions.md). Воркер запускає сесію через API-тригер маршруту,
// а хук `Stop` плагіна agent (plugins/agent/scripts/stop.sh) шле відповідь агента назад. Події лежать у Durable Object `CloudLog`.
//
//   GET  /api/cloud/fire?text=…   (Access) → запускає сесію: {ref, session_id, url, ms}
//   GET  /api/cloud/events        (Access) → останні події: запуски і хуки (хук зіставлено з запуском за ref)
//   POST /device/cloud/hook       (x-secret: CLOUD_HOOK_SECRET, x-cloud-ref, x-session-id) → приймає тіло хука; /device/* стоїть повз Access (ADR 0003)
//
//        …з заголовком x-event: changed (scripts/changed.sh) → лише сигнал настінній панелі (/device/live), тіла нема
//
// Зіставлення: `session_id` у тілі хука — внутрішній UUID сесії, не `cse_…` з відповіді `fire`, тому воркер дописує в текст запуску
// `cloud-ref:<ref>`, а хук знаходить цей рядок у транскрипті сесії і передає заголовком `x-cloud-ref`.
export const CLOUD_API_PATH = "/api/cloud/";
export const CLOUD_HOOK_PATH = "/device/cloud/hook";

const MAX_BODY = 100_000;
const MAX_KEEP = 4000;
const REF_RE = /^[a-z0-9]{6,32}$/;
const SESSION_RE = /^(cse|session)_\w{8,60}$/;

const json = (body: unknown, status = 200) => Response.json(body, { status, headers: { "cache-control": "no-store" } });

const newRef = () => crypto.randomUUID().replaceAll("-", "").slice(0, 12);

// Текст запуску: запит власника і рядок кореляції (його не треба виконувати, лише лишити в транскрипті)
export const fireText = (text: string, ref: string) => `${text}\n\ncloud-ref:${ref}`;

async function record(log: CloudLogStore, event: CloudEvent): Promise<void> {
	console.log("cloud", event.type, JSON.stringify(event).slice(0, 500));
	await log.add(event);
}

// Вхід воркера в claude.ai і звичайні сесії через HTTP API (усе за Access). null — шлях не цей.
//   GET  /api/cloud/login               → сторінка: посилання на вхід claude.ai і форма для коду
//   POST /api/cloud/login  (code)       → обмін коду на токени, стан входу
//   GET  /api/cloud/auth                → стан входу і журнал оновлень токена (без токенів)
//   POST /api/cloud/auth/refresh        → примусове оновлення (перевірка ротації refresh-токена)
//   POST /api/cloud/auth/logout         → забути вхід
//   POST /api/cloud/auth/remind         → надіслати пробне нагадування про вхід у Telegram
//   POST /api/cloud/sessions  JSON {text, repo, branch?, model?, environmentId?, env?, mcpServers?} (або ті самі поля в query)
//                                    → нова сесія; у текст дописується cloud-ref, як у fire, тож хук Stop зіставляється з нею
//   POST /api/cloud/sessions/<id>/send?text=                  → дописати
//   POST /api/cloud/sessions/<id>/answer JSON {request_id, allow} → відповідь на запит дозволу; 409, якщо запит уже не той
//   GET  /api/cloud/sessions/<id>                             → стан і стиснута історія
//   /api/cloud/projects…                                      → проєкти для диктофона (./projects)
async function handleAccount(req: Request, url: URL, account: CloudAccountApi, log: CloudLogStore): Promise<Response | null> {
	const path = url.pathname.slice(CLOUD_API_PATH.length);
	const q = (k: string) => url.searchParams.get(k)?.trim() || undefined;
	if (path === "login" && req.method === "GET") return loginPage(await account.loginUrl(url.origin));
	if (path === "login" && req.method === "POST") {
		const form = await req.formData().catch(() => undefined);
		const code = String(form?.get("code") ?? q("code") ?? "").trim();
		if (!code) return json({ error: "code is required" }, 400);
		return json(await account.finishLogin(code));
	}
	if (path === "auth" && req.method === "GET") return json(await account.authStatus(url.origin));
	if (path === "auth/refresh" && req.method === "POST") return json(await account.refreshNow());
	if (path === "auth/remind" && req.method === "POST") return json((await account.remindTest(), { ok: true }));
	if (path === "auth/logout" && req.method === "POST") return json((await account.logout(), { ok: true }));
	if (path === "sessions" && req.method === "POST") {
		const body = req.headers.get("content-type")?.includes("json") ? await req.json<Partial<NewSessionInput>>().catch(() => ({}) as Partial<NewSessionInput>) : {};
		const text = (body.text ?? q("text"))?.trim();
		const repo = (body.repo ?? q("repo"))?.trim();
		if (!text || !repo) return json({ error: "text and repo are required" }, 400);
		const ref = newRef();
		const started = Date.now();
		const created = await account.createSession({ ...body, text: fireText(text, ref), repo, branch: body.branch ?? q("branch"), model: body.model ?? q("model"), environmentId: body.environmentId ?? q("env") });
		const out = { ref, id: created.id, url: (created.raw as { session_url?: string } | undefined)?.session_url, ms: Date.now() - started };
		await record(log, { type: "fire", at: Date.now(), ref, data: { source: "api", ...out } });
		return json({ ...out, raw: created.raw });
	}
	if (path === "projects" || path.startsWith("projects/")) return handleProjects(req, path, account);
	const ask = /^sessions\/([\w-]+)\/answer$/.exec(path);
	if (ask && req.method === "POST") {
		// Лише application/json: такий запит чужа сторінка не надішле з cookie Access без preflight
		const body = req.headers.get("content-type")?.includes("application/json") ? await req.json<{ request_id?: unknown; allow?: unknown }>().catch(() => null) : null;
		if (typeof body?.request_id !== "string" || typeof body.allow !== "boolean") return json({ error: "request_id and allow are required" }, 400);
		const result = await account.answer(ask[1], body.request_id, body.allow);
		return json({ result }, result === "ok" ? 200 : 409);
	}
	const m = /^sessions\/([\w-]+)(\/send)?$/.exec(path);
	if (m?.[2] && req.method === "POST") {
		const text = q("text");
		if (!text) return json({ error: "text is required" }, 400);
		return json({ ok: true, result: await account.send(m[1], text) });
	}
	if (m && !m[2] && req.method === "GET") {
		const [session, history] = await Promise.all([account.session(m[1]), account.events(m[1])]);
		return json({ session, ...history });
	}
	return null;
}

// Входи власника в сервіси (за Access): GET <path>login → сторінка сервісу → GET <path>callback.
//   /api/cloud/silpo/  Сільпо для хмарних сесій
//   /calendar/         Google Calendar для настінної панелі (/device/calendar)
//   /todoist/          Todoist: вмикає сповіщення про задачі для настінної панелі (/device/todoist/changed)
type Login = { path: string; title: string; connected: string; url: (origin: string) => Promise<string>; callback: (code: string, state: string) => Promise<boolean> };

const silpoPages = (silpo: CloudSilpo): Login => ({
	path: CLOUD_SILPO_PATH,
	title: "Сільпо",
	connected: "Сільпо підключено до хмарних сесій.",
	url: (origin) => silpo.silpoLoginUrl(origin),
	callback: (code, state) => silpo.silpoCallback(code, state),
});

const calendarPages = (calendar: CloudCalendar): Login => ({
	path: CALENDAR_LOGIN_PATH,
	title: "Google Calendar",
	connected: "Календар підключено до настінної панелі.",
	url: (origin) => calendar.calendarLoginUrl(origin),
	callback: (code, state) => calendar.calendarCallback(code, state),
});

const todoistPages = (todoist: CloudTodoist): Login => ({
	path: TODOIST_LOGIN_PATH,
	title: "Todoist",
	connected: "Сповіщення Todoist для настінної панелі ввімкнено.",
	url: (origin) => todoist.todoistLoginUrl(origin),
	callback: (code, state) => todoist.todoistCallback(code, state),
});

async function handleLogin(url: URL, login: Login): Promise<Response | null> {
	const step = url.pathname.slice(login.path.length);
	const page = (text: string, status: number) =>
		new Response(`<!doctype html><meta charset="utf-8"><meta name="viewport" content="width=device-width"><title>${login.title}</title><p style="font:18px system-ui;margin:2em">${text}</p>`, { status, headers: { "content-type": "text/html; charset=utf-8", "cache-control": "no-store" } });
	if (step === "login") {
		const to = await login.url(url.origin).catch((err: unknown) => void console.error(`${login.title} login failed:`, err));
		return to ? new Response(null, { status: 302, headers: { location: to, "cache-control": "no-store" } }) : page(`⚠️ ${login.title} зараз не дає почати вхід. Спробуй пізніше.`, 502);
	}
	if (step !== "callback") return null;
	const code = url.searchParams.get("code");
	const state = url.searchParams.get("state");
	const ok = code && state ? await login.callback(code, state).catch((err: unknown) => (console.error(`${login.title} callback failed:`, err), false)) : false;
	return ok ? page(`✅ ${login.connected} Сторінку можна закрити.`, 200) : page(`⚠️ Не вдалося підключити ${login.title}. Відкрий ${login.path}login ще раз.`, 400);
}

function loginPage(authorizeUrl: string): Response {
	const html = `<!doctype html><meta charset="utf-8"><meta name="viewport" content="width=device-width">
<title>Вхід воркера в claude.ai</title>
<body style="font-family:system-ui;max-width:40rem;margin:2rem auto;line-height:1.5">
<h1>Вхід воркера в claude.ai (спайк)</h1>
<ol><li><a href="${escapeAttr(authorizeUrl)}" target="_blank" rel="noopener">Увійти в claude.ai</a> і дозволити доступ.</li>
<li>Скопіювати код зі сторінки platform.claude.com і вставити сюди.</li></ol>
<form method="post"><input name="code" required autocomplete="off" style="width:100%;font:inherit;padding:.4rem"><p><button>Завершити вхід</button></p></form>
<p>Кожне відкриття цієї сторінки починає новий вхід: код від попереднього вже не підійде.</p>`;
	return new Response(html, { headers: { "content-type": "text/html; charset=utf-8", "cache-control": "no-store" } });
}

const escapeAttr = (s: string) => s.replaceAll("&", "&amp;").replaceAll('"', "&quot;").replaceAll("<", "&lt;");

export async function handleCloud(req: Request, env: AccessEnv & CloudEnv, log: CloudLogStore, account?: CloudAccountApi, silpo?: CloudSilpo, calendar?: CloudCalendar, live?: Pick<CloudLive, "tell">, todoist?: CloudTodoist): Promise<Response> {
	const url = new URL(req.url);

	if (url.pathname === CLOUD_HOOK_PATH) {
		if (!env.CLOUD_HOOK_SECRET) return json({ error: "CLOUD_HOOK_SECRET is not configured" }, 503);
		if (!(await safeEqual(req.headers.get("x-secret") ?? "", env.CLOUD_HOOK_SECRET))) return json({ error: "forbidden" }, 403);
		if (req.method !== "POST") return json({ error: "method not allowed" }, 405);
		// Настінна панель дізнається про сесію одразу. Збій тут хука не стосується: панель зрідка перечитує все й сама.
		const session = req.headers.get("x-session-id")?.trim() ?? "";
		const known = SESSION_RE.test(session);
		if (live && known) await live.tell({ type: "session", id: toDeviceId(session) }).catch((err: unknown) => void console.error(`live ${session}:`, err));
		// changed.sh: повідомлення посеред ходу чи його початок, у журнал запусків не йде
		if (req.headers.get("x-event") === "changed") return json({ ok: true });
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
		// Чат проєкту міг перезапуститися з новою сесією: тоді диктофон має писати в неї. Збій тут хука не стосується.
		if (account && known) {
			const moved = await account.followProject(session).catch((err: unknown) => void console.error(`project follow ${session}:`, err));
			if (moved) console.log(`project ${moved.name}: chat moved to ${moved.id}`);
		}
		return json({ ok: true, matched: Boolean(fire) });
	}

	if (!env.LOCAL_DEV) {
		if (!env.ACCESS_TEAM_DOMAIN || !env.ACCESS_AUD) return new Response("Access is not configured", { status: 503 });
		if (!(await verifyAccess(req, { teamDomain: env.ACCESS_TEAM_DOMAIN, aud: env.ACCESS_AUD }))) return new Response("Forbidden", { status: 403 });
	}

	if (url.pathname === `${CLOUD_API_PATH}events` && req.method === "GET") return json({ events: await log.list() });

	const login = [silpo && silpoPages(silpo), calendar && calendarPages(calendar), todoist && todoistPages(todoist)].find((l) => l && url.pathname.startsWith(l.path));
	if (login && req.method === "GET") {
		const res = await handleLogin(url, login);
		if (res) return res;
	}

	if (account && url.pathname.startsWith(`${CLOUD_API_PATH}`)) {
		const res = await handleAccount(req, url, account, log).catch((err: unknown) => json({ error: err instanceof Error ? err.message : String(err) }, 502));
		if (res) return res;
	}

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
