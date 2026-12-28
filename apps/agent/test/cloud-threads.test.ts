import { pullsIn } from "../src/infrastructure/cloud/history";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { Llm } from "@voice-notes/core";
import { CloudDevice, askRev, toDeviceId } from "../src/application/device";
import type { CloudSessions, CloudThread } from "../src/domain/agent";
import type { Env } from "../src/env";
import { ClaudeAccount, threadAsk, type Storage } from "../src/infrastructure/cloud/account";
import { advance, cardMessage, cardRequestId, threadIds, threadMessage, threadNotes } from "../src/infrastructure/cloud/threads";
import { handleDevice } from "../src/interface/device";

vi.mock("../../../packages/core/src/infrastructure/security", () => ({ safeEqual: async (a: string, b: string) => a === b }));
afterEach(() => vi.unstubAllGlobals());

const P = "session_01ProjectAbcd";
const [A, B, C] = ["session_01ThreadAaaa", "session_01ThreadBbbb", "session_01ThreadCccc"];
const cse = (id: string) => id.replace("session_", "cse_");

const user = (n: number, content: unknown) => ({ sequence_num: String(n), payload: { type: "user", message: { content } } });
const result = (n: number, call: string, text: string) => user(n, [{ type: "tool_result", tool_use_id: call, content: [{ type: "text", text }] }]);
const tool = (n: number, name: string, input: unknown, id = `t${n}`) => ({ sequence_num: String(n), payload: { type: "assistant", message: { content: [{ type: "tool_use", id, name: `mcp__hearthbot__${name}`, input }] } } });
const card = (n: number, id: string, question = "Зливати?") => [
	tool(n, "request_decision", { question, options: [{ label: "Так", consequence: "Зіллю" }, { label: "Ні" }] }, `c${n}`),
	result(n + 1, `c${n}`, `{"message_id":"${id}","note":"Card posted"}`),
];

