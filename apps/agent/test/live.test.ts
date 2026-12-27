import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, it, vi } from "vitest";
import type { Env } from "../src/env";
import type { CloudAccountApi, CloudLogStore } from "../src/infrastructure/cloud";
import { Live, type LiveSockets } from "../src/infrastructure/cloud/live";
import { handleCloud } from "../src/interface/cloud";
import { handleDevice } from "../src/interface/device";

vi.mock("cloudflare:workers", () => ({ DurableObject: class {}, WorkerEntrypoint: class {} }));
vi.mock("../../../packages/core/src/infrastructure/security", () => ({ safeEqual: async (a: string, b: string) => a === b }));

function setup() {
	const map = new Map<string, unknown>();
	const sent: string[] = [];
	const sockets = [{ send: () => { throw new Error("closed"); } }, { send: (s: string) => void sent.push(s) }];
	const storage = { get: async <T>(k: string) => structuredClone(map.get(k)) as T | undefined, put: async (k: string, v: unknown) => void map.set(k, v) };
	return { sent, live: new Live(storage, { getWebSockets: () => sockets } as unknown as LiveSockets) };
}
const parsed = (lines: string[]) => lines.map((l) => JSON.parse(l) as Record<string, unknown>);

describe("живе з'єднання панелі", () => {
	it("зміна з номером іде всім, зіпсований сокет решті не заважає", async () => {
		const { live, sent } = setup();
		vi.spyOn(console, "error").mockImplementation(() => {});
		await live.tell({ type: "session", id: "abc" });
		await live.tell({ type: "calendar" });
		expect(parsed(sent)).toEqual([{ seq: 1, type: "session", id: "abc" }, { seq: 2, type: "calendar" }]);
		vi.restoreAllMocks();
	});

	it("після обриву — лише пропущене, кожна зміна один раз, hello останнім", async () => {
		const { live } = setup();
		vi.spyOn(console, "error").mockImplementation(() => {});
		for (const id of ["a", "b", "a", "c"]) await live.tell({ type: "session", id });
		expect(parsed(await live.greeting(1))).toEqual([
			{ seq: 2, type: "session", id: "b" },
			{ seq: 3, type: "session", id: "a" },
			{ seq: 4, type: "session", id: "c" },
			{ type: "hello", seq: 4 },
		]);
		expect(parsed(await live.greeting(4))).toEqual([{ type: "hello", seq: 4 }]);
		vi.restoreAllMocks();
	});

	it("без номера, з номером із майбутнього чи давнішим за журнал — перечитати все", async () => {
		const { live } = setup();
		vi.spyOn(console, "error").mockImplementation(() => {});
		for (let n = 1; n <= 203; n++) await live.tell({ type: "session", id: `s${n}` });
		for (const after of [undefined, 999, 2]) expect(parsed(await live.greeting(after))).toEqual([{ type: "hello", seq: 203, resync: true }]);
		expect(await live.greeting(3)).toHaveLength(201);
		vi.restoreAllMocks();
	});
});

describe("маршрути", () => {
	it("/device/live: секрет, лише WebSocket, правильний after", async () => {
		const connect = vi.fn(async () => new Response("connected"));
		const get = (query: string, headers: Record<string, string>) =>
			handleDevice(new Request(`https://agent.example/device/live${query}`, { headers }), { DEVICE_SECRET: "s" } as Env, { live: { connect } } as unknown as Parameters<typeof handleDevice>[2]);
		const ws = { "x-secret": "s", upgrade: "websocket" };
		expect((await get("", { upgrade: "websocket" })).status).toBe(403);
		expect((await get("", { "x-secret": "s" })).status).toBe(426);
		expect((await get("?after=-1", ws)).status).toBe(400);
		expect(connect).not.toHaveBeenCalled();
		expect((await get("", ws)).status).toBe(200);
		await get("?after=12", ws);
		expect(connect.mock.calls).toEqual([[undefined], [12]]);
	});

	it("хук: сигнал із id для панелі; changed не потрапляє в журнал; збій сигналу хука не ламає", async () => {
		const add = vi.fn(async () => {});
		const log = { add, list: async () => [] } as unknown as CloudLogStore;
		const tell = vi.fn(async () => {});
		const account = { followProject: vi.fn(async () => undefined) } as unknown as CloudAccountApi;
		const hook = (headers: Record<string, string>) =>
			handleCloud(new Request("https://agent.example/device/cloud/hook", { method: "POST", body: "{}", headers: { "x-secret": "h", ...headers } }), { CLOUD_HOOK_SECRET: "h" } as unknown as Env, log, account, undefined, undefined, { tell });
		expect((await hook({ "x-secret": "no", "x-session-id": "cse_01NewChatAbcd" })).status).toBe(403);
		await hook({ "x-event": "changed", "x-session-id": "../bad" });
		expect(tell).not.toHaveBeenCalled();
		await hook({ "x-event": "changed", "x-session-id": "cse_01NewChatAbcd" });
		expect(tell).toHaveBeenLastCalledWith({ type: "session", id: "01-new-chat-abcd" });
		expect(add).not.toHaveBeenCalled();
		vi.spyOn(console, "error").mockImplementationOnce(() => {});
		tell.mockRejectedValueOnce(new Error("503"));
		expect((await hook({ "x-session-id": "cse_01NewChatAbcd" })).status).toBe(200);
		expect(add).toHaveBeenCalledOnce();
	});
});

it("хуки плагіна: які інструменти вважаються повідомленням", () => {
	const { hooks } = JSON.parse(readFileSync(fileURLToPath(import.meta.url).replace(/[^/]*$/, "../../../plugins/agent/hooks/hooks.json"), "utf8")) as { hooks: Record<string, { matcher?: string; hooks: { async?: boolean }[] }[]> };
	const matches = (tool: string) => new RegExp(`^(?:${hooks.PostToolUse[0].matcher})$`).test(tool);
	expect(["mcp__hearthbot__post_message", "mcp__hearthbot__request_decision"].every(matches)).toBe(true);
	expect(["Bash", "mcp__hearthbot__read_thread", "mcp__hearthbot__react"].some(matches)).toBe(false);
	expect([...hooks.PostToolUse, ...hooks.UserPromptSubmit].every((h) => h.hooks.every((x) => x.async))).toBe(true);
});
