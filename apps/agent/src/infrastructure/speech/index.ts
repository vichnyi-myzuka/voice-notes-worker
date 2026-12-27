// Голос настінної панелі: Google Cloud Text-to-Speech, голоси Chirp 3 HD. Ключ API (GOOGLE_TTS_KEY) іде в заголовку й назовні не потрапляє.
import type { Speech } from "../../domain/agent";

const URL_ = "https://texttospeech.googleapis.com/v1/text:synthesize";
// Панель програє саме 48 кГц
const RATE = 48_000;
const TIMEOUT_MS = 20_000;

export function googleSpeech(key: string | undefined): Speech | undefined {
	if (!key) return undefined;
	return {
		async say(text, voice) {
			const res = await fetch(URL_, {
				method: "POST",
				headers: { "x-goog-api-key": key, "content-type": "application/json" },
				body: JSON.stringify({
					input: { text },
					voice: { languageCode: "uk-UA", name: `uk-UA-Chirp3-HD-${voice}` },
					audioConfig: { audioEncoding: "LINEAR16", sampleRateHertz: RATE },
				}),
				signal: AbortSignal.timeout(TIMEOUT_MS),
			});
			// Текст помилки Google пояснює причину (ключ, оплата, ліміт); ключа в ньому немає
			if (!res.ok) throw new Error(`Google TTS ${res.status}: ${(await res.text()).slice(0, 300)}`);
			const { audioContent } = await res.json<{ audioContent?: string }>();
			if (!audioContent) throw new Error("Google TTS: порожня відповідь");
			return Uint8Array.from(atob(audioContent), (c) => c.charCodeAt(0)); // WAV, 16 біт, один канал
		},
	};
}
