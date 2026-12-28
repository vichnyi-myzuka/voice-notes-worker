import type { Llm } from "@voice-notes/core";
import { TRANSCRIBE_DEADLINE_MS, TranscribeTimeout, withDeadline } from "../../application/voice";

export const text = (body: string, status = 200) => new Response(body, { status, headers: { "content-type": "text/plain; charset=utf-8", "cache-control": "no-store" } });

export type Audio = { data: ArrayBuffer; type: string };

// Запис із поля audio (multipart); Response — чому його нема
export async function readAudio(req: Request): Promise<Audio | Response> {
	if (!(req.headers.get("content-type") ?? "").startsWith("multipart/form-data")) return text("multipart/form-data or text/plain expected", 400);
	const audio = (await req.formData().catch(() => null))?.get("audio");
	if (!audio || typeof audio === "string") return text("missing audio field", 400);
	const data = await audio.arrayBuffer();
	return data.byteLength === 0 ? text("empty audio", 400) : { data, type: audio.type || "audio/ogg" };
}

export async function hear(llm: Llm, audio: Audio, hint: string): Promise<string | Response> {
	try {
		const spoken = (await withDeadline(llm.transcribe(audio.data, audio.type, hint), TRANSCRIBE_DEADLINE_MS)).trim();
		return spoken || text("empty transcript", 422);
	} catch (err) {
		console.error("device transcribe failed:", err);
		return text(err instanceof TranscribeTimeout ? "transcribe timeout" : "transcribe failed", err instanceof TranscribeTimeout ? 504 : 502);
	}
}
