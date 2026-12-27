// Постійне з'єднання настінної панелі (GET /device/live): воркер каже, ЩО змінилося, а сам вміст панель бере звичайними запитами /device/*.
// Тому журнал тримає не події, а останній номер кожної зміни: після обриву панель називає останній отриманий номер і дістає все пропущене,
// скільки б разів воно не змінилося.
export type LiveChange = { type: "session"; id: string } | { type: "calendar" } | { type: "tasks" };

type Saved = { seq: number; floor: number; changes: Record<string, number> };
type Storage = { get<T>(key: string): Promise<T | undefined>; put(key: string, value: unknown): Promise<void> };
export type LiveSockets = Pick<DurableObjectState, "getWebSockets" | "acceptWebSocket" | "setWebSocketAutoResponse">;

const KEY = "live";
const KEPT = 200; // різних змін; старіші за них панель не наздожене, а перечитає все
const SOCKETS_MAX = 8;

const keyOf = (c: LiveChange) => (c.type === "session" ? `session:${c.id}` : c.type);
const changeOf = (key: string): LiveChange => (key.startsWith("session:") ? { type: "session", id: key.slice("session:".length) } : { type: key as "calendar" | "tasks" });
const line = (seq: number, change: LiveChange) => JSON.stringify({ seq, ...change });

export class Live {
	constructor(
		private readonly storage: Storage,
		private readonly sockets: LiveSockets,
	) {}

	async #saved(): Promise<Saved> {
		return (await this.storage.get<Saved>(KEY)) ?? { seq: 0, floor: 0, changes: {} };
	}

	// Спершу запис, потім розсилка: панель, яка саме перепідключається, знайде зміну в журналі
	async tell(change: LiveChange): Promise<void> {
		const { seq: last, floor, changes } = await this.#saved();
		const seq = last + 1;
		const newest = Object.entries({ ...changes, [keyOf(change)]: seq }).sort(([, a], [, b]) => b - a);
		await this.storage.put(KEY, { seq, floor: Math.max(floor, newest[KEPT]?.[1] ?? 0), changes: Object.fromEntries(newest.slice(0, KEPT)) } satisfies Saved);
		for (const ws of this.sockets.getWebSockets()) {
			try {
				ws.send(line(seq, change));
			} catch (err) {
				console.error("live send failed:", err);
			}
		}
	}

	// Що сказати панелі одразу після підключення. `hello` іде останнім: доти панель свого номера не посуває.
	async greeting(after: number | undefined): Promise<string[]> {
		const { seq, floor, changes } = await this.#saved();
		if (after === undefined || after < floor || after > seq) return [JSON.stringify({ type: "hello", seq, resync: true })];
		const missed = Object.entries(changes).filter(([, n]) => n > after).sort(([, a], [, b]) => a - b);
		return [...missed.map(([key, n]) => line(n, changeOf(key))), JSON.stringify({ type: "hello", seq })];
	}

	// Сокет приймає сам Durable Object (hibernation): поки нічого не відбувається, він спить і нічого не коштує, а на ping відповідає середовище
	async connect(after: number | undefined): Promise<Response> {
		for (const old of this.sockets.getWebSockets().slice(0, -(SOCKETS_MAX - 1))) old.close(1013, "too many connections");
		const { 0: client, 1: server } = new WebSocketPair();
		this.sockets.setWebSocketAutoResponse(new WebSocketRequestResponsePair("ping", "pong"));
		const greeting = await this.greeting(after);
		// Після читання журналу чекати вже не можна: зміна між ним і acceptWebSocket загубилась би
		this.sockets.acceptWebSocket(server);
		for (const text of greeting) server.send(text);
		return new Response(null, { status: 101, webSocket: client });
	}
}
