import type { ImageStorage } from "./images";

// Картинки, прикріплені агентом до повідомлень: настінна панель показує їх у чаті (docs/agent-chat.md, `/picture`). Файлів проєкту API
// сесій не віддає, тож їх надсилає хук плагіна agent (scripts/pictures.sh). id — номер виклику post_message і місце файлу в ньому:
// той самий id складає з подій сесії history.ts. Сам файл лежить як є, частинами: значення в сховищі DO — до 2 МБ.
export type PictureSize = { w: number; h: number };
type Meta = PictureSize & { parts: number; at: number };

export const PICTURE_TTL_MS = 30 * 24 * 3600_000;
export const PICTURES_KEPT = 200;
const PART = 1_000_000;
const META = "picture:";
const DATA = "picture-data:";

export class ChatPictures {
	constructor(
		private readonly storage: ImageStorage,
		private readonly now: () => number = Date.now,
	) {}

	// false — це не PNG і не JPEG
	async save(id: string, bytes: Uint8Array): Promise<boolean> {
		const size = pictureSize(bytes);
		if (!size) return false;
		const parts = Math.ceil(bytes.byteLength / PART);
		for (let i = 0; i < parts; i++) await this.storage.put(`${DATA}${id}:${i}`, bytes.slice(i * PART, (i + 1) * PART));
		await this.storage.put(META + id, { ...size, parts, at: this.now() } satisfies Meta);
		const all = [...(await this.storage.list<Meta>({ prefix: META }))].sort(([, a], [, b]) => b.at - a.at);
		for (const [i, [key, meta]] of all.entries()) if (i >= PICTURES_KEPT || this.now() - meta.at > PICTURE_TTL_MS) await this.#drop(key.slice(META.length), meta);
		return true;
	}

	async get(id: string): Promise<Uint8Array | undefined> {
		const meta = await this.storage.get<Meta>(META + id);
		if (!meta) return undefined;
		const parts = await Promise.all(Array.from({ length: meta.parts }, (_, i) => this.storage.get<Uint8Array>(`${DATA}${id}:${i}`)));
		if (parts.some((p) => !p)) return undefined;
		const all = new Uint8Array(parts.reduce((n, p) => n + p!.byteLength, 0));
		let at = 0;
		for (const p of parts) {
			all.set(p!, at);
			at += p!.byteLength;
		}
		return all;
	}

	// Розміри всіх збережених
	async sizes(): Promise<Map<string, PictureSize>> {
		return new Map([...(await this.storage.list<Meta>({ prefix: META }))].map(([key, { w, h }]) => [key.slice(META.length), { w, h }]));
	}

	async #drop(id: string, meta: Meta): Promise<void> {
		await this.storage.delete(META + id);
		for (let i = 0; i < meta.parts; i++) await this.storage.delete(`${DATA}${id}:${i}`);
	}
}

// Розмір PNG чи JPEG із заголовка, без декодування
export function pictureSize(b: Uint8Array): PictureSize | undefined {
	const view = new DataView(b.buffer, b.byteOffset, b.byteLength);
	const sized = (w: number, h: number) => (w && h ? { w, h } : undefined);
	if (b.length > 24 && view.getUint32(0) === 0x89504e47) return sized(view.getUint32(16), view.getUint32(20));
	if (b[0] !== 0xff || b[1] !== 0xd8) return undefined;
	// Сегменти до SOFn: C4, C8 і CC — таблиці, а не розмір
	for (let i = 2; i + 9 < b.length && b[i] === 0xff; ) {
		const marker = b[i + 1];
		if (marker === 0xff) i++;
		else if (marker >= 0xc0 && marker <= 0xcf && ![0xc4, 0xc8, 0xcc].includes(marker)) return sized(view.getUint16(i + 7), view.getUint16(i + 5));
		else i += 2 + view.getUint16(i + 2);
	}
	return undefined;
}
