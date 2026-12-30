import type { Llm } from "@voice-notes/core";
import { afterEach, describe, expect, it, vi } from "vitest";
import { planCalendar, planTasks } from "../src/application/talk";
import type { Calendar, CalendarDetails, CalendarStep } from "../src/domain/agent";
import { applyCalendar } from "../src/infrastructure/calendar";
import { handleDevice } from "../src/interface/device";
import { fakeAgent } from "./fake-agent";

vi.mock("../../../packages/core/src/infrastructure/security", () => ({ safeEqual: async (a: string, b: string) => a === b }));
afterEach(() => vi.unstubAllGlobals());

const NOW = new Date("2026-12-28T10:05:00Z"); // понеділок, 12:05 у Києві
const details = (id: string, title: string, start: string, end: string, more: Partial<CalendarDetails> = {}): CalendarDetails => ({ id, title, start, end, etag: `"${id}"`, calendar: "Особистий", edit: "yes", ...more });
const DENTIST = details("a/e01", "Стоматолог", "2026-12-28T14:30", "2026-12-28T15:30", { color: "#d50000" });
const CALL = details("a/e02", "Дзвінок з Олегом", "2026-12-28T16:00", "2026-12-28T16:30", { guests: [{ name: "Олег", reply: "yes" }] });
const POOL = details("a/e03_1", "Басейн", "2026-12-28T18:00", "2026-12-28T19:00", { repeat: "щотижня: пн" });
const TRIP = details("a/e04", "Лижі", "2027-01-02", "2027-01-04");
const ALIEN = details("b/e05", "Збори", "2026-12-29T10:00", "2026-12-29T11:00", { edit: "no" });

const calendar = (list = [DENTIST, CALL, POOL, TRIP, ALIEN]): Calendar => ({
	events: async () => list.map(({ id, title, start, end }) => ({ id, title, start, end })),
	event: async (id) => list.find((e) => e.id === id) ?? "gone",
	change: async () => "ok",
	apply: async (steps) => steps.map(() => ({ result: "ok" })),
});
const said = (c: object) => ({ do: "change", event: "", title: "", start: "", end: "", place: "", repeat: "none", series: false, ...c });
function model(answer: object) {
	const asked: string[] = [];
	const llm = { askJson: async (req: { user: string }, parse: (t: string) => unknown) => (asked.push(req.user), parse(JSON.stringify({ changes: [], question: "", options: [], ...answer }))), transcribe: async () => " Перенеси стоматолога " } as unknown as Llm;
	return { llm, asked };
}
const plan = async (changes: object[], port = calendar()) => {
	const p = await planCalendar(model({ changes: changes.map(said) }).llm, port, [{ me: true, text: "…" }], NOW);
	if (typeof p !== "object") throw new Error(`plan: ${p}`);
	return p.items;
};

