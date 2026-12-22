// Голос → текст: спільне для голосових з Telegram, шортката й диктофона.

// Слова, які Whisper часто псує в диктовці задач («Opus» → «опис», «воркер» → «ворки»): іде йому як initial_prompt.
export const VOICE_HINT = "Opus, Sonnet, Haiku, Sure, Сільпо, Google Calendar, Cloudflare MCP, воркер, агент, бот, репозиторій, pull request, Cloudflare, Telegram.";

// Фонова робота живе в waitUntil, а Cloudflare обриває її за ~30 с після відповіді вебхуку без жодного catch: у чаті тиша.
// Тому розпізнавання має власний дедлайн трохи нижче цього ліміту: за ним кидаємо помилку, і обробник встигає відповісти.
export const TRANSCRIBE_DEADLINE_MS = 22_000;
export class TranscribeTimeout extends Error {}

export function withDeadline<T>(work: Promise<T>, ms: number): Promise<T> {
	let timer: ReturnType<typeof setTimeout>;
	const deadline = new Promise<never>((_, reject) => {
		timer = setTimeout(() => reject(new TranscribeTimeout(`розпізнавання триває довше ${ms / 1000} с`)), ms);
	});
	return Promise.race([work, deadline]).finally(() => clearTimeout(timer));
}
