import { extractImages } from "../progress";
import { toMedia } from "./media";
import { DEVICE_SESSIONS_MAX } from "./device";
import { display } from "./oled";
import type { AnswerOutcome, ChatMessage, CloudAsk, CloudSessionInfo, CloudSessions, CloudThread, Device as DevicePort, DeviceNews, DeviceReply, DeviceSession, ReplyOutcome, SpokenReply } from "../../domain/agent";

// Диктофон дивиться на хмарні сесії Claude: список, стан, відповідь і rev беруться з самого Claude, воркер нічого не зберігає.
// Картинка — перше https-зображення у відповіді, інакше остання, яку сесія надіслала сама (/device/cloud/media, interface/cloud/media.ts).
export type CloudDeviceDeps = {
	cloud: CloudSessions;
	fetchImage: (url: string) => Promise<Uint8Array | undefined>;
};

// Диктофон приймає id лише з [a-z0-9-]: id сесії Claude (`session_` + base62) кодується без втрат — велика літера X стає `-x`.
const PREFIX = "session_";
export function toDeviceId(sessionId: string): string {
	return sessionId.replace(/^(session_|cse_)/, "").replace(/[A-Z]/g, (c) => `-${c.toLowerCase()}`);
}
export function fromDeviceId(deviceId: string): string | undefined {
	const raw = deviceId.replace(/-([a-z])/g, (_, c: string) => c.toUpperCase());
	return /^[A-Za-z0-9]{8,40}$/.test(raw) ? `${PREFIX}${raw}` : undefined;
}

// Другий рядок у списку панелі: запитання, підсумок від Claude або початок останнього повідомлення
const listed = ({ at, line, prs, ask, post }: CloudSessionInfo & Pick<CloudThread, "post">) => {
	const said = ask?.text.split(/ 1\) | --- /)[0] || line || post?.text;
	return { ...(at && { at }), ...(said && { line: said }), ...(prs && { prs }) };
};

