import type { Llm } from "@voice-notes/core";
import { type OpenTask, type TalkLine, type TaskProject, calendarHint, planCalendar, planTasks, tasksHint } from "../../application/talk";
import type { Calendar, CalendarStep } from "../../domain/agent";
import { parse, readChange, validSpan, validText } from "./calendar";
import { hear, readAudio, text } from "./spoken";

// Зміни голосом (календар, задачі Todoist) для настінної панелі. Стан розмови тримає панель, воркер нічого не пам'ятає:
//   POST /device/calendar/voice ← multipart з полем audio: {text}, лише розпізнане | 422 порожньо, 502 і 504 не розпізналося
//   POST /device/calendar/plan  ← {talk: [{me?, text}]}, від найстаршого: CalendarPlan, у календарі ще нічого не змінено | 428 потрібен вхід у Google, 502 збій
//   POST /device/calendar/apply ← {steps: CalendarStep[]} (з плану або undo з відповіді): {done: CalendarDone[]} у тому ж порядку
//   POST /device/tasks/voice    ← multipart з полями audio й hint? (назви задач для розпізнавання): те саме, що calendar/voice
//   POST /device/tasks/plan     ← {talk, tasks: OpenTask[], projects: TaskProject[]}: TaskPlan; зміни в Todoist робить сам шлюз
const VOICE = "/device/calendar/voice";
const PLAN = "/device/calendar/plan";
const APPLY = "/device/calendar/apply";
const TASKS_VOICE = "/device/tasks/voice";
const TASKS_PLAN = "/device/tasks/plan";
export const CALENDAR_TALK = [VOICE, PLAN, APPLY];
export const TASKS_TALK = [TASKS_VOICE, TASKS_PLAN];

const BODY_MAX = 200_000;
const TASKS_MAX = 500;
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

const optional = (v: unknown, type: "string" | "number") => v === undefined || typeof v === type;
const readProjects = (list: unknown) => (Array.isArray(list) && list.length <= TASKS_MAX && (list as Partial<TaskProject>[]).every((p) => id(p?.id) && typeof p.name === "string") ? (list as TaskProject[]) : undefined);
const readTasks = (list: unknown) =>
	Array.isArray(list) && list.length <= TASKS_MAX && (list as Partial<OpenTask>[]).every((t) => id(t?.id) && typeof t.text === "string" && optional(t.priority, "number") && [t.project, t.day, t.time, t.repeat].every((v) => optional(v, "string"))) ? (list as OpenTask[]) : undefined;

function readSteps(steps: unknown): CalendarStep[] | undefined {
	if (!Array.isArray(steps) || steps.length === 0 || steps.length > STEPS_MAX) return undefined;
	const read = steps.map(readStep);
	return read.every((s) => s !== undefined) ? read : undefined;
}

async function readBody(req: Request) {
	const raw = await req.text();
	return (raw.length <= BODY_MAX ? parse(raw) : undefined) as { talk?: unknown; steps?: unknown; tasks?: unknown; projects?: unknown } | null | undefined;
}

async function listen(req: Request, llm: Llm, hint: (said: string) => string | Promise<string>): Promise<Response> {
	const audio = await readAudio(req);
	if (audio instanceof Response) return audio;
	const spoken = await hear(llm, audio, await hint(audio.hint));
	return spoken instanceof Response ? spoken : reply({ text: spoken });
}

export async function handleTasksTalk(req: Request, url: URL, llm: Llm): Promise<Response> {
	if (req.method !== "POST") return reply({ error: "method not allowed" }, 405);
	if (url.pathname === TASKS_VOICE) return listen(req, llm, tasksHint);
	const body = await readBody(req);
	const [talk, tasks, projects] = [readTalk(body?.talk), readTasks(body?.tasks), readProjects(body?.projects)];
	if (!talk || !tasks || !projects) return text("bad talk", 400);
	const plan = await planTasks(llm, tasks, projects, talk).catch((err: unknown) => console.error("tasks plan failed:", err));
	return plan ? reply(plan) : reply({ error: "no plan" }, 502);
}

export async function handleCalendarTalk(req: Request, url: URL, calendar: Calendar, llm: Llm): Promise<Response> {
	if (req.method !== "POST") return reply({ error: "method not allowed" }, 405);
	if (url.pathname === VOICE) {
		return listen(req, llm, () => calendarHint(calendar));
	}
	const body = await readBody(req);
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
