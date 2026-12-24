import { safeEqual, verifyAccess } from "@voice-notes/core";
import type { AccessEnv, CloudEnv, McpEnv } from "../../env";
import type { CloudSilpo } from "../../infrastructure/cloud";
import { CLOUD_SILPO_PATH, SILPO_MCP_URL } from "../../infrastructure/logins";

// MCP власника (Sure, Сільпо) через воркер, два входи до одного проксі; <назва> — sure або silpo:
// - /mcp/<назва>: конектор claude.ai для людини в застосунку. Вхід OAuth веде Cloudflare Access (Managed OAuth) в окремому застосунку
//   на шлях /mcp зі своїм AUD (MCP_ACCESS_AUD): токен конектора не відкриває решту агента. Воркер перевіряє JWT від Access
//   і пересилає запит у сервіс зі своїми секретами; клієнт їх не бачить. Тіло й відповідь (JSON чи SSE) ідуть потоком як є.
// - /device/cloud/mcp/<назва>: плагіни sure і silpo у хмарних сесіях. MCP-клієнт у VM не може пройти OAuth (входити нікому, хост Access закритий
//   мережею сесії), тож тут x-secret, який додає проксі Anthropic. Шлях під /device/*, тобто повз Access (ADR 0003).
export const MCP_PATH = "/mcp/";
export const CLOUD_MCP_PATH = "/device/cloud/mcp/";

// Заголовки MCP (Streamable HTTP), які має бачити сервер, і які повертаються клієнтові
const FORWARD = ["content-type", "accept", "mcp-session-id", "mcp-protocol-version", "last-event-id"];
const BACK = ["content-type", "mcp-session-id", "cache-control"];

export async function handleMcp(req: Request, env: AccessEnv & McpEnv, silpo: Pick<CloudSilpo, "silpoToken">): Promise<Response> {
	if (!env.ACCESS_TEAM_DOMAIN || !env.MCP_ACCESS_AUD) return new Response("MCP_ACCESS_AUD is not configured", { status: 503 });
	if (!(await verifyAccess(req, { teamDomain: env.ACCESS_TEAM_DOMAIN, aud: env.MCP_ACCESS_AUD }))) return new Response("Forbidden", { status: 403 });
	return proxy(req, await upstreamFor(new URL(req.url).pathname.slice(MCP_PATH.length), env, silpo));
}

export async function handleCloudMcp(req: Request, env: CloudEnv & McpEnv, silpo: Pick<CloudSilpo, "silpoToken">): Promise<Response> {
	if (!env.CLOUD_HOOK_SECRET) return new Response("CLOUD_HOOK_SECRET is not configured", { status: 503 });
	if (!(await safeEqual(req.headers.get("x-secret") ?? "", env.CLOUD_HOOK_SECRET))) return new Response("Forbidden", { status: 403 });
	return proxy(req, await upstreamFor(new URL(req.url).pathname.slice(CLOUD_MCP_PATH.length), env, silpo));
}

type Upstream = { url: string; headers: Record<string, string> };

// Адреса сервісу й заголовки входу; Response — чому запит не піде далі.
async function upstreamFor(name: string, env: McpEnv, silpo: Pick<CloudSilpo, "silpoToken">): Promise<Upstream | Response> {
	if (name === "sure") {
		if (!env.SURE_MCP_URL || !env.SURE_MCP_TOKEN) return new Response("Sure is not configured", { status: 503 });
		const access = env.SURE_ACCESS_CLIENT_ID && env.SURE_ACCESS_CLIENT_SECRET;
		return {
			url: env.SURE_MCP_URL,
			headers: {
				authorization: `Bearer ${env.SURE_MCP_TOKEN}`,
				...(access && { "cf-access-client-id": env.SURE_ACCESS_CLIENT_ID!, "cf-access-client-secret": env.SURE_ACCESS_CLIENT_SECRET! }),
			},
		};
	}
	if (name === "silpo") {
		const token = await silpo.silpoToken();
		if (!token) return new Response(`Silpo login is required: the owner has to open ${CLOUD_SILPO_PATH}login on the agent host`, { status: 503 });
		return { url: SILPO_MCP_URL, headers: { authorization: `Bearer ${token}` } };
	}
	return new Response("unknown MCP server", { status: 404 });
}

async function proxy(req: Request, to: Upstream | Response): Promise<Response> {
	if (to instanceof Response) return to;
	const headers = new Headers(to.headers);
	for (const h of FORWARD) {
		const v = req.headers.get(h);
		if (v) headers.set(h, v);
	}
	const init: RequestInit = { method: req.method, headers, body: req.body }; // для GET тіло — null
	const upstream = await fetch(to.url, init);
	const back = new Headers();
	for (const h of BACK) {
		const v = upstream.headers.get(h);
		if (v) back.set(h, v);
	}
	return new Response(upstream.body, { status: upstream.status, headers: back });
}