const imageUrl = (text: string) => extractImages(text).images.find((image) => /^https:\/\//i.test(image.source))?.source;

// Запит дозволу має власний rev (хеш request_id, старший біт відділяє його від номерів подій): диктофон бачить його як новий текст,
// а відповідь із based_on діє лише на той запит, який був на екрані.
export function askRev(requestId: string): number {
	let h = 0x811c9dc5;
	for (const ch of requestId) h = Math.imul(h ^ ch.charCodeAt(0), 0x01000193) >>> 0;
	return (h | 0x80000000) >>> 0;
}

const revOf = ({ requestId, question }: CloudAsk) => askRev(question?.step ? `${requestId}#${question.step}` : requestId);

// Дозволити з диктофона можна лише те, що видно повністю: якщо для екрана текст обрізано чи змінено (розмітка, емодзі) — лише відхилити.
export const ASK_MAX = 400;
const squash = (s: string) => s.replace(/\s+/g, "");
const fullyShown = (text: string) => squash(display(text, ASK_MAX)) === squash(text);
const askKind = (ask: CloudAsk): "allow" | "deny" => (ask.allowable && fullyShown(ask.text) ? "allow" : "deny");

// Що з цього видно на екрані: запит, якщо він є, інакше остання відповідь
type Seen = { id: string; info: CloudSessionInfo; last?: { rev: number; text: string }; image?: Uint8Array; kind?: "project" | "thread" };
function shown({ info, last, image, kind }: Seen): DeviceReply {
	const mark = { ...(kind === "project" && { project: true as const }), ...(kind === "thread" && { thread: true as const }) };
	if (info.ask) return { rev: revOf(info.ask), status: info.status, text: info.ask.text, media: false, ask: askKind(info.ask), ...(info.ask.question && { options: info.ask.question.options }), ...mark };
	return { rev: last?.rev ?? 0, status: info.status, text: last?.text ?? "", media: !!(last && (image || imageUrl(last.text))), ...mark };
}

export class CloudDevice implements DevicePort {
	constructor(private readonly deps: CloudDeviceDeps) {}

	async deviceSessions(): Promise<DeviceSession[]> {
		const sessions = await this.deps.cloud.list(DEVICE_SESSIONS_MAX);
		return sessions.map((s) => ({ id: toDeviceId(s.id), status: s.status, title: s.title, ...(s.asks && { asks: true }), ...listed(s) }));
	}

	// Проєкти в порядку додавання. У переліку проєкт працює, якщо працює його чат чи хоч одна гілка; ask — коли питає сам чат або,
	// якщо ніхто не працює, якась гілка. Координатор часто «чекає на людину» й без запиту дозволу, тому asks лише за справжнім запитом.
	// Проєкт, чию сесію Claude не віддав, лишається в списку: його можна відкрити ще раз.
	async deviceProjects(): Promise<DeviceSession[]> {
		const projects = await this.deps.cloud.projects();
		return Promise.all(
			projects.map(async ({ id, name }) => {
				const [chat, threads] = await Promise.all([this.deps.cloud.info(id).catch(() => undefined), this.deps.cloud.threads(id, true).catch((): CloudThread[] => [])]);
				const working = threads.some((t) => t.status === "working");
				const asks = chat?.ask || (chat?.status !== "working" && !working && threads.some((t) => t.asks));
				return { id: toDeviceId(id), status: working ? "working" : (chat?.status ?? "stopped"), title: name, ...(asks && { asks: true }) };
			}),
		);
	}

	// Чат проєкту і його гілки, кожне лише зі своїм станом: спершу ті, що питають, далі свіжіші, внизу ті, де роботу зроблено (позначених завершеними тут уже нема)
	async deviceThreads(deviceId: string): Promise<DeviceSession[] | undefined> {
		const { id, project } = (await this.find(deviceId)) ?? {};
		if (!id || !project) return undefined;
		const [chat, threads] = await Promise.all([this.deps.cloud.info(id).catch(() => undefined), this.deps.cloud.threads(id, false)]);
		const order = (t: CloudThread) => (t.asks ? 0 : t.done ? 2 : 1);
		const sorted = [...threads].sort((a, b) => order(a) - order(b) || (b.at ?? "").localeCompare(a.at ?? ""));
		return [
			{ id: toDeviceId(id), status: chat?.status ?? "stopped", title: "Project chat", ...(chat?.ask && { asks: true }), ...(chat && listed(chat)) },
			...sorted.map((t) => ({ id: toDeviceId(t.id), status: t.status, title: t.title, ...(t.asks && { asks: true }), ...listed(t) })),
		];
	}

	// Сесія за id з диктофона. Чат проєкту міг перезапуститися з новою сесією, поки на екрані лишався старий id: тоді це нова сесія.
	private async find(deviceId: string): Promise<{ id: string; project: boolean } | undefined> {
		const id = fromDeviceId(deviceId);
		if (!id) return undefined;
		const project = (await this.deps.cloud.projects()).find((p) => p.id === id || p.was?.includes(id));
		return { id: project?.id ?? id, project: !!project };
	}

	// Сесія, чат проєкту чи гілка: стан із запитом, якщо він є, і останній текст
	private async look(deviceId: string): Promise<Seen | undefined> {
		const found = await this.find(deviceId);
		if (!found) return undefined;
		const { id, project } = found;
		const [seen, image] = await Promise.all([this.read(id, project), this.deps.cloud.image(id).catch(() => undefined)]);
		return seen && { ...seen, ...(image && { image }) };
	}

	private async read(id: string, project: boolean): Promise<Seen | undefined> {
		const thread = project ? undefined : await this.deps.cloud.thread(id);
		if (thread) return { id, info: thread, last: thread.post, kind: "thread" };
		const [info, last] = await Promise.all([this.deps.cloud.info(id), (project ? this.deps.cloud.projectPost(id) : this.deps.cloud.lastReply(id)).catch(() => undefined)]);
		return info && { id, info, last, ...(project && { kind: "project" as const }) };
	}

	// Останнє повідомлення (чи питання) кожного чату проєкту й гілки: панель сама вирішує, що з цього нове. Проєкт, якого Claude не
	// віддав, пропускаємо до наступного разу.
	async deviceNews(): Promise<DeviceNews[]> {
		const { cloud } = this.deps;
		const lists = await Promise.all(
			(await cloud.projects()).map(async ({ id, name }): Promise<DeviceNews[]> => {
				const project = toDeviceId(id);
				try {
					const [info, last, threads] = await Promise.all([cloud.info(id), cloud.projectPost(id), cloud.threads(id, true)]);
					const chat = info ? [{ id: project, rev: shown({ id, info, last }).rev, project, title: name }] : [];
					return [...chat, ...threads.map((t) => ({ id: toDeviceId(t.id), rev: shown({ id: t.id, info: t, last: t.post }).rev, project, title: t.title }))];
				} catch (err) {
					console.error(`device news ${id}:`, err);
					return [];
				}
			}),
		);
		return lists.flat().filter((n) => n.rev > 0);
	}

	// Що прочитати вголос; "stale" — у сесії вже інше повідомлення
	async deviceSpoken(deviceId: string, rev: number): Promise<SpokenReply | "stale" | undefined> {
		const seen = await this.look(deviceId);
		if (!seen) return undefined;
		const reply = shown(seen);
		if (reply.rev !== rev) return "stale";
		return { text: reply.text };
	}

	async deviceReply(deviceId: string): Promise<DeviceReply | undefined> {
		const seen = await this.look(deviceId);
		return seen && shown(seen);
	}

	async deviceChat(deviceId: string): Promise<ChatMessage[] | undefined> {
		const found = await this.find(deviceId);
		return found && this.deps.cloud.chat(found.id);
	}

	async devicePicture(id: string): Promise<Uint8Array | undefined> {
		return this.deps.cloud.picture(id);
	}

	async deviceMedia(deviceId: string): Promise<Uint8Array | undefined> {
		const seen = await this.look(deviceId);
		if (!seen?.last) return undefined;
		const url = imageUrl(seen.last.text);
		if (!url) return seen.image;
		try {
			const bytes = await this.deps.fetchImage(url);
			return (bytes && (await toMedia(bytes))) ?? seen.image;
		} catch (err) {
			console.error(`device media ${url}:`, err);
			return seen.image;
		}
	}

	// Уточнення голосом іде в сесію, лише якщо агент не написав нового з того, що бачив диктофон (rev = basedOn). У чаті проєкту йде
	// кілька справ одразу, тож нове повідомлення там не робить запис застарілим.
	async deviceResume(deviceId: string, text: string, basedOn: number, typed = false): Promise<ReplyOutcome> {
		const { cloud } = this.deps;
		const seen = await this.look(deviceId);
		if (!seen) return "unknown";
		const { id } = seen;
		if (seen.kind === "project") return await cloud.tellProject(id, text, typed), "ok";
		if (shown(seen).rev !== basedOn) return "stale";
		// На екрані питання агента: сесія стоїть, доки не отримає відповідь саме на нього, звичайна репліка її не зрушить
		const ask = seen.info.ask;
		if (ask?.question) return (await cloud.answerQuestion(id, ask.requestId, ask.question.step, text)) === "ok" ? "ok" : "stale";
		await (seen.kind === "thread" ? cloud.tellThread(id, text, typed) : cloud.send(id, text));
		return "ok";
	}

	// Allow / Deny на запит, який був на екрані (basedOn — його rev). Deny на картку рішення пропускає її без вибору.
	async deviceAnswer(deviceId: string, allow: boolean, basedOn: number): Promise<AnswerOutcome> {
		const seen = await this.look(deviceId);
		if (!seen) return "unknown";
		const { id } = seen;
		const { ask } = seen.info;
		if (!ask || revOf(ask) !== basedOn) return "stale";
		if (allow && askKind(ask) !== "allow") return "unsupported";
		return this.deps.cloud.answer(id, ask.requestId, allow);
	}

	// Варіант відповіді на питання, яке було на екрані
	async deviceChoose(deviceId: string, option: number, basedOn: number): Promise<AnswerOutcome> {
		const seen = await this.look(deviceId);
		if (!seen) return "unknown";
		const { id } = seen;
		const { ask } = seen.info;
		if (!ask?.question || revOf(ask) !== basedOn) return "stale";
		return this.deps.cloud.answerQuestion(id, ask.requestId, ask.question.step, option);
	}

	// Видалення з диктофона архівує сесію (як «Archive» у застосунку Claude)
	async remove(deviceId: string): Promise<void> {
		const id = fromDeviceId(deviceId);
		if (id) await this.deps.cloud.archive(id);
	}
}
