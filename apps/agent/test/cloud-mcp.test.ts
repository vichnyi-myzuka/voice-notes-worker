import { afterEach, describe, expect, it, vi } from "vitest";
import { handleCloudMcp } from "../src/interface/cloud";

// timingSafeEqual є лише в workerd: у Node мокаємо порівняння (мок за шляхом файлу в core).
vi.mock("../../../packages/core/src/infrastructure/security", () => ({ safeEqual: async (a: string, b: string) => a === b }));

afterEach(() => vi.unstubAllGlobals());

const env = { CLOUD_HOOK_SECRET: "hook", SURE_MCP_URL: "https://sure.example/mcp", SURE_MCP_TOKEN: "sure-token", SURE_ACCESS_CLIENT_ID: "cid", SURE_ACCESS_CLIENT_SECRET: "csec" };
const req = (path: string, headers: Record<string, string> = {}, body = '{"jsonrpc":"2.0","id":1,"method":"tools/list"}') =>
	new Request(`https://agent.example${path}`, { method: "POST", body, headers: { "content-type": "application/json", accept: "application/json, text/event-stream", ...headers } });

describe("MCP Sure для хмарних сесій", () => {
	it("без x-secret — 403, невідомий сервер — 404, без налаштування Sure — 503", async () => {
		expect((await handleCloudMcp(req("/device/cloud/mcp/sure"), env)).status).toBe(403);
		expect((await handleCloudMcp(req("/device/cloud/mcp/other", { "x-secret": "hook" }), env)).status).toBe(404);
		expect((await handleCloudMcp(req("/device/cloud/mcp/sure", { "x-secret": "hook" }), { CLOUD_HOOK_SECRET: "hook" })).status).toBe(503);
	});

	it("пересилає запит із секретами воркера, але без x-secret сесії; відповідь і mcp-session-id повертає як є", async () => {
		const fetchMock = vi.fn(async (_url: string, _init: RequestInit) => new Response('{"jsonrpc":"2.0","id":1,"result":{}}', { status: 200, headers: { "content-type": "application/json", "mcp-session-id": "s1", "set-cookie": "x=1" } }));
		vi.stubGlobal("fetch", fetchMock);
		const res = await handleCloudMcp(req("/device/cloud/mcp/sure", { "x-secret": "hook", "mcp-session-id": "s1", "mcp-protocol-version": "2025-06-18" }), env);
		expect(res.status).toBe(200);
		expect(res.headers.get("mcp-session-id")).toBe("s1");
		expect(res.headers.get("set-cookie")).toBeNull();
		expect(await res.text()).toContain('"result"');

		const [url, init] = fetchMock.mock.calls[0];
		expect(url).toBe("https://sure.example/mcp");
		const headers = init.headers as Headers;
		expect(headers.get("authorization")).toBe("Bearer sure-token");
		expect(headers.get("cf-access-client-id")).toBe("cid");
		expect(headers.get("cf-access-client-secret")).toBe("csec");
		expect(headers.get("mcp-session-id")).toBe("s1");
		expect(headers.get("mcp-protocol-version")).toBe("2025-06-18");
		expect(headers.get("x-secret")).toBeNull();
	});
});
