// Запити до Google Calendar API й час подій у київському часі: спільне для списку подій (./index) й однієї події (./event).
import type { Colored } from "./colors";

const API = "https://www.googleapis.com/calendar/v3";
export const CALENDAR_TIME_ZONE = "Europe/Kyiv";
const PAGES_MAX = 5; // по 250 подій: більше за три місяці не буває, а зациклитись не дасть

export type Moment = { date?: string | null; dateTime?: string | null; timeZone?: string | null };
export type Raw = Colored & {
	id?: string;
	etag?: string;
	summary?: string;
	description?: string;
	location?: string;
	status?: string;
	eventType?: string;
	start?: Moment;
	end?: Moment;
	attendees?: { self?: boolean; resource?: boolean; email?: string; displayName?: string; responseStatus?: string }[];
	organizer?: { self?: boolean };
	guestsCanModify?: boolean;
	locked?: boolean;
	recurringEventId?: string;
	recurrence?: string[];
};

export class CalendarError extends Error {
	constructor(
		readonly status: number,
		readonly body = "",
	) {
		super(`google calendar ${status}`);
	}
}

export async function google<T>(token: string, path: string, params: Record<string, string> = {}, change?: { body?: unknown; etag?: string; method?: "PATCH" | "POST" | "DELETE" }): Promise<T> {
	const headers: Record<string, string> = { authorization: `Bearer ${token}`, ...(change && { "content-type": "application/json" }), ...(change?.etag && { "if-match": change.etag }) };
	const res = await fetch(`${API}${path}?${new URLSearchParams(params)}`, { headers, ...(change && { method: change.method ?? "PATCH", ...(change.body !== undefined && { body: JSON.stringify(change.body) }) }) });
	if (!res.ok) throw new CalendarError(res.status, await res.text().catch(() => ""));
	// видалення відповідає 204 без тіла
	return res.status === 204 ? (undefined as T) : res.json<T>();
}

export async function pages<T>(token: string, path: string, params: Record<string, string>): Promise<T[]> {
	const items: T[] = [];
	let pageToken: string | undefined;
	for (let n = 0; n < PAGES_MAX; n++) {
		const page = await google<{ items?: T[]; nextPageToken?: string }>(token, path, { ...params, maxResults: "250", ...(pageToken && { pageToken }) });
		items.push(...(page.items ?? []));
		pageToken = page.nextPageToken;
		if (!pageToken) break;
	}
	return items;
}

type Listed = { id: string; backgroundColor?: string; selected?: boolean; hidden?: boolean };

// Календарі, показані в Google Calendar
export const shownCalendars = async (token: string) => (await pages<Listed>(token, "/users/me/calendarList", { minAccessRole: "reader" })).filter((c) => c.selected && !c.hidden);

const clock = new Intl.DateTimeFormat("sv-SE", { timeZone: CALENDAR_TIME_ZONE, year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit" });
// `2026-12-27` для події на весь день, інакше київський час `2026-12-27T14:30`
export const local = (m: Moment | undefined): string | undefined => m?.date || (m?.dateTime ? clock.format(new Date(m.dateTime)).replace(" ", "T") : undefined);

// Мітки календаря (id → колір). Без них події лишаються зі своїм кольором, тож збій тут не ховає подій.
export async function calendarLabels(token: string, id: string): Promise<Map<string, string>> {
	try {
		const { labelProperties } = await google<{ labelProperties?: { eventLabels?: { id: string; backgroundColor?: string }[] } }>(token, `/calendars/${encodeURIComponent(id)}`);
		return new Map((labelProperties?.eventLabels ?? []).flatMap((l) => (l.backgroundColor ? [[l.id, l.backgroundColor] as const] : [])));
	} catch (err) {
		console.error("calendar labels skipped:", err);
		return new Map();
	}
}
