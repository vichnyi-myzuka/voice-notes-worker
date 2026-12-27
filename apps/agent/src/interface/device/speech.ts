import type { DeviceNews, Speech, SpokenReply } from "../../domain/agent";
import { TITLE_MAX, full, speakable } from "../../application/device";

// Настінна панель (vichnyi-myzuka/air) озвучує нові повідомлення агентів:
//   GET /device/news                                     → перший рядок кількість, далі `id<TAB>rev<TAB>id проєкту<TAB>назва`: останнє повідомлення кожного чату проєкту й гілки
//   GET /device/sessions/<id>/speech?rev=<rev>&voice=<v> → WAV 48 кГц: назва й початок повідомлення | 409 воно вже інше | 422 читати нічого
//   GET /device/speech?voice=<v>                         → WAV: проба голосу
// Без ключа Google — 503, збій Google — 502.
export type SpeechAgent = { deviceNews?(): Promise<DeviceNews[]>; deviceSpoken?(id: string, rev: number): Promise<SpokenReply | "stale" | undefined> };

export const VOICES = ["Kore", "Aoede", "Leda", "Charon", "Puck", "Orus"];
const SAMPLE = "Привіт! Так я читатиму повідомлення агентів: будильник готовий, пул-реквест відкрито.";
const text = (body: string, status = 200) => new Response(body, { status, headers: { "content-type": "text/plain; charset=utf-8", "cache-control": "no-store" } });

export async function news(agent: SpeechAgent): Promise<Response> {
	const items = (await agent.deviceNews?.()) ?? [];
	return text([String(items.length), ...items.map((n) => `${n.id}\t${n.rev}\t${n.project}\t${full(n.title, TITLE_MAX).replace(/\s+/g, " ")}`)].join("\n"));
}

export async function speech(agent: SpeechAgent, voices: Speech | undefined, params: URLSearchParams, id?: string): Promise<Response> {
	const voice = params.get("voice") ?? VOICES[0];
	if (!VOICES.includes(voice)) return text("unknown voice", 400);
	let words = SAMPLE;
	if (id !== undefined) {
		const rev = params.get("rev") ?? "";
		if (!/^\d{1,10}$/.test(rev)) return text("rev is required", 400);
		const reply = await agent.deviceSpoken?.(id, Number(rev));
		if (!reply) return text("unknown session", 404);
		if (reply === "stale") return text("stale", 409);
		const body = speakable(reply.text);
		if (!body) return text("nothing to say", 422);
		words = `${speakable(reply.title, TITLE_MAX)} ${body}`.trim();
	}
	if (!voices) return text("GOOGLE_TTS_KEY is not configured", 503);
	try {
		const wav = await voices.say(words, voice);
		return new Response(wav, { headers: { "content-type": "audio/wav", "cache-control": "no-store", "content-length": String(wav.byteLength) } });
	} catch (err) {
		console.error("device speech failed:", err);
		return text("speech failed", 502);
	}
}
