// Події Google Calendar власника для настінної панелі (GET /device/calendar): усі календарі, показані в Google Calendar. Одна подія й її зміна — ./event.
// Токен дає вхід calendarLogin (../logins), який тримає Durable Object CloudLog.
import type { CalendarEvent } from "../../domain/agent";
import { eventColor } from "./colors";
import { CALENDAR_TIME_ZONE, CalendarError, type Raw, calendarLabels, local, pages } from "./google";

export { calendarEvent, changeCalendarEvent } from "./event";

const TITLE_MAX = 200;
const HOUR = 3_600_000;

type Listed = { id: string; backgroundColor?: string; selected?: boolean; hidden?: boolean };

const short = (s: string) => Array.from(s.replace(/\s+/g, " ").trim()).slice(0, TITLE_MAX).join("");

function toEvent(raw: Raw, calendar: string, color?: string): CalendarEvent | undefined {
	const [start, end] = [local(raw.start), local(raw.end)];
	if (!start || !end || raw.status === "cancelled" || raw.eventType === "workingLocation") return undefined;
	if (raw.attendees?.some((a) => a.self && a.responseStatus === "declined")) return undefined;
	const place = short(raw.location ?? "");
	return { id: `${calendar}/${raw.id}`, title: short(raw.summary ?? "") || "Без назви", start, end, ...(place && { place }), ...(color && { color }) };
}

export const addDays = (day: string, n: number) => new Date(Date.parse(`${day}T00:00:00Z`) + n * 24 * HOUR).toISOString().slice(0, 10);

// Події, що зачіпають days днів від from (київські дні; та, що скінчилась рівно опівночі, — ні), за часом початку; на весь день — перед рештою того ж дня.
export async function calendarEvents(token: string, from: string, days: number): Promise<CalendarEvent[]> {
	const to = addDays(from, days);
	const calendars = (await pages<Listed>(token, "/users/me/calendarList", { minAccessRole: "reader" })).filter((c) => c.selected && !c.hidden);
	// Київ на 2-3 години попереду UTC: беремо з запасом, зайве відсікає порівняння нижче
	const range = { timeMin: new Date(Date.parse(`${from}T00:00:00Z`) - 3 * HOUR).toISOString(), timeMax: `${to}T00:00:00Z` };
	const lists = await Promise.all(
		calendars.map(async (c) => {
			try {
				const raw = await pages<Raw>(token, `/calendars/${encodeURIComponent(c.id)}/events`, { ...range, singleEvents: "true", orderBy: "startTime", timeZone: CALENDAR_TIME_ZONE });
				const labels = raw.some((e) => e.eventLabelId) ? await calendarLabels(token, c.id) : new Map<string, string>();
				return raw.flatMap((e) => toEvent(e, c.id, eventColor(e, c.backgroundColor, labels)) ?? []);
			} catch (err) {
				// Чужий календар, доступ до якого забрали, не має ховати решту; будь-який інший збій — помилка всього запиту
				if (!(err instanceof CalendarError) || err.status !== 404) throw err;
				console.error("calendar skipped:", err);
				return [];
			}
		}),
	);
	return lists
		.flat()
		.filter((e) => e.start < to && (e.end > (e.end.length === from.length ? from : `${from}T00:00`) || e.start >= from))
		.sort((a, b) => (a.start < b.start ? -1 : a.start > b.start ? 1 : a.end < b.end ? -1 : a.end > b.end ? 1 : 0));
}
