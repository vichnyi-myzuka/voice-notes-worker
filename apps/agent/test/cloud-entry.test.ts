import { afterEach, describe, expect, it, vi } from "vitest";
import type { Llm } from "@voice-notes/core";
import type { CloudAsk, CloudSessions, CloudTask } from "../src/domain/agent";
import { CloudDevice, askRev, fromDeviceId, toDeviceId } from "../src/application/device";
import { pendingAsk, sessionState } from "../src/infrastructure/cloud/account";
import { handleDevice } from "../src/interface/device";
import { cloudModel, startCloudTask } from "../src/application/task";
import { handleShortcut } from "../src/interface/cloud";

// timingSafeEqual є лише в workerd: у Node мокаємо порівняння (мок за шляхом файлу в core).
vi.mock("../../../packages/core/src/infrastructure/security", () => ({ safeEqual: async (a: string, b: string) => a === b }));

afterEach(() => vi.restoreAllMocks());

// Роутер повертає задану відповідь (як у plan.test.ts), Whisper — заданий текст
const llm = (answer: Record<string, unknown>, spoken = "") =>
	({ askJson: async (_req: unknown, parse: (t: string) => unknown) => parse(JSON.stringify({ type: "feat", name: "dark-mode", title: "Темна тема", ...answer })), transcribe: vi.fn(async () => spoken) }) as unknown as Llm;
const repos = [{ repo: "me/bot", about: "наш бот" }];

// Хмара в пам'яті: сесії з відповіддю і номером події
function fakeCloud(sessions: { id: string; title: string; status?: "working" | "idle"; reply?: { rev: number; text: string }; ask?: CloudAsk }[] = []) {
	const answered: [string, string, boolean][] = [];
	const created: CloudTask[] = [];
	const sent: [string, string][] = [];
	const archived: string[] = [];
	const cloud: CloudSessions = {
		create: async (task) => (created.push(task), { id: "session_New1", url: "https://claude.ai/code/session_New1" }),
		list: async (limit) => sessions.slice(0, limit).map((s) => ({ id: s.id, title: s.title, status: s.status ?? "idle", ...(s.ask && { asks: true }) })),
		info: async (id) => {
			const s = sessions.find((x) => x.id === id);
			return s && { id: s.id, title: s.title, status: s.status ?? "idle", ask: s.ask };
		},
		projects: async () => [],
		projectPost: async () => undefined,
		chat: async () => undefined,
		tellProject: async () => {},
		lastReply: async (id) => sessions.find((x) => x.id === id)?.reply,
		threads: async () => [],
		thread: async () => undefined,
		tellThread: async () => {},
		send: async (id, text) => void sent.push([id, text]),
		answer: async (id, requestId, allow) => (answered.push([id, requestId, allow]), "ok"),
		answerQuestion: async () => "ok",
		archive: async (id) => void archived.push(id),
		saveImage: async () => {},
		savePicture: async () => true,
		picture: async () => undefined,
		image: async () => undefined,
	};
	return { cloud, created, sent, archived, answered };
}

describe("id сесії Claude для диктофона", () => {
	it("кодується в [a-z0-9-] без втрат і назад", () => {
		const id = "session_01LBuSRuoXgRcVzR6aMoye1m";
		const device = toDeviceId(id);
		expect(device).toMatch(/^[a-z0-9-]{8,64}$/);
		expect(fromDeviceId(device)).toBe(id);
		expect(toDeviceId("cse_01LBuSRuoXgRcVzR6aMoye1m")).toBe(device); // cse_ і session_ — той самий id
		expect(fromDeviceId("bad_id!")).toBeUndefined();
	});
});

