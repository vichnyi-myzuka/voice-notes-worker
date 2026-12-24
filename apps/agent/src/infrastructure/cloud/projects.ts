// СПАЙК (docs/cloud-sessions.md, «Спайк: проєкти»): проєкти claude.ai крізь той самий API сесій. Чат проєкту веде окрема сесія
// координатора з назвою `Project coordinator ("<назва>")`, гілки проєкту — сесії з parent_session_id координатора. Це видно з даних
// сесій, а не з документації: чи віддає ці сесії й поля наш вхід, і перевіряє спайк.

type Raw = Record<string, unknown>;
export type ProjectSession = { id: string; title: string; status?: string; origin?: string };
export type Project = ProjectSession & { name: string; threads: ProjectSession[] };
// fields — назви полів сесії у відповіді API (без значень): за ними видно, чим ще можна розрізняти сесії
export type ProjectsProbe = { total: number; fields: string[]; projects: Project[]; orphans: ProjectSession[]; others: number };

const COORDINATOR = /^Project coordinator \("(.+)"\)$/;
const PROJECT_ORIGIN = "claude-in-hearth";
const str = (v: unknown) => (typeof v === "string" && v ? v : undefined);
// `cse_…` і `session_…` — той самий id з різними префіксами
const bare = (id: string) => id.replace(/^(session_|cse_)/, "");

// Групує сесії за проєктами. orphans — гілки, чийого координатора у списку немає; others — кількість сесій поза проєктами.
export function groupProjects(sessions: Raw[]): ProjectsProbe {
	const fields = [...new Set(sessions.flatMap((s) => Object.keys(s)))].sort();
	const projects = new Map<string, Project>();
	const rest: { session: ProjectSession; parent?: string }[] = [];
	for (const s of sessions) {
		const id = str(s.id);
		if (!id || s.status === "archived" || s.session_status === "SESSION_STATUS_ARCHIVED") continue;
		const session: ProjectSession = { id, title: str(s.title) ?? id, status: str(s.status_bucket) ?? str(s.status), origin: str(s.origin) };
		const name = COORDINATOR.exec(session.title)?.[1];
		if (name) projects.set(bare(id), { ...session, name, threads: [] });
		else rest.push({ session, parent: str(s.parent_session_id) });
	}
	const orphans: ProjectSession[] = [];
	let others = 0;
	for (const { session, parent } of rest) {
		const project = parent ? projects.get(bare(parent)) : undefined;
		if (project) project.threads.push(session);
		else if (session.origin === PROJECT_ORIGIN) orphans.push(session);
		else others++;
	}
	return { total: sessions.length, fields, projects: [...projects.values()], orphans, others };
}

type Block = { type?: string; text?: string; name?: string; input?: { text?: unknown } };
type RawChatEvent = { sequence_num?: string | number; payload?: { type?: string; message?: { content?: unknown } } };
// post — повідомлення в чат проєкту (координатор пише туди лише інструментом post_message); text — звичайний текст сесії, у чаті його не видно
export type ChatLine = { rev: number; kind: "post" | "text"; text: string };

export function chatLines(events: RawChatEvent[]): ChatLine[] {
	return events
		.flatMap((e): ChatLine[] => {
			const content = e.payload?.type === "assistant" ? e.payload.message?.content : undefined;
			const rev = Number(e.sequence_num) || 0;
			return (Array.isArray(content) ? (content as Block[]) : []).flatMap((b): ChatLine[] => {
				if (b.type === "tool_use" && b.name?.endsWith("__post_message") && typeof b.input?.text === "string") return [{ rev, kind: "post", text: b.input.text }];
				return b.type === "text" && b.text?.trim() ? [{ rev, kind: "text", text: b.text.trim() }] : [];
			});
		})
		.sort((a, b) => a.rev - b.rev);
}

// rev — номер найновішої події будь-якого типу: усе, що більше за нього, з'явилося після надсилання
export type ProjectChat = { rev: number; lines: ChatLine[] };
export const projectChat = (events: RawChatEvent[]): ProjectChat => ({ rev: Math.max(0, ...events.map((e) => Number(e.sequence_num) || 0)), lines: chatLines(events) });
