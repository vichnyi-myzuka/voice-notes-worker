// Одна подія Google Calendar: деталі для настінної панелі й зміна назви, місця й часу.
// Інтерфейс: calendarEvent, changeCalendarEvent (saveCalendarEvent — вона ж, але каже, як повернути). Подію називає id зі списку подій: `<календар>/<подія>`.
import type { CalendarChange, CalendarDetails, CalendarRefusal, CalendarStep } from "../../domain/agent";
import { eventColor } from "./colors";
import { CALENDAR_TIME_ZONE, CalendarError, type Moment, type Raw, calendarLabels, google, local } from "./google";
import { repeatWords } from "./repeat";

type Listed = { summary?: string; summaryOverride?: string; backgroundColor?: string; accessRole?: string };
const DESCRIPTION_MAX = 4000;
const GUESTS_MAX = 50;
const REPLIES = { accepted: "yes", declined: "no", tentative: "maybe" } as const;

export function paths(id: string): { calendar: string; calendarId: string; event: string } | undefined {
	const at = id.lastIndexOf("/");
	const [calendarId, event] = [id.slice(0, at), id.slice(at + 1)];
	// «.» і «..» encodeURIComponent лишає, а URL з'їв би
	if (at < 1 || !/^[\w@-]{3,1100}$/.test(event) || /^\.+$/.test(calendarId)) return undefined;
	return { calendarId, calendar: encodeURIComponent(calendarId), event: encodeURIComponent(event) };
}

