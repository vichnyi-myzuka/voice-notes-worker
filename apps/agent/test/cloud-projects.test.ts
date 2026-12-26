import { afterEach, describe, expect, it, vi } from "vitest";
import type { Llm } from "@voice-notes/core";
import { CloudDevice, toDeviceId } from "../src/application/device";
import type { CloudAsk, CloudSessions } from "../src/domain/agent";
import type { Env } from "../src/env";
import type { CloudAccountApi, CloudLogStore } from "../src/infrastructure/cloud";
import { ClaudeAccount, type Storage } from "../src/infrastructure/cloud/account";
import { coordinatorId, lastPost, projectName, voiceMessage } from "../src/infrastructure/cloud/projects";
import { handleCloud } from "../src/interface/cloud";
import { handleDevice } from "../src/interface/device";

// timingSafeEqual є лише в workerd: у Node мокаємо порівняння (мок за шляхом файлу в core).
vi.mock("../../../packages/core/src/infrastructure/security", () => ({ safeEqual: async (a: string, b: string) => a === b }));

afterEach(() => vi.unstubAllGlobals());

const P = "session_01ProjectAbcd";
const S = "session_01SessionAbcd";
const OLD = "session_01OldChatAbcd";
const tool = (n: number, name: string, input: unknown) => ({ sequence_num: String(n), payload: { type: "assistant", message: { content: [{ type: "tool_use", name: `mcp__hearthbot__${name}`, input }] } } });

describe("проєкти: розбір", () => {
	it("id координатора: повний, cse_, посилання чи сам хвіст; id проєкту не підходить", () => {
		for (const pasted of [P, "cse_01ProjectAbcd", " 01ProjectAbcd\n", `https://claude.ai/code/${P}?x=1`]) expect(coordinatorId(pasted)).toBe(P);
		for (const pasted of ["chan_01ProjectAbcd", "https://claude.ai/code/project/chan_01ProjectAbcd", "привіт", ""]) expect(coordinatorId(pasted)).toBeUndefined();
	});

	it("назва — з назви сесії координатора", () => {
		expect(projectName('Project coordinator ("Recorder")')).toBe("Recorder");
		expect(projectName("Звичайна сесія")).toBeUndefined();
		expect(projectName(undefined)).toBeUndefined();
	});

	it("lastPost: найновіше видиме в чаті, без цитати запису; текст поза чатом і мовчазні інструменти не рахуються", () => {
		const events = [
			{ sequence_num: "9", payload: { type: "assistant", message: { content: [{ type: "text", text: "поза чатом" }] } } },
			tool(8, "no_reply_needed", { reason: "x" }),
			tool(7, "post_message", { text: "> що там\n> з PR?\n\nЗлито." }),
			tool(5, "post_message", { text: "старе" }),
		];
		expect(lastPost(events)).toEqual({ rev: 7, text: "Злито." });
		expect(lastPost([...events].reverse())).toEqual({ rev: 7, text: "Злито." });
		expect(lastPost([tool(3, "start_thread", { project_ack: "Беруся", title: "x" })])?.text).toBe("Беруся");
		expect(lastPost([tool(4, "request_decision", { question: "Зливати?", options: [{ label: "Так" }, { label: "Ні" }] })])?.text).toBe("Зливати? Так / Ні");
		expect(lastPost([tool(2, "post_message", { text: "> лише цитата" })])?.text).toBe("> лише цитата");
		expect(lastPost([])).toBeUndefined();
	});
});

