import { safeEqual, type Llm } from "@voice-notes/core";
import type { AnswerOutcome, ChatMessage, Calendar, Device, DeviceSession, Sessions, Speech } from "../../domain/agent";
import { FULL_MAX, REPLY_MAX, TITLE_MAX, display, full } from "../../application/device";
import { TRANSCRIBE_DEADLINE_MS, TranscribeTimeout, VOICE_HINT, withDeadline } from "../../application/voice";
import type { DeviceEnv } from "../../env";
import type { CloudLive } from "../../infrastructure/cloud";
import { CALENDAR_NOTIFY_PATH, calendarNotified, handleCalendar } from "./calendar";
import { TODOIST_NOTIFY_PATH, todoistNotified } from "./todoist";
import { news, speech, type SpeechAgent } from "./speech";

// Диктофон (ESP32, vichnyi-myzuka/recorder) дивиться на сесії агента й відповідає голосом. Cloudflare Access він не вміє, тому
// /device/* стоїть повз Access (як /shortcut, див. docs/adr/0003-webhooks-bypass-access.md), а захист — секрет у заголовку
// `x-secret` (DEVICE_SECRET, порівняння сталим часом). Усі відповіді — text/plain, поля через табуляцію, текст зведений до шрифту OLED.
//
//   GET  /device/sessions                          → перший рядок кількість, далі `id<TAB>стан<TAB>назва[<TAB>ask]`
//   GET  /device/projects                          → проєкти claude.ai, той самий формат; їхній id діє в усіх маршрутах /device/sessions/<id>
//   GET  /device/projects/<id>                     → чат проєкту і його гілки, той самий формат; їхній id теж діє в /device/sessions/<id> | 404
//        …?details                               → у всіх трьох переліках для настінної панелі: `id<TAB>стан<TAB>назва<TAB>[ask]<TAB>[секунди останньої події]<TAB>[номери PR через кому]<TAB>[рядок]`
//   GET  /device/sessions/<id>[?since=<rev>]       → `rev<TAB>стан[<TAB>media][<TAB><TAB>allow|deny[<TAB>N]]`, далі рядок тексту останньої відповіді агента й N рядків
//                                                     з варіантами відповіді на питання (без тіла, якщо since = rev)
//        …&format=md                             → для великого екрана (настінна панель): `rev<TAB>стан<TAB>[media]<TAB>[allow|deny]<TAB>N<TAB>md`, N рядків з варіантами,
//                                                     решта — текст як є: Markdown, рядки, усі символи, до 8000 знаків
//   GET  /device/sessions/<id>/media               → бінарне тіло PBM (P4) (картинка чи GIF 128x64 з відповіді) | 404
//   GET  /device/sessions/<id>/chat[?since=<rev>] → JSON для настінної панелі: {rev, messages: [{n, at, me?, voice?, text, pictures?: [{id, name, w?, h?}]}]}, від найстаршого; без messages, якщо since = rev
//   GET  /device/pictures/<id>                     → файл PNG чи JPEG, прикріплений до повідомлення чату (id з pictures) | 404
//   POST /device/sessions/<id>/reply?based_on=<rev> → multipart з полем audio: 200 ok | 409 stale | 422 порожньо | 404
//                                                     або text/plain: набраний текст (настінна панель, vichnyi-myzuka/air), до 2000 знаків; відповіді ті самі, задовгий — 413
//   POST /device/sessions/<id>/allow|deny?based_on=<rev> → відповідь на запит дозволу: 200 ok | 409 stale | 422 лише в застосунку | 404
//   POST /device/sessions/<id>/choose?based_on=<rev>&option=<n> → варіант (з 0) відповіді на питання агента: 200 ok | 409 stale | 422 нема такого | 404
//   DELETE /device/sessions/<id>                   → 200 ok (видалено, як /delete у Telegram) | 403 це проєкт чи гілка | 404 невідома чи вже видалена
//   GET  /device/live[?after=<номер>]             → WebSocket: що змінилося, одразу як це сталося (infrastructure/cloud/live.ts)
//   GET  /device/calendar?from=<день>&days=<n>    → події Google Calendar власника, JSON для настінної панелі (./calendar)
//   GET|POST /device/calendar/event?id=<id>       → деталі однієї події та її зміна (./calendar)
//   GET  /device/news, /device/speech, /device/sessions/<id>/speech → нові повідомлення агентів голосом настінної панелі (./speech)
export const DEVICE_PATH = "/device";

