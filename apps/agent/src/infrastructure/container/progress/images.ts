import { downloadTelegramFile, tg, type BotEnv } from "@voice-notes/core";
import type { ImageRef } from "../../../domain/agent";
import type { OutImage } from "../../../application/progress";
import type { PromptFile } from "../opencode";

// Зображення між Telegram і агентом.
// Вхід: фото від власника завантажується з Telegram і йде в OpenCode як вкладення (data:-посилання), тож модель бачить саме зображення.
// Вихід: агент вказує в підсумку `![підпис](/шлях/до/файлу.png)` (чи https-адресу), воркер забирає файл із контейнера й шле в чат фото (gif — як анімацію).

function toBase64(buf: ArrayBuffer): string {
	const bytes = new Uint8Array(buf);
	let binary = "";
	for (let i = 0; i < bytes.length; i += 0x8000) binary += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
	return btoa(binary);
}

// Завантажує фото з Telegram (getFile ≤ 20 МБ) і готує вкладення для OpenCode.
export async function loadImages(env: BotEnv, refs: ImageRef[]): Promise<PromptFile[]> {
	const files: PromptFile[] = [];
	for (const [i, ref] of refs.entries()) {
		const { data } = await downloadTelegramFile(env, ref.fileId);
		const ext = ref.mime.split("/")[1]?.replace("jpeg", "jpg") || "jpg";
		files.push({ uri: `data:${ref.mime};base64,${toBase64(data)}`, name: `telegram-${i + 1}.${ext}` });
	}
	return files;
}

// gif шлемо як анімацію (sendAnimation), інакше Telegram показує його нерухомим фото. Для https-адреси дивимось на шлях без query.
function isGif(source: string): boolean {
	if (!/^https:/i.test(source)) return /\.gif$/i.test(source);
	try {
		return /\.gif$/i.test(new URL(source).pathname);
	} catch {
		return false;
	}
}

// Шле зображення в чат (тема threadId, якщо є). Файл з контейнера читає read (undefined — недоступний): такий пропускається.
export async function sendImages(env: BotEnv, chat: number, images: OutImage[], read: (path: string) => Promise<Uint8Array | undefined>, threadId?: number): Promise<void> {
	for (const image of images) {
		try {
			const caption = image.caption.slice(0, 1024);
			const gif = isGif(image.source);
			const method = gif ? "sendAnimation" : "sendPhoto";
			const field = gif ? "animation" : "photo";
			if (/^https:/i.test(image.source)) {
				const common = { chat_id: chat, caption, ...(threadId && { message_thread_id: threadId }) };
				if (gif) await tg(env, method, { ...common, animation: image.source });
				else await tg(env, method, { ...common, photo: image.source });
				continue;
			}
			const bytes = await read(image.source);
			if (!bytes) {
				console.error(`image skipped (not readable): ${image.source}`);
				continue;
			}
			const form = new FormData();
			form.set("chat_id", String(chat));
			if (threadId) form.set("message_thread_id", String(threadId));
			if (caption) form.set("caption", caption);
			form.set(field, new Blob([bytes]), image.source.split("/").pop() ?? "image.png");
			await tg(env, method, form);
		} catch (err) {
			console.error("send image failed:", err);
		}
	}
}
