import type { AgentStatus, Container, Device as DevicePort, DeviceReply, DeviceSession, OpencodeClient, ReplyOutcome, SessionStore, Tracked } from "../../domain/agent";

export const DEVICE_SESSIONS_MAX = 20;

export type DeviceDeps = {
	store: SessionStore;
	opencode: OpencodeClient;
	container: Container;
	// Ставить уточнення в чергу сесії так само, як follow-up (пост у чаті знову «Працює»).
	resume: (id: string, tracked: Tracked, text: string) => Promise<void>;
};

// Диктофон дивиться на сесії лише читаючи: контейнер, що спить, не будиться (відповідь береться зі сховища).
export class Device implements DevicePort {
	constructor(private readonly deps: DeviceDeps) {}

	async deviceSessions(): Promise<DeviceSession[]> {
		const { store, opencode, container } = this.deps;
		const sessions = await store.sessions();
		const active = container.running ? await opencode.activeSessions().then((ids) => new Set(ids)).catch(() => undefined) : undefined;
		const status = (t: Tracked): AgentStatus => (!active ? "stopped" : active.has(t.ocId) ? "working" : "idle");
		return sessions
			.map(([id, t], index) => ({ id, t, index }))
			.sort((a, b) => (b.t.at ?? 0) - (a.t.at ?? 0) || b.index - a.index) // найновіші (за активністю) першими
			.slice(0, DEVICE_SESSIONS_MAX)
			.map(({ id, t }) => ({ id, status: status(t), title: t.post?.title ?? t.folder ?? id }));
	}

	async deviceReply(id: string): Promise<DeviceReply | undefined> {
		const tracked = await this.deps.store.session(id);
		return tracked && this.read(id, tracked);
	}

	async deviceResume(id: string, text: string, basedOn: number): Promise<ReplyOutcome> {
		const tracked = await this.deps.store.session(id);
		if (!tracked) return "unknown";
		if ((await this.read(id, tracked)).rev !== basedOn) return "stale";
		// Між читанням і чергою нема очікування мережі; ще раз звіряємо збережений rev на випадок паралельного опитування,
		// що встигло побачити нову відповідь (операції сховища Durable Object не перемежовуються).
		if (((await this.deps.store.reply(id))?.rev ?? 0) !== basedOn) return "stale";
		await this.deps.resume(id, tracked, text);
		return "ok";
	}

	// Поточна відповідь: з OpenCode, якщо контейнер працює (rev росте, коли змінився id чи текст останнього повідомлення), інакше
	// остання відома зі сховища.
	private async read(id: string, tracked: Tracked): Promise<DeviceReply> {
		const { store, opencode, container } = this.deps;
		const saved = await store.reply(id);
		const known = (status: AgentStatus): DeviceReply => ({ rev: saved?.rev ?? 0, status, text: saved?.text ?? "" });
		if (!container.running) return known("stopped");
		let active: string[];
		let last: { id: string; text: string } | undefined;
		try {
			[active, last] = await Promise.all([opencode.activeSessions(), opencode.lastReply(tracked.ocId)]);
		} catch (err) {
			console.error(`device reply ${id}: read failed:`, err);
			return known("stopped");
		}
		const status: AgentStatus = active.includes(tracked.ocId) ? "working" : "idle";
		if (!last) return known(status);
		// Після мережі читаємо запис ще раз: паралельний запит міг уже його оновити.
		const current = await store.reply(id);
		if (current && current.key === last.id && current.text === last.text) return { rev: current.rev, status, text: current.text };
		const rev = (current?.rev ?? 0) + 1;
		await store.saveReply(id, { rev, key: last.id, text: last.text });
		return { rev, status, text: last.text };
	}
}
