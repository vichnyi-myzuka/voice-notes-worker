import { describe, expect, it, vi } from "vitest";
import type { Llm } from "@voice-notes/core";
import { Device, display } from "../src/application/device";
import type { Tracked } from "../src/domain/agent";
import type { Env } from "../src/env";
import { handleDevice } from "../src/interface/device";
import { fakeAgent } from "./fake-agent";
import { fakeContainer, fakeOpencode, fakeStore } from "./fake-ports";

// timingSafeEqual є лише в workerd: у Node мокаємо порівняння (мок за шляхом файлу в core).
vi.mock("../../../packages/core/src/infrastructure/security", () => ({ safeEqual: async (a: string, b: string) => a === b }));

describe("display: текст для шрифту OLED", () => {
	it("прибирає markdown, заміняє типографіку, стискає пропуски й переноси", () => {
		expect(display("**Готово** — див. [PR](https://x.y/1)\n\n# Заголовок\n`код`\t«так»  ґанок 🎉", 1000)).toBe('Готово - див. PR Заголовок код "так" ганок');
	});
	it("обрізає з кінця «...»", () => {
		expect(display("абвгдеєжзи", 8)).toBe("абвгд...");
		expect(display("коротко", 8)).toBe("коротко");
	});
});

describe("Device (правила)", () => {
	const tracked = (ocId: string, extra: Partial<Tracked> = {}): Tracked => ({ ocId, ...extra });
	async function setup(init: { running?: boolean; active?: string[]; replies?: Record<string, { id: string; text: string } | undefined> } = {}) {
		const store = fakeStore();
		await store.saveSession("sess-aaaa", tracked("oc1", { at: 1, post: { postId: 1, header: "h", title: "Перша" } }));
		await store.saveSession("sess-bbbb", tracked("oc2", { at: 5, folder: "druga-bbbb" }));
		const oc = fakeOpencode({ active: init.active ?? ["oc1"], replies: init.replies ?? { oc1: { id: "m1", text: "Привіт" } } });
		const resumed: { id: string; text: string }[] = [];
		const device = new Device({ store, opencode: oc.client, container: fakeContainer(init.running ?? true), resume: async (id, _t, text) => void resumed.push({ id, text }) });
		return { device, store, resumed, oc };
	}

	it("список: найновіші першими, стан і назва", async () => {
		const { device } = await setup();
		expect(await device.deviceSessions()).toEqual([
			{ id: "sess-bbbb", status: "idle", title: "druga-bbbb" },
			{ id: "sess-aaaa", status: "working", title: "Перша" },
		]);
	});

	it("контейнер спить: усі stopped, OpenCode не опитується", async () => {
		const { device, oc } = await setup({ running: false });
		const spy = vi.spyOn(oc.client, "activeSessions");
		expect((await device.deviceSessions()).map((s) => s.status)).toEqual(["stopped", "stopped"]);
		expect(spy).not.toHaveBeenCalled();
	});

	it("rev росте лише коли змінилась відповідь", async () => {
		const { device, oc } = await setup();
		expect(await device.deviceReply("sess-aaaa")).toEqual({ rev: 1, status: "working", text: "Привіт", media: false });
		expect((await device.deviceReply("sess-aaaa"))?.rev).toBe(1);
		const replies = (oc.client.lastReply = vi.fn(async () => ({ id: "m1", text: "Привіт, світе" })));
		expect((await device.deviceReply("sess-aaaa"))?.rev).toBe(2); // текст поточної відповіді виріс
		replies.mockResolvedValue({ id: "m2", text: "Привіт, світе" });
		expect((await device.deviceReply("sess-aaaa"))?.rev).toBe(3); // нове повідомлення
	});

	it("сплячий контейнер віддає останній відомий текст, без нього rev 0", async () => {
		const { device, store } = await setup({ running: false });
		expect(await device.deviceReply("sess-aaaa")).toEqual({ rev: 0, status: "stopped", text: "", media: false });
		await store.saveReply("sess-aaaa", { rev: 4, key: "m", text: "було" });
		expect(await device.deviceReply("sess-aaaa")).toEqual({ rev: 4, status: "stopped", text: "було", media: false });
		expect(await device.deviceReply("nope")).toBeUndefined();
	});

	it("deviceResume: збіг rev передає, розбіжність — stale без resume, невідома — unknown", async () => {
		const { device, resumed } = await setup();
		const rev = (await device.deviceReply("sess-aaaa"))!.rev;
		expect(await device.deviceResume("sess-aaaa", "ні", rev + 1)).toBe("stale");
		expect(resumed).toEqual([]);
		expect(await device.deviceResume("sess-aaaa", "так", rev)).toBe("ok");
		expect(resumed).toEqual([{ id: "sess-aaaa", text: "так" }]);
		expect(await device.deviceResume("nope", "x", 0)).toBe("unknown");
	});
});