describe("план із надиктованого", () => {
	it("модель бачить київський час, дні й події; план має все для екрана й для запису", async () => {
		const { llm, asked } = model({ changes: [said({ event: "e1", start: "2026-12-30T10:00" }), said({ do: "add", title: "Спортзал", start: "2026-12-28T17:00", end: "2026-12-28T18:30", place: "Подол" }), said({ do: "delete", event: "e2" })] });
		const p = await planCalendar(llm, calendar(), [{ me: true, text: "Стоматолога на середу" }], NOW);
		expect(asked[0]).toContain("Now: 2026-12-28T12:05");
		expect(asked[0]).toContain("2026-12-30 середа");
		expect(asked[0]).toContain("e1 | 2026-12-28T14:30 – 2026-12-28T15:30 | Стоматолог");
		expect(asked[0]).toContain("e4 | 2027-01-02 – 2027-01-03 | Лижі"); // останній день, а не наступний
		expect(asked[0]).toContain("Owner: Стоматолога на середу");
		const moved = { start: "2026-12-30T10:00", end: "2026-12-30T11:00" };
		const gym = { title: "Спортзал", start: "2026-12-28T17:00", end: "2026-12-28T18:30", place: "Подол" };
		expect(p).toEqual({
			items: [
				{ kind: "change", title: "Стоматолог", ...moved, color: "#d50000", was: { title: "Стоматолог", start: DENTIST.start, end: DENTIST.end }, step: { do: "change", id: "a/e01", etag: '"a/e01"', ...moved } },
				{ kind: "add", ...gym, step: { do: "add", id: expect.stringMatching(/^[0-9a-f]{32}$/), ...gym } },
				{ kind: "delete", title: CALL.title, start: CALL.start, end: CALL.end, guests: ["Олег"], step: { do: "delete", id: "a/e02", etag: '"a/e02"', notify: true } },
			],
		});
	});

	it("кінець: година без сказаного, стільки ж днів у події на весь день, хибний відкидається", async () => {
		const [a, b, c, d] = await plan([
			{ do: "add", title: "Кава", start: "2026-12-29T23:30" },
			{ do: "add", title: "Відпустка", start: "2026-12-30", end: "2026-12-31" },
			{ event: "e4", start: "2027-01-09" },
			{ event: "e1", end: "2026-12-28T16:00" },
		]);
		expect([a.start, a.end]).toEqual(["2026-12-29T23:30", "2026-12-30T00:30"]);
		expect([b.start, b.end]).toEqual(["2026-12-30", "2027-01-01"]);
		expect([c.start, c.end]).toEqual(["2027-01-09", "2027-01-11"]);
		expect([d.start, d.end]).toEqual([DENTIST.start, "2026-12-28T16:00"]);
		expect((await plan([{ do: "add", title: "X", start: "2026-12-29T10:00", end: "2026-12-29T09:00" }]))[0].end).toBe("2026-12-29T11:00");
	});

	it("вигадані події, хибні дати, порожні й повторні зміни відпадають", async () => {
		expect(await plan([{ event: "e9", start: "2026-12-29T10:00" }, { event: "", do: "delete" }, { do: "add", title: "X", start: "2026-02-30T10:00" }, { do: "add", title: " ", start: "2026-12-29" }, { event: "e1", title: "Стоматолог", start: DENTIST.start, end: DENTIST.end }])).toEqual([]);
		expect(await plan([{ event: "e1", title: "Лікар" }, { event: "e1", do: "delete" }])).toHaveLength(1);
	});

	it("рахує хибні зміни, а ті, що нічого не міняють, — ні", async () => {
		const missed = async (changes: object[]) => (await planCalendar(model({ changes: changes.map(said) }).llm, calendar(), [{ me: true, text: "…" }], NOW)) as { items: unknown[]; missed?: number };
		const good = { do: "add", title: "Кава", start: "2026-12-29T10:00" };
		expect((await missed([good, { event: "e1", title: "Стоматолог" }])).missed).toBeUndefined();
		expect(await missed([good, { event: "e9", do: "delete" }, { event: "e2", start: "2026-02-30T10:00" }])).toMatchObject({ items: [{ title: "Кава" }], missed: 2 });
		expect(await missed(Array.from({ length: 23 }, () => good))).toMatchObject({ missed: 3 });
		expect(await missed([{ event: "e9", do: "delete" }])).toEqual({ items: [], question: expect.stringContaining("Не зрозуміло") });
	});

	it("серія, чужа подія, повторення", async () => {
		const [hours, alien] = await plan([{ event: "e3", series: true, start: "2026-12-28T19:00" }, { do: "delete", event: "e5" }]);
		expect(hours.step).toMatchObject({ do: "change", series: true, start: "2026-12-28T19:00", end: "2026-12-28T20:00" });
		expect(alien).toMatchObject({ kind: "delete", problem: "Цю подію звідси змінити не можна" });
		expect(alien.step).toBeUndefined();
		expect((await plan([{ event: "e3", series: true, start: "2026-12-29T18:00" }]))[0]).toMatchObject({ problem: "Перенести всю серію на інший день звідси не можна" });
		expect((await plan([{ event: "e1", series: true, title: "Лікар" }]))[0].series).toBeUndefined();
		expect((await plan([{ do: "add", title: "Біг", start: "2026-12-29T07:00", repeat: "weekdays" }]))[0]).toMatchObject({ repeat: "у будні", step: { repeat: "weekdays" } });
	});

	it("питання, нічого не зрозуміло, немає входу, модель не впоралась", async () => {
		const ask = (answer: object, port = calendar()) => planCalendar(model(answer).llm, port, [{ me: true, text: "…" }], NOW);
		expect(await ask({ question: "Який дзвінок?", options: ["З Олегом", "", "З банком"] })).toEqual({ items: [], question: "Який дзвінок?", options: ["З Олегом", "З банком"] });
		expect(await ask({})).toMatchObject({ items: [], question: expect.stringContaining("Не зрозуміло") });
		expect(await ask({}, { ...calendar(), events: async () => undefined })).toBe("login");
		expect(await ask({ changes: [said({ event: "e1", do: "delete" })] }, calendar([{ ...DENTIST, edit: "login" }]))).toBe("login");
		expect(await planCalendar({ askJson: async () => null } as unknown as Llm, calendar(), [{ text: "…" }], NOW)).toBeUndefined();
	});
});