// Диктофону доступне й видалення сесії: те саме Sessions.remove, що в /delete, веб-інтерфейсі й кнопках.
type DeviceAgent = Device & Pick<Sessions, "remove"> & SpeechAgent & { deviceChat?(id: string): Promise<ChatMessage[] | undefined>; devicePicture?(id: string): Promise<Uint8Array | undefined>; deviceProjects?(): Promise<DeviceSession[]>; deviceThreads?(project: string): Promise<DeviceSession[] | undefined>; deviceAnswer?(id: string, allow: boolean, basedOn: number): Promise<AnswerOutcome>; deviceChoose?(id: string, option: number, basedOn: number): Promise<AnswerOutcome> };

const ID = /^[a-z0-9-]{8,64}$/;
const TYPED_MAX = 2000;
const U32 = /^\d{1,10}$/;

const text = (body: string, status = 200) => new Response(body, { status, headers: { "content-type": "text/plain; charset=utf-8", "cache-control": "no-store" } });

export async function handleDevice(req: Request, env: DeviceEnv, { agent, llm, calendar, voices, live }: { agent: DeviceAgent; llm: Llm; calendar?: Calendar; voices?: Speech; live?: CloudLive }): Promise<Response> {
	// Google секрету панелі не знає: у нього свій токен каналу
	if (calendar && new URL(req.url).pathname === CALENDAR_NOTIFY_PATH) return calendarNotified(req, calendar);
	if (live && new URL(req.url).pathname === TODOIST_NOTIFY_PATH) return todoistNotified(req, env, live);
	if (!env.DEVICE_SECRET) return text("DEVICE_SECRET is not configured", 503);
	if (!(await safeEqual(req.headers.get("x-secret") ?? "", env.DEVICE_SECRET))) return text("forbidden", 403);

	const url = new URL(req.url);
	if (live && url.pathname === `${DEVICE_PATH}/live`) {
		if (req.headers.get("upgrade")?.toLowerCase() !== "websocket") return text("websocket expected", 426);
		const after = url.searchParams.get("after");
		return after === null || /^\d{1,15}$/.test(after) ? live.connect(after === null ? undefined : Number(after)) : text("bad after", 400);
	}
	if (calendar && (url.pathname === `${DEVICE_PATH}/calendar` || url.pathname === `${DEVICE_PATH}/calendar/event`)) return handleCalendar(req, url, calendar);
	if (url.pathname === `${DEVICE_PATH}/news`) return req.method === "GET" ? news(agent) : text("method not allowed", 405);
	if (url.pathname === `${DEVICE_PATH}/speech`) return req.method === "GET" ? speech(agent, voices, url.searchParams) : text("method not allowed", 405);
	const details = url.searchParams.has("details");
	if (url.pathname === `${DEVICE_PATH}/sessions`) {
		if (req.method !== "GET") return text("method not allowed", 405);
		return text(listing(await agent.deviceSessions(), details));
	}
	if (url.pathname === `${DEVICE_PATH}/projects`) {
		if (req.method !== "GET") return text("method not allowed", 405);
		return text(listing((await agent.deviceProjects?.()) ?? [], details));
	}
	const project = url.pathname.match(/^\/device\/projects\/([^/]+)$/)?.[1];
	if (project) {
		if (req.method !== "GET") return text("method not allowed", 405);
		const threads = ID.test(project) ? await agent.deviceThreads?.(project) : undefined;
		return threads ? text(listing(threads, details)) : text("unknown project", 404);
	}

	const picture = url.pathname.match(/^\/device\/pictures\/(toolu_\w{8,60}\.\d{1,2})$/)?.[1];
	if (picture) return req.method === "GET" ? binary(await agent.devicePicture?.(picture), "no picture") : text("method not allowed", 405);

	const route = url.pathname.match(/^\/device\/sessions\/([^/]+?)(\/reply|\/media|\/speech|\/chat|\/allow|\/deny|\/choose)?$/);
	if (!route || !ID.test(route[1])) return text("not found", 404);
	const [, id, sub] = route;
	if (sub === "/media") return req.method === "GET" ? binary(await agent.deviceMedia(id), "no media") : text("method not allowed", 405);
	if (sub === "/chat") return req.method === "GET" ? chat(agent, id, url.searchParams.get("since")) : text("method not allowed", 405);
	if (sub === "/speech") return req.method === "GET" ? speech(agent, voices, url.searchParams, id) : text("method not allowed", 405);
	if (sub === "/allow" || sub === "/deny") return req.method === "POST" ? decide(agent, id, sub === "/allow", url.searchParams.get("based_on")) : text("method not allowed", 405);
	if (sub === "/choose") return req.method === "POST" ? choose(agent, id, url.searchParams) : text("method not allowed", 405);
	if (!sub) {
		if (req.method === "DELETE") return drop(agent, id);
		return req.method === "GET" ? current(agent, id, url.searchParams) : text("method not allowed", 405);
	}
	return req.method === "POST" ? answer(req, agent, llm, id, url.searchParams.get("based_on")) : text("method not allowed", 405);
}

