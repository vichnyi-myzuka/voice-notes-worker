import { extractImages } from "../progress";
import { toMedia } from "./media";
import { DEVICE_SESSIONS_MAX } from "./device";
import type { CloudSessions, Device as DevicePort, DeviceReply, DeviceSession, ReplyOutcome } from "../../domain/agent";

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

export class CloudDevice implements DevicePort {
	constructor(private readonly deps: CloudDeviceDeps) {}

	async deviceSessions(): Promise<DeviceSession[]> {
		const sessions = await this.deps.cloud.list(DEVICE_SESSIONS_MAX);
		return sessions.map((s) => ({ id: toDeviceId(s.id), status: s.status, title: s.title }));
	}

	async deviceReply(deviceId: string): Promise<DeviceReply | undefined> {
		const id = fromDeviceId(deviceId);
		if (!id) return undefined;
		const [info, last] = await Promise.all([this.deps.cloud.info(id), this.deps.cloud.lastReply(id).catch(() => undefined)]);
		if (!info) return undefined;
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
		if (!id || !(await this.deps.cloud.info(id))) return "unknown";
		if (((await this.deps.cloud.lastReply(id))?.rev ?? 0) !== basedOn) return "stale";
		await this.deps.cloud.send(id, text);
		return "ok";
	}

	// Видалення з диктофона архівує сесію (як «Archive» у застосунку Claude)
	async remove(deviceId: string): Promise<void> {
		const id = fromDeviceId(deviceId);
		if (id) await this.deps.cloud.archive(id);
	}
}
