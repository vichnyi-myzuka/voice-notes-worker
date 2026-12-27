import { afterEach, describe, expect, it, vi } from "vitest";
import type { Calendar } from "../src/domain/agent";
import type { Env } from "../src/env";
import { calendarEvents } from "../src/infrastructure/calendar";
import { handleCloud } from "../src/interface/cloud";
import { handleDevice } from "../src/interface/device";
import { fakeAgent } from "./fake-agent";

vi.mock("../../../packages/core/src/infrastructure/security", () => ({ safeEqual: async (a: string, b: string) => a === b }));
afterEach(() => vi.unstubAllGlobals());

// Google Calendar у пам'яті: шлях без /calendar/v3 → відповідь
function fakeGoogle(replies: Record<string, (q: URLSearchParams) => unknown>) {
	const calls: URL[] = [];
	vi.stubGlobal("fetch", async (input: string, init: RequestInit) => {
		const url = new URL(input);
		calls.push(url);
		expect((init.headers as Record<string, string>).authorization).toBe("Bearer tok");
		const reply = replies[decodeURIComponent(url.pathname.replace("/calendar/v3", ""))]?.(url.searchParams);
		return reply instanceof Response ? reply : reply ? Response.json(reply) : new Response("no", { status: 404 });
	});
	return calls;
}
const at = (from: string, to: string) => ({ start: { dateTime: from }, end: { dateTime: to } });
const LIST = "/users/me/calendarList";

describe("події Google Calendar", () => {
	it("збирає показані календарі, київський час, порядок; скасовані й відхилені відкидає", async () => {
		const calls = fakeGoogle({
			[LIST]: () => ({ items: [{ id: "me@x.y", selected: true, backgroundColor: "#3d8bff" }, { id: "off" }, { id: "hid", selected: true, hidden: true }, { id: "gone", selected: true }] }),
			"/calendars/me@x.y/events": (q) =>
				q.get("pageToken")
					? { items: [{ summary: " Кіно \n зал 2 ", location: "Центр", ...at("2026-12-27T17:00:00Z", "2026-12-27T19:00:00Z") }] }
					: {
							nextPageToken: "p2",
							items: [
								{ summary: "Ніч", ...at("2026-12-26T21:00:00Z", "2026-12-27T00:30:00+02:00") },
								{ summary: "Вчора", ...at("2026-12-26T20:00:00Z", "2026-12-26T22:00:00Z") },
								{ start: { date: "2026-12-27" }, end: { date: "2026-12-28" } },
								{ summary: "Скасовано", status: "cancelled", ...at("2026-12-27T10:00:00Z", "2026-12-27T11:00:00Z") },
								{ summary: "Ні", attendees: [{ self: true, responseStatus: "declined" }], ...at("2026-12-27T10:00:00Z", "2026-12-27T11:00:00Z") },
								{ summary: "Офіс", eventType: "workingLocation", start: { date: "2026-12-27" }, end: { date: "2026-12-28" } },
								{ summary: "Завтра", ...at("2026-12-27T22:00:00Z", "2026-12-27T23:00:00Z") },
							],
						},
		});
		vi.spyOn(console, "error").mockImplementationOnce(() => {});
		const events = await calendarEvents("tok", "2026-12-27", 1);
		expect(events).toEqual([
			{ title: "Ніч", start: "2026-12-26T23:00", end: "2026-12-27T00:30", color: "#3d8bff" },
			{ title: "Без назви", start: "2026-12-27", end: "2026-12-28", color: "#3d8bff" },
			{ title: "Кіно зал 2", start: "2026-12-27T19:00", end: "2026-12-27T21:00", place: "Центр", color: "#3d8bff" },
		]);
		const [, first] = calls;
		expect(first.searchParams.get("singleEvents")).toBe("true");
		expect([first.searchParams.get("timeMin"), first.searchParams.get("timeMax")]).toEqual(["2026-12-26T21:00:00.000Z", "2026-12-28T00:00:00Z"]);
		expect(calls.some((u) => u.pathname.includes("off") || u.pathname.includes("hid"))).toBe(false);
	});

	it("колір: мітка події, її власний колір, а без них колір календаря, у сучасних відтінках Google", async () => {
		const hour = at("2026-12-27T10:00:00Z", "2026-12-27T11:00:00Z");
		const items = [{ colorId: "11", ...hour }, { eventLabelId: "l1", colorId: "11", ...hour }, { eventLabelId: "нема", ...hour }, hour];
		const calls = fakeGoogle({
			[LIST]: () => ({ items: [{ id: "a", selected: true, backgroundColor: "#9FE1E7" }, { id: "b", selected: true, backgroundColor: "#123456" }] }),
			"/calendars/a/events": () => ({ items }),
			"/calendars/a": () => ({ labelProperties: { eventLabels: [{ id: "l1", backgroundColor: "#abcdef", name: "Робота" }] } }),
			"/calendars/b/events": () => ({ items: [hour] }),
		});
		expect((await calendarEvents("tok", "2026-12-27", 1)).map((e) => e.color)).toEqual(["#d50000", "#abcdef", "#039be5", "#039be5", "#123456"]);
		expect(calls.some((u) => u.pathname.endsWith("/calendars/b"))).toBe(false); // міток немає — зайвого запиту немає
	});

	it("мітки не прочитались — події лишаються", async () => {
		fakeGoogle({ [LIST]: () => ({ items: [{ id: "a", selected: true, backgroundColor: "#9fe1e7" }] }), "/calendars/a/events": () => ({ items: [{ eventLabelId: "l1", ...at("2026-12-27T10:00:00Z", "2026-12-27T11:00:00Z") }] }) });
		vi.spyOn(console, "error").mockImplementationOnce(() => {});
		expect((await calendarEvents("tok", "2026-12-27", 1))[0].color).toBe("#039be5");
	});

	it("літній час: Київ на три години попереду", async () => {
		fakeGoogle({ [LIST]: () => ({ items: [{ id: "a", selected: true }] }), "/calendars/a/events": () => ({ items: [{ summary: "Біг", ...at("2026-07-01T04:00:00Z", "2026-07-01T05:00:00Z") }] }) });
		expect((await calendarEvents("tok", "2026-07-01", 1))[0].start).toBe("2026-07-01T07:00");
	});

	it("збій календаря — помилка, а не порожній день", async () => {
		fakeGoogle({ [LIST]: () => ({ items: [{ id: "a", selected: true }] }), "/calendars/a/events": () => new Response("", { status: 500 }) });
		await expect(calendarEvents("tok", "2026-12-27", 1)).rejects.toThrow("google calendar 500");
	});
});