describe("запис у Google Calendar", () => {
	// Події в пам'яті; зміна дає новий etag
	function fakeGoogle(events: Record<string, Record<string, unknown>>) {
		const sent: string[] = [];
		vi.stubGlobal("fetch", async (input: string, init: RequestInit = {}) => {
			const url = new URL(input);
			const id = decodeURIComponent(url.pathname.split("/").at(-1) ?? "");
			const method = init.method ?? "GET";
			const body = init.body ? (JSON.parse(init.body as string) as Record<string, unknown>) : undefined;
			if (method !== "GET") sent.push([method, id, url.searchParams.get("sendUpdates"), new Headers(init.headers).get("if-match") ?? "-"].join(" "));
			if (method === "POST") {
				const key = body!.id as string;
				if (events[key]) return new Response("{}", { status: 409 });
				return Response.json((events[key] = { etag: "1", ...body }));
			}
			const event = events[id];
			if (!event) return new Response("", { status: 404 });
			if (method === "DELETE") {
				event.status = "cancelled";
				return new Response(null, { status: 204 });
			}
			if (method === "PATCH") Object.assign(event, body, { etag: `${Number(event.etag) + 1}` });
			return Response.json(event);
		});
		return sent;
	}
	const hour = { start: { dateTime: "2026-12-28T14:30:00+02:00" }, end: { dateTime: "2026-12-28T15:30:00+02:00" } };
	const undo = async (steps: CalendarStep[]) => {
		const done = await applyCalendar("tok", steps);
		return { results: done.map((d) => d.result), back: done.flatMap((d) => d.undo ?? []).reverse() };
	};

	it("додати, змінити, видалити й повернути все назад", async () => {
		const events: Record<string, Record<string, unknown>> = { e01: { etag: "1", summary: "Стоматолог", ...hour }, e02: { etag: "5", summary: "Дзвінок", ...hour } };
		const sent = fakeGoogle(events);
		const add: CalendarStep = { do: "add", id: "abcdef0123456789", title: "Біг", start: "2026-12-29T07:00", end: "2026-12-29T08:00", repeat: "weekdays" };
		const { results, back } = await undo([add, { do: "change", id: "a/e01", etag: "1", title: "Лікар", start: "2026-12-30T10:00", end: "2026-12-30T11:00" }, { do: "delete", id: "a/e02", etag: "5", notify: true }]);
		expect(results).toEqual(["ok", "ok", "ok"]);
		expect(events.abcdef0123456789).toMatchObject({ summary: "Біг", start: { dateTime: "2026-12-29T07:00:00", timeZone: "Europe/Kyiv" }, recurrence: ["RRULE:FREQ=WEEKLY;BYDAY=MO,TU,WE,TH,FR"] });
		expect(events.e01.summary).toBe("Лікар");
		expect(back).toEqual([
			{ do: "restore", id: "a/e02", notify: true },
			{ do: "change", id: "a/e01", etag: "2", title: "Стоматолог", start: "2026-12-28T14:30", end: "2026-12-28T15:30" },
			{ do: "delete", id: "primary/abcdef0123456789" },
		]);
		expect((await undo(back)).results).toEqual(["ok", "ok", "ok"]);
		expect([events.e01.summary, events.e02.status, events.abcdef0123456789.status]).toEqual(["Стоматолог", "confirmed", "cancelled"]);
		expect(sent).toEqual(["POST events none -", "PATCH e01 none 1", "DELETE e02 all 5", "PATCH e02 all -", "PATCH e01 none 2", "DELETE abcdef0123456789 none 1"]);
	});

	it("повторений запит не додає двічі; збій однієї не спиняє решти", async () => {
		const events: Record<string, Record<string, unknown>> = { e01: { etag: "2", ...hour } };
		fakeGoogle(events);
		const add: CalendarStep = { do: "add", id: "abcdef0123456789", title: "Біг", start: "2026-12-29", end: "2026-12-30" };
		expect((await undo([add])).results).toEqual(["ok"]);
		expect((await undo([add, { do: "change", id: "a/e01", etag: "1", title: "x" }, { do: "delete", id: "a/e09" }, { do: "delete", id: "a/e01", series: true }, { do: "delete", id: "a/e01" }])).results).toEqual(["ok", "stale", "gone", "refused", "ok"]);
		expect(events.abcdef0123456789).toMatchObject({ start: { date: "2026-12-29" }, end: { date: "2026-12-30" } });
	});

	it("уся серія: видаляє й повертає першу подію", async () => {
		const events = { e1_1: { etag: "1", recurringEventId: "e1x", ...hour }, e1x: { etag: "7", summary: "Басейн", ...hour } };
		const sent = fakeGoogle(events);
		const gone = await undo([{ do: "delete", id: "a/e1_1", etag: "1", series: true }]);
		expect(gone.back).toEqual([{ do: "restore", id: "a/e1x" }]);
		const moved = await undo([{ do: "change", id: "a/e1_1", etag: "1", series: true, start: "2026-12-28T19:00", end: "2026-12-28T20:00" }]);
		expect(moved.back).toEqual([{ do: "change", id: "a/e1x", etag: "8", start: "2026-12-28T14:30", end: "2026-12-28T15:30" }]);
		expect(sent).toEqual(["DELETE e1x none -", "PATCH e1x none 7"]);
	});

	it("збій Google — failed", async () => {
		vi.stubGlobal("fetch", async () => new Response("", { status: 500 }));
		vi.spyOn(console, "error").mockImplementationOnce(() => {});
		expect(await applyCalendar("tok", [{ do: "restore", id: "a/e01" }])).toEqual([{ result: "failed" }]);
	});
});