// Опис у Google Calendar буває розміткою HTML; панель показує простий текст.
const ENTITIES: Record<string, string> = { amp: "&", lt: "<", gt: ">", quot: '"', "#39": "'", nbsp: " " };
const plain = (html: string) =>
	html
		.replace(/<(?:br|\/p|\/div|\/li|\/ul|\/ol)\b[^>]*>/gi, "\n")
		.replace(/<li\b[^>]*>/gi, "• ")
		.replace(/<\/?[a-z][a-z0-9]*(?:\s[^>]*)?\/?>/gi, "")
		.replace(/&(amp|lt|gt|quot|#39|nbsp);/g, (_, name: string) => ENTITIES[name])
		.replace(/\r/g, "")
		.replace(/\n{3,}/g, "\n\n")
		.trim();
const cut = (s: string, max: number) => Array.from(s).slice(0, max).join("");

export function refusal(err: unknown): CalendarRefusal {
	if (!(err instanceof CalendarError)) throw err;
	if (err.status === 404 || err.status === 410) return "gone";
	if (err.status === 412) return "stale";
	if (err.status === 401 || /insufficientPermissions|ACCESS_TOKEN_SCOPE_INSUFFICIENT/.test(err.body)) return "login";
	if (err.status === 400 || (err.status === 403 && !/rateLimitExceeded|quotaExceeded/i.test(err.body))) return "refused";
	throw err;
}

// Чужу подію Google дає змінювати лише тоді, коли так дозволив її власник.
const editable = (e: Raw, role: string | undefined) =>
	(role === "owner" || role === "writer") && (e.eventType ?? "default") === "default" && !e.locked && (e.organizer?.self !== false || !!e.guestsCanModify);

export async function calendarEvent(token: string, id: string, maySave: boolean): Promise<CalendarDetails | CalendarRefusal> {
	const at = paths(id);
	if (!at) return "gone";
	try {
		const [e, c] = await Promise.all([google<Raw>(token, `/calendars/${at.calendar}/events/${at.event}`), google<Listed>(token, `/users/me/calendarList/${at.calendar}`)]);
		const [start, end] = [local(e.start), local(e.end)];
		if (e.status === "cancelled" || !start || !end || !e.etag) return "gone";
		const [labels, master] = await Promise.all([
			e.eventLabelId ? calendarLabels(token, at.calendarId) : new Map<string, string>(),
			e.recurringEventId ? google<Raw>(token, `/calendars/${at.calendar}/events/${encodeURIComponent(e.recurringEventId)}`).catch(() => undefined) : undefined,
		]);
		const color = eventColor(e, c.backgroundColor, labels);
		const place = e.location?.trim();
		const description = cut(plain(e.description ?? ""), DESCRIPTION_MAX);
		const guests = (e.attendees ?? [])
			.filter((a) => !a.self && !a.resource)
			.slice(0, GUESTS_MAX)
			.map((a) => ({ name: a.displayName?.trim() || a.email || "Гість", reply: REPLIES[a.responseStatus as keyof typeof REPLIES] ?? ("none" as const) }));
		return {
			id,
			etag: e.etag,
			title: e.summary?.trim() || "Без назви",
			start,
			end,
			...(place && { place }),
			...(color && { color }),
			calendar: c.summaryOverride ?? c.summary ?? "",
			...(description && { description }),
			...(e.recurringEventId && { repeat: repeatWords(master?.recurrence ?? []) }),
			...(guests.length && { guests }),
			edit: !editable(e, c.accessRole) ? "no" : maySave ? "yes" : "login",
		};
	} catch (err) {
		return refusal(err);
	}
}

// Час для Google. Зайве поле — null: інакше подія на весь день, що стала годинною, мала б і день, і час.
export const moment = (s: string): Moment => (s.length === 10 ? { date: s, dateTime: null, timeZone: null } : { date: null, dateTime: `${s}:00`, timeZone: CALENDAR_TIME_ZONE });

// Час без зони: рахуємо з ним, як зі стрілками годинника
const wall = (s: string) => Date.parse(s.length === 10 ? `${s}T00:00Z` : `${s}Z`);
const unwall = (ms: number, day: boolean) => new Date(ms).toISOString().slice(0, day ? 10 : 16);

// Новий час серії: кожне повторення лишається у своєму дні, міняються години й тривалість.
function seriesTimes(master: Raw, start: string, end: string): { start: string; end: string } | undefined {
	const first = local(master.start);
	if (!first || (first.length === 10) !== (start.length === 10)) return undefined;
	const from = first.length === 10 ? first : `${first.slice(0, 10)}${start.slice(10)}`;
	return { start: from, end: unwall(wall(from) + wall(end) - wall(start), first.length === 10) };
}

export async function changeCalendarEvent(token: string, id: string, change: CalendarChange): Promise<"ok" | CalendarRefusal> {
	const saved = await saveCalendarEvent(token, id, change);
	return typeof saved === "string" ? saved : "ok";
}

export async function saveCalendarEvent(token: string, id: string, change: CalendarChange): Promise<{ undo: CalendarStep } | CalendarRefusal> {
	const at = paths(id);
	if (!at) return "gone";
	const url = (event: string) => `/calendars/${at.calendar}/events/${event}`;
	try {
		const e = await google<Raw>(token, url(at.event));
		if (e.status === "cancelled") return "gone";
		if (e.etag !== change.etag) return "stale";
		let old = e;
		let [target, etag, times] = [at.event, change.etag, change.start && change.end ? { start: change.start, end: change.end } : undefined];
		if (change.series) {
			if (!e.recurringEventId) return "refused";
			target = encodeURIComponent(e.recurringEventId);
			const master = await google<Raw>(token, url(target));
			if (times && times.start.slice(0, 10) !== local(e.start)?.slice(0, 10)) return "refused";
			times = times && seriesTimes(master, times.start, times.end);
			if (change.start && !times) return "refused";
			etag = master.etag ?? "";
			old = master;
		}
		const body = {
			...(change.title !== undefined && { summary: change.title }),
			...(change.place !== undefined && { location: change.place }),
			...(times && { start: moment(times.start), end: moment(times.end) }),
		};
		const now = await google<Raw>(token, url(target), { sendUpdates: change.notify ? "all" : "none" }, { body, etag });
		const [start, end] = [local(old.start), local(old.end)];
		return {
			undo: {
				do: "change",
				id: `${at.calendarId}/${decodeURIComponent(target)}`, // серію повертає її перша подія
				etag: now.etag ?? "",
				...(change.title !== undefined && { title: old.summary ?? "" }),
				...(change.place !== undefined && { place: old.location ?? "" }),
				...(times && start && end && { start, end }),
				...(change.notify && { notify: true }),
			},
		};
	} catch (err) {
		return refusal(err);
	}
}