describe("проєкти: сховище", () => {
	async function account(titles: Record<string, string>, events: () => unknown[] = () => [], archived = new Set<string>()) {
		const map = new Map<string, unknown>([["tokens", { access: "a", refresh: "r", expiresAt: Date.now() + 3_600_000, scope: "s", obtainedAt: 0 }]]);
		const storage: Storage = { get: async <T>(k: string) => map.get(k) as T | undefined, put: async (k, v) => void map.set(k, structuredClone(v)), delete: async (k) => map.delete(k) };
		vi.stubGlobal("fetch", async (url: string) => {
			const id = /sessions\/(\w+)/.exec(url)![1];
			return url.includes("/events") ? Response.json({ data: events() }) : Response.json({ response_shape: { id, title: titles[id], status: archived.has(id) ? "archived" : "idle" } });
		});
		return { account: new ClaudeAccount(storage), map };
	}

	it("додає лише чат проєкту, без дублів; прибирає", async () => {
		const { account: a } = await account({ [P]: 'Project coordinator ("Recorder")', [S]: "Звичайна" });
		expect(await a.addProject("01ProjectAbcd")).toEqual({ id: P, name: "Recorder" });
		await a.addProject(P);
		expect(await a.addProject(S)).toBeUndefined();
		expect(await a.addProject("chan_01ProjectAbcd")).toBeUndefined();
		expect(await a.savedProjects()).toEqual([{ id: P, name: "Recorder" }]);
		await a.removeProject(P);
		expect(await a.savedProjects()).toEqual([]);
	});

	describe("нова сесія чату (followProject)", () => {
		const N = "session_01NewChatAbcd";
		const title = 'Project coordinator ("Recorder")';
		const O = "session_01OtherAbcde";

		it("займає місце архівованої: порядок і гілки лишаються, старе повідомлення ні", async () => {
			const archived = new Set<string>();
			const { account: a, map } = await account({ [P]: title, [N]: title, session_01ThirdAbcde: title, [O]: 'Project coordinator ("Інший")' }, undefined, archived);
			await a.addProject(P);
			await a.addProject(O);
			map.set(`threads:${P}`, [S]);
			map.set(`notes:${P}`, { cmsg_1: { id: S, mark: { at: 1, resolved: true } } });
			map.set(`post:${P}`, { rev: 900, text: "старе" });
			archived.add(P);
			expect(await a.followProject("cse_01NewChatAbcd")).toEqual({ id: N, name: "Recorder", was: [P] });
			expect(await a.savedProjects()).toEqual([{ id: N, name: "Recorder", was: [P] }, { id: O, name: "Інший" }]);
			expect(map.get(`threads:${N}`)).toEqual([S]);
			expect(map.get(`notes:${N}`)).toEqual({ cmsg_1: { id: S, mark: { at: 1, resolved: true } } });
			expect([...map.keys()].filter((k) => k.includes(P))).toEqual([]);
			expect(await a.projectPost(N)).toBeUndefined();
			expect(await a.followProject(N)).toBeUndefined();
			expect(await a.followProject(P)).toBeUndefined();
			// Ще один перезапуск: пам'ятаємо обидві попередні
			archived.add(N);
			expect((await a.followProject("session_01ThirdAbcde"))?.was).toEqual([N, P]);
		});

		it("нічого не міняє: стара жива, інша назва, звичайна сесія, сама архівована, дві однойменні", async () => {
			const archived = new Set<string>();
			const titles = { [P]: title, [N]: title, [O]: title, [S]: "Звичайна", session_01RenamedAbc: 'Project coordinator ("Нова назва")' };
			const { account: a } = await account(titles, undefined, archived);
			expect(await a.followProject(N)).toBeUndefined(); // проєктів не додано
			await a.addProject(P);
			expect(await a.followProject(N)).toBeUndefined();
			archived.add(P);
			for (const id of [S, "session_01RenamedAbc", "сміття"]) expect(await a.followProject(id)).toBeUndefined();
			archived.add(N);
			expect(await a.followProject(N)).toBeUndefined();
			archived.delete(N);
			archived.delete(P);
			await a.addProject(O); // обидві живі: друга не займає місця першої
			archived.add(P);
			archived.add(O);
			expect(await a.followProject(N)).toBeUndefined();
			expect((await a.savedProjects()).map((p) => p.id)).toEqual([P, O]);
		});
	});

	describe("чат архівовано, нова сесія невідома (tellProject)", () => {
		const N = "session_01NewChatAbcd";
		const title = 'Project coordinator ("Recorder")';
		async function chat() {
			const archived = new Set<string>();
			const { account: a, map } = await account({ [P]: title, [N]: title }, undefined, archived);
			const states = globalThis.fetch as unknown as (url: string) => Promise<Response>;
			const sent: [string, string][] = [];
			vi.stubGlobal("fetch", async (url: string, init?: RequestInit) => {
				if (init?.method !== "POST") return states(url);
				const id = /sessions\/(\w+)/.exec(url)![1];
				if (!url.endsWith("/events")) throw new Error(`зайвий виклик ${url}`);
				if (archived.has(id)) return Response.json({ error: { type: "session_not_active" } }, { status: 409 });
				sent.push([id, JSON.parse(String(init.body)).events[0].payload.message.content]);
				return Response.json({});
			});
			vi.spyOn(console, "log").mockImplementation(() => {});
			vi.spyOn(console, "error").mockImplementation(() => {});
			await a.addProject(P);
			map.set(`threads:${P}`, [S]);
			archived.add(P);
			return { a, map, sent };
		}

		it("живий чат: надсилає одразу; інша помилка лишається помилкою", async () => {
			const { a, sent } = await chat();
			expect(await a.tellProject(N, "привіт")).toBe("sent");
			expect(sent).toEqual([[N, "привіт"]]);
			vi.stubGlobal("fetch", async () => new Response("overloaded", { status: 503 }));
			await expect(a.tellProject(N, "ще")).rejects.toThrow("503");
		});

		for (const [how, report] of [["хук", "followProject"], ["сторінка", "addProject"]] as const)
			it(`${how} приносить нову сесію: вона займає місце старої й отримує чергу по порядку й один раз`, async () => {
				const { a, map, sent } = await chat();
				expect(await a.tellProject(P, "перше")).toBe("queued");
				expect(await a.tellProject(P, "друге")).toBe("queued");
				expect(sent).toEqual([]);
				expect((await a[report](N))?.id).toBe(N);
				await a[report](N);
				expect(sent).toEqual([[N, "перше"], [N, "друге"]]);
				expect((await a.savedProjects()).map((p) => p.id)).toEqual([N]);
				expect(map.get(`threads:${N}`)).toEqual([S]);
				expect([...map.keys()].filter((k) => k.startsWith("queue:"))).toEqual([]);
			});

		it("черга лишається, якщо сесія, що повідомила про себе, ще не приймає", async () => {
			const { a, map } = await chat();
			await a.tellProject(P, "перше");
			await a.followProject(P);
			expect(map.get(`queue:${P}`)).toEqual(["перше"]);
		});
	});

	it("projectPost пам'ятає останнє повідомлення, коли його вже нема серед останніх подій", async () => {
		let events: unknown[] = [tool(5, "post_message", { text: "Готово" })];
		const { account: a } = await account({}, () => events);
		expect(await a.projectPost(P)).toEqual({ rev: 5, text: "Готово" });
		events = [tool(200, "no_reply_needed", {})];
		expect(await a.projectPost(P)).toEqual({ rev: 5, text: "Готово" });
		events = [tool(201, "post_message", { text: "Нове" })];
		expect(await a.projectPost(P)).toEqual({ rev: 201, text: "Нове" });
	});
});