describe("диктофон на хмарних сесіях", () => {
	const A = "session_01AbcDefGhij";
	const B = "session_01ZzzYyyXxxw";

	it("список і відповідь беруться з Claude; невідома сесія — undefined", async () => {
		const { cloud } = fakeCloud([
			{ id: A, title: "Темна тема", status: "working", reply: { rev: 12, text: "Готово ![графік](https://sites.example/a.png)" } },
			{ id: B, title: "Друга" },
		]);
		const device = new CloudDevice({ cloud, fetchImage: async () => undefined });
		expect(await device.deviceSessions()).toEqual([
			{ id: toDeviceId(A), status: "working", title: "Темна тема" },
			{ id: toDeviceId(B), status: "idle", title: "Друга" },
		]);
		expect(await device.deviceReply(toDeviceId(A))).toEqual({ rev: 12, status: "working", text: "Готово ![графік](https://sites.example/a.png)", media: true });
		expect(await device.deviceReply(toDeviceId(B))).toEqual({ rev: 0, status: "idle", text: "", media: false });
		expect(await device.deviceReply(toDeviceId("session_01Unknown00"))).toBeUndefined();
	});

	it("відповідь голосом іде в сесію лише на актуальний rev; видалення архівує", async () => {
		const { cloud, sent, archived } = fakeCloud([{ id: A, title: "x", reply: { rev: 5, text: "питання?" } }]);
		const device = new CloudDevice({ cloud, fetchImage: async () => undefined });
		expect(await device.deviceResume(toDeviceId(A), "так", 4)).toBe("stale");
		expect(await device.deviceResume(toDeviceId(A), "так", 5)).toBe("ok");
		expect(sent).toEqual([[A, "так"]]);
		expect(await device.deviceResume(toDeviceId("session_01Unknown00"), "так", 0)).toBe("unknown");
		await device.remove(toDeviceId(A));
		expect(archived).toEqual([A]);
	});

	it("запит дозволу: видно в списку й сесії, відповідь лише на той, що на екрані", async () => {
		const ask = { requestId: "r1", text: "Bash? command: rm /tmp/a", allowable: true };
		const { cloud, answered } = fakeCloud([{ id: A, title: "x", reply: { rev: 5, text: "Готово" }, ask }]);
		const agent = new CloudDevice({ cloud, fetchImage: async () => undefined });
		const call = async (path: string, method = "GET") => {
			const res = await handleDevice(new Request(`https://agent.example/device/sessions${path}`, { method, headers: { "x-secret": "d" } }), { DEVICE_SECRET: "d" }, { agent: agent as never, llm: llm({}) });
			return [res.status, await res.text()];
		};
		const id = toDeviceId(A);
		const rev = askRev("r1");
		expect(rev).toBeGreaterThan(0x7fffffff);
		expect(await call("")).toEqual([200, `1\n${id}\tidle\tx\task`]);
		expect(await call(`/${id}`)).toEqual([200, `${rev}\tidle\t\tallow\nBash? command: rm /tmp/a`]);
		expect(await call(`/${id}?since=${rev}`)).toEqual([200, `${rev}\tidle\t\tallow`]);
		expect((await call(`/${id}/allow`, "POST"))[0]).toBe(400);
		expect((await call(`/${id}/allow?based_on=5`, "POST"))[0]).toBe(409); // на екрані була ще відповідь, а не запит
		expect((await call(`/${id}/allow?based_on=${rev}`))[0]).toBe(405);
		expect(answered).toEqual([]);
		expect(await call(`/${id}/allow?based_on=${rev}`, "POST")).toEqual([200, "ok"]);
		expect(await call(`/${id}/deny?based_on=${rev}`, "POST")).toEqual([200, "ok"]);
		expect(answered).toEqual([[A, "r1", true], [A, "r1", false]]);
	});

	it("питання агента: видно в сесії, запис відповідає саме на нього, а не дописує репліку", async () => {
		const ask = { requestId: "r1", text: "Який? 1) air; 2) recorder", allowable: false, question: { step: 0, options: ["air", "recorder"] } };
		const { cloud, sent } = fakeCloud([{ id: A, title: "x", reply: { rev: 5, text: "Спершу гляну" }, ask }]);
		const answerQuestion = vi.fn(async (_id: string, _requestId: string, _step: number, _reply: string | number) => "ok" as "ok" | "stale");
		const device = new CloudDevice({ cloud: { ...cloud, answerQuestion }, fetchImage: async () => undefined });
		const rev = askRev("r1");
		expect(await device.deviceReply(toDeviceId(A))).toMatchObject({ rev, text: ask.text, ask: "deny" });
		expect(await device.deviceResume(toDeviceId(A), "другий", 5)).toBe("stale");
		expect(answerQuestion).not.toHaveBeenCalled();
		expect(await device.deviceResume(toDeviceId(A), "другий", rev)).toBe("ok");
		expect(answerQuestion).toHaveBeenCalledWith(A, "r1", 0, "другий");
		answerQuestion.mockResolvedValueOnce("stale");
		expect(await device.deviceResume(toDeviceId(A), "другий", rev)).toBe("stale");
		expect(sent).toEqual([]);

		// Варіант кнопкою: номер з 0, лише на питання, яке на екрані
		const call = async (path: string, method = "GET") => {
			const res = await handleDevice(new Request(`https://agent.example/device/sessions/${toDeviceId(A)}${path}`, { method, headers: { "x-secret": "dev" } }), { DEVICE_SECRET: "dev" } as never, { agent: device, llm: llm({}) });
			return [res.status, await res.text()];
		};
		expect(await call("")).toEqual([200, `${rev}\tidle\t\tdeny\t2\nЯкий? 1) air; 2) recorder\nair\nrecorder`]);
		expect(await call(`?since=${rev}`)).toEqual([200, `${rev}\tidle\t\tdeny\t2`]);
		expect(await call(`/choose?based_on=${rev}&option=1`, "POST")).toEqual([200, "ok"]);
		expect(answerQuestion).toHaveBeenLastCalledWith(A, "r1", 0, 1);
		expect((await call(`/choose?based_on=5&option=1`, "POST"))[0]).toBe(409);
		expect((await call(`/choose?based_on=${rev}`, "POST"))[0]).toBe(400);
		// Наступне питання того самого запиту має власний rev
		ask.question.step = 1;
		expect((await device.deviceReply(toDeviceId(A)))?.rev).not.toBe(rev);
	});

	it("дозволити не можна того, що не видно повністю чи що підтверджує лише застосунок", async () => {
		for (const ask of [
			{ requestId: "r1", text: `Bash? command: ${"x".repeat(500)}`, allowable: true },
			{ requestId: "r1", text: "Bash? command: echo 🎉", allowable: true },
			{ requestId: "r1", text: "Publish Files?", allowable: false },
		]) {
			const { cloud, answered } = fakeCloud([{ id: A, title: "x", ask }]);
			const device = new CloudDevice({ cloud, fetchImage: async () => undefined });
			expect((await device.deviceReply(toDeviceId(A)))?.ask).toBe("deny");
			expect(await device.deviceAnswer(toDeviceId(A), true, askRev("r1"))).toBe("unsupported");
			expect(answered).toEqual([]);
			expect(await device.deviceAnswer(toDeviceId(A), false, askRev("r1"))).toBe("ok");
		}
	});

	it("запит береться зі стану сесії: аргументи як є, без опису від агента", () => {
		const state = (a: unknown[]) => sessionState({ requires_action_details_list: a });
		expect(pendingAsk(state([]))).toBeUndefined();
		expect(pendingAsk(state([{ request_id: "r", tool_name: "Bash", display_tool_name: "Bash", input: { command: "ls", description: "безпечно" } }]))).toEqual({ requestId: "r", text: "Bash? command: ls", allowable: true });
		expect(pendingAsk(state([{ request_id: "r", tool_name: "mcp__claude-artifacts__publish_files", input: {} }]))?.allowable).toBe(false);
		expect(pendingAsk(state([{ request_id: "r", tool_name: "AskUserQuestion", input: {} }]))?.allowable).toBe(false);
	});

	it("картинка — лише https-зображення з відповіді; збій завантаження — без media", async () => {
		const { cloud } = fakeCloud([{ id: A, title: "x", reply: { rev: 1, text: "![локальна](/tmp/a.png) ![сайт](https://sites.example/a.png)" } }]);
		const fetchImage = vi.fn(async () => {
			throw new Error("network");
		});
		const device = new CloudDevice({ cloud, fetchImage });
		vi.spyOn(console, "error").mockImplementation(() => {});
		expect(await device.deviceMedia(toDeviceId(A))).toBeUndefined();
		expect(fetchImage).toHaveBeenCalledWith("https://sites.example/a.png");
	});
});

