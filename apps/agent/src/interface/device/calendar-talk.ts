import type { Llm } from "@voice-notes/core";
import { type TalkLine, calendarHint, planCalendar } from "../../application/calendar";
import type { Calendar, CalendarStep } from "../../domain/agent";
import { parse, readChange, validSpan, validText } from "./calendar";
import { hear, readAudio, text } from "./spoken";

// Зміна календаря голосом для настінної панелі. Стан розмови тримає панель, воркер нічого не пам'ятає:
//   POST /device/calendar/voice ← multipart з полем audio: {text}, лише розпізнане | 422 порожньо, 502 і 504 не розпізналося
//   POST /device/calendar/plan  ← {talk: [{me?, text}]}, від найстаршого: CalendarPlan, у календарі ще нічого не змінено | 428 потрібен вхід у Google, 502 збій
//   POST /device/calendar/apply ← {steps: CalendarStep[]} (з плану або undo з відповіді): {done: CalendarDone[]} у тому ж порядку
const VOICE = "/device/calendar/voice";
const PLAN = "/device/calendar/plan";
const APPLY = "/device/calendar/apply";
export const CALENDAR_TALK = [VOICE, PLAN, APPLY];

const BODY_MAX = 60_000;
const TALK_MAX = 20;
const LINE_MAX = 4000;
const STEPS_MAX = 20;
const REPEATS = ["daily", "weekdays", "weekly", "monthly", "yearly"];

const reply = (body: unknown, status = 200) => Response.json(body, { status, headers: { "cache-control": "no-store" } });
const flag = (v: unknown) => v === undefined || typeof v === "boolean";
const id = (v: unknown): v is string => typeof v === "string" && v.length > 0 && v.length <= 1500;

function readTalk(talk: unknown): TalkLine[] | undefined {
	if (!Array.isArray(talk) || talk.length === 0 || talk.length > TALK_MAX) return undefined;
	const lines = talk as Partial<TalkLine>[];
	return lines.every((l) => typeof l?.text === "string" && l.text.trim() !== "" && l.text.length <= LINE_MAX && flag(l.me)) ? lines.map((l) => ({ me: l.me, text: l.text! })) : undefined;
}

function readStep(value: unknown): CalendarStep | undefined {
	const s = value as (Record<string, unknown> & { do?: unknown }) | null;
	if (!s || typeof s !== "object" || !id(s.id)) return undefined;
	const [series, notify] = [s.series as boolean | undefined, s.notify as boolean | undefined];
	if (!flag(series) || !flag(notify)) return undefined;
	switch (s.do) {
		case "add": {
			const { title, place, start, end, repeat } = s;
			// такі id приймає Google: base32hex
			if (!/^[a-v0-9]{16,64}$/.test(s.id) || typeof title !== "string" || !title.trim() || !validText(title, 500) || !validText(place, 1000) || !validSpan(start, end)) return undefined;
			if (repeat !== undefined && !REPEATS.includes(repeat as string)) return undefined;
			return { do: "add", id: s.id, title, start: start as string, end: end as string, ...(place ? { place: place as string } : {}), ...(repeat ? { repeat: repeat as "daily" } : {}) };
		}
		case "change": {
			const change = readChange(s, true);
			return change && { do: "change", id: s.id, ...change };
		}
		case "delete":
			return s.etag === undefined || typeof s.etag === "string" ? { do: "delete", id: s.id, etag: s.etag, series, notify } : undefined;
		case "restore":
			return { do: "restore", id: s.id, notify };
		default:
			return undefined;
	}
}

function readSteps(steps: unknown): CalendarStep[] | undefined {
	if (!Array.isArray(steps) || steps.length === 0 || steps.length > STEPS_MAX) return undefined;
	const read = steps.map(readStep);
	return read.every((s) => s !== undefined) ? read : undefined;
}

export async function handleCalendarTalk(req: Request, url: URL, calendar: Calendar, llm: Llm): Promise<Response> {
	if (req.method !== "POST") return reply({ error: "method not allowed" }, 405);
	if (url.pathname === VOICE) {
		const audio = await readAudio(req);
		if (audio instanceof Response) return audio;
		const spoken = await hear(llm, audio, await calendarHint(calendar));
		return spoken instanceof Response ? spoken : reply({ text: spoken });
	}
	const raw = await req.text();
	const body = (raw.length <= BODY_MAX ? parse(raw) : undefined) as { talk?: unknown; steps?: unknown } | null | undefined;
	try {
		if (url.pathname === PLAN) {
			const talk = readTalk(body?.talk);
			if (!talk) return text("bad talk", 400);
			const plan = await planCalendar(llm, calendar, talk);
			if (plan === "login") return reply({ error: plan }, 428);
			return plan ? reply(plan) : reply({ error: "no plan" }, 502);
		}
		const steps = readSteps(body?.steps);
		return steps ? reply({ done: await calendar.apply(steps) }) : text("bad steps", 400);
	} catch (err) {
		console.error("calendar talk failed:", err);
		return reply({ error: "calendar failed" }, 502);
	}
}