describe("/device/calendar/voice, plan, apply", () => {
	const call = (path: string, body: BodyInit | object, port: Partial<Calendar> = {}, llm = model({}).llm, secret = "s") =>
		handleDevice(new Request(`https://agent.example/device/calendar/${path}`, { method: "POST", headers: { "x-secret": secret }, body: body instanceof FormData ? body : JSON.stringify(body) }), { DEVICE_SECRET: "s" }, { agent: fakeAgent().agent, llm, calendar: { ...calendar(), ...port } });
	const audio = () => {
		const form = new FormData();
		form.set("audio", new File(["RIFF"], "a.wav", { type: "audio/wav" }));
		return form;
	};

	it("голос: лише текст, назви подій підказують розпізнаванню", async () => {
		const transcribe = vi.fn(async (_a: ArrayBuffer, _t: string, _hint?: string) => " Перенеси стоматолога ");
		const llm = { transcribe } as unknown as Llm;
		expect(await (await call("voice", audio(), {}, llm)).json()).toEqual({ text: "Перенеси стоматолога" });
		expect(transcribe.mock.calls[0][2]).toContain("Дзвінок з Олегом");
		// без календаря розпізнавання однаково працює
		expect((await call("voice", audio(), { events: async () => Promise.reject(new Error("x")) }, llm)).status).toBe(200);
		expect((await call("voice", audio(), {}, { transcribe: async () => " " } as unknown as Llm)).status).toBe(422);
		expect((await call("voice", audio(), {}, llm, "x")).status).toBe(403);
	});

	it("план", async () => {
		const talk = [{ me: true, text: "Лікар" }];
		expect(await (await call("plan", { talk })).json()).toMatchObject({ items: [], question: expect.any(String) });
		expect((await call("plan", { talk }, { events: async () => undefined })).status).toBe(428);
		expect((await call("plan", { talk }, {}, { askJson: async () => null } as unknown as Llm)).status).toBe(502);
		for (const bad of [{}, { talk: [] }, { talk: [{ text: "" }] }, { talk: [null] }, { talk: Array(21).fill(talk[0]) }]) expect((await call("plan", bad)).status).toBe(400);
	});

	it("запис: лише правильні кроки, зайвих полів далі не передає", async () => {
		const apply = vi.fn(async (steps: CalendarStep[]) => steps.map(() => ({ result: "ok" as const })));
		const add = { do: "add", id: "abcdef0123456789", title: "Біг", start: "2026-12-29T07:00", end: "2026-12-29T08:00" };
		const res = await call("apply", { steps: [{ ...add, x: 1 }, { do: "change", id: "a/e01", etag: "1", title: "" }, { do: "restore", id: "a/e02" }] }, { apply });
		expect(await res.json()).toEqual({ done: [{ result: "ok" }, { result: "ok" }, { result: "ok" }] });
		expect(apply.mock.calls[0][0]).toEqual([add, { do: "change", id: "a/e01", etag: "1", title: "" }, { do: "restore", id: "a/e02" }]);
		const bad = [{}, { ...add, id: "Ж" }, { ...add, end: add.start.slice(0, 10) }, { ...add, end: "2026-12-29T06:00" }, { ...add, repeat: "hourly" }, { do: "change", id: "a/e01", title: "x" }, { do: "drop", id: "a/e01" }, { do: "delete" }];
		for (const step of bad) expect((await call("apply", { steps: [step] }, { apply })).status, JSON.stringify(step)).toBe(400);
		expect((await call("apply", { steps: [] }, { apply })).status).toBe(400);
		expect(apply).toHaveBeenCalledOnce();
	});
});