describe("проєкти: диктофон", () => {
	const env = { DEVICE_SECRET: "dev" } as unknown as Env;
	function setup(ask?: CloudAsk) {
		const told: [string, string][] = [];
		const archived: string[] = [];
		const cloud = {
			projects: async () => [{ id: P, name: "Recorder", was: [OLD] }, { id: "session_01BrokenAbcd", name: "Збій" }],
			info: async (id: string) => {
				if (id === OLD) throw new Error("архівована");
				if (id === "session_01BrokenAbcd") throw new Error("503");
				return { id, title: "x", status: "working" as const, asks: true, ...(ask && { ask }) };
			},
			projectPost: async () => ({ rev: 7, text: "Злито." }),
			threads: async () => [],
			thread: async () => undefined,
			lastReply: async () => ({ rev: 3, text: "сесія" }),
			tellProject: async (id: string, text: string) => void told.push([id, text]),
			archive: async (id: string) => void archived.push(id),
			image: async () => undefined,
		} as unknown as CloudSessions;
		const agent = new CloudDevice({ cloud, fetchImage: async () => undefined });
		const llm = { transcribe: async () => "що там з PR" } as unknown as Llm;
		const call = (path: string, init: RequestInit = {}) => handleDevice(new Request(`https://a.example/device/${path}`, { ...init, headers: { "x-secret": "dev" } }), env, { agent, llm });
		return { call, told, archived };
	}
	const id = toDeviceId(P);

	it("список проєктів: збій одного не ховає решту, ask лише для справжнього запиту дозволу", async () => {
		expect(await (await setup().call("projects")).text()).toBe(`2\n${id}\tworking\tRecorder\n${toDeviceId("session_01BrokenAbcd")}\tstopped\tЗбій`);
		const asking = setup({ requestId: "r1", text: "Bash? ls", allowable: true });
		expect(await (await asking.call("projects")).text()).toContain("\tRecorder\task");
	});

	it("відкритий проєкт показує чат, звичайна сесія — свою відповідь", async () => {
		const { call } = setup();
		expect(await (await call(`sessions/${id}`)).text()).toBe("7\tworking\nЗлито.");
		expect(await (await call(`sessions/${toDeviceId(S)}`)).text()).toBe("3\tworking\nсесія");
	});

	it("старий id чату після перезапуску: диктофон читає новий чат, його гілки й пише в нього", async () => {
		const { call, told } = setup();
		const old = toDeviceId(OLD);
		expect(await (await call(`sessions/${old}?since=900`)).text()).toBe("7\tworking\nЗлито.");
		expect(await (await call(`projects/${old}`)).text()).toBe(`1\n${id}\tworking\tProject chat`);
		const form = new FormData();
		form.set("audio", new File(["x"], "a.ogg", { type: "audio/ogg" }));
		expect((await call(`sessions/${old}/reply?based_on=900`, { method: "POST", body: form })).status).toBe(200);
		expect(told).toEqual([[P, "що там з PR"]]);
		expect((await call(`sessions/${old}`, { method: "DELETE" })).status).toBe(403);
	});

	it("запис іде в чат проєкту навіть зі старим rev; видалити проєкт не можна", async () => {
		const { call, told, archived } = setup();
		const form = new FormData();
		form.set("audio", new File(["x"], "a.ogg", { type: "audio/ogg" }));
		expect((await call(`sessions/${id}/reply?based_on=1`, { method: "POST", body: form })).status).toBe(200);
		expect(told).toEqual([[P, "що там з PR"]]);
		expect(voiceMessage("що там з PR").startsWith("що там з PR\n\n")).toBe(true);
		expect((await call(`sessions/${id}`, { method: "DELETE" })).status).toBe(403);
		expect(archived).toEqual([]);
	});
});

