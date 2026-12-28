import type { ChatMessage, ChatPicture } from "../../domain/agent";
import { posted, withoutQuote, type ProjectEvent } from "./projects";

// Історія чату для настінної панелі (docs/agent-chat.md, `/chat`): повідомлення власника й відповіді агента з подій сесії Claude.
// Подій багато (інструменти, гачки), сторінка на 100 охоплює хвилини роботи, тож прочитане зберігаємо, а прогалини дочитуємо (Gap).

type Payload = NonNullable<ProjectEvent["payload"]> & { uuid?: string; isSynthetic?: boolean; isMeta?: boolean; isCompactSummary?: boolean; parent_tool_use_id?: string | null };
export type ChatEvent = Omit<ProjectEvent, "payload"> & { payload?: Payload };
type Block = { type?: string; id?: string; text?: string; name?: string; input?: Record<string, unknown> };

// key — id повідомлення в проєкті: воно може прийти кілька разів, зокрема виправлене
export type SavedMessage = ChatMessage & { key?: string };
// Сторінка подій; older — параметр запиту за старішою, якщо вона є
export type Page<E = ChatEvent> = { events: E[]; older?: string };
// Непрочитане між сторінками: старіша сторінка before (Page.older) і номер until, до якого все вже прочитано
export type Gap = { before: string; until: number; pages: number };
// v — версія розбору: збережене старішою версією має пропуски, тож дочитується спочатку
const VERSION = 4;
export type History = { v?: number; seq: number; messages: SavedMessage[]; gap?: Gap };

export const KEPT = 80;
// Значення в сховищі DO — до 2 МБ, відповідь панелі — до 256 КБ (кирилиця займає 2 байти)
const KEPT_CHARS = 60_000;
const TEXT_MAX = 8000;
export const GAP_PAGES = 10;

