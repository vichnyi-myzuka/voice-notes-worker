// Голос настінної панелі: ElevenLabs через Cloudflare AI Gateway. Ключа немає: Cloudflare списує кредити акаунта (Unified Billing).
import type { Speech } from "../../domain/agent";

const MODEL = "elevenlabs/eleven-flash-v2-5";
const TIMEOUT_MS = 20_000;

// Каталог чужих моделей ширший за типи Ai, тож описуємо лише потрібне
type Runner = { run(model: string, input: Record<string, unknown>, options: { gateway: { id: string } }): Promise<unknown> };
type Answer = { audio?: string; result?: { audio?: string } };

export function elevenSpeech(ai: Pick<Ai, "run">): Speech {
	return {
		async say(text, voice) {
			const input = { text, voice_id: voice, language_code: "uk", output_format: "mp3_24000_48" };
			const answer = (await (ai as unknown as Runner).run(MODEL, input, { gateway: { id: "default" } })) as Answer;
			// Відповідь — адреса готового файлу
			const url = answer.result?.audio ?? answer.audio;
			if (!url?.startsWith("https://")) throw new Error("ElevenLabs: у відповіді немає аудіо");
			const res = await fetch(url, { signal: AbortSignal.timeout(TIMEOUT_MS) });
			if (!res.ok) throw new Error(`ElevenLabs: аудіо ${res.status}`);
			return new Uint8Array(await res.arrayBuffer());
		},
	};
}
