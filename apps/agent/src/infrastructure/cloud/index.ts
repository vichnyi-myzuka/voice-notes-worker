import { DurableObject } from "cloudflare:workers";
import { tgSendMessage } from "@voice-notes/core";
import type { ChatEnv } from "../../env";
import { ClaudeAccount, loginReminder, type AuthStatus, type NewSessionInput, type SessionEvent, type SessionState } from "./account";

export type { AuthStatus, NewSessionInput, RefreshNote, SessionEvent, SessionState } from "./account";

// СПАЙК (docs/cloud-sessions.md): Durable Object хмарних сесій Claude, один екземпляр (`cloud`) на воркер.
// 1. Журнал подій: запуски (маршрут чи API) і хуки `Stop` приходять у різні ізоляти, пам'ять ізолята їх не зводить (хвіст з MAX_EVENTS).
// 2. Власний вхід воркера в claude.ai (ClaudeAccount) і звичайні сесії через HTTP API. Токени не покидають DO.
// 3. Alarm: нагадування власникові в Telegram за REMIND_BEFORE_MS до кінця строку входу.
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
	createSession(input: NewSessionInput): Promise<{ id?: string; raw: unknown }>;
	send(sessionId: string, text: string): Promise<unknown>;
	session(sessionId: string): Promise<SessionState>;
	events(sessionId: string): Promise<{ events: SessionEvent[]; hasMore?: boolean }>;
}

const MAX_EVENTS = 50;
const KEY = "events";

export class CloudLog extends DurableObject<Pick<ChatEnv, "BOT_TOKEN" | "TG_OWNER_ID">> implements CloudLogStore, CloudAccountApi {
	#account = new ClaudeAccount({
		get: (k) => this.ctx.storage.get(`account:${k}`),
		put: (k, v) => this.ctx.storage.put(`account:${k}`, v),
		delete: (k) => this.ctx.storage.delete(`account:${k}`),
	});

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
	session(sessionId: string) {
		return this.#account.session(sessionId);
	}
	events(sessionId: string) {
		return this.#account.events(sessionId);
	}

	async alarm(): Promise<void> {
		const status = await this.#account.status();
		const { text } = loginReminder(status, Date.now(), await this.#loginLink());
		if (text && this.env.BOT_TOKEN && this.env.TG_OWNER_ID) await tgSendMessage({ BOT_TOKEN: this.env.BOT_TOKEN }, this.env.TG_OWNER_ID, text);
		else if (text) console.log("cloud login reminder (no BOT_TOKEN/TG_OWNER_ID):", text);
		await this.#schedule(status);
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

export function cloudLog(ns: DurableObjectNamespace<CloudLog>): CloudLogStore & CloudAccountApi {
	const stub = ns.get(ns.idFromName("cloud"));
	return {
		add: (e) => stub.add(e),
		list: () => stub.list(),
		loginUrl: (origin) => stub.loginUrl(origin),
		finishLogin: (code) => stub.finishLogin(code),
		authStatus: (origin) => stub.authStatus(origin),
		refreshNow: () => stub.refreshNow(),
		logout: () => stub.logout(),
		createSession: (input) => stub.createSession(input) as Promise<{ id?: string; raw: unknown }>,
		send: (id, text) => stub.send(id, text) as Promise<unknown>,
		session: (id) => stub.session(id),
		events: (id) => stub.events(id),
	};
}
