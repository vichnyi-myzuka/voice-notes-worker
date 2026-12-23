import { safeEqual, type Llm } from "@voice-notes/core";
import type { CloudSessions } from "../../domain/agent";
import { startCloudTask, type KnownRepo } from "../../application/task";
import { TRANSCRIBE_DEADLINE_MS, TranscribeTimeout, VOICE_HINT, withDeadline } from "../../application/voice";
import type { ChatEnv } from "../../env";

// Запис з iPhone Shortcut → хмарна сесія Claude. Shortcut чекає відповіді (Whisper, роутер і створення сесії — кілька секунд)
// і отримує посилання на сесію текстом: його можна одразу відкрити дією «Open URL». Повз Access (ADR 0003), захист — x-secret.
//
//   POST /shortcut  (x-secret: SHORTCUT_SECRET; сирий аудіофайл або multipart з полем audio; ?text=… — задача текстом)
//     → 200 text/plain: посилання на сесію | 422 голос не розібрано | 504 Whisper не встиг
export const SHORTCUT_PATH = "/shortcut";

export type ShortcutDeps = { llm: Llm; repos: KnownRepo[]; cloud: Pick<CloudSessions, "create"> };

const text = (body: string, status = 200) => new Response(body, { status, headers: { "content-type": "text/plain; charset=utf-8", "cache-control": "no-store" } });

export async function handleShortcut(req: Request, env: Pick<ChatEnv, "SHORTCUT_SECRET">, deps: ShortcutDeps): Promise<Response> {
	if (req.method !== "POST") return text("method not allowed", 405);
	if (!env.SHORTCUT_SECRET) return text("SHORTCUT_SECRET is not configured", 503);
	if (!(await safeEqual(req.headers.get("x-secret") ?? "", env.SHORTCUT_SECRET))) return text("unauthorized", 401);

	let task = new URL(req.url).searchParams.get("text")?.trim() ?? "";
	if (!task) {
		let body: ArrayBuffer;
		if ((req.headers.get("content-type") ?? "").startsWith("multipart/form-data")) {
			const audio = (await req.formData()).get("audio");
			if (!audio || typeof audio === "string") return text("missing audio field", 400);
			body = await audio.arrayBuffer();
		} else {
			body = await req.arrayBuffer();
		}
		if (body.byteLength === 0) return text("empty body", 400);
		try {
			task = (await withDeadline(deps.llm.transcribe(body, "audio/mp4", VOICE_HINT), TRANSCRIBE_DEADLINE_MS)).trim();
		} catch (err) {
			if (err instanceof TranscribeTimeout) return text("Whisper не встиг, запиши ще раз.", 504);
			throw err;
		}
		if (!task) return text("Не розібрав голос, запиши ще раз.", 422);
	}
	const started = await startCloudTask(deps.llm, deps.repos, deps.cloud, task);
	console.log(`shortcut → cloud session ${started.id ?? "?"} repo=${started.repo ?? "-"} title=${JSON.stringify(started.title)}`);
	if (!started.url) return text(`Сесію створено, але без посилання (${started.id ?? "id невідомий"}).`, 502);
	return text(started.url);
}
