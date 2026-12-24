import { extractImages } from "../progress";
import { toMedia } from "./media";
import { DEVICE_SESSIONS_MAX } from "./device";
import { display } from "./oled";
import type { AnswerOutcome, CloudAsk, CloudSessions, Device as DevicePort, DeviceReply, DeviceSession, ReplyOutcome } from "../../domain/agent";

// Диктофон дивиться на хмарні сесії Claude: список, стан, відповідь і rev беруться з самого Claude, воркер нічого не зберігає.
// Картинка — перше https-зображення у відповіді (файли з VM сесії воркеру недоступні).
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

const imageUrl = (text: string) => extractImages(text).images.find((image) => /^https:\/\//i.test(image.source))?.source;

// Запит дозволу має власний rev (хеш request_id, старший біт відділяє його від номерів подій): диктофон бачить його як новий текст,
// а відповідь із based_on діє лише на той запит, який був на екрані.
export function askRev(requestId: string): number {
	let h = 0x811c9dc5;
	for (const ch of requestId) h = Math.imul(h ^ ch.charCodeAt(0), 0x01000193) >>> 0;
	return (h | 0x80000000) >>> 0;
}

// Дозволити з диктофона можна лише те, що видно повністю: якщо для екрана текст обрізано чи змінено (розмітка, емодзі) — лише відхилити.
export const ASK_MAX = 400;
const squash = (s: string) => s.replace(/\s+/g, "");
const fullyShown = (text: string) => squash(display(text, ASK_MAX)) === squash(text);
const askKind = (ask: CloudAsk): "allow" | "deny" => (ask.allowable && fullyShown(ask.text) ? "allow" : "deny");

export class CloudDevice implements DevicePort {
	constructor(private readonly deps: CloudDeviceDeps) {}

	async deviceSessions(): Promise<DeviceSession[]> {
		const sessions = await this.deps.cloud.list(DEVICE_SESSIONS_MAX);
		return sessions.map((s) => ({ id: toDeviceId(s.id), status: s.status, title: s.title, ...(s.asks && { asks: true }) }));
	}

	async deviceReply(deviceId: string): Promise<DeviceReply | undefined> {
		const id = fromDeviceId(deviceId);
		if (!id) return undefined;
		const [info, last] = await Promise.all([this.deps.cloud.info(id), this.deps.cloud.lastReply(id).catch(() => undefined)]);
		if (!info) return undefined;
		if (info.ask) return { rev: askRev(info.ask.requestId), status: info.status, text: info.ask.text, media: false, ask: askKind(info.ask) };
		return { rev: last?.rev ?? 0, status: info.status, text: last?.text ?? "", media: !!(last && imageUrl(last.text)) };
	}

	async deviceMedia(deviceId: string): Promise<Uint8Array | undefined> {
		const id = fromDeviceId(deviceId);
		const last = id ? await this.deps.cloud.lastReply(id).catch(() => undefined) : undefined;
		const url = last && imageUrl(last.text);
		if (!url) return undefined;
		try {
			const bytes = await this.deps.fetchImage(url);
			return bytes && (await toMedia(bytes));
		} catch (err) {
			console.error(`device media ${url}:`, err);
			return undefined;
		}
	}

	// Уточнення голосом іде в сесію, лише якщо агент не написав нового з того, що бачив диктофон (rev = basedOn).
	async deviceResume(deviceId: string, text: string, basedOn: number): Promise<ReplyOutcome> {
		const id = fromDeviceId(deviceId);
		const reply = id && (await this.deviceReply(deviceId));
		if (!id || !reply) return "unknown";
		if (reply.rev !== basedOn) return "stale";
		await this.deps.cloud.send(id, text);
		return "ok";
	}

	// Allow / Deny на запит, який був на екрані (basedOn — його rev)
	async deviceAnswer(deviceId: string, allow: boolean, basedOn: number): Promise<AnswerOutcome> {
		const id = fromDeviceId(deviceId);
		const info = id ? await this.deps.cloud.info(id) : undefined;
		if (!id || !info) return "unknown";
		if (!info.ask || askRev(info.ask.requestId) !== basedOn) return "stale";
		if (allow && askKind(info.ask) !== "allow") return "unsupported";
		return this.deps.cloud.answer(id, info.ask.requestId, allow);
	}

	// Видалення з диктофона архівує сесію (як «Archive» у застосунку Claude)
	async remove(deviceId: string): Promise<void> {
		const id = fromDeviceId(deviceId);
		if (id) await this.deps.cloud.archive(id);
	}
}