describe("гілки: розбір подій", () => {
	it("id гілок: start_thread, list_threads і пробудження; координатор і чужі згадки не рахуються", () => {
		const started = result(5, "x", `{"created":true,"model":"m","session_id":"${cse(A)}","thread_id":"cmsg_1"}`);
		const listed = result(3, "y", `текст {"sessions":[{"session_id":"${cse(B)}","state":"done","thread_id":"cmsg_2","title":"Б"},{"session_id":"${cse(A)}","state":"working","thread_id":"cmsg_1"}]}`);
		const wake = user(9, `<wake reason="thread-activity"><project id="chan_1"><thread ts="cmsg_3" session_id="${cse(C)}"><message trigger="true" from="agent" trust="relay" author-id="${cse(P)}">x</message></thread></project></wake>`);
		const noise = [user(8, `подивись ${B}`), result(7, "z", `{"data":[{"id":"session_01OtherAbcd","title":"x"}]}`), tool(6, "post_message", { text: `session_id="${cse(B)}"` })];
		expect(threadIds([wake, ...noise, started, listed], P)).toEqual([C, A, B]);
	});

	it("сесія Remote Control з remote_control_status — не гілка й не підміняє сесію своєї гілки", () => {
		const status = result(9, "r", `{"sessions":[{"state":"active","environment_id":"env_1","running":true,"session_id":"${cse(C)}","connected":true,"thread_id":"cmsg_1","note":"Its last turn ended"}],"note":"Other threads"}`);
		const listed = result(3, "y", `{"sessions":[{"resolved":true,"resolved_at":"2026-12-28T09:49:24Z","session_id":"${cse(A)}","state":"done","thread_id":"cmsg_1"}],"total":1}`);
		expect(threadIds([status, listed], P)).toEqual([A]);
		expect(threadNotes([status, listed, tool(2, "list_threads", {}, "y")])).toMatchObject({ cmsg_1: { id: A, mark: { resolved: true } } });
	});

	it("картка відкрита, доки її не закрили в застосунку, сам Claude чи відповідь з диктофона", () => {
		const open = card(10, "cmsg_c1");
		const log = advance(undefined, open);
		expect(log).toMatchObject({ seq: 11, card: { id: "cmsg_c1", rev: 10, question: "Зливати?", options: [{ label: "Так", description: "Зіллю" }, { label: "Ні" }] } });
		for (const closing of [
			user(12, `<wake reason="decision-chosen"><system-note>decision_id=cmsg_c1</system-note></wake>`),
			tool(12, "close_decision", { message_id: "cmsg_c1", chose: 0 }),
			user(12, cardMessage(0, log.card!)),
		]) {
			expect(advance(undefined, [closing, ...open]).card).toBeUndefined();
			expect(advance(log, [closing]).card).toBeUndefined();
		}
		expect(advance(log, [user(12, "інше")]).card?.id).toBe("cmsg_c1");
		// Пропуск між сторінками: закриття могло загубитись
		expect(advance(log, [user(200, "інше")]).card).toBeUndefined();
		// Картку не прийнято: результату з message_id нема
		expect(advance(undefined, [open[0], result(11, "c10", "error")]).card).toBeUndefined();
	});

	it("питання показує варіанти й пояснення, надіслане вслід; нове пояснення міняє номер запиту", () => {
		const state = { id: A, requiresAction: [] };
		const log = advance(undefined, card(10, "cmsg_c1"));
		expect(threadAsk({ state, log })).toEqual({ requestId: "card:cmsg_c1:0", text: "Зливати? 1) Так: Зіллю; 2) Ні", allowable: false, question: { step: 0, options: ["Так", "Ні"] } });
		const more = advance(log, [tool(12, "post_message", { text: "Тести зелені" })]);
		expect(threadAsk({ state, log: more })?.text).toBe("Зливати? 1) Так: Зіллю; 2) Ні --- Тести зелені");
		expect(cardRequestId(more)).toBe("card:cmsg_c1:12");
		// Справжній запит дозволу важливіший
		expect(threadAsk({ state: { ...state, requiresAction: [{ request_id: "r1", tool_name: "Bash", input: { command: "ls" } }] }, log })?.requestId).toBe("r1");
	});
});

const T = (sec: number) => `2026-12-24T08:00:${String(sec).padStart(2, "0")}Z`;
const at = (sec: number) => Date.parse(T(sec)) / 1000;
const closedByPerson = (n: number, key: string) => user(n, `<wake reason="thread-activity" current-time="${T(n)}">\n  <project id="chan_1" type="project">\n    <thread ts="${key}"></thread>\n  </project>\n  <system-note>For your information only: the person resolved this thread themselves. Do not bring up its open questions unless they ask, write in it or reopen it.</system-note>\n</wake>`);
const says = (n: number, key: string, from: "human" | "agent", id = "") => user(n, `<wake reason="mention" current-time="${T(n)}"><project id="chan_1"><thread ts="${key}"><message trigger="true" from="${from}" author-id="${cse(id)}" id="cmsg_m" sent-at="${T(n)}">текст</message></thread></project></wake>`);
const resolve = (n: number, key: string, resolved = true) => [tool(n, "set_thread_resolved", { resolved }), result(n + 1, `t${n}`, `{"thread_id":"${key}","resolved":${resolved}${resolved ? `,"resolved_at":"${T(n)}"` : ""},"transitioned":true}`)];
const listed = (n: number, ...rows: [id: string, key: string, resolvedAt?: number][]) => [
	tool(n, "list_threads", {}),
	result(n + 1, `t${n}`, JSON.stringify({ sessions: rows.map(([id, key, r]) => ({ last_activity_at: T(0), pull_requests: [{ number: 1 }], ...(r !== undefined && { resolved: true, resolved_at: T(r) }), session_id: cse(id), state: "done", thread_id: key, title: "x" })) })),
];