const seqOf = (e: ChatEvent) => Number(e.sequence_num) || 0;
const seconds = (iso: string | undefined) => Math.floor(Date.parse(iso ?? "") / 1000) || 0;
const blocks = (content: unknown) => (Array.isArray(content) ? (content as Block[]) : []);
const plain = (content: unknown) => (typeof content === "string" ? content : blocks(content).filter((b) => b?.type === "text" && !b.text?.startsWith("<system-reminder>")).map((b) => b.text ?? "").join("\n"));
const unescape = (s: string) => s.replace(/&(lt|gt|quot|#34|#39|apos|amp);/g, (_, n: string) => ({ lt: "<", gt: ">", quot: '"', "#34": '"', "#39": "'", apos: "'" })[n] ?? "&");

// Повідомлення людини в пробудженні. Чужий текст там екранований, тож тегів не підробить; peer — людина писала не сюди, а в іншу гілку.
const HUMAN = /<message (?=[^>]*\bfrom="human")(?=[^>]*\btrust="principal")([^>]*)>([^<]*)<\/message>/g;
// Слова власника, з яких координатор почав гілку (сказане в інших гілках туди лише для довідки)
const CITED = /<cited (?=[^>]*\bauthor="user")(?![^>]*\bwhere="other-thread")([^>]*)>([^<]*)<\/cited>/g;
const CHOSE = /^Chose "(.+)" on the decision card asking "/s;
// Примітка, яку воркер додає до слів власника (voiceMessage, threadMessage, cardMessage)
const NOTE = /\n\n\((Це голосове повідомлення власника|Це повідомлення власник|Це відповідь власника)[^]*$/;
// Не людина: службові тексти, що приходять як репліка користувача
const SERVICE = /^(?:<(?:wake|relay|system-|cross-session|command-|local-command|task-|coordinator|bash-)|\[Request interrupted|A message from this project)/;

const attr = (attrs: string, name: string) => new RegExp(`(?:^|\\s)${name}="([^"]*)"`).exec(attrs)?.[1];

function mine(e: ChatEvent, project: boolean): SavedMessage[] {
	const p = e.payload!;
	const text = plain(p.message?.content).trim();
	const at = seconds(p.timestamp ?? e.created_at);
	const n = seqOf(e);
	const tagged = (re: RegExp, time: string) =>
		[...text.matchAll(re)].flatMap(([, attrs, body]) => {
			const said = unescape(body).trim();
			const key = attr(attrs, "id");
			return said ? [{ n, at: seconds(attr(attrs, time)) || at, me: true as const, text: CHOSE.exec(said)?.[1] ?? said, ...(key && { key }) }] : [];
		});
	if (project && text.startsWith("<wake")) return tagged(HUMAN, "sent-at");
	if (project && text.startsWith("A message from this project")) return /<wake reason="spawn"/.test(unescape(text)) ? tagged(CITED, "at") : [];
	if (!text || p.isSynthetic || p.isMeta || p.isCompactSummary || p.parent_tool_use_id || SERVICE.test(text)) return [];
	const note = NOTE.exec(text);
	// У сесії проєкту без нашої примітки пише не власник, а сам проєкт
	if (project && !note) return [];
	const said = note ? text.slice(0, note.index).trim() : text;
	return said ? [{ n, at, me: true, ...(note?.[1].startsWith("Це голосове") && { voice: true as const }), text: said }] : [];
}

// Картка рішення: лише питання, варіанти панель показує кнопками
const shown = (b: Block) => (b?.type === "tool_use" && b.name?.endsWith("__request_decision") ? (typeof b.input?.question === "string" ? b.input.question.trim() : "") : posted(b));

const PICTURE = /\.(?:png|jpe?g|gif|webp)$/i;
// Прикріплені до post_message картинки; id той самий, з яким їх надсилає хук (plugins/agent/scripts/pictures.sh)
function pictures(b: Block): ChatPicture[] {
	const files = b?.type === "tool_use" && b.id && b.name?.endsWith("__post_message") ? b.input?.attached_outputs : undefined;
	return Array.isArray(files)
		? (files as { kind?: string; ref?: unknown }[]).flatMap((f, i) => (f?.kind === "file" && typeof f.ref === "string" && PICTURE.test(f.ref) ? [{ id: `${b.id}.${i}`, name: f.ref.split("/").at(-1)! }] : []))
		: [];
}

function theirs(e: ChatEvent, project: boolean): SavedMessage[] {
	const p = e.payload!;
	if (p.parent_tool_use_id) return [];
	const text = (project ? blocks(p.message?.content).map(shown).filter(Boolean).map((t) => withoutQuote(t!)).join("\n\n") : plain(p.message?.content)).trim();
	const shots = project ? blocks(p.message?.content).flatMap(pictures) : [];
	return text || shots.length ? [{ n: seqOf(e), at: seconds(p.timestamp ?? e.created_at), text, ...(shots.length && { pictures: shots }) }] : [];
}

// Повідомлення з подій; project — чат проєкту чи гілка: там видно лише надіслане інструментом post_message, а не звичайний текст сесії
export const chatMessages = (events: ChatEvent[], project: boolean): SavedMessage[] =>
	events.flatMap((e) => (e.payload?.type === "user" ? mine(e, project) : e.payload?.type === "assistant" ? theirs(e, project) : []));

const cut = (text: string) => (text.length > TEXT_MAX ? `${text.slice(0, TEXT_MAX)}…` : text);

function merge(saved: SavedMessage[], found: SavedMessage[]): SavedMessage[] {
	const all = new Map<string, SavedMessage>();
	for (const m of [...saved, ...found].sort((a, b) => a.n - b.n)) {
		const id = m.key ?? `${m.n}`;
		const first = all.get(id);
		// Виправлене повідомлення лишається на своєму місці
		all.set(id, { ...m, ...(first && { n: first.n, at: first.at }), text: cut(m.text) });
	}
	const kept: SavedMessage[] = [];
	let chars = 0;
	for (const m of [...all.values()].sort((a, b) => b.n - a.n).slice(0, KEPT)) {
		chars += m.text.length;
		if (kept.length && chars > KEPT_CHARS) break;
		kept.unshift(m);
	}
	return kept;
}

const oldest = (events: ChatEvent[]) => events.reduce((a, b) => (seqOf(b) < seqOf(a) ? b : a));

// Додає найновішу сторінку подій; якщо вона не дотягується до вже прочитаного, позначає прогалину
export function addRecent(old: History | undefined, { events, older }: Page, project: boolean): History {
	const saved = old && (old.v === VERSION ? old : { seq: 0, messages: old.messages.filter((m) => !m.key?.startsWith("user_")) }); // до версії 3 ключем був id автора
	if (!events.length) return saved ? { v: VERSION, ...saved } : { v: VERSION, seq: 0, messages: [] };
	const first = oldest(events);
	const until = saved?.seq ?? 0;
	const reaches = seqOf(first) <= until + 1;
	const gap = reaches ? saved?.gap : older ? { before: older, until: saved?.gap?.until ?? until, pages: 0 } : undefined;
	return { v: VERSION, seq: Math.max(until, ...events.map(seqOf)), messages: merge(saved?.messages ?? [], chatMessages(events, project)), ...(gap && { gap }) };
}

// Додає старішу сторінку, прочитану від history.gap. Порожня чи не старіша сторінка, ліміт сторінок або повна історія закривають прогалину.
export function addOlder(history: History, { events, older: next }: Page, project: boolean, newest: number): { history: History; oldest: number } {
	const { gap, ...rest } = history;
	const older = events.filter((e) => seqOf(e) < newest);
	if (!gap || !older.length) return { history: rest, oldest: newest };
	const first = oldest(older);
	const messages = merge(history.messages, chatMessages(older, project));
	const pages = gap.pages + 1;
	const more = next && seqOf(first) > gap.until + 1 && pages < GAP_PAGES && messages.length < KEPT;
	return { history: { ...rest, messages, ...(more && { gap: { before: next, until: gap.until, pages } }) }, oldest: seqOf(first) };
}

const PULL = /https:\/\/github\.com\/[\w.-]+\/[\w.-]+\/pull\/(\d{1,6})\b/g;
// Пул-реквести, на які посилався агент, найновіший перший
export const pullsIn = (messages: SavedMessage[]): number[] => [...new Set(messages.flatMap((m) => (m.me ? [] : [...m.text.matchAll(PULL)].map((x) => Number(x[1])))).reverse())];

// Чат перейшов на нову сесію, де номери подій починаються спочатку: попередні повідомлення лишаються перед ними
export function carried(old: History): History {
	return { ...(old.v && { v: old.v }), seq: 0, messages: old.messages.map((m) => ({ ...m, n: m.n - old.seq - 1 })) };
}