describe("/device/calendar", () => {
	const env = { DEVICE_SECRET: "s" };
	const get = (query: string, calendar: Calendar, headers: Record<string, string> = { "x-secret": "s" }, method = "GET") => handleDevice(new Request(`https://agent.example/device/calendar${query}`, { method, headers }), env, { agent: fakeAgent().agent, llm: {} as never, calendar });

	it("віддає події лише з секретом, без входу — connected: false, збій — 502", async () => {
		const event = { title: "Кіно", start: "2026-12-27T19:00", end: "2026-12-27T21:00" };
		const events = vi.fn(async (): Promise<(typeof event)[] | undefined> => [event]);
		const q = "?from=2026-12-27&days=7";
		expect((await get(q, { events }, {})).status).toBe(403);
		expect((await get(q, { events }, undefined, "POST")).status).toBe(405);
		expect(events).not.toHaveBeenCalled();
		expect(await (await get(q, { events })).json()).toEqual({ connected: true, events: [event] });
		expect(events).toHaveBeenCalledExactlyOnceWith("2026-12-27", 7);
		expect(await (await get(q, { events: async () => undefined })).json()).toEqual({ connected: false, events: [] });
		vi.spyOn(console, "error").mockImplementationOnce(() => {});
		expect((await get(q, { events: async () => Promise.reject(new Error("x")) })).status).toBe(502);
	});

	it("хибні дні — 400", async () => {
		for (const q of ["", "?from=2026-12-27", "?from=2026-02-30&days=1", "?from=2026-12-27&days=0", "?from=2026-12-27&days=101", "?from=x&days=1"]) expect((await get(q, { events: async () => [] })).status).toBe(400);
	});
});

describe("вхід у Google Calendar для панелі", () => {
	it("веде в Google і приймає повернення, чужий state — 400", async () => {
		const calendar = { calendarLoginUrl: vi.fn(async () => "https://accounts.google.com/x"), calendarCallback: vi.fn(async (_c: string, state: string) => state === "good") };
		const log = { add: async () => {}, list: async () => [] };
		const get = (path: string, env = { LOCAL_DEV: "1" } as unknown as Env) => handleCloud(new Request(`https://agent.example/calendar/${path}`), env, log, undefined, undefined, calendar);
		const login = await get("login");
		expect([login.status, login.headers.get("location")]).toEqual([302, "https://accounts.google.com/x"]);
		expect(await (await get("callback?code=c&state=good")).text()).toContain("Календар підключено");
		expect((await get("callback?code=c&state=bad")).status).toBe(400);
		expect((await get("other")).status).toBe(404);
		expect((await get("login", {} as Env)).status).toBe(503); // без Access сторінка закрита
	});
});