describe("проєкти: сторінка", () => {
	it("додає лише JSON, відхиляє чужий id, прибирає", async () => {
		const removeProject = vi.fn(async () => {});
		const addProject = vi.fn(async (pasted: string) => (pasted === P ? { id: P, name: "Recorder" } : undefined));
		const account = { savedProjects: async () => [{ id: P, name: "Recorder" }], addProject, removeProject } as unknown as CloudAccountApi;
		const log: CloudLogStore = { add: async () => {}, list: async () => [] };
		const call = (path: string, init?: RequestInit, env = { LOCAL_DEV: "1" }) => handleCloud(new Request(`https://a.example/api/cloud/projects${path}`, init), env as unknown as Env, log, account);
		const post = (id: string, type = "application/json") => call("", { method: "POST", body: JSON.stringify({ id }), headers: { "content-type": type } });

		expect((await call("")).headers.get("content-type")).toContain("text/html");
		expect(await (await call("/list")).json()).toEqual({ projects: [{ id: P, name: "Recorder" }] });
		expect((await post(P, "text/plain")).status).toBe(400);
		expect(addProject).not.toHaveBeenCalled();
		expect((await post("чуже")).status).toBe(400);
		expect((await post(P)).status).toBe(200);
		expect((await call(`/${P}`, { method: "DELETE" })).status).toBe(200);
		expect(removeProject).toHaveBeenCalledWith(P);
		expect((await call("", undefined, {} as { LOCAL_DEV: string })).status).toBe(503);
	});
});