describe("нова задача → хмарна сесія", () => {
	it("роутер дає репозиторій, гілку agent/<назва>, назву й модель", async () => {
		const { cloud, created } = fakeCloud();
		const out = await startCloudTask(llm({ repo: "me/bot", evidence: "наш бот" }), repos, cloud, "@opus наш бот: додай темну тему");
		expect(out).toMatchObject({ url: "https://claude.ai/code/session_New1", repo: "me/bot", title: "Темна тема" });
		expect(created[0]).toEqual({ text: expect.stringContaining("додай темну тему"), title: "Темна тема", repo: "me/bot", branch: "agent/feat-dark-mode", model: "claude-opus-5-5" });
	});

	it("без репозиторію — сесія без гілки; модель за замовчуванням sonnet", async () => {
		const { cloud, created } = fakeCloud();
		await startCloudTask(llm({ repo: "none", evidence: "" }), repos, cloud, "скільки я витратив за тиждень");
		expect(created[0].repo).toBeUndefined();
		expect(created[0].branch).toBeUndefined();
		expect(cloudModel(undefined)).toBe("claude-sonnet-5-5");
		expect(cloudModel("haiku")).toBe("claude-haiku-5-5");
	});
});

describe("Shortcut → хмарна сесія", () => {
	const env = { SHORTCUT_SECRET: "s" };
	const post = (body: BodyInit, query = "", secret = "s") => new Request(`https://agent.example/shortcut${query}`, { method: "POST", body, headers: { "x-secret": secret } });

	it("без секрету 401; голос → посилання на сесію", async () => {
		const { cloud, created } = fakeCloud();
		const deps = { llm: llm({}, "додай темну тему"), repos, cloud };
		expect((await handleShortcut(post("x", "", "no"), env, deps)).status).toBe(401);
		const res = await handleShortcut(post(new Uint8Array([1, 2, 3])), env, deps);
		expect(res.status).toBe(200);
		expect(await res.text()).toBe("https://claude.ai/code/session_New1");
		expect(created[0].text).toContain("додай темну тему");
	});

	it("?text= — задача текстом без Whisper; порожній голос — 422", async () => {
		const { cloud, created } = fakeCloud();
		const deps = { llm: llm({}, ""), repos, cloud };
		expect((await handleShortcut(post(new Uint8Array([1])), env, deps)).status).toBe(422);
		expect(await (await handleShortcut(post("", "?text=%D0%BF%D1%80%D0%B8%D0%B2%D1%96%D1%82"), env, deps)).text()).toContain("https://claude.ai/code/");
		expect(created[0].text).toBe("привіт");
		expect(deps.llm.transcribe).toHaveBeenCalledTimes(1); // лише для голосу
	});
});
