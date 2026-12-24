import { afterEach, describe, expect, it, vi } from "vitest";
import { handleCloudMcp, handleMcp } from "../src/interface/cloud";

// Підпис JWT перевіряє packages/core/test/access.test.ts; тут важливо, що береться AUD застосунку /mcp, а не агента.
vi.mock("../../../packages/core/src/infrastructure/access", () => ({
	verifyAccess: async (req: Request, cfg: { aud?: string }) => req.headers.get("cf-access-jwt-assertion") === cfg.aud,
}));

// timingSafeEqual є лише в workerd: у Node мокаємо порівняння.
vi.mock("../../../packages/core/src/infrastructure/security", () => ({ safeEqual: async (a: string, b: string) => a === b }));

afterEach(() => vi.unstubAllGlobals());

const access = { ACCESS_TEAM_DOMAIN: "team.example", ACCESS_AUD: "agent", MCP_ACCESS_AUD: "mcp" };
const env = { ...access, SURE_MCP_URL: "https://sure.example/mcp", SURE_MCP_TOKEN: "sure-token", SURE_ACCESS_CLIENT_ID: "cid", SURE_ACCESS_CLIENT_SECRET: "csec" };
const req = (path: string, headers: Record<string, string> = {}, body = '{"jsonrpc":"2.0","id":1,"method":"tools/list"}') =>
	new Request(`https://agent.example${path}`, { method: "POST", body, headers: { "content-type": "application/json", accept: "application/json, text/event-stream", ...headers } });

const noSilpo = { silpoToken: async (): Promise<string | undefined> => undefined };

describe("MCP Sure як конектор claude.ai", () => {
	it("без JWT чи з AUD агента — 403, невідомий сервер — 404, без налаштування Sure — 503", async () => {
		expect((await handleMcp(req("/mcp/sure"), env, noSilpo)).status).toBe(403);
		expect((await handleMcp(req("/mcp/sure", { "cf-access-jwt-assertion": "agent", "x-secret": "hook" }), env, noSilpo)).status).toBe(403);
		expect((await handleMcp(req("/mcp/sure"), { ...env, MCP_ACCESS_AUD: undefined }, noSilpo)).status).toBe(503);
		expect((await handleMcp(req("/mcp/other", { "cf-access-jwt-assertion": "mcp" }), env, noSilpo)).status).toBe(404);
		expect((await handleMcp(req("/mcp/sure", { "cf-access-jwt-assertion": "mcp" }), access, noSilpo)).status).toBe(503);
	});

	it("пересилає запит із секретами воркера, але без JWT клієнта; відповідь і mcp-session-id повертає як є", async () => {
		const fetchMock = vi.fn(async (_url: string, _init: RequestInit) => new Response('{"jsonrpc":"2.0","id":1,"result":{}}', { status: 200, headers: { "content-type": "application/json", "mcp-session-id": "s1", "set-cookie": "x=1" } }));
		vi.stubGlobal("fetch", fetchMock);
		const res = await handleMcp(req("/mcp/sure", { "cf-access-jwt-assertion": "mcp", "mcp-session-id": "s1", "mcp-protocol-version": "2025-06-18" }), env, noSilpo);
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
		expect(headers.get("cf-access-jwt-assertion")).toBeNull();
	});
});

describe("MCP Sure для хмарних сесій (плагін sure)", () => {
	const cloudEnv = { ...env, CLOUD_HOOK_SECRET: "hook" };

	it("пускає лише за x-secret; JWT конектора тут не діє", async () => {
		expect((await handleCloudMcp(req("/device/cloud/mcp/sure"), cloudEnv, noSilpo)).status).toBe(403);
		expect((await handleCloudMcp(req("/device/cloud/mcp/sure", { "cf-access-jwt-assertion": "mcp" }), cloudEnv, noSilpo)).status).toBe(403);
		expect((await handleCloudMcp(req("/device/cloud/mcp/other", { "x-secret": "hook" }), cloudEnv, noSilpo)).status).toBe(404);
	});

	it("пересилає в Sure із секретами воркера, без x-secret", async () => {
		const fetchMock = vi.fn(async (_url: string, _init: RequestInit) => new Response("{}", { status: 200 }));
		vi.stubGlobal("fetch", fetchMock);
		expect((await handleCloudMcp(req("/device/cloud/mcp/sure", { "x-secret": "hook" }), cloudEnv, noSilpo)).status).toBe(200);
		const headers = fetchMock.mock.calls[0][1].headers as Headers;
		expect(headers.get("authorization")).toBe("Bearer sure-token");
		expect(headers.get("x-secret")).toBeNull();
	});
});

describe("MCP Сільпо", () => {
	const cloudEnv = { ...env, CLOUD_HOOK_SECRET: "hook" };
	const call = (silpo: typeof noSilpo) => handleCloudMcp(req("/device/cloud/mcp/silpo", { "x-secret": "hook" }), cloudEnv, silpo);

	it("без входу — 503 з адресою входу, у Сільпо нічого не йде", async () => {
		const fetchMock = vi.fn();
		vi.stubGlobal("fetch", fetchMock);
		const res = await call(noSilpo);
		expect(res.status).toBe(503);
		expect(await res.text()).toContain("/api/cloud/silpo/login");
		expect(fetchMock).not.toHaveBeenCalled();
	});

	it("із входом шле лише токен Сільпо, без секретів Sure", async () => {
		const fetchMock = vi.fn(async (_url: string, _init: RequestInit) => new Response("{}", { status: 200 }));
		vi.stubGlobal("fetch", fetchMock);
		expect((await call({ silpoToken: async () => "silpo-token" })).status).toBe(200);
		const [url, init] = fetchMock.mock.calls[0];
		expect(url).toBe("https://mcp.silpo.ua/mcp");
		const headers = init.headers as Headers;
		expect(headers.get("authorization")).toBe("Bearer silpo-token");
		expect(headers.get("cf-access-client-id")).toBeNull();
		expect(headers.get("x-secret")).toBeNull();
	});
});
