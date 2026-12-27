import { afterEach, describe, expect, it, vi } from "vitest";
import type { Calendar, CalendarChange } from "../src/domain/agent";
import type { Env } from "../src/env";
import { calendarEvent, calendarEvents, changeCalendarEvent } from "../src/infrastructure/calendar";
import { repeatWords } from "../src/infrastructure/calendar/repeat";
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
					? { items: [{ id: "e1", summary: " Кіно \n зал 2 ", location: "Центр", ...at("2026-12-27T17:00:00Z", "2026-12-27T19:00:00Z") }] }
					: {
							nextPageToken: "p2",
							items: [
								{ id: "e2", summary: "Ніч", ...at("2026-12-26T21:00:00Z", "2026-12-27T00:30:00+02:00") },
								{ summary: "Вчора", ...at("2026-12-26T20:00:00Z", "2026-12-26T22:00:00Z") },
								{ id: "e3", start: { date: "2026-12-27" }, end: { date: "2026-12-28" } },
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
			{ id: "me@x.y/e2", title: "Ніч", start: "2026-12-26T23:00", end: "2026-12-27T00:30", color: "#3d8bff" },
			{ id: "me@x.y/e3", title: "Без назви", start: "2026-12-27", end: "2026-12-28", color: "#3d8bff" },
			{ id: "me@x.y/e1", title: "Кіно зал 2", start: "2026-12-27T19:00", end: "2026-12-27T21:00", place: "Центр", color: "#3d8bff" },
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
	const get = (query: string, port: Partial<Calendar>, headers: Record<string, string> = { "x-secret": "s" }, method = "GET") =>
		handleDevice(new Request(`https://agent.example/device/calendar${query}`, { method, headers }), env, { agent: fakeAgent().agent, llm: {} as never, calendar: port as Calendar });

	it("віддає події лише з секретом, без входу — connected: false, збій — 502", async () => {
		const event = { id: "a/e1", title: "Кіно", start: "2026-12-27T19:00", end: "2026-12-27T21:00" };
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

describe("одна подія", () => {
	const hour = at("2026-12-27T17:00:00Z", "2026-12-27T19:00:00Z");
	const mine = { "/users/me/calendarList/a": () => ({ summary: "a@x.y", summaryOverride: "Особистий", backgroundColor: "#cd74e6", accessRole: "owner" }) };

	it("деталі: опис без розмітки, гості, повторення, чи можна міняти", async () => {
		fakeGoogle({
			...mine,
			"/calendars/a/events/e1_1": () => ({
				etag: '"1"',
				summary: "Кіно",
				location: "Центр",
				description: "<p>Ряд 7 &amp; 8<br>див. <https://x.y></p><ul><li>раз</li></ul>",
				recurringEventId: "e1",
				organizer: { self: true },
				attendees: [{ self: true, email: "me@x.y" }, { displayName: "Оля", responseStatus: "accepted" }, { email: "b@x.y", responseStatus: "needsAction" }, { resource: true, email: "room" }],
				...hour,
			}),
			"/calendars/a/events/e1": () => ({ recurrence: ["RRULE:FREQ=WEEKLY;BYDAY=SU"] }),
		});
		expect(await calendarEvent("tok", "a/e1_1", true)).toEqual({
			id: "a/e1_1",
			etag: '"1"',
			title: "Кіно",
			start: "2026-12-27T19:00",
			end: "2026-12-27T21:00",
			place: "Центр",
			color: "#8e24aa",
			calendar: "Особистий",
			description: "Ряд 7 & 8\nдив. <https://x.y>\n• раз",
			repeat: "щотижня: нд",
			guests: [
				{ name: "Оля", reply: "yes" },
				{ name: "b@x.y", reply: "none" },
			],
			edit: "yes",
		});
	});

	it("змінити можна свою або дозволену подію й лише з правом на зміну", async () => {
		const edit = async (event: object, maySave = true, role = "owner") => {
			fakeGoogle({ "/users/me/calendarList/a": () => ({ accessRole: role }), "/calendars/a/events/e01": () => ({ etag: "1", ...hour, ...event }) });
			const d = await calendarEvent("tok", "a/e01", maySave);
			return typeof d === "string" ? d : d.edit;
		};
		expect(await edit({})).toBe("yes");
		expect(await edit({}, false)).toBe("login");
		expect(await edit({}, true, "reader")).toBe("no");
		expect(await edit({ organizer: { self: false } })).toBe("no");
		expect(await edit({ organizer: { self: false }, guestsCanModify: true })).toBe("yes");
		expect(await edit({ eventType: "birthday" }, false)).toBe("no");
		expect(await edit({ status: "cancelled" })).toBe("gone");
		expect(await calendarEvent("tok", "a/нема", true)).toBe("gone");
		expect(await calendarEvent("tok", "../e01", true)).toBe("gone");
	});

	// Відповідає на GET подіями, а PATCH записує
	function fakeEvents(events: Record<string, object>, patched?: Response) {
		const sent: { path: string; body: unknown; etag: string | null; notify: string | null }[] = [];
		vi.stubGlobal("fetch", async (input: string, init: RequestInit) => {
			const url = new URL(input);
			const event = events[url.pathname.split("/").at(-1) ?? ""];
			if (init.method !== "PATCH") return event ? Response.json(event) : new Response("", { status: 404 });
			sent.push({ path: url.pathname.split("/").at(-1) ?? "", body: JSON.parse(init.body as string), etag: new Headers(init.headers).get("if-match"), notify: url.searchParams.get("sendUpdates") });
			return patched ?? Response.json({});
		});
		return sent;
	}
	const zone = "Europe/Kyiv";

	it("міняє лише задане; година ↔ весь день; без листів, доки не прошено", async () => {
		const sent = fakeEvents({ e01: { etag: "1", ...hour } });
		expect(await changeCalendarEvent("tok", "a/e01", { etag: "1", title: "Театр" })).toBe("ok");
		expect(await changeCalendarEvent("tok", "a/e01", { etag: "1", place: "", start: "2026-12-28", end: "2026-12-29", notify: true })).toBe("ok");
		expect(await changeCalendarEvent("tok", "a/e01", { etag: "1", start: "2026-12-28T09:00", end: "2026-12-28T10:00" })).toBe("ok");
		expect(sent).toEqual([
			{ path: "e01", body: { summary: "Театр" }, etag: "1", notify: "none" },
			{ path: "e01", body: { location: "", start: { date: "2026-12-28", dateTime: null, timeZone: null }, end: { date: "2026-12-29", dateTime: null, timeZone: null } }, etag: "1", notify: "all" },
			{ path: "e01", body: { start: { date: null, dateTime: "2026-12-28T09:00:00", timeZone: zone }, end: { date: null, dateTime: "2026-12-28T10:00:00", timeZone: zone } }, etag: "1", notify: "none" },
		]);
		expect(await changeCalendarEvent("tok", "a/e01", { etag: "0", title: "x" })).toBe("stale");
		expect(await changeCalendarEvent("tok", "a/e02", { etag: "0", title: "x" })).toBe("gone");
		expect(sent).toHaveLength(3);
	});

	it("уся серія: години й тривалість нові, перший день той самий", async () => {
		const events = { e1_1: { etag: "1", recurringEventId: "e1", ...hour }, e1: { etag: "7", ...at("2026-07-05T16:00:00Z", "2026-07-05T18:00:00Z") } };
		const sent = fakeEvents(events);
		const change = (start: string, end: string): CalendarChange => ({ etag: "1", start, end, series: true });
		expect(await changeCalendarEvent("tok", "a/e1_1", change("2026-12-27T22:30", "2026-12-28T00:15"))).toBe("ok");
		expect(sent).toEqual([{ path: "e1", etag: "7", notify: "none", body: { start: { date: null, dateTime: "2026-07-05T22:30:00", timeZone: zone }, end: { date: null, dateTime: "2026-07-06T00:15:00", timeZone: zone } } }]);
		// інший день чи «весь день» для серії означали б інше правило повторення
		expect(await changeCalendarEvent("tok", "a/e1_1", change("2026-12-28T19:00", "2026-12-28T21:00"))).toBe("refused");
		expect(await changeCalendarEvent("tok", "a/e1_1", change("2026-12-27", "2026-12-28"))).toBe("refused");
		expect(sent).toHaveLength(1);
	});

	it("відмови Google", async () => {
		const answer = async (status: number, body = "") => {
			fakeEvents({ e01: { etag: "1", ...hour } }, new Response(body, { status }));
			return changeCalendarEvent("tok", "a/e01", { etag: "1", title: "x" });
		};
		expect(await answer(412)).toBe("stale");
		expect(await answer(403, '{"reason":"insufficientPermissions"}')).toBe("login");
		expect(await answer(403, '{"reason":"forbiddenForNonOrganizer"}')).toBe("refused");
		await expect(answer(403, '{"reason":"rateLimitExceeded"}')).rejects.toThrow("403");
		await expect(answer(500)).rejects.toThrow("500");
	});

	it("повторення словами", () => {
		const words = (rule: string) => repeatWords(["EXDATE:20260101", `RRULE:${rule}`]);
		expect(words("FREQ=WEEKLY;BYDAY=MO,WE;UNTIL=20261231T215959Z")).toBe("щотижня: пн, ср до 31.12.2026");
		expect(words("FREQ=WEEKLY;INTERVAL=2")).toBe("раз на 2 тижні");
		expect(words("FREQ=DAILY;INTERVAL=5;COUNT=3")).toBe("раз на 5 днів, разів: 3");
		expect(words("FREQ=MONTHLY;BYDAY=2WE")).toBe("щомісяця");
		expect(repeatWords([])).toBe("повторюється");
	});
});

describe("/device/calendar/event", () => {
	const send = (port: Partial<Calendar>, body?: unknown, id = "?id=a%2Fe1") =>
		handleDevice(new Request(`https://agent.example/device/calendar/event${id}`, { headers: { "x-secret": "s" }, ...(body !== undefined && { method: "POST", body: JSON.stringify(body) }) }), { DEVICE_SECRET: "s" }, { agent: fakeAgent().agent, llm: {} as never, calendar: port as Calendar });

	it("деталі й зміна, відмови кодами", async () => {
		const event = vi.fn(async () => "gone" as const);
		expect((await send({ event })).status).toBe(404);
		expect(event).toHaveBeenCalledExactlyOnceWith("a/e1");
		expect((await send({ event }, undefined, "")).status).toBe(400);
		const change = vi.fn(async (_id: string, c: CalendarChange) => (c.series ? ("login" as const) : ("ok" as const)));
		expect((await send({ change }, { etag: "1", title: "x" })).status).toBe(200);
		expect((await send({ change }, { etag: "1", title: "x", series: true })).status).toBe(428);
	});

	it("хибна зміна — 400 і до Google не йде", async () => {
		const change = vi.fn();
		const day = "2026-12-27";
		const bad = [null, {}, { title: "x" }, { etag: "1" }, { etag: "1", title: " " }, { etag: "1", title: 1 }, { etag: "1", start: day }, { etag: "1", start: day, end: day }, { etag: "1", start: day, end: `${day}T10:00` }, { etag: "1", start: `${day}T10:00`, end: `${day}T09:00` }, { etag: "1", start: `${day}T24:00`, end: `${day}T24:30` }, { etag: "1", title: "x", series: "yes" }];
		for (const c of bad) expect((await send({ change }, c)).status).toBe(400);
		expect(change).not.toHaveBeenCalled();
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
