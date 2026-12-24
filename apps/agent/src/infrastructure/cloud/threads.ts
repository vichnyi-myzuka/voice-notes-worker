import { lastPost, type ProjectEvent, type ProjectPost } from "./projects";

// Гілки проєкту claude.ai для диктофона (docs/cloud-sessions.md, «Гілки проєктів»). Кожна гілка — окрема сесія, але в списку сесій API
// її немає: id видно лише в подіях сесії координатора. Запитання гілка ставить карткою рішення (request_decision), про яку стан сесії мовчить.

const list = (content: unknown) => (Array.isArray(content) ? (content as Block[]) : []);
type Block = { type?: string; id?: string; name?: string; text?: string; tool_use_id?: string; content?: unknown; input?: Record<string, unknown> };

const plain = (content: unknown): string => (typeof content === "string" ? content : list(content).map((b) => b?.text ?? "").join("\n"));
const seq = (e: ProjectEvent) => Number(e.sequence_num) || 0;
const newestFirst = (events: ProjectEvent[]) => [...events].sort((a, b) => seq(b) - seq(a));

// Результати інструментів (start_thread, list_threads): `"session_id":"cse_…",…,"thread_id":"cmsg_…"` в одному об'єкті
const IN_RESULT = /"session_id":\s*"(?:cse|session)_(\w+)"[^{}]*"thread_id":\s*"cmsg_/g;
// Пробудження координатора: сама гілка або автор повідомлення в ній. Чужий текст там екранований, тож лапок і дужок не підробить.
const IN_WAKE = /<thread [^>]*\bsession_id="(?:cse|session)_(\w+)"|<message [^>]*\bfrom="agent"[^>]*\bauthor-id="(?:cse|session)_(\w+)"/g;

// id сесій гілок із подій координатора, найсвіжіші першими
export function threadIds(events: ProjectEvent[], coordinator: string): string[] {
	const ids = new Set<string>();
	for (const e of newestFirst(events)) {
		if (e.payload?.type !== "user") continue;
		const content = e.payload.message?.content;
		const found = [...list(content).filter((b) => b?.type === "tool_result").flatMap((b) => [...plain(b.content).matchAll(IN_RESULT)]), ...plain(content).matchAll(IN_WAKE)];
		for (const m of found) ids.add(`session_${m[1] ?? m[2]}`);
	}
	ids.delete(coordinator);
	return [...ids];
}

export type Card = { id: string; rev: number; question: string; options: { label: string; description?: string }[] };
// Прочитане з подій гілки: seq — найновіша врахована подія
export type ThreadLog = { seq: number; post?: ProjectPost; card?: Card };

// Позначка в нашій відповіді на картку: з нею картка для диктофона вже закрита, хоч Claude ще не встиг її прибрати
const answered = (id: string) => `картка=${id}`;
const CLOSED = /decision_id=(cmsg_\w+)|картка=(cmsg_\w+)/g;

const str = (v: unknown) => (typeof v === "string" ? v.trim() : "");

// Доповнює прочитане новою сторінкою подій. Картка лишається відкритою, доки її не закрили в застосунку, сам Claude (close_decision)
// чи відповідь із диктофона. Якщо між сторінками є пропуск, закриття могло загубитись, тож стару картку забуваємо.
export function advance(saved: ThreadLog | undefined, events: ProjectEvent[]): ThreadLog {
	if (events.length === 0) return saved ?? { seq: 0 };
	const seqs = events.map(seq);
	const cards = new Map<string, Card>(); // за id виклику
	const posted = new Map<string, string>(); // id виклику → id картки
	const closed = new Set<string>();
	for (const e of events) {
		const content = e.payload?.message?.content;
		if (e.payload?.type === "assistant") {
			for (const b of list(content)) {
				if (b?.type !== "tool_use") continue;
				if (b.name?.endsWith("__close_decision")) closed.add(str(b.input?.message_id));
				if (!b.name?.endsWith("__request_decision") || !b.id || !str(b.input?.question)) continue;
				const options = (Array.isArray(b.input?.options) ? (b.input.options as Record<string, unknown>[]) : []).filter((o) => str(o?.label));
				cards.set(b.id, { id: "", rev: seq(e), question: str(b.input?.question), options: options.map((o) => ({ label: str(o.label), ...(str(o.consequence) && { description: str(o.consequence) }) })) });
			}
		}
		if (e.payload?.type === "user") {
			for (const b of list(content)) {
				const id = b?.type === "tool_result" && b.tool_use_id && /"message_id":\s*"(cmsg_\w+)"/.exec(plain(b.content))?.[1];
				if (id) posted.set(b.tool_use_id!, id);
			}
			for (const m of plain(content).matchAll(CLOSED)) closed.add(m[1] ?? m[2]);
		}
	}
	const kept = saved?.card && Math.min(...seqs) <= saved.seq + 1 ? [saved.card] : [];
	const open = [...kept, ...[...cards].flatMap(([call, card]) => (posted.has(call) ? [{ ...card, id: posted.get(call)! }] : []))].filter((c) => !closed.has(c.id));
	const card = open.sort((a, b) => b.rev - a.rev)[0];
	const post = lastPost(events) ?? saved?.post;
	return { seq: Math.max(saved?.seq ?? 0, ...seqs), ...(post && { post }), ...(card && { card }) };
}

// Номер запиту для диктофона: з новим повідомленням після картки він інший, бо текст на екрані теж змінився
const later = (t: ThreadLog) => (t.post && t.card && t.post.rev > t.card.rev ? t.post : undefined);
export const isCard = (requestId: string) => requestId.startsWith("card:");
export const cardRequestId = (t: ThreadLog) => t.card && `card:${t.card.id}:${later(t)?.rev ?? 0}`;
// Повідомлення, надіслане вслід за карткою (зазвичай пояснення до неї)
export const cardNote = (t: ThreadLog) => later(t)?.text;

// Запис із диктофона в гілку: як і в чаті проєкту, самого тексту там не видно
export const threadMessage = (text: string) =>
	`${text}\n\n(Це голосове повідомлення власника з диктофона, розпізнане автоматично. У гілці його не видно: почни відповідь із нього самого, цитатою через «>», а далі відповідай коротко, бо диктофон має малий екран.)`;

// Відповідь на картку: назва вибраного варіанта, розпізнаний голос або undefined, коли картку пропустили (Deny)
export function cardMessage(reply: string | number | undefined, card: Card): string {
	const [text, how] =
		typeof reply === "number" ? [card.options[reply].label, "Це точний вибір варіанта в меню: закрий картку через close_decision з ним і продовжуй."]
		: reply === undefined ? ["Пропустити", "Жодного варіанта не вибрано, згоди нема: закрий картку через close_decision без chose і нічого з неї не роби."]
		: [reply, "Голос розпізнано автоматично. Якщо ясно, який варіант вибрано, закрий картку через close_decision і продовжуй. Якщо ні, коротко перепитай."];
	return `${text}\n\n(Це відповідь власника з диктофона на твою картку рішення «${card.question}», ${answered(card.id)}. ${how} У гілці цієї відповіді не видно: почни своє повідомлення з неї, цитатою через «>».)`;
}
