import type { DeviceNews, Speech, SpokenReply } from "../../domain/agent";
import { TITLE_MAX, full, speakable } from "../../application/device";

// Настінна панель (vichnyi-myzuka/air) озвучує нові повідомлення агентів:
//   GET /device/news                                     → перший рядок кількість, далі `id<TAB>rev<TAB>id проєкту<TAB>назва`: останнє повідомлення кожного чату проєкту й гілки
//   GET /device/sessions/<id>/speech?rev=<rev>&voice=<v> → MP3 24 кГц: назва й початок повідомлення | 409 воно вже інше | 422 читати нічого
//   GET /device/speech?voice=<v>                         → MP3: проба голосу
// Збій ElevenLabs чи скінчилися кредити Cloudflare — 502.
export type SpeechAgent = { deviceNews?(): Promise<DeviceNews[]>; deviceSpoken?(id: string, rev: number): Promise<SpokenReply | "stale" | undefined> };

// Українські голоси з бібліотеки ElevenLabs (усталені, як-от Sarah, зникають 31.12.2026); id знає лише воркер
export const VOICES: Record<string, string> = {
	kateryna: "X1WtgMmQUBwtiAPn4j1P",
	vira: "nCqaTnIbLdME87OuQaZY",
	sofiia: "96XEXOjZRHooATdYA8FY",
	alex: "9Sj8ugvpK1DmcAXyvi3a",
	leonid: "eLDtXX7z65CuLasDRxrP",
	anton: "GVRiwBELe0czFUAJj0nX",
};
const SAMPLE = "Привіт! Так я читатиму повідомлення агентів: будильник готовий, пул-реквест відкрито.";
const text = (body: string, status = 200) => new Response(body, { status, headers: { "content-type": "text/plain; charset=utf-8", "cache-control": "no-store" } });

export async function news(agent: SpeechAgent): Promise<Response> {
	const items = (await agent.deviceNews?.()) ?? [];
	return text([String(items.length), ...items.map((n) => `${n.id}\t${n.rev}\t${n.project}\t${full(n.title, TITLE_MAX).replace(/\s+/g, " ")}`)].join("\n"));
}

export async function speech(agent: SpeechAgent, voices: Speech | undefined, params: URLSearchParams, id?: string): Promise<Response> {
	const voice = new Map(Object.entries(VOICES)).get(params.get("voice") ?? "kateryna");
	if (!voice) return text("unknown voice", 400);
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
	if (!voices) return text("no speech", 503);
	try {
		const mp3 = await voices.say(words, voice);
		return new Response(mp3, { headers: { "content-type": "audio/mpeg", "cache-control": "no-store", "content-length": String(mp3.byteLength) } });
	} catch (err) {
		console.error("device speech failed:", err);
		return text("speech failed", 502);
	}
}
