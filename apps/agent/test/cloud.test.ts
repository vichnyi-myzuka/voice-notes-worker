import { afterEach, describe, expect, it, vi } from "vitest";
import type { Env } from "../src/env";
import { handleCloud } from "../src/interface/cloud";

const env = { LOCAL_DEV: "1", CLOUD_HOOK_SECRET: "hook-secret", CLAUDE_ROUTINE_URL: "https://api.example/fire", CLAUDE_ROUTINE_TOKEN: "tok" } as unknown as Env;
const req = (path: string, init?: RequestInit) => new Request(`https://agent.example${path}`, init);

// timingSafeEqual є лише в workerd: у Node мокаємо порівняння (мок за шляхом файлу в core).
vi.mock("../../../packages/core/src/infrastructure/security", () => ({ safeEqual: async (a: string, b: string) => a === b }));

afterEach(() => vi.unstubAllGlobals());

describe("хмарний спайк", () => {
	it("хук без правильного секрету відхиляється, з правильним — записується", async () => {
		expect((await handleCloud(req("/device/cloud/hook", { method: "POST", body: "{}" }), env)).status).toBe(403);
		expect((await handleCloud(req("/device/cloud/hook", { method: "POST", body: "{}", headers: { "x-secret": "no" } }), env)).status).toBe(403);
		const ok = await handleCloud(req("/device/cloud/hook", { method: "POST", body: JSON.stringify({ last_assistant_message: "Готово" }), headers: { "x-secret": "hook-secret" } }), env);
		expect(ok.status).toBe(200);
		const { events } = await (await handleCloud(req("/api/cloud/events"), env)).json<{ events: { type: string; data: string }[] }>();
		expect(events.at(-1)?.type).toBe("hook");
		expect(events.at(-1)?.data).toContain("Готово");
	});

	it("fire передає текст і токен маршруту, а затримку хука рахує від запуску", async () => {
		const fetchMock = vi.fn(async () => Response.json({ claude_code_session_id: "session_1", claude_code_session_url: "https://claude.ai/code/session_1" }));
		vi.stubGlobal("fetch", fetchMock);
		const res = await handleCloud(req("/api/cloud/fire?text=%D0%BF%D1%80%D0%B8%D0%B2%D1%96%D1%82"), env);
		expect(await res.json()).toMatchObject({ session_id: "session_1", url: "https://claude.ai/code/session_1" });
		const [url, init] = fetchMock.mock.calls[0] as unknown as [string, RequestInit];
		expect(url).toBe("https://api.example/fire");
		expect((init.headers as Record<string, string>).authorization).toBe("Bearer tok");
		expect(JSON.parse(init.body as string)).toEqual({ text: "привіт" });

		await handleCloud(req("/device/cloud/hook", { method: "POST", body: "{}", headers: { "x-secret": "hook-secret" } }), env);
		const { events } = await (await handleCloud(req("/api/cloud/events"), env)).json<{ events: { type: string; sinceFireMs?: number }[] }>();
		expect(events.at(-1)?.sinceFireMs).toBeTypeOf("number");
	});

	it("без Access (не LOCAL_DEV) API закрите, без налаштування маршруту — 503", async () => {
		expect((await handleCloud(req("/api/cloud/events"), { CLOUD_HOOK_SECRET: "x" } as unknown as Env)).status).toBe(503);
		expect((await handleCloud(req("/api/cloud/fire?text=a"), { LOCAL_DEV: "1" } as unknown as Env)).status).toBe(503);
	});
});