describe("план задач", () => {
	const TASKS = [
		{ id: "71", text: "Оплатити інтернет", project: "home", day: "2026-12-27", priority: 4 },
		{ id: "72", text: "Стоматолог", project: "home", day: "2026-12-29", time: "10:30" },
		{ id: "73", text: "Замовити фільтр" },
	];
	const PROJECTS = [{ id: "home", name: "Дім" }, { id: "work", name: "Робота" }];
	const base = { do: "change", task: "", text: "", about: "", due: "", repeat: "", priority: "same", project: "" };
	const items = async (...changes: object[]) => (await planTasks(model({ changes: changes.map((c) => ({ ...base, ...c })) }).llm, TASKS, PROJECTS, [{ me: true, text: "…" }], NOW))?.items;

	it("модель бачить задачі, проєкти й протерміноване", async () => {
		const { llm, asked } = model({});
		expect(await planTasks(llm, TASKS, PROJECTS, [{ me: true, text: "Що там?" }], NOW)).toMatchObject({ items: [], question: expect.any(String) });
		expect(asked[0]).toContain("t1 | Оплатити інтернет | 2026-12-27 (overdue) | Дім | urgent");
		expect(asked[0]).toContain("t2 | Стоматолог | 2026-12-29T10:30 | Дім");
		expect(asked[0]).toContain("p2 | Робота");
	});

	it("додати, перенести, виконати, видалити", async () => {
		expect(
			await items({ do: "add", text: "Купити хліб", due: "2026-12-28T18:00", priority: "high", project: "p1" }, { task: "t2", due: "2026-12-30" }, { do: "done", task: "t1" }, { do: "delete", task: "t3" }),
		).toEqual([
			{ do: "add", text: "Купити хліб", day: "2026-12-28", time: "18:00", priority: 3, project: "home" },
			{ do: "change", task: "72", day: "2026-12-30", time: "10:30" }, // година лишається
			{ do: "done", task: "71" },
			{ do: "delete", task: "73" },
		]);
	});

	it("повторення, без дати, а зайве й вигадане відпадає", async () => {
		expect(await items({ do: "add", text: "Полити квіти", repeat: "every monday", due: "2027-01-04" }, { do: "add", text: "Зарядка", repeat: "every day" }, { do: "add", text: "Колись", due: "none", repeat: "drop table" }, { task: "t2", repeat: "every week" })).toEqual([
			{ do: "add", text: "Полити квіти", day: "2027-01-04", repeat: "every monday" },
			{ do: "add", text: "Зарядка", day: "2026-12-28", repeat: "every day" },
			{ do: "add", text: "Колись" },
			{ do: "change", task: "72", day: "2026-12-29", time: "10:30", repeat: "every week" },
		]);
		expect(await items({ task: "t1", due: "none" })).toEqual([{ do: "change", task: "71", day: "" }]);
		expect(await items({ task: "t2", due: "2026-12-29T10:30", project: "p1", priority: "normal" }, { task: "t9", text: "x" }, { do: "done", task: "72" }, { do: "add" })).toEqual([]);
	});

	it("рахує хибні зміни, а ті, що нічого не міняють, — ні", async () => {
		const missed = async (...changes: object[]) => ((await planTasks(model({ changes }).llm, TASKS, PROJECTS, [{ me: true, text: "…" }], NOW)) as { missed?: number }).missed;
		const good = { do: "add", text: "Хліб" };
		expect(await missed(good, { do: "change", task: "t2", due: "2026-12-29T10:30" })).toBeUndefined();
		expect(await missed(good, { do: "done", task: "t9" }, { do: "add" }, { do: "change", task: "t1", due: "2026-02-30" }, { do: "change", task: "t2", project: "p9" })).toBe(4);
	});

	it("/device/tasks/voice і plan", async () => {
		const call = (path: string, body: BodyInit, llm: Llm) => handleDevice(new Request(`https://agent.example/device/tasks/${path}`, { method: "POST", headers: { "x-secret": "s" }, body }), { DEVICE_SECRET: "s" }, { agent: fakeAgent().agent, llm });
		const form = new FormData();
		form.set("audio", new File(["RIFF"], "a.wav", { type: "audio/wav" }));
		form.set("hint", "Стоматолог");
		const transcribe = vi.fn(async (_a: ArrayBuffer, _t: string, _hint?: string) => "Хліб");
		expect(await (await call("voice", form, { transcribe } as unknown as Llm)).json()).toEqual({ text: "Хліб" });
		expect(transcribe.mock.calls[0][2]).toContain("Стоматолог");
		const { llm } = model({ changes: [{ ...base, do: "done", task: "t1" }] });
		const body = { talk: [{ me: true, text: "Інтернет оплатив" }], tasks: TASKS, projects: PROJECTS };
		expect(await (await call("plan", JSON.stringify(body), llm)).json()).toEqual({ items: [{ do: "done", task: "71" }] });
		for (const bad of [{ ...body, tasks: undefined }, { ...body, tasks: [{ id: 1 }] }, { ...body, projects: [{}] }, { ...body, talk: [] }]) expect((await call("plan", JSON.stringify(bad), llm)).status).toBe(400);
		expect((await call("plan", JSON.stringify(body), { askJson: async () => null } as unknown as Llm)).status).toBe(502);
	});
});
