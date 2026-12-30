// Спільне для планів календаря й задач: розмова, час, запитання моделі.
import type { JsonObject, Llm } from "@voice-notes/core";

// Що сказав власник (me) і що перепитала чи запропонувала модель
export type TalkLine = { me?: boolean; text: string };
export type Asked = { question?: string; options?: string[] };

export const ITEMS_MAX = 20;
// Команда нічого не міняє: так уже є. undefined замість зміни — команда хибна
export const SAME = "same";
const OPTIONS_MAX = 4;
const LOST = "Не зрозуміло, що змінити. Скажи, будь ласка, інакше.";
export const STR = { type: "string" };

const kyiv = new Intl.DateTimeFormat("sv-SE", { timeZone: "Europe/Kyiv", year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit" });
const weekday = new Intl.DateTimeFormat("uk-UA", { timeZone: "UTC", weekday: "long" });
export const kyivNow = (now: Date) => kyiv.format(now).replace(" ", "T");
export const flat = (s: string | undefined, max: number) => Array.from((s ?? "").replace(/\s+/g, " ").trim()).slice(0, max).join("");

// Час без зони: рахуємо з ним, як зі стрілками годинника
export const wall = (s: string) => Date.parse(s.length === 10 ? `${s}T00:00Z` : `${s}Z`);
export const unwall = (ms: number, day: boolean) => new Date(ms).toISOString().slice(0, day ? 10 : 16);
export const addDays = (from: string, n: number) => unwall(wall(from.slice(0, 10)) + n * 86_400_000, true);
// 31 лютого Date.parse або відкидає, або мовчки переносить: порівнюємо з тим, що вийшло
export const moment = (s: string | undefined) => (s && /^\d{4}-\d{2}-\d{2}(T\d{2}:\d{2})?$/.test(s) && !Number.isNaN(wall(s)) && unwall(wall(s), s.length === 10) === s ? s : undefined);

// Список змін від моделі; undefined — не впоралась. known — те, що вона може міняти, рядками
export async function ask<T>(llm: Llm, req: { name: string; system: string; change: JsonObject; now: string; known: string; talk: TalkLine[] }): Promise<{ changes: T[]; extra: number; asked: Asked } | undefined> {
	const days = Array.from({ length: 15 }, (_, i) => addDays(req.now, i)).map((d) => `${d} ${weekday.format(new Date(`${d}T00:00Z`))}`);
	const talk = req.talk.map((l) => `${l.me ? "Owner" : "You"}: ${flat(l.text, 2000)}`);
	const answer = await llm.askJson(
		{
			name: req.name,
			system: req.system,
			user: [`Now: ${req.now}`, `Days:\n${days.join("\n")}`, req.known, `Talk:\n${talk.join("\n")}`].join("\n\n"),
			schema: {
				type: "object",
				properties: { changes: { type: "array", items: { type: "object", properties: req.change, required: Object.keys(req.change), additionalProperties: false } }, question: STR, options: { type: "array", items: STR } },
				required: ["changes", "question", "options"],
				additionalProperties: false,
			},
			reasoning: "low",
		},
		(text) => {
			const a = JSON.parse(text) as { changes?: T[]; question?: string; options?: string[] } | null;
			if (!Array.isArray(a?.changes)) throw new Error("no changes");
			return { changes: a.changes, question: a.question, options: a.options };
		},
	);
	if (!answer) return undefined;
	const options = (answer.options ?? []).map((o) => flat(o, 120)).filter(Boolean).slice(0, OPTIONS_MAX);
	const question = flat(answer.question, 300);
	return { changes: answer.changes.slice(0, ITEMS_MAX), extra: Math.max(0, answer.changes.length - ITEMS_MAX), asked: question ? { question, ...(options.length > 0 && { options }) } : { question: LOST } };
}
