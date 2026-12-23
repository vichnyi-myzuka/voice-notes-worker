import { safeEqual } from "@voice-notes/core";
import type { CloudEnv, McpEnv } from "../../env";

// MCP Sure для хмарних сесій Claude: плагін `agent` (plugins/agent/.mcp.json) підключає `${AGENT_URL}/device/cloud/mcp/sure`,
// а воркер пересилає запит на SURE_MCP_URL зі своїми секретами (Bearer і Service Token Cloudflare Access). Сесія секретів не бачить:
// її запит підписує x-secret проксі Anthropic (network secret середовища, той самий CLOUD_HOOK_SECRET, що й для хука Stop).
// Шлях під /device/*, тож повз Access (ADR 0003). Тіло й відповідь (JSON чи SSE) ідуть потоком як є.
export const CLOUD_MCP_PATH = "/device/cloud/mcp/";

// Заголовки MCP (Streamable HTTP), які має бачити сервер, і які повертаються клієнтові
const FORWARD = ["content-type", "accept", "mcp-session-id", "mcp-protocol-version", "last-event-id"];
const BACK = ["content-type", "mcp-session-id", "cache-control"];

export async function handleCloudMcp(req: Request, env: CloudEnv & McpEnv): Promise<Response> {
	if (!env.CLOUD_HOOK_SECRET) return new Response("CLOUD_HOOK_SECRET is not configured", { status: 503 });
	if (!(await safeEqual(req.headers.get("x-secret") ?? "", env.CLOUD_HOOK_SECRET))) return new Response("forbidden", { status: 403 });
	const name = new URL(req.url).pathname.slice(CLOUD_MCP_PATH.length);
	if (name !== "sure") return new Response("unknown MCP server", { status: 404 });
	if (!env.SURE_MCP_URL || !env.SURE_MCP_TOKEN) return new Response("Sure is not configured", { status: 503 });

	const headers = new Headers({ authorization: `Bearer ${env.SURE_MCP_TOKEN}` });
	for (const h of FORWARD) {
		const v = req.headers.get(h);
		if (v) headers.set(h, v);
	}
	if (env.SURE_ACCESS_CLIENT_ID && env.SURE_ACCESS_CLIENT_SECRET) {
		headers.set("cf-access-client-id", env.SURE_ACCESS_CLIENT_ID);
		headers.set("cf-access-client-secret", env.SURE_ACCESS_CLIENT_SECRET);
	}
	const init: RequestInit = { method: req.method, headers, body: req.body }; // для GET тіло — null
	const upstream = await fetch(env.SURE_MCP_URL, init);
	const back = new Headers();
	for (const h of BACK) {
		const v = upstream.headers.get(h);
		if (v) back.set(h, v);
	}
	return new Response(upstream.body, { status: upstream.status, headers: back });
}
