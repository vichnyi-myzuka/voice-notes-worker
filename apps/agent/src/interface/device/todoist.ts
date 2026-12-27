import { safeEqual } from "@voice-notes/core";
import type { DeviceEnv } from "../../env";
import type { CloudLive } from "../../infrastructure/cloud";

// Вебхук Todoist (повз Access і без x-secret: захищає підпис): щось змінилося в задачах, настінна панель має їх перечитати.
// Самих задач воркер не бере й не зберігає: шлюз панелі читає їх зі своїм токеном.
export const TODOIST_NOTIFY_PATH = "/device/todoist/changed";
const BODY_MAX = 1_000_000;

// X-Todoist-Hmac-SHA256: base64 від HMAC-SHA256 тіла за client secret застосунку
async function signature(body: string, secret: string): Promise<string> {
	const key = await crypto.subtle.importKey("raw", new TextEncoder().encode(secret), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
	return btoa(String.fromCharCode(...new Uint8Array(await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(body)))));
}

export async function todoistNotified(req: Request, env: DeviceEnv, live: Pick<CloudLive, "tell">): Promise<Response> {
	const reply = (error: string, status: number) => Response.json({ error }, { status });
	if (req.method !== "POST") return reply("method not allowed", 405);
	if (!env.TODOIST_CLIENT_SECRET) return reply("TODOIST_CLIENT_SECRET is not configured", 503);
	const sent = req.headers.get("x-todoist-hmac-sha256");
	if (!sent || Number(req.headers.get("content-length") ?? 0) > BODY_MAX) return reply("forbidden", 403);
	if (!(await safeEqual(sent, await signature(await req.text(), env.TODOIST_CLIENT_SECRET)))) return reply("forbidden", 403);
	await live.tell({ type: "tasks" });
	return Response.json({ ok: true });
}
