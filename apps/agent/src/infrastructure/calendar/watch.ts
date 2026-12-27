// Сповіщення Google Calendar: на кожен показаний календар — канал events.watch, і Google шле на address порожній запит, щойно там щось
// змінилося (https://developers.google.com/workspace/calendar/api/guides/push). Канал живе обмежений час і сам не продовжується, тож
// новий відкриваємо завчасно; якийсь час працюють обидва, зайвий сигнал не шкодить.
import { CalendarError, google, shownCalendars } from "./google";

export type Watch = { token: string; checked: number; channels: Record<string, number> }; // календар → коли спливає канал

const DAY = 86_400_000;
const CHECK_EVERY = 3_600_000;
const LIFE = 7 * DAY; // просимо стільки; Google може дати менше
const RENEW_BEFORE = DAY;

export const watchDue = (w: Watch | undefined, now: number) => !w || now - w.checked >= CHECK_EVERY;

export async function watchCalendars(access: string, address: string, { token, channels }: Pick<Watch, "token" | "channels">, now: number): Promise<Watch> {
	const calendars = await shownCalendars(access);
	const next: Record<string, number> = {};
	await Promise.all(
		calendars.map(async ({ id }) => {
			if (channels[id]) next[id] = channels[id];
			if ((channels[id] ?? 0) - now > RENEW_BEFORE) return;
			try {
				const body = { id: crypto.randomUUID(), type: "web_hook", address, token, expiration: String(now + LIFE) };
				const { expiration } = await google<{ expiration?: string }>(access, `/calendars/${encodeURIComponent(id)}/events/watch`, {}, { method: "POST", body });
				next[id] = Number(expiration) || now + DAY;
			} catch (err) {
				// Свята та інші чужі календарі сповіщень не мають: про них панель дізнається опитуванням
				const refused = err instanceof CalendarError && err.body.includes("pushNotSupportedForRequestedResource");
				if (refused) next[id] = now + LIFE;
				else console.error("calendar watch failed:", err);
			}
		}),
	);
	return { token, checked: now, channels: next };
}
