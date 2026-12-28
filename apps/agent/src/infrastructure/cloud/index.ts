import { DurableObject } from "cloudflare:workers";
import { safeEqual, tgSendMessage } from "@voice-notes/core";
import type { ChatEnv, McpEnv } from "../../env";
import type { OAuthToken } from "@voice-notes/oauth";
import type { Calendar, CalendarChange, CalendarDetails, CalendarDone, CalendarEvent, CalendarRefusal, CalendarStep, CloudSessions, CloudThread } from "../../domain/agent";
import { type Watch, applyCalendar, calendarEvent, calendarEvents, changeCalendarEvent, watchCalendars, watchDue } from "../calendar";
import { CALENDAR_EVENTS_SCOPE, CALENDAR_PANEL_SCOPE, CLOUD_SILPO_PATH, calendarLogin, silpoLogin, todoistLogin } from "../logins";
import { SessionImages } from "./images";
import { Live, type LiveChange } from "./live";
import { ChatPictures } from "./pictures";
import { voiceMessage } from "./projects";
import { isCard, threadMessage } from "./threads";
import { ApiError, ClaudeAccount, agentStatus, loginReminder, pendingAsk, threadAsk, type AuthStatus, type NewSessionInput, type SavedProject, type SessionEvent, type SessionState, type ThreadState } from "./account";

export type { LiveChange } from "./live";
export type { AuthStatus, NewSessionInput, RefreshNote, SavedProject, SessionEvent, SessionState } from "./account";

// СПАЙК (docs/cloud-sessions.md): Durable Object хмарних сесій Claude, один екземпляр (`cloud`) на воркер.
// 1. Журнал подій: запуски (маршрут чи API) і хуки `Stop` приходять у різні ізоляти, пам'ять ізолята їх не зводить (хвіст з MAX_EVENTS).
// 2. Власний вхід воркера в claude.ai (ClaudeAccount) і звичайні сесії через HTTP API. Токени не покидають DO.
// 3. Вхід у Сільпо для MCP хмарних сесій (назовні йде лише короткий access-токен для проксі interface/cloud/mcp.ts).
// 4. Вхід у Google Calendar і події для настінної панелі (токен назовні не йде).
// 5. Постійні з'єднання настінної панелі (./live).
// 6. Alarm: нагадування власникові в Telegram за REMIND_BEFORE_MS до кінця строку входу.
export type CloudEvent = {
	type: "fire" | "hook";
	at: number;
	ref?: string; // кореляційний id: воркер дописує `cloud-ref:<ref>` у текст запуску, хук дістає його з транскрипту
	sinceFireMs?: number;
	data: unknown;
};

export interface CloudLogStore {
	add(event: CloudEvent): Promise<void>;
	list(): Promise<CloudEvent[]>;
}

// Вхід і сесії: те, що бачить interface/cloud (самих токенів тут немає)
export interface CloudAccountApi {
	loginUrl(origin: string): Promise<string>;
	finishLogin(code: string): Promise<AuthStatus>;
	authStatus(origin?: string): Promise<AuthStatus>;
	refreshNow(): Promise<AuthStatus>;
	logout(): Promise<void>;
	remindTest(): Promise<void>;
	createSession(input: NewSessionInput): Promise<{ id?: string; raw: unknown }>;
	send(sessionId: string, text: string): Promise<unknown>;
	session(sessionId: string): Promise<SessionState>;
	answer(sessionId: string, requestId: string, allow: boolean): Promise<"ok" | "stale" | "unsupported">;
	events(sessionId: string): Promise<{ events: SessionEvent[]; hasMore?: boolean }>;
	savedProjects(): Promise<SavedProject[]>;
	addProject(pasted: string): Promise<SavedProject | undefined>;
	followProject(reported: string): Promise<SavedProject | undefined>;
	removeProject(id: string): Promise<void>;
}

// Вхід у Сільпо (сторінка /api/cloud/silpo/login) і токен для проксі MCP
export interface CloudSilpo {
	silpoLoginUrl(origin: string): Promise<string>;
	silpoCallback(code: string, state: string): Promise<boolean>;
	silpoToken(): Promise<string | undefined>;
}

// Постійне з'єднання настінної панелі: сказати всім, що змінилося, і прийняти нове (after — останній отриманий номер)
export interface CloudLive {
	tell(change: LiveChange): Promise<void>;
	connect(after?: number): Promise<Response>;
}