describe("гілки: завершені", () => {
	it("власник, координатор і list_threads завершують; message_thread, людина й новий list_threads відкривають", () => {
		const notes = threadNotes([says(1, "cmsg_1", "agent", A), closedByPerson(2, "cmsg_1"), ...listed(3, [B, "cmsg_2", 1], [C, "cmsg_3"])]);
		expect(notes).toEqual({ cmsg_1: { id: A, mark: { at: at(2), resolved: true } }, cmsg_2: { id: B, mark: { at: at(1), resolved: true } }, cmsg_3: { id: C, mark: { at: at(2), resolved: false } } });
		expect(threadNotes(resolve(5, "cmsg_3"), notes).cmsg_3.mark).toEqual({ at: at(5), resolved: true });
		const stamped = (e: ReturnType<typeof tool>, sec: number) => ({ ...e, created_at: T(sec) });
		expect(threadNotes([stamped(tool(9, "message_thread", { thread_id: "cmsg_1" }), 9)], notes).cmsg_1.mark?.resolved).toBe(false);
		expect(threadNotes([says(9, "cmsg_1", "human")], notes).cmsg_1.mark?.resolved).toBe(false);
		// Повідомлення самого Claude після завершення гілку не відкриває
		expect(threadNotes([says(9, "cmsg_1", "agent", A)], notes).cmsg_1.mark?.resolved).toBe(true);
	});

	it("гілка завершує себе в ту саму секунду, що й відповідь людини; чужі гілки й показаний текст не рахуються", () => {
		expect(advance(undefined, [says(4, "cmsg_1", "human"), ...resolve(4, "cmsg_1")]).mark).toEqual({ at: at(4), resolved: true });
		const noise = [...listed(6, [B, "cmsg_2", 1]), tool(8, "Bash", {}), result(9, "t8", `{"thread_id":"cmsg_1","resolved":true,"resolved_at":"${T(9)}"}`)];
		expect(advance(undefined, noise).mark).toBeUndefined();
		const log = advance(undefined, resolve(4, "cmsg_1"));
		expect(advance(log, [says(9, "cmsg_1", "human")]).mark?.resolved).toBe(false);
	});
});

