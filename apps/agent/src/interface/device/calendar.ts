import type { Calendar } from "../../domain/agent";

// GET /device/calendar?from=<YYYY-MM-DD>&days=<n> → JSON {connected, events: [{title, start, end, place?, color?}]} для настінної панелі.
// Без входу в Google — {connected: false, events: []}. Лише читання.
export const CALENDAR_DAYS_MAX = 100;

const reply = (body: unknown, status = 200) => Response.json(body, { status, headers: { "cache-control": "no-store" } });

const validDay = (s: string) => /^\d{4}-\d{2}-\d{2}$/.test(s) && !Number.isNaN(Date.parse(s)) && new Date(s).toISOString().startsWith(s);

export async function handleCalendar(params: URLSearchParams, calendar: Calendar): Promise<Response> {
	const from = params.get("from") ?? "";
	const days = Number(params.get("days"));
	if (!validDay(from) || !Number.isInteger(days) || days < 1 || days > CALENDAR_DAYS_MAX) return reply({ error: "from and days are required" }, 400);
	try {
		const events = await calendar.events(from, days);
		return reply({ connected: !!events, events: events ?? [] });
	} catch (err) {
		console.error("calendar failed:", err);
		return reply({ error: "calendar failed" }, 502);
	}
}
