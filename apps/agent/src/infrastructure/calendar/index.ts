// Події Google Calendar власника для настінної панелі (GET /device/calendar), лише читання: усі календарі, показані в Google Calendar.
// Токен дає вхід calendarLogin (../logins), який тримає Durable Object CloudLog.
import type { CalendarEvent } from "../../domain/agent";

const API = "https://www.googleapis.com/calendar/v3";
export const CALENDAR_TIME_ZONE = "Europe/Kyiv";
const PAGES_MAX = 5; // по 250 подій: більше за три місяці не буває, а зациклитись не дасть
const TITLE_MAX = 200;
const HOUR = 3_600_000;

type Listed = { id: string; backgroundColor?: string; selected?: boolean; hidden?: boolean };
type Moment = { date?: string; dateTime?: string };
type Raw = {
	summary?: string;
	location?: string;
	status?: string;
	eventType?: string;
	start?: Moment;
	end?: Moment;
	attendees?: { self?: boolean; responseStatus?: string }[];
};

export class CalendarError extends Error {
	constructor(readonly status: number) {
		super(`google calendar ${status}`);
	}
}

async function pages<T>(token: string, path: string, params: Record<string, string>): Promise<T[]> {
	const items: T[] = [];
	let pageToken: string | undefined;
	for (let n = 0; n < PAGES_MAX; n++) {
		const res = await fetch(`${API}${path}?${new URLSearchParams({ ...params, maxResults: "250", ...(pageToken && { pageToken }) })}`, { headers: { authorization: `Bearer ${token}` } });
		if (!res.ok) throw new CalendarError(res.status);
		const page = await res.json<{ items?: T[]; nextPageToken?: string }>();
		items.push(...(page.items ?? []));
		pageToken = page.nextPageToken;
		if (!pageToken) break;
	}
	return items;
}

const clock = new Intl.DateTimeFormat("sv-SE", { timeZone: CALENDAR_TIME_ZONE, year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit" });
// `2026-12-27` для події на весь день, інакше київський час `2026-12-27T14:30`
const local = (m: Moment | undefined): string | undefined => m?.date ?? (m?.dateTime && clock.format(new Date(m.dateTime)).replace(" ", "T"));

const short = (s: string) => Array.from(s.replace(/\s+/g, " ").trim()).slice(0, TITLE_MAX).join("");

function toEvent(raw: Raw, color?: string): CalendarEvent | undefined {
	const [start, end] = [local(raw.start), local(raw.end)];
	if (!start || !end || raw.status === "cancelled" || raw.eventType === "workingLocation") return undefined;
	if (raw.attendees?.some((a) => a.self && a.responseStatus === "declined")) return undefined;
	const place = short(raw.location ?? "");
	return { title: short(raw.summary ?? "") || "Без назви", start, end, ...(place && { place }), ...(color && { color }) };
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
				return raw.flatMap((e) => toEvent(e, c.backgroundColor) ?? []);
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