describe("гілки: сховище й API", () => {
	function setup() {
		const map = new Map<string, unknown>([["tokens", { access: "a", refresh: "r", expiresAt: 9e15, scope: "s", obtainedAt: 0 }], ["projects", [{ id: P, name: "Recorder" }]]]);
		const storage: Storage = { get: async <T>(k: string) => structuredClone(map.get(k)) as T | undefined, put: async (k, v) => void map.set(k, structuredClone(v)), delete: async (k) => map.delete(k) };
		const states: Record<string, Record<string, unknown>> = {};
		const events: Record<string, unknown[]> = { [P]: [] };
		const calls: string[] = [];
		const sent: { id: string; content: string }[] = [];
		vi.stubGlobal("fetch", async (url: string, init: RequestInit) => {
			const id = /sessions\/(\w+)/.exec(url)![1];
			if (init.method === "POST") return sent.push({ id, content: JSON.parse(init.body as string).events[0].payload.message.content }), Response.json({});
			calls.push(`${url.includes("/events") ? "events" : "state"} ${id}`);
			if (url.includes("/events")) return Response.json({ data: events[id] ?? [] });
			return states[id] ? Response.json({ response_shape: { id, title: id, ...states[id] } }) : new Response("{}", { status: 404 });
		});
		let now = 1_000_000;
		return { account: new ClaudeAccount(storage, () => now), map, states, events, calls, sent, pass: (ms: number) => void (now += ms) };
	}
	const known = (...ids: string[]) => [result(5, "x", ids.map((id) => `{"session_id":"${cse(id)}","thread_id":"cmsg_1"}`).join(" "))];

	it("гілки без архівованих і недоступних; пам'ятаються, коли зникли з останніх подій", async () => {
		const s = setup();
		s.events[P] = known(A, B, C);
		s.states[A] = { status_bucket: "working" };
		s.states[B] = { status: "archived" };
		expect((await s.account.threads(P)).map((t) => t.state.id)).toEqual([A]);
		s.events[P] = [];
		expect((await s.account.threads(P)).map((t) => t.state.id)).toEqual([A]);
		await s.account.removeProject(P);
		expect([...s.map.keys()].filter((k) => k.startsWith("thread"))).toEqual([]);
	});

	it("сесія Remote Control, збережена раніше, зникає з переліку й зі сховища", async () => {
		const s = setup();
		s.map.set(`threads:${P}`, [B, A]);
		s.states[A] = { status_bucket: "working" };
		s.states[B] = { status_bucket: "blocked", title: "Local session (from a project)" };
		expect((await s.account.threads(P)).map((t) => t.state.id)).toEqual([A]);
		expect(s.map.get(`threads:${P}`)).toEqual([A]);
	});

	it("завершені не показуються й не займають місця, а відкрита знову повертається", async () => {
		const s = setup();
		const many = Array.from({ length: 12 }, (_, i) => `session_01Resolved${i + 10}`);
		s.events[P] = listed(20, ...many.map((id, i): [string, string, number] => [id, `cmsg_r${i}`, 10]), [A, "cmsg_a"], [B, "cmsg_b"]).reverse();
		for (const id of [...many, A, B]) s.states[id] = { status_bucket: "completed", last_event_at: "1" };
		// Гілка B завершила себе сама, а list_threads був раніше
		s.events[B] = resolve(40, "cmsg_b");
		const shown = async () => (await s.account.threads(P)).map((t) => t.state.id);
		expect(await shown()).toEqual([A]);
		// Подія зникла з останніх 100, а позначка лишилась
		s.events[P] = [];
		expect(await shown()).toEqual([A]);
		// Людина пише в завершену гілку, та працює: координатор про це ще не знає
		s.states[many[0]] = { status_bucket: "working", last_event_at: "2" };
		s.events[many[0]] = [says(50, "cmsg_r0", "human")];
		s.pass(30_000);
		await shown();
		await vi.waitFor(async () => expect((await shown()).sort()).toEqual([many[0], A].sort()));
	});

	it("події гілки читаються, лише коли в ній щось сталося; гілка, що працює, для списку їх не потребує", async () => {
		const s = setup();
		s.events[P] = known(A, B);
		s.states[A] = { status_bucket: "review_ready", last_event_at: "1" };
		s.states[B] = { status_bucket: "working", last_event_at: "1" };
		s.events[A] = card(10, "cmsg_c1");
		const reads = () => s.calls.splice(0).filter((c) => c === `events ${A}` || c === `events ${B}`);
		expect((await s.account.threads(P))[0].log.card?.id).toBe("cmsg_c1");
		expect(reads()).toEqual([`events ${A}`]);
		expect((await s.account.threads(P))[0].log.card?.id).toBe("cmsg_c1");
		expect(reads()).toEqual([]);
		s.states[A].last_event_at = "2";
		await s.account.threads(P);
		expect(reads()).toEqual([`events ${A}`]);
	});

	it("cached: свіжий знімок без запитів, старіший віддається одразу й оновлюється у фоні", async () => {
		const s = setup();
		s.events[P] = known(A);
		s.states[A] = { status_bucket: "working" };
		expect((await s.account.threads(P, true))[0].state.bucket).toBe("working");
		s.calls.length = 0;
		await s.account.threads(P, true);
		expect(s.calls).toEqual([]);
		s.states[A] = { status_bucket: "completed" };
		s.pass(20_000);
		expect((await s.account.threads(P, true))[0].state.bucket).toBe("working");
		await vi.waitFor(async () => expect((await s.account.threads(P, true))[0].state.bucket).toBe("completed"));
	});

	it("відповідь на картку йде в гілку один раз; чужа сесія — не гілка", async () => {
		const s = setup();
		s.events[P] = known(A);
		s.states[A] = { status_bucket: "blocked" };
		s.events[A] = card(10, "cmsg_c1");
		await s.account.threads(P);
		expect(await s.account.thread(B)).toBeUndefined();
		expect(await s.account.answerCard(A, "card:cmsg_old:0", 0)).toBe("stale");
		expect(await s.account.answerCard(A, "card:cmsg_c1:0", 5)).toBe("unsupported");
		expect(s.sent).toEqual([]);
		expect(await s.account.answerCard(A, "card:cmsg_c1:0", 0)).toBe("ok");
		expect(s.sent[0].id).toBe(A);
		expect(s.sent[0].content).toMatch(/^Так\n\n.*«Зливати\?», картка=cmsg_c1\. Це точний вибір/s);
		s.events[A] = [user(12, s.sent[0].content), ...s.events[A]];
		expect(await s.account.answerCard(A, "card:cmsg_c1:0", 0)).toBe("stale");
	});
});

