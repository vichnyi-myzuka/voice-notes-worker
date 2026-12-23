import { afterEach, describe, expect, it, vi } from "vitest";
import type { Env } from "../src/env";
import type { CloudEvent, CloudLogStore } from "../src/infrastructure/cloud";
import { fireText, handleCloud } from "../src/interface/cloud";

const env = { LOCAL_DEV: "1", CLOUD_HOOK_SECRET: "hook-secret", CLAUDE_ROUTINE_URL: "https://api.example/fire", CLAUDE_ROUTINE_TOKEN: "tok" } as unknown as Env;
const req = (path: string, init?: RequestInit) => new Request(`https://agent.example${path}`, init);
const hook = (body: unknown, headers: Record<string, string> = {}) => req("/device/cloud/hook", { method: "POST", body: JSON.stringify(body), headers: { "x-secret": "hook-secret", ...headers } });

// Журнал у пам'яті замість Durable Object CloudLog
function fakeLog(): CloudLogStore & { events: CloudEvent[] } {
	const events: CloudEvent[] = [];
	return { events, add: async (e) => void events.push(e), list: async () => [...events] };
}

// timingSafeEqual є лише в workerd: у Node мокаємо порівняння (мок за шляхом файлу в core).
vi.mock("../../../packages/core/src/infrastructure/security", () => ({ safeEqual: async (a: string, b: string) => a === b }));

afterEach(() => vi.unstubAllGlobals());

describe("хмарний спайк", () => {
	it("хук без правильного секрету відхиляється, з правильним — записує останню відповідь агента", async () => {
		const log = fakeLog();
		expect((await handleCloud(req("/device/cloud/hook", { method: "POST", body: "{}" }), env, log)).status).toBe(403);
		expect((await handleCloud(hook({}, { "x-secret": "no" }), env, log)).status).toBe(403);
		const ok = await handleCloud(hook({ session_id: "uuid-1", last_assistant_message: "Готово" }), env, log);
		expect(await ok.json()).toEqual({ ok: true, matched: false });
		const { events } = await (await handleCloud(req("/api/cloud/events"), env, log)).json<{ events: CloudEvent[] }>();
		expect(events.at(-1)).toMatchObject({ type: "hook", data: { session_id: "uuid-1", last_assistant_message: "Готово" } });
	});

	it("fire дописує cloud-ref у текст, а хук з тим самим ref зіставляється з запуском", async () => {
		const log = fakeLog();
		const fetchMock = vi.fn(async () => Response.json({ claude_code_session_id: "cse_1", claude_code_session_url: "https://claude.ai/code/cse_1" }));
		vi.stubGlobal("fetch", fetchMock);
		const fired = await (await handleCloud(req("/api/cloud/fire?text=%D0%BF%D1%80%D0%B8%D0%B2%D1%96%D1%82"), env, log)).json<{ ref: string; session_id: string }>();
		expect(fired).toMatchObject({ session_id: "cse_1" });
		expect(fired.ref).toMatch(/^[a-z0-9]{12}$/);
		const [url, init] = fetchMock.mock.calls[0] as unknown as [string, RequestInit];
		expect(url).toBe("https://api.example/fire");
		expect((init.headers as Record<string, string>).authorization).toBe("Bearer tok");
		expect(JSON.parse(init.body as string)).toEqual({ text: fireText("привіт", fired.ref) });

		const res = await handleCloud(hook({ last_assistant_message: "ок" }, { "x-cloud-ref": fired.ref }), env, log);
		expect(await res.json()).toEqual({ ok: true, matched: true });
		expect(log.events.at(-1)).toMatchObject({ type: "hook", ref: fired.ref });
		expect(log.events.at(-1)?.sinceFireMs).toBeTypeOf("number");

		// чужий або зіпсований ref не зіставляється
		await handleCloud(hook({}, { "x-cloud-ref": "../bad" }), env, log);
		expect(log.events.at(-1)).toMatchObject({ ref: undefined, sinceFireMs: undefined });
	});

	it("без Access (не LOCAL_DEV) API закрите, без налаштування маршруту — 503", async () => {
		expect((await handleCloud(req("/api/cloud/events"), { CLOUD_HOOK_SECRET: "x" } as unknown as Env, fakeLog())).status).toBe(503);
		expect((await handleCloud(req("/api/cloud/fire?text=a"), { LOCAL_DEV: "1" } as unknown as Env, fakeLog())).status).toBe(503);
	});
});
