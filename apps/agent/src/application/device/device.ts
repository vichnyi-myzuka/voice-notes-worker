import { extractImages } from "../progress";
import { toMedia } from "./media";
import type { AgentStatus, Container, Device as DevicePort, DeviceReply, DeviceReplyRecord, DeviceSession, OpencodeClient, ReplyOutcome, SessionStore, Tracked } from "../../domain/agent";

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

	// Тіло PBM (P4) лише для поточної відповіді: запис media зберігається в reply:<id> разом із rev, тож стара картинка не живе довше за свою відповідь.
	async deviceMedia(id: string): Promise<Uint8Array | undefined> {
		return (await this.deps.store.reply(id))?.media;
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
		const known = (status: AgentStatus): DeviceReply => ({ rev: saved?.rev ?? 0, status, text: saved?.text ?? "", media: !!saved?.media });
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
		if (current && current.key === last.id && current.text === last.text) return { rev: current.rev, status, text: current.text, media: !!current.media };
		const rev = (current?.rev ?? 0) + 1;
		const picture = await this.picture(last.text, current);
		await store.saveReply(id, { rev, key: last.id, text: last.text, ...picture });
		return { rev, status, text: last.text, media: !!picture.media };
	}

	// Картинка для диктофона: перше `![підпис](/шлях.png)` у відповіді, файл з контейнера зводиться до PBM (P4). Той самий шлях, що вже
	// оброблено в попередньому записі, не читаємо вдруге (текст відповіді росте, поки агент пише). Недоступний чи непідтримуваний файл — без media.
	private async picture(text: string, previous: DeviceReplyRecord | undefined): Promise<{ media?: Uint8Array; source?: string }> {
		const source = extractImages(text).images.find((image) => !/^https:/i.test(image.source))?.source;
		if (!source) return {};
		if (previous?.source === source && previous.media) return { media: previous.media, source };
		try {
			const bytes = await this.deps.container.readImage(source);
			const media = bytes && (await toMedia(bytes));
			return media ? { media, source } : {};
		} catch (err) {
			console.error(`device media ${source}:`, err);
			return {};
		}
	}
}
