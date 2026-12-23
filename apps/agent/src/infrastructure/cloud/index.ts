import { DurableObject } from "cloudflare:workers";
import { ClaudeAccount, type AuthStatus, type SessionEvent, type SessionState } from "./account";

export type { AuthStatus, RefreshNote, SessionEvent, SessionState } from "./account";

// СПАЙК (docs/cloud-sessions.md): Durable Object хмарних сесій Claude, один екземпляр (`cloud`) на воркер.
// 1. Журнал подій маршруту: запит `fire` і хук `Stop` приходять у різні ізоляти, пам'ять ізолята їх не зводить (хвіст з MAX_EVENTS).
// 2. Власний вхід воркера в claude.ai (ClaudeAccount) і звичайні сесії через HTTP API. Токени не покидають DO.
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

export type NewSession = { text: string; repo: string; branch?: string; model?: string; environmentId?: string };

// Вхід і сесії: те, що бачить interface/cloud (самих токенів тут немає)
export interface CloudAccountApi {
	loginUrl(): Promise<string>;
	finishLogin(code: string): Promise<AuthStatus>;
	authStatus(): Promise<AuthStatus>;
	refreshNow(): Promise<AuthStatus>;
	logout(): Promise<void>;
	createSession(input: NewSession): Promise<{ id?: string; raw: unknown }>;
	send(sessionId: string, text: string): Promise<unknown>;
	session(sessionId: string): Promise<SessionState>;
	events(sessionId: string): Promise<{ events: SessionEvent[]; hasMore?: boolean }>;
}

const MAX_EVENTS = 50;
const KEY = "events";

export class CloudLog extends DurableObject implements CloudLogStore, CloudAccountApi {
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

	// RPC бачить лише методи прототипу, тому звичайні методи, а не поля-стрілки
	loginUrl() {
		return this.#account.startLogin();
	}
	finishLogin(code: string) {
		return this.#account.finishLogin(code);
	}
	authStatus() {
		return this.#account.status();
	}
	async refreshNow() {
		await this.#account.tokens(true);
		return this.#account.status();
	}
	logout() {
		return this.#account.logout();
	}
	createSession(input: NewSession) {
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
}

export function cloudLog(ns: DurableObjectNamespace<CloudLog>): CloudLogStore & CloudAccountApi {
	const stub = ns.get(ns.idFromName("cloud"));
	return {
		add: (e) => stub.add(e),
		list: () => stub.list(),
		loginUrl: () => stub.loginUrl(),
		finishLogin: (code) => stub.finishLogin(code),
		authStatus: () => stub.authStatus(),
		refreshNow: () => stub.refreshNow(),
		logout: () => stub.logout(),
		createSession: (input) => stub.createSession(input) as Promise<{ id?: string; raw: unknown }>,
		send: (id, text) => stub.send(id, text) as Promise<unknown>,
		session: (id) => stub.session(id),
		events: (id) => stub.events(id),
	};
}
