import type { Calendar, CalendarChange, CalendarRefusal } from "../../domain/agent";

// Google Calendar власника для настінної панелі (vichnyi-myzuka/air), JSON:
//   GET  /device/calendar?from=<YYYY-MM-DD>&days=<n> → {connected, events: [{id, title, start, end, place?, color?}]}; без входу в Google — {connected: false, events: []}
//   GET  /device/calendar/event?id=<id>              → CalendarDetails
//   POST /device/calendar/event?id=<id>              → тіло CalendarChange у JSON: {ok: true}
// Відмови однієї події: 404 її нема, 409 її змінили деінде, 422 Google не дозволяє, 428 потрібен новий вхід; збій Google — 502.
//   POST /device/calendar/changed                    ← сповіщення Google (без тіла): x-goog-channel-token замість x-secret
export const CALENDAR_NOTIFY_PATH = "/device/calendar/changed";
export const CALENDAR_DAYS_MAX = 100;
const TITLE_MAX = 500;
const PLACE_MAX = 1000;
const ID_MAX = 1500;
const BODY_MAX = 20_000;
const REFUSED: Record<CalendarRefusal, number> = { gone: 404, stale: 409, refused: 422, login: 428 };

const reply = (body: unknown, status = 200) => Response.json(body, { status, headers: { "cache-control": "no-store" } });

const validDay = (s: string) => /^\d{4}-\d{2}-\d{2}$/.test(s) && !Number.isNaN(Date.parse(s)) && new Date(s).toISOString().startsWith(s);
const validMoment = (s: unknown): s is string => typeof s === "string" && validDay(s.slice(0, 10)) && (s.length === 10 || /^T([01]\d|2[0-3]):[0-5]\d$/.test(s.slice(10)));
export const validText = (v: unknown, max: number) => v === undefined || (typeof v === "string" && v.length <= max);
const flag = (v: unknown) => v === undefined || typeof v === "boolean";
// день кінця в події на весь день — наступний після останнього
export const validSpan = (start: unknown, end: unknown) => validMoment(start) && validMoment(end) && start.length === end.length && (end > start || (end === start && end.length !== 10));

export function parse(body: string): unknown {
	try {
		return JSON.parse(body);
	} catch {
		return undefined;
	}
}

// back — повернення до того, що було: у події могло не бути назви
export function readChange(value: unknown, back = false): CalendarChange | undefined {
	const c = value as Partial<CalendarChange> | null | undefined;
	if (!c || typeof c.etag !== "string" || !c.etag) return undefined;
	if (!validText(c.title, TITLE_MAX) || (!back && c.title?.trim() === "") || !validText(c.place, PLACE_MAX) || !flag(c.series) || !flag(c.notify)) return undefined;
	const { etag, title, place, start, end, series, notify } = c;
	if (start !== undefined || end !== undefined) {
		if (!validSpan(start, end)) return undefined;
	} else if (title === undefined && place === undefined) return undefined;
	return { etag, title, place, start, end, series, notify };
}

export async function calendarNotified(req: Request, calendar: Calendar): Promise<Response> {
	const token = req.headers.get("x-goog-channel-token") ?? "";
	if (req.method !== "POST" || !/^[\w-]{16,256}$/.test(token)) return reply({ error: "forbidden" }, 403);
	// sync — канал щойно відкрито, змін ще нема
	if (req.headers.get("x-goog-resource-state") === "sync") return reply({ ok: true });
	return (await calendar.notified?.(token)) ? reply({ ok: true }) : reply({ error: "forbidden" }, 403);
}

export async function handleCalendar(req: Request, url: URL, calendar: Calendar): Promise<Response> {
	const one = url.pathname.endsWith("/event");
	if (req.method !== "GET" && !(one && req.method === "POST")) return reply({ error: "method not allowed" }, 405);
	try {
		if (!one) {
			const from = url.searchParams.get("from") ?? "";
			const days = Number(url.searchParams.get("days"));
			if (!validDay(from) || !Number.isInteger(days) || days < 1 || days > CALENDAR_DAYS_MAX) return reply({ error: "from and days are required" }, 400);
			const events = await calendar.events(from, days);
			return reply({ connected: !!events, events: events ?? [] });
		}
		const id = url.searchParams.get("id") ?? "";
		if (!id || id.length > ID_MAX) return reply({ error: "id is required" }, 400);
		if (req.method === "GET") {
			const event = await calendar.event(id);
			return typeof event === "string" ? reply({ error: event }, REFUSED[event]) : reply(event);
		}
		const body = await req.text();
		const change = body.length <= BODY_MAX ? readChange(parse(body)) : undefined;
		if (!change) return reply({ error: "bad change" }, 400);
		const done = await calendar.change(id, change);
		return done === "ok" ? reply({ ok: true }) : reply({ error: done }, REFUSED[done]);
	} catch (err) {
		console.error("calendar failed:", err);
		return reply({ error: "calendar failed" }, 502);
	}
}