const LINE_MAX = 160;
const PRS_MAX = 9;
const flat = (s: string, max: number) => full(s.replace(/\s+/g, " "), max);
// details — для настінної панелі: усі символи назви й ще три поля
const row = (s: DeviceSession, details: boolean) =>
	details
		? [s.id, s.status, flat(s.title, TITLE_MAX), s.asks ? "ask" : "", Math.floor(Date.parse(s.at ?? "") / 1000) || "", (s.prs ?? []).slice(0, PRS_MAX).join(","), flat(s.line ?? "", LINE_MAX)].join("\t")
		: `${s.id}\t${s.status}\t${display(s.title, TITLE_MAX)}${s.asks ? "\task" : ""}`;
const listing = (sessions: DeviceSession[], details: boolean) => [String(sessions.length), ...sessions.map((s) => row(s, details))].join("\n");

async function drop(agent: DeviceAgent, id: string): Promise<Response> {
	// remove на невідомій сесії мовчки нічого не робить, тож 404 визначаємо наперед (і без пробудження контейнера).
	const reply = await agent.deviceReply(id);
	if (!reply) return text("unknown session", 404);
	if (reply.project || reply.thread) return text("project cannot be deleted here", 403);
	await agent.remove(id);
	return text("ok");
}

// rev — відбиток історії: міняється і від нового повідомлення, і від дочитаного давнього
async function chat(agent: DeviceAgent, id: string, since: string | null): Promise<Response> {
	const messages = await agent.deviceChat?.(id);
	if (!messages) return text("unknown session", 404);
	const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(JSON.stringify(messages)));
	const rev = Array.from(new Uint8Array(digest, 0, 8)).map((b) => b.toString(16).padStart(2, "0")).join("");
	return Response.json(rev === since ? { rev } : { rev, messages }, { headers: { "cache-control": "no-store" } });
}

function binary(body: Uint8Array | undefined, none: string): Response {
	if (!body) return text(none, 404);
	return new Response(body, { headers: { "content-type": "application/octet-stream", "cache-control": "no-store", "content-length": String(body.byteLength) } });
}

