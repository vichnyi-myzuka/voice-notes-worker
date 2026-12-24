import { safeEqual, tgSendMessage, type TgMessage } from "@voice-notes/core";
import type { ChatEnv } from "../../env";

// Старий агент (бот у Telegram і контейнер OpenCode) вимкнено: агенти працюють у хмарних сесіях Claude (docs/cloud-sessions.md).
// Вебхуки відповідають 200, щоб Telegram і GitHub не повторювали доставку; жоден запит не будить контейнер. Код і дані
// (Durable Object AgentSession, знімок диска) поки лишаються: повернути старе можна відкотом цього PR.
export const RETIRED_TEXT = "Цей бот більше не запускає агентів. Вони тепер у застосунку Claude: https://claude.ai/code";

export async function handleRetiredTelegram(req: Request, env: ChatEnv): Promise<Response> {
	if (!env.BOT_TOKEN || !env.TG_WEBHOOK_SECRET || !(await safeEqual(req.headers.get("x-telegram-bot-api-secret-token") ?? "", env.TG_WEBHOOK_SECRET))) return new Response("Forbidden", { status: 403 });
	const { message } = await req.json<{ message?: TgMessage }>().catch(() => ({ message: undefined }));
	// Лише на повідомлення власника в приваті; службові про теми (від самого бота) й канал — мовчки
	if (message?.chat.type === "private" && !!env.TG_OWNER_ID && String(message.from?.id) === env.TG_OWNER_ID) {
		await tgSendMessage({ BOT_TOKEN: env.BOT_TOKEN }, message.chat.id, RETIRED_TEXT).catch((err: unknown) => console.error("retired bot reply failed:", err));
	}
	return new Response("ok");
}

export const retiredWebhook = () => new Response("ok");
export const retiredPage = () => new Response("Старий агент вимкнено. Сесії: https://claude.ai/code", { status: 410, headers: { "content-type": "text/plain; charset=utf-8" } });