// Вхід, зроблений ще до змін подій, дозволу на них не має
const maySave = (token: OAuthToken) => !!token.scope?.split(" ").includes(CALENDAR_EVENTS_SCOPE);

// Вхід у Google Calendar (сторінка /calendar/login)
export interface CloudCalendar {
	calendarLoginUrl(origin: string): Promise<string>;
	calendarCallback(code: string, state: string): Promise<boolean>;
}

// Вхід у Todoist (сторінка /todoist/login)
export interface CloudTodoist {
	todoistLoginUrl(origin: string): Promise<string>;
	todoistCallback(code: string, state: string): Promise<boolean>;
}

const MAX_EVENTS = 50;
const KEY = "events";

export class CloudLog extends DurableObject<Pick<ChatEnv, "BOT_TOKEN" | "NOTES_BOT_TOKEN" | "TG_OWNER_ID"> & Pick<McpEnv, "GOOGLE_CLIENT_ID" | "GOOGLE_CLIENT_SECRET" | "TODOIST_CLIENT_ID" | "TODOIST_CLIENT_SECRET">> implements CloudLogStore, CloudAccountApi, CloudSilpo, CloudCalendar, CloudTodoist {
	#account = new ClaudeAccount({
		get: (k) => this.ctx.storage.get(`account:${k}`),
		put: (k, v) => this.ctx.storage.put(`account:${k}`, v),
		delete: (k) => this.ctx.storage.delete(`account:${k}`),
	});

	#images = new SessionImages(this.ctx.storage);
	#pictures = new ChatPictures(this.ctx.storage);
	#silpo = silpoLogin(this.ctx.storage, `${CLOUD_SILPO_PATH}callback`);
	#silpoFresh?: Promise<string | undefined>;
	#calendar = calendarLogin(this.ctx.storage, { id: this.env.GOOGLE_CLIENT_ID, secret: this.env.GOOGLE_CLIENT_SECRET }, CALENDAR_PANEL_SCOPE);
	#todoist = todoistLogin(this.ctx.storage, { id: this.env.TODOIST_CLIENT_ID, secret: this.env.TODOIST_CLIENT_SECRET });

	#live = new Live(this.ctx.storage, this.ctx);

	// Єдиний запит повз RPC: WebSocket через RPC не передати. Секрет уже перевірив interface/device.
	async fetch(req: Request): Promise<Response> {
		if (req.headers.get("upgrade")?.toLowerCase() !== "websocket") return new Response("not found", { status: 404 });
		const after = new URL(req.url).searchParams.get("after");
		return this.#live.connect(after === null ? undefined : Number(after));
	}
	tellPanel(change: LiveChange) {
		return this.#live.tell(change);
	}
	// Панель лише слухає; ping обробляє середовище
	webSocketMessage(): void {}
	webSocketClose(ws: WebSocket): void {
		ws.close();
	}

	async add(event: CloudEvent): Promise<void> {
		const events = (await this.ctx.storage.get<CloudEvent[]>(KEY)) ?? [];
		events.push(event);
		await this.ctx.storage.put(KEY, events.slice(-MAX_EVENTS));
	}

	async list(): Promise<CloudEvent[]> {
		return (await this.ctx.storage.get<CloudEvent[]>(KEY)) ?? [];
	}

	// RPC бачить лише методи прототипу, тому звичайні методи, а не поля-стрілки.
	// origin — адреса воркера для посилання в нагадуванні.
	async loginUrl(origin: string) {
		await this.ctx.storage.put("origin", origin);
		return this.#account.startLogin();
	}
	async finishLogin(code: string) {
		const status = await this.#account.finishLogin(code);
		await this.#schedule(status);
		return status;
	}
	// Заодно запам'ятовує адресу воркера і ставить нагадування, якщо його ще немає (вхід, зроблений до появи нагадувань)
	async authStatus(origin?: string) {
		if (origin) await this.ctx.storage.put("origin", origin);
		const status = await this.#account.status();
		if (!(await this.ctx.storage.getAlarm())) await this.#schedule(status);
		return status;
	}
	async refreshNow() {
		await this.#account.tokens(true);
		return this.#account.status();
	}
	async logout() {
		await this.#account.logout();
		await this.ctx.storage.deleteAlarm();
	}
	createSession(input: NewSessionInput) {
		return this.#account.createSession(input);
	}
	send(sessionId: string, text: string) {
		return this.#account.send(sessionId, text);
	}
	// Повідомлення, що чекає, на диктофоні виглядає надісланим, тож про нього каже Telegram
	async tellProject(id: string, text: string): Promise<void> {
		if ((await this.#account.tellProject(id, text)) !== "queued") return;
		const name = (await this.#account.savedProjects()).find((p) => p.id === id || p.was?.includes(id))?.name ?? id;
		const page = `${(await this.ctx.storage.get<string>("origin")) ?? ""}/api/cloud/projects`;
		await this.#notify(`⏳ Чат проєкту «${name}» має нову сесію, а я не знаю її id. Повідомлення збережено. Попроси в тому чаті id сесії й додай його тут (старий запис не прибирай): ${page}`).catch((err) => console.error("queued notice failed:", err));
	}
	session(sessionId: string) {
		return this.#account.session(sessionId);
	}
	events(sessionId: string) {
		return this.#account.events(sessionId);
	}
	answer(sessionId: string, requestId: string, allow: boolean) {
		return this.#account.answer(sessionId, requestId, allow);
	}
	answerQuestion(sessionId: string, requestId: string, step: number, reply: string | number) {
		return this.#account.answerQuestion(sessionId, requestId, step, reply);
	}
	savedProjects() {
		return this.#account.savedProjects();
	}
	addProject(pasted: string) {
		return this.#account.addProject(pasted);
	}
	followProject(reported: string) {
		return this.#account.followProject(reported);
	}
	removeProject(id: string) {
		return this.#account.removeProject(id);
	}
	projectPost(id: string) {
		return this.#account.projectPost(id);
	}
	async chat(id: string) {
		const [messages, sizes] = await Promise.all([this.#account.chat(id), this.#pictures.sizes()]);
		const filling = this.#account.filling(id);
		if (filling) this.ctx.waitUntil(filling);
		return messages?.map((m) => (m.pictures ? { ...m, pictures: m.pictures.map((p) => ({ ...p, ...sizes.get(p.id) })) } : m));
	}
	threads(project: string, cached: boolean) {
		return this.#account.threads(project, cached);
	}
	thread(id: string) {
		return this.#account.thread(id);
	}
	answerCard(id: string, requestId: string, reply: string | number | undefined) {
		return this.#account.answerCard(id, requestId, reply);
	}
	listSessions(limit: number) {
		return this.#account.listSessions(limit);
	}
	// undefined — сесії немає (404). ApiError через RPC не проходить, тож розрізняємо тут.
	async sessionInfo(sessionId: string): Promise<SessionState | undefined> {
		try {
			return await this.#account.session(sessionId);
		} catch (err) {
			if (err instanceof ApiError && err.status === 404) return undefined;
			throw err;
		}
	}
	lastReply(sessionId: string) {
		return this.#account.lastReply(sessionId);
	}
	async archive(sessionId: string) {
		await this.#account.archive(sessionId);
		await this.#images.drop(sessionId);
	}
	saveImage(sessionId: string, media: Uint8Array) {
		return this.#images.save(sessionId, media);
	}
	image(sessionId: string) {
		return this.#images.get(sessionId);
	}
	savePicture(id: string, bytes: Uint8Array) {
		return this.#pictures.save(id, bytes);
	}
	picture(id: string) {
		return this.#pictures.get(id);
	}

	silpoLoginUrl(origin: string) {
		return this.#silpo.loginUrl(origin);
	}
	silpoCallback(code: string, state: string) {
		return this.#silpo.callback(code, state);
	}
	// Одне оновлення на раз: сесія шле кілька запитів MCP паралельно, а refresh-токен може ротуватися
	silpoToken() {
		this.#silpoFresh ??= this.#silpo
			.accessToken()
			.then((t) => t?.access)
			.finally(() => (this.#silpoFresh = undefined));
		return this.#silpoFresh;
	}

	todoistLoginUrl(origin: string) {
		return this.#todoist.loginUrl(origin);
	}
	todoistCallback(code: string, state: string) {
		return this.#todoist.callback(code, state);
	}

	calendarLoginUrl(origin: string) {
		return this.#calendar.loginUrl(origin);
	}
	calendarCallback(code: string, state: string) {
		return this.#calendar.callback(code, state);
	}
	// notify — куди Google слати сповіщення про зміни
	async calendarEvents(from: string, days: number, notify?: string): Promise<CalendarEvent[] | undefined> {
		const token = await this.#calendar.accessToken();
		if (token && notify) this.ctx.waitUntil(this.#watchCalendars(token.access, notify).catch((err) => console.error("calendar watch:", err)));
		return token && calendarEvents(token.access, from, days);
	}
	// Канали продовжуємо, поки панель питає про календар: без неї сповіщення нікому не потрібні
	async #watchCalendars(access: string, address: string): Promise<void> {
		const now = Date.now();
		const saved = await this.ctx.storage.get<Watch>("calendar-watch");
		if (!watchDue(saved, now)) return;
		const watch = { token: saved?.token ?? crypto.randomUUID(), checked: now, channels: saved?.channels ?? {} };
		// До запитів: інакше паралельний виклик відкрив би ті самі канали, а перше сповіщення не впізнало б токена
		await this.ctx.storage.put("calendar-watch", watch);
		await this.ctx.storage.put("calendar-watch", await watchCalendars(access, address, watch, now));
	}
	async calendarNotified(token: string): Promise<boolean> {
		const saved = await this.ctx.storage.get<Watch>("calendar-watch");
		if (!saved || !(await safeEqual(token, saved.token))) return false;
		await this.#live.tell({ type: "calendar" });
		return true;
	}
	async calendarEvent(id: string): Promise<CalendarDetails | CalendarRefusal> {
		const token = await this.#calendar.accessToken();
		return token ? calendarEvent(token.access, id, maySave(token)) : "login";
	}
	async changeCalendarEvent(id: string, change: CalendarChange): Promise<"ok" | CalendarRefusal> {
		const token = await this.#calendar.accessToken();
		return token && maySave(token) ? changeCalendarEvent(token.access, id, change) : "login";
	}
	async applyCalendar(steps: CalendarStep[]): Promise<CalendarDone[]> {
		const token = await this.#calendar.accessToken();
		return token && maySave(token) ? applyCalendar(token.access, steps) : steps.map(() => ({ result: "login" as const }));
	}

	async alarm(): Promise<void> {
		const status = await this.#account.status();
		const { text } = loginReminder(status, Date.now(), await this.#loginLink());
		// Спершу наступний alarm: збій Telegram не має обірвати нагадування назавжди
		await this.#schedule(status);
		if (text) await this.#notify(text);
	}

	// Перевірка, що нагадування доходить: шле його зараз, із поточним строком входу
	async remindTest(): Promise<void> {
		const { refreshExpiresAt } = await this.#account.status();
		const until = refreshExpiresAt ? `діє до ${new Date(refreshExpiresAt).toISOString().slice(0, 10)}` : "немає";
		await this.#notify(`🔑 Перевірка нагадування: вхід воркера в claude.ai ${until}. Новий вхід: ${await this.#loginLink()}`);
	}

	async #notify(text: string): Promise<void> {
		const token = this.env.NOTES_BOT_TOKEN ?? this.env.BOT_TOKEN;
		if (!token || !this.env.TG_OWNER_ID) throw new Error("немає NOTES_BOT_TOKEN чи TG_OWNER_ID для нагадування");
		await tgSendMessage({ BOT_TOKEN: token }, this.env.TG_OWNER_ID, text);
	}

	async #schedule(status: AuthStatus): Promise<void> {
		const { next } = loginReminder(status, Date.now(), "");
		if (next) await this.ctx.storage.setAlarm(next);
		else await this.ctx.storage.deleteAlarm();
	}

	async #loginLink(): Promise<string> {
		const origin = (await this.ctx.storage.get<string>("origin")) ?? "";
		return `${origin}/api/cloud/login`;
	}
}

// Порт CloudSessions (domain/agent) поверх DO
export function cloudSessions(ns: DurableObjectNamespace<CloudLog>): CloudSessions {
	const stub = ns.get(ns.idFromName("cloud"));
	const info = (s: SessionState) => ({ id: s.id ?? "", title: s.title || s.id || "", status: agentStatus(s), ...(s.bucket === "blocked" && { asks: true }), ...(s.lastEventAt && { at: s.lastEventAt }), ...(s.line && { line: s.line }) });
	const thread = (t: ThreadState): CloudThread => {
		const ask = threadAsk(t);
		return { ...info(t.state), asks: !!ask || t.state.bucket === "blocked", ...(ask && { ask }), ...(t.log.post && { post: t.log.post }), ...(t.prs && { prs: t.prs }), done: t.state.bucket === "completed" };
	};
	return {
		create: async (task) => {
			const out = (await stub.createSession(task)) as { id?: string; raw: { session_url?: string } };
			return { id: out.id, url: out.raw?.session_url };
		},
		// Типи RPC не виводяться для unknown (requiresAction), тож приводимо явно
		list: async (limit) => ((await stub.listSessions(limit)) as unknown as SessionState[]).map(info),
		info: async (id) => {
			const s = (await stub.sessionInfo(id)) as unknown as SessionState | undefined;
			const ask = s && pendingAsk(s);
			return s ? { ...info({ ...s, id: s.id ?? id }), ...(ask && { ask }) } : undefined;
		},
		projects: () => stub.savedProjects(),
		projectPost: (id) => stub.projectPost(id),
		chat: (id) => stub.chat(id),
		threads: async (project, cached) => ((await stub.threads(project, cached)) as unknown as ThreadState[]).map(thread),
		thread: async (id) => {
			const t = (await stub.thread(id)) as unknown as ThreadState | undefined;
			return t && thread(t);
		},
		tellThread: async (id, text, typed) => void (await stub.send(id, threadMessage(text, typed))),
		tellProject: async (id, text, typed) => void (await stub.tellProject(id, voiceMessage(text, typed))),
		lastReply: (id) => stub.lastReply(id),
		send: async (id, text) => void (await stub.send(id, text)),
		answer: (id, requestId, allow) => (isCard(requestId) ? (allow ? Promise.resolve("unsupported" as const) : stub.answerCard(id, requestId, undefined)) : stub.answer(id, requestId, allow)),
		answerQuestion: (id, requestId, step, reply) => (isCard(requestId) ? stub.answerCard(id, requestId, reply) : stub.answerQuestion(id, requestId, step, reply)),
		archive: (id) => stub.archive(id),
		saveImage: (id, media) => stub.saveImage(id, media),
		image: (id) => stub.image(id),
		savePicture: (id, bytes) => stub.savePicture(id, bytes),
		picture: (id) => stub.picture(id),
	};
}

export function cloudLive(ns: DurableObjectNamespace<CloudLog>): CloudLive {
	const stub = ns.get(ns.idFromName("cloud"));
	return {
		tell: (change) => stub.tellPanel(change),
		connect: (after) => stub.fetch(`https://cloud/live${after === undefined ? "" : `?after=${after}`}`, { headers: { upgrade: "websocket" } }),
	};
}

// Порт Calendar (domain/agent) поверх DO
export function cloudCalendar(ns: DurableObjectNamespace<CloudLog>, notify?: string): Calendar {
	const stub = ns.get(ns.idFromName("cloud"));
	return {
		events: (from, days) => stub.calendarEvents(from, days, notify),
		event: (id) => stub.calendarEvent(id),
		change: (id, change) => stub.changeCalendarEvent(id, change),
		apply: (steps) => stub.applyCalendar(steps),
		notified: (token) => stub.calendarNotified(token),
	};
}

export function cloudLog(ns: DurableObjectNamespace<CloudLog>): CloudLogStore & CloudAccountApi & CloudSilpo & CloudCalendar & CloudTodoist {
	const stub = ns.get(ns.idFromName("cloud"));
	return {
		add: (e) => stub.add(e),
		list: () => stub.list(),
		loginUrl: (origin) => stub.loginUrl(origin),
		finishLogin: (code) => stub.finishLogin(code),
		authStatus: (origin) => stub.authStatus(origin),
		refreshNow: () => stub.refreshNow(),
		logout: () => stub.logout(),
		remindTest: () => stub.remindTest(),
		createSession: (input) => stub.createSession(input) as Promise<{ id?: string; raw: unknown }>,
		send: (id, text) => stub.send(id, text) as Promise<unknown>,
		session: (id) => stub.session(id),
		answer: (id, requestId, allow) => stub.answer(id, requestId, allow),
		events: (id) => stub.events(id),
		savedProjects: () => stub.savedProjects(),
		addProject: (pasted) => stub.addProject(pasted),
		followProject: (reported) => stub.followProject(reported),
		removeProject: (id) => stub.removeProject(id),
		silpoLoginUrl: (origin) => stub.silpoLoginUrl(origin),
		silpoCallback: (code, state) => stub.silpoCallback(code, state),
		silpoToken: () => stub.silpoToken(),
		todoistLoginUrl: (origin) => stub.todoistLoginUrl(origin),
		todoistCallback: (code, state) => stub.todoistCallback(code, state),
		calendarLoginUrl: (origin) => stub.calendarLoginUrl(origin),
		calendarCallback: (code, state) => stub.calendarCallback(code, state),
	};
}