async function current(agent: Device, id: string, params: URLSearchParams): Promise<Response> {
	const reply = await agent.deviceReply(id);
	if (!reply) return text("unknown session", 404);
	const since = params.get("since");
	const same = since !== null && U32.test(since) && Number(since) === reply.rev;
	if (params.get("format") === "md") {
		const options = reply.options ?? [];
		const head = [reply.rev, reply.status, reply.media ? "media" : "", reply.ask ?? "", options.length, "md"].join("\t");
		return text(same ? head : [head, ...options.map((o) => full(o, TITLE_MAX * 2).replace(/\s+/g, " ")), full(reply.text, FULL_MAX)].join("\n"));
	}
	const head = `${reply.rev}\t${reply.status}${reply.media || reply.ask ? `\t${reply.media ? "media" : ""}` : ""}${reply.ask ? `\t${reply.ask}` : ""}${reply.options ? `\t${reply.options.length}` : ""}`;
	const body = same ? "" : [display(reply.text, REPLY_MAX), ...(reply.options ?? []).map((o) => display(o, TITLE_MAX))].join("\n");
	return text(body ? `${head}\n${body}` : head);
}

async function decide(agent: DeviceAgent, id: string, allow: boolean, basedOn: string | null): Promise<Response> {
	if (basedOn === null || !U32.test(basedOn)) return text("based_on is required", 400);
	return outcomeText((await agent.deviceAnswer?.(id, allow, Number(basedOn))) ?? "unknown");
}

async function choose(agent: DeviceAgent, id: string, params: URLSearchParams): Promise<Response> {
	const [basedOn, option] = [params.get("based_on") ?? "", params.get("option") ?? ""];
	if (!U32.test(basedOn) || !/^\d$/.test(option)) return text("based_on and option are required", 400);
	return outcomeText((await agent.deviceChoose?.(id, Number(option), Number(basedOn))) ?? "unknown");
}

function outcomeText(outcome: AnswerOutcome): Response {
	if (outcome === "unknown") return text("unknown session", 404);
	if (outcome === "unsupported") return text("use the Claude app", 422);
	return outcome === "stale" ? text("stale", 409) : text("ok");
}

async function answer(req: Request, agent: Device, llm: Llm, id: string, basedOn: string | null): Promise<Response> {
	if (basedOn === null || !U32.test(basedOn)) return text("based_on is required", 400);
	const type = req.headers.get("content-type") ?? "";
	if (type.startsWith("text/plain")) {
		const typed = (await req.text()).trim();
		if (!typed) return text("empty text", 422);
		if (Array.from(typed).length > TYPED_MAX) return text("too long", 413);
		return outcomeText(await agent.deviceResume(id, typed, Number(basedOn), true));
	}
	if (!type.startsWith("multipart/form-data")) return text("multipart/form-data or text/plain expected", 400);
	const audio = (await req.formData().catch(() => null))?.get("audio");
	if (!audio || typeof audio === "string") return text("missing audio field", 400);
	const data = await audio.arrayBuffer();
	if (data.byteLength === 0) return text("empty audio", 400);
	// Невідому сесію відсікаємо до Whisper: розшифровка коштує часу й грошей.
	if (!(await agent.deviceReply(id))) return text("unknown session", 404);

	let spoken: string;
	try {
		spoken = (await withDeadline(llm.transcribe(data, audio.type || "audio/ogg", VOICE_HINT), TRANSCRIBE_DEADLINE_MS)).trim();
	} catch (err) {
		console.error("device transcribe failed:", err);
		return text(err instanceof TranscribeTimeout ? "transcribe timeout" : "transcribe failed", err instanceof TranscribeTimeout ? 504 : 502);
	}
	if (!spoken) return text("empty transcript", 422);

	// based_on звіряється вже після розшифровки (агент міг написати нове), перевірка й передача — усередині Durable Object.
	return outcomeText(await agent.deviceResume(id, spoken, Number(basedOn)));
}