describe("гілки: диктофон", () => {
	const thread = (id: string, title: string, more: Partial<CloudThread> = {}): CloudThread => ({ id, title, status: "idle", done: false, ...more });
	function setup(threads: CloudThread[], chat: "working" | "idle" = "idle") {
		const told: unknown[][] = [];
		const cloud = {
			projects: async () => [{ id: P, name: "Recorder" }],
			info: async (id: string) => ({ id, title: "x", status: chat }),
			projectPost: async () => ({ rev: 7, text: "Чат" }),
			threads: async () => threads,
			thread: async (id: string) => threads.find((t) => t.id === id),
			image: async () => undefined,
			tellThread: async (id: string, text: string) => void told.push([id, text]),
			answerQuestion: async (...args: unknown[]) => (told.push(args), "ok"),
			answer: async (...args: unknown[]) => (told.push(args), "ok"),
		} as unknown as CloudSessions;
		const llm = { transcribe: async () => "давай" } as unknown as Llm;
		const call = async (path: string, init: RequestInit = {}) => {
			const res = await handleDevice(new Request(`https://a.example/device/${path}`, { ...init, headers: { "x-secret": "dev" } }), { DEVICE_SECRET: "dev" } as unknown as Env, { agent: new CloudDevice({ cloud, fetchImage: async () => undefined }), llm });
			return [res.status, await res.text()] as const;
		};
		return { call, told };
	}
	const audio = () => {
		const body = new FormData();
		body.set("audio", new File(["x"], "a.ogg", { type: "audio/ogg" }));
		return { method: "POST", body };
	};
	const [p, a, b, c] = [P, A, B, C].map(toDeviceId);

	it("у переліку проєкт busy через будь-яку гілку, а всередині кожен рядок має лише свій стан", async () => {
		const { call } = setup([thread(A, "Готова", { done: true, at: "9" }), thread(B, "Працює", { status: "working", at: "1" }), thread(C, "Питає", { asks: true })]);
		expect((await call("projects"))[1]).toBe(`1\n${p}\tworking\tRecorder`);
		expect((await call(`projects/${p}`))[1]).toBe(`4\n${p}\tidle\tProject chat\n${c}\tidle\tПитає\task\n${b}\tworking\tПрацює\n${a}\tidle\tГотова`);
		expect((await call(`sessions/${p}`))[1]).toBe("7\tidle\nЧат");
	});

	it("details для панелі: час, PR і рядок, у якому запитання важливіше за підсумок, а підсумок за повідомлення", async () => {
		const at = "2026-12-28T10:00:00Z";
		const ask = { requestId: "card:cmsg_c1:0", text: "Зливати? 1) Так; 2) Ні", allowable: false, question: { step: 0, options: ["Так", "Ні"] } };
		const post = { rev: 4, text: "Перший рядок\n\nдругий" };
		const { call } = setup([thread(A, "Питає «це»", { asks: true, ask, at, line: "підсумок", prs: [19, 7] }), thread(B, "Б", { post, line: "підсумок" }), thread(C, "В", { post })]);
		const s = Date.parse(at) / 1000;
		expect((await call(`projects/${p}?details`))[1]).toBe(`4\n${p}\tidle\tProject chat\t\t\t\t\n${a}\tidle\tПитає «це»\task\t${s}\t19,7\tЗливати?\n${b}\tidle\tБ\t\t\t\tпідсумок\n${c}\tidle\tВ\t\t\t\tПерший рядок другий`);
		expect((await call(`projects/${p}`))[1]).not.toContain("підсумок");
	});

	it("PR із повідомлень агента: без повторів, найновіший перший, чужі слова не рахуються", () => {
		const url = (n: number) => `https://github.com/o/r/pull/${n}`;
		const m = (text: string, me?: true) => ({ n: 1, at: 1, text, ...(me && { me }) }) as Parameters<typeof pullsIn>[0][number];
		expect(pullsIn([m(`[PR](${url(7)}) і ${url(9)}`), m(url(5), true), m(`${url(7)}/files ${url(12)}`)])).toEqual([12, 7, 9]);
	});

	it("ask у переліку, коли гілка питає й ніхто не працює; сам чат, що працює, — busy", async () => {
		const asking = [thread(C, "Питає", { asks: true })];
		expect((await setup(asking).call("projects"))[1]).toBe(`1\n${p}\tidle\tRecorder\task`);
		expect((await setup(asking, "working").call("projects"))[1]).toBe(`1\n${p}\tworking\tRecorder`);
	});

	it("не проєкт — 404", async () => {
		expect((await setup([]).call(`projects/${a}`))[0]).toBe(404);
	});

	it("гілка: останнє повідомлення, запис лише на свіжий текст, видалити не можна", async () => {
		const { call, told } = setup([thread(A, "Г", { post: { rev: 4, text: "Готово" } })]);
		expect((await call(`sessions/${a}`))[1]).toBe("4\tidle\nГотово");
		expect((await call(`sessions/${a}/reply?based_on=3`, audio()))[0]).toBe(409);
		expect((await call(`sessions/${a}/reply?based_on=4`, audio()))[0]).toBe(200);
		expect(told).toEqual([[A, "давай"]]);
		expect((await call(`sessions/${a}`, { method: "DELETE" }))[0]).toBe(403);
		expect(threadMessage("давай").startsWith("давай\n\n")).toBe(true);
		expect(threadMessage("давай")).toContain("голосове");
		expect(threadMessage("давай", true)).not.toContain("голосове");
	});

	it("картка рішення: варіант, голос і Deny відповідають саме на неї", async () => {
		const ask = { requestId: "card:cmsg_c1:0", text: "Зливати? 1) Так; 2) Ні", allowable: false, question: { step: 0, options: ["Так", "Ні"] } };
		const { call, told } = setup([thread(A, "Г", { post: { rev: 4, text: "x" }, asks: true, ask })]);
		const rev = askRev(ask.requestId);
		expect((await call(`sessions/${a}`))[1]).toBe(`${rev}\tidle\t\tdeny\t2\nЗливати? 1) Так; 2) Ні\nТак\nНі`);
		expect((await call(`sessions/${a}/choose?based_on=4&option=0`, { method: "POST" }))[0]).toBe(409);
		expect((await call(`sessions/${a}/choose?based_on=${rev}&option=1`, { method: "POST" }))[0]).toBe(200);
		expect((await call(`sessions/${a}/reply?based_on=${rev}`, audio()))[0]).toBe(200);
		expect((await call(`sessions/${a}/allow?based_on=${rev}`, { method: "POST" }))[0]).toBe(422);
		expect((await call(`sessions/${a}/deny?based_on=${rev}`, { method: "POST" }))[0]).toBe(200);
		expect(told).toEqual([[A, ask.requestId, 0, 1], [A, ask.requestId, 0, "давай"], [A, ask.requestId, false]]);
	});
});
