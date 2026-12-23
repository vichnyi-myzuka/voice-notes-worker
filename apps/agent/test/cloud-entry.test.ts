import { afterEach, describe, expect, it, vi } from "vitest";
import type { Llm } from "@voice-notes/core";
import type { CloudSessions, CloudTask } from "../src/domain/agent";
import { CloudDevice, fromDeviceId, toDeviceId } from "../src/application/device";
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
function fakeCloud(sessions: { id: string; title: string; status?: "working" | "idle"; reply?: { rev: number; text: string } }[] = []) {
	const created: CloudTask[] = [];
	const sent: [string, string][] = [];
	const archived: string[] = [];
	const cloud: CloudSessions = {
		create: async (task) => (created.push(task), { id: "session_New1", url: "https://claude.ai/code/session_New1" }),
		list: async (limit) => sessions.slice(0, limit).map((s) => ({ id: s.id, title: s.title, status: s.status ?? "idle" })),
		info: async (id) => {
			const s = sessions.find((x) => x.id === id);
			return s && { id: s.id, title: s.title, status: s.status ?? "idle" };
		},
		lastReply: async (id) => sessions.find((x) => x.id === id)?.reply,
		send: async (id, text) => void sent.push([id, text]),
		archive: async (id) => void archived.push(id),
	};
	return { cloud, created, sent, archived };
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
