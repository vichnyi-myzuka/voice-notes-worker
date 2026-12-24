import { safeEqual, verifyAccess } from "@voice-notes/core";
import type { AccessEnv, CloudEnv, McpEnv } from "../../env";

// MCP Sure через воркер, два входи до одного проксі:
// - /mcp/sure: конектор claude.ai для людини в застосунку. Вхід OAuth веде Cloudflare Access (Managed OAuth) в окремому застосунку
// на шлях /mcp зі своїм AUD (MCP_ACCESS_AUD): токен конектора не відкриває решту агента. Воркер перевіряє JWT від Access
// і пересилає запит на SURE_MCP_URL зі своїми секретами; клієнт їх не бачить. Тіло й відповідь (JSON чи SSE) ідуть потоком як є.
// - /device/cloud/mcp/sure: плагін sure у хмарних сесіях. MCP-клієнт у VM не може пройти OAuth (входити нікому, хост Access закритий
//   мережею сесії), тож тут x-secret, який додає проксі Anthropic. Шлях під /device/*, тобто повз Access (ADR 0003).
export const MCP_PATH = "/mcp/";
export const CLOUD_MCP_PATH = "/device/cloud/mcp/";

// Заголовки MCP (Streamable HTTP), які має бачити сервер, і які повертаються клієнтові
const FORWARD = ["content-type", "accept", "mcp-session-id", "mcp-protocol-version", "last-event-id"];
const BACK = ["content-type", "mcp-session-id", "cache-control"];

export async function handleMcp(req: Request, env: AccessEnv & McpEnv): Promise<Response> {
	if (!env.ACCESS_TEAM_DOMAIN || !env.MCP_ACCESS_AUD) return new Response("MCP_ACCESS_AUD is not configured", { status: 503 });
	if (!(await verifyAccess(req, { teamDomain: env.ACCESS_TEAM_DOMAIN, aud: env.MCP_ACCESS_AUD }))) return new Response("Forbidden", { status: 403 });
	return proxy(req, env, new URL(req.url).pathname.slice(MCP_PATH.length));
}

export async function handleCloudMcp(req: Request, env: CloudEnv & McpEnv): Promise<Response> {
	if (!env.CLOUD_HOOK_SECRET) return new Response("CLOUD_HOOK_SECRET is not configured", { status: 503 });
	if (!(await safeEqual(req.headers.get("x-secret") ?? "", env.CLOUD_HOOK_SECRET))) return new Response("Forbidden", { status: 403 });
	return proxy(req, env, new URL(req.url).pathname.slice(CLOUD_MCP_PATH.length));
}

async function proxy(req: Request, env: McpEnv, name: string): Promise<Response> {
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
