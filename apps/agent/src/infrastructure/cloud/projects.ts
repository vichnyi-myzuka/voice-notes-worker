// Проєкти claude.ai для диктофона (docs/cloud-sessions.md, «Проєкти»). Чат проєкту веде сесія координатора з назвою
// `Project coordinator ("<назва>")`. У списку сесій API її немає, тож власник один раз додає її id на сторінці /api/cloud/projects;
// коли чат перезапускається з новою сесією, її id приносить хук Stop (ClaudeAccount.followProject).

const COORDINATOR = /^Project coordinator \("(.+)"\)$/;
export const projectName = (title: string | undefined) => (title && COORDINATOR.exec(title)?.[1]) || undefined;

// id сесії координатора з того, що вставив власник: `session_…`, `cse_…`, посилання на сесію чи сам хвіст `01…`
// (застосунок Claude ховає повний id за посиланням). id проєкту (`chan_…`) не підходить: сесію за ним не знайти.
export function coordinatorId(pasted: string): string | undefined {
	if (/chan_/.test(pasted)) return undefined;
	const tail = /(?:^|session_|cse_|\s)(01[A-Za-z0-9]{10,38})(?![A-Za-z0-9])/.exec(pasted.trim())?.[1];
	return tail && `session_${tail}`;
}

type Block = { type?: string; name?: string; input?: Record<string, unknown> };
export type ProjectEvent = { sequence_num?: string | number; created_at?: string; payload?: { type?: string; timestamp?: string; message?: { content?: unknown } } };
export type ProjectPost = { rev: number; text: string };

// Що з виклику інструмента видно в чаті проєкту. Звичайний текст сесії координатора в чат не потрапляє.
export function posted(b: Block): string | undefined {
	const field = (k: string) => (typeof b.input?.[k] === "string" ? (b.input[k] as string).trim() : "");
	if (b.type !== "tool_use") return undefined;
	if (b.name?.endsWith("__post_message")) return field("text") || undefined;
	if (b.name?.endsWith("__start_thread")) return field("project_ack") || undefined;
	if (b.name?.endsWith("__request_decision")) {
		const options = Array.isArray(b.input?.options) ? (b.input.options as { label?: unknown }[]).map((o) => o?.label).filter((l) => typeof l === "string") : [];
		return field("question") ? [field("question"), options.join(" / ")].filter(Boolean).join(" ") : undefined;
	}
	return undefined;
}

// Відповідь починається з цитати запису (про це просить voiceMessage): на малому екрані вона зайва
export const withoutQuote = (text: string) => text.replace(/^(?:\s*>[^\n]*(?:\n|$))+/, "").trim() || text;

// Найновіше повідомлення Claude в чаті проєкту; rev — номер його події
export function lastPost(events: ProjectEvent[]): ProjectPost | undefined {
	let last: ProjectPost | undefined;
	for (const e of events) {
		const content = e.payload?.type === "assistant" ? e.payload.message?.content : undefined;
		const rev = Number(e.sequence_num) || 0;
		if (!Array.isArray(content) || (last && rev <= last.rev)) continue;
		const text = (content as Block[]).map(posted).filter(Boolean).at(-1);
		if (text) last = { rev, text: withoutQuote(text) };
	}
	return last;
}

// Звідки слова власника: запис із диктофона чи текст, набраний на настінній панелі (typed)
export const ownerSource = (typed = false) =>
	typed ? "Це повідомлення власник набрав на настінній панелі." : "Це голосове повідомлення власника з диктофона, розпізнане автоматично.";

// Повідомлення з диктофона чи панелі для координатора. Повідомлення приходить йому повз чат (самого тексту там не видно), тому просимо цитату.
export const voiceMessage = (text: string, typed = false) =>
	`${text}\n\n(${ownerSource(typed)} У чаті проєкту його не видно: почни відповідь у чаті з нього самого, цитатою через «>», а далі відповідай коротко, бо ${typed ? "панель показує лише початок довгого тексту" : "диктофон має малий екран"}.)`;