describe("HTTP /device/*", () => {
	const env = { DEVICE_SECRET: "dev" } as unknown as Env;
	const headers = { "x-secret": "dev" };
	const llm = (text: string): Llm => ({ transcribe: async () => text }) as unknown as Llm;
	const get = (path: string, h: HeadersInit = headers) => new Request(`https://agent.example/device${path}`, { headers: h });
	const audio = (path: string, h: HeadersInit = headers) => {
		const form = new FormData();
		form.set("audio", new Blob([new Uint8Array([1, 2, 3])], { type: "audio/ogg" }), "a.ogg");
		return new Request(`https://agent.example/device${path}`, { method: "POST", headers: h, body: form });
	};
	async function setup(spoken = "Зроби так") {
		const t = fakeAgent();
		await t.agent.start("sess-aaaa", { prompt: "Поправ **README**\tнегайно" });
		t.sessions.get("sess-aaaa")!.reply = { rev: 7, text: "Готово — «PR»\n\nдив. [тут](https://x.y)\n`ok`" };
		return { ...t, deps: { agent: t.agent, llm: llm(spoken) } };
	}

	it("DELETE видаляє сесію (agent.remove), повтор і невідома — 404, чужі методи — 405", async () => {
		const { deps, sessions } = await setup();
		const del = (path: string, h: HeadersInit = headers) => new Request(`https://agent.example/device${path}`, { method: "DELETE", headers: h });
		expect((await handleDevice(del("/sessions/sess-aaaa", {}), env, deps)).status).toBe(403);
		expect(sessions.has("sess-aaaa")).toBe(true);
		const res = await handleDevice(del("/sessions/sess-aaaa"), env, deps);
		expect([res.status, await res.text()]).toEqual([200, "ok"]);
		expect(sessions.has("sess-aaaa")).toBe(false);
		expect((await handleDevice(del("/sessions/sess-aaaa"), env, deps)).status).toBe(404);
		expect((await handleDevice(del("/sessions/BAD"), env, deps)).status).toBe(404);
		expect((await handleDevice(del("/sessions"), env, deps)).status).toBe(405);
		expect((await handleDevice(new Request("https://agent.example/device/sessions/sess-aaaa", { method: "PUT", headers }), env, deps)).status).toBe(405);
	});

	it("без секрету в env 503, без заголовка чи з чужим 403", async () => {
		const { deps } = await setup();
		expect((await handleDevice(get("/sessions"), {} as Env, deps)).status).toBe(503);
		expect((await handleDevice(get("/sessions", {}), env, deps)).status).toBe(403);
		expect((await handleDevice(get("/sessions", { "x-secret": "bad" }), env, deps)).status).toBe(403);
	});

	it("список: кількість і рядки id, стан, назва без табуляцій", async () => {
		const { deps } = await setup();
		const res = await handleDevice(get("/sessions"), env, deps);
		expect(res.headers.get("content-type")).toBe("text/plain; charset=utf-8");
		expect(await res.text()).toBe("1\nsess-aaaa\tworking\tПоправ README негайно");
	});

	it("сесія: rev, стан і санітизований текст; since = rev лише перший рядок", async () => {
		const { deps } = await setup();
		expect(await (await handleDevice(get("/sessions/sess-aaaa"), env, deps)).text()).toBe('7\tworking\nГотово - "PR" див. тут ok');
		expect(await (await handleDevice(get("/sessions/sess-aaaa?since=6"), env, deps)).text()).toBe('7\tworking\nГотово - "PR" див. тут ok');
		expect(await (await handleDevice(get("/sessions/sess-aaaa?since=7"), env, deps)).text()).toBe("7\tworking");
	});

	it("довгий текст обрізається до 1500 знаків", async () => {
		const { deps, sessions } = await setup();
		sessions.get("sess-aaaa")!.reply = { rev: 1, text: "а".repeat(3000) };
		const body = (await (await handleDevice(get("/sessions/sess-aaaa"), env, deps)).text()).split("\n")[1];
		expect(body).toHaveLength(1500);
		expect(body.endsWith("...")).toBe(true);
	});

	it("format=md: розмітка, рядки й символи лишаються, керівні зникають", async () => {
		const { deps, sessions } = await setup();
		const raw = "# План\r\n\n- **перше** «так» 🎉\n- `код`\u0007";
		sessions.get("sess-aaaa")!.reply = { rev: 3, text: raw };
		const body = async (query: string) => (await handleDevice(get(`/sessions/sess-aaaa?${query}`), env, deps)).text();
		expect(await body("format=md")).toBe("3\tworking\t\t\t0\tmd\n# План\n\n- **перше** «так» 🎉\n- `код`");
		expect(await body("since=3&format=md")).toBe("3\tworking\t\t\t0\tmd");
		sessions.get("sess-aaaa")!.reply = { rev: 4, text: "ї".repeat(9000) };
		const long = (await body("since=3&format=md")).split("\n")[1];
		expect([long.length, long.at(-1)]).toEqual([8000, "…"]);
	});

	it("невідома сесія й поганий id: 404", async () => {
		const { deps } = await setup();
		expect((await handleDevice(get("/sessions/unknown-1"), env, deps)).status).toBe(404);
		expect((await handleDevice(get("/sessions/BAD"), env, deps)).status).toBe(404);
		expect((await handleDevice(audio("/sessions/unknown-1/reply?based_on=0"), env, deps)).status).toBe(404);
	});

	it("reply з правильним based_on передає розшифровку в сесію", async () => {
		const { deps, sessions } = await setup();
		const res = await handleDevice(audio("/sessions/sess-aaaa/reply?based_on=7"), env, deps);
		expect([res.status, await res.text()]).toEqual([200, "ok"]);
		expect(sessions.get("sess-aaaa")?.messages).toEqual(["Поправ **README**\tнегайно", "Зроби так"]);
	});

	it("reply з неправильним based_on: 409 stale, у сесію нічого", async () => {
		const { deps, sessions } = await setup();
		const res = await handleDevice(audio("/sessions/sess-aaaa/reply?based_on=6"), env, deps);
		expect([res.status, await res.text()]).toEqual([409, "stale"]);
		expect(sessions.get("sess-aaaa")?.messages).toHaveLength(1);
	});

	it("reply з набраним текстом іде в сесію без розпізнавання", async () => {
		const { deps, sessions } = await setup();
		const typed = (body: string, basedOn = 7) =>
			handleDevice(new Request(`https://agent.example/device/sessions/sess-aaaa/reply?based_on=${basedOn}`, { method: "POST", headers: { ...headers, "content-type": "text/plain; charset=utf-8" }, body }), env, deps);
		expect((await typed("Так", 6)).status).toBe(409);
		expect((await typed("  \n")).status).toBe(422);
		expect((await typed("я".repeat(2001))).status).toBe(413);
		expect(sessions.get("sess-aaaa")?.messages).toHaveLength(1);
		const res = await typed(" Так, роби\nдалі ");
		expect([res.status, await res.text()]).toEqual([200, "ok"]);
		expect(sessions.get("sess-aaaa")?.messages.at(-1)).toBe("Так, роби\nдалі");
	});

	it("порожня розшифровка: 422, без based_on чи аудіо: 400", async () => {
		const { deps, sessions } = await setup("   ");
		expect((await handleDevice(audio("/sessions/sess-aaaa/reply?based_on=7"), env, deps)).status).toBe(422);
		expect((await handleDevice(audio("/sessions/sess-aaaa/reply"), env, deps)).status).toBe(400);
		const empty = new Request("https://agent.example/device/sessions/sess-aaaa/reply?based_on=7", { method: "POST", headers, body: new FormData() });
		expect((await handleDevice(empty, env, deps)).status).toBe(400);
		expect(sessions.get("sess-aaaa")?.messages).toHaveLength(1);
	});
});
