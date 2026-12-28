// Зміни календаря підряд, для надиктованого плану й «Повернути»: додати, змінити, видалити, повернути видалену.
// Збій однієї решти не спиняє: кожна має свою відповідь, а зроблена — ще й те, що її скасує.
import type { CalendarDone, CalendarRefusal, CalendarRepeat, CalendarStep } from "../../domain/agent";
import { paths, refusal, saveCalendarEvent } from "./event";
import { CALENDAR_TIME_ZONE, CalendarError, type Raw, google } from "./google";

const RULES: Record<CalendarRepeat, string> = {
	daily: "FREQ=DAILY",
	weekdays: "FREQ=WEEKLY;BYDAY=MO,TU,WE,TH,FR",
	weekly: "FREQ=WEEKLY",
	monthly: "FREQ=MONTHLY",
	yearly: "FREQ=YEARLY",
};
type Of<K extends CalendarStep["do"]> = Extract<CalendarStep, { do: K }>;
type Outcome = { undo: CalendarStep } | CalendarRefusal;

const updates = (notify?: boolean) => ({ sendUpdates: notify ? "all" : "none" });
const time = (s: string) => (s.length === 10 ? { date: s } : { dateTime: `${s}:00`, timeZone: CALENDAR_TIME_ZONE });

async function add(token: string, s: Of<"add">): Promise<Outcome> {
	const body = { id: s.id, summary: s.title, start: time(s.start), end: time(s.end), ...(s.place && { location: s.place }), ...(s.repeat && { recurrence: [`RRULE:${RULES[s.repeat]}`] }) };
	try {
		await google(token, "/calendars/primary/events", updates(), { method: "POST", body });
	} catch (err) {
		// 409 — така вже є: попередній запит дійшов, а відповідь ні
		if (!(err instanceof CalendarError) || err.status !== 409) throw err;
	}
	return { undo: { do: "delete", id: `primary/${s.id}` } };
}

async function remove(token: string, s: Of<"delete">): Promise<Outcome> {
	const at = paths(s.id);
	if (!at) return "gone";
	const url = (event: string) => `/calendars/${at.calendar}/events/${event}`;
	const e = await google<Raw>(token, url(at.event));
	if (e.status === "cancelled") return "gone";
	if (s.etag && e.etag !== s.etag) return "stale";
	if (s.series && !e.recurringEventId) return "refused";
	const target = s.series ? encodeURIComponent(e.recurringEventId ?? "") : at.event;
	await google(token, url(target), updates(s.notify), { method: "DELETE", ...(!s.series && { etag: e.etag }) });
	return { undo: { do: "restore", id: `${at.calendarId}/${decodeURIComponent(target)}`, ...(s.notify && { notify: true }) } };
}

// Видалена подія лишається в Google зі станом cancelled: інший стан її повертає, з гостями й описом
async function restore(token: string, s: Of<"restore">): Promise<Outcome> {
	const at = paths(s.id);
	if (!at) return "gone";
	await google(token, `/calendars/${at.calendar}/events/${at.event}`, updates(s.notify), { body: { status: "confirmed" } });
	return { undo: { do: "delete", id: s.id, ...(s.notify && { notify: true }) } };
}

function one(token: string, s: CalendarStep): Promise<Outcome> {
	if (s.do === "add") return add(token, s);
	if (s.do === "delete") return remove(token, s);
	return s.do === "restore" ? restore(token, s) : saveCalendarEvent(token, s.id, s);
}

export async function applyCalendar(token: string, steps: CalendarStep[]): Promise<CalendarDone[]> {
	const done: CalendarDone[] = [];
	for (const step of steps) {
		try {
			const outcome = await one(token, step).catch(refusal);
			done.push(typeof outcome === "string" ? { result: outcome } : { result: "ok", undo: outcome.undo });
		} catch (err) {
			console.error(`calendar ${step.do} failed:`, err);
			done.push({ result: "failed" });
		}
	}
	return done;
}
