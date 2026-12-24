import { afterEach, describe, expect, it, vi } from "vitest";
import type { Env } from "../src/env";
import type { CloudAccountApi, CloudEvent, CloudLogStore } from "../src/infrastructure/cloud";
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

	it("хук передає id сесії, щоб перезапущений чат проєкту знайшовся; збій цього хука не ламає", async () => {
		const followProject = vi.fn(async (): Promise<undefined> => Promise.reject(new Error("503")));
		const account = { followProject } as unknown as CloudAccountApi;
		vi.spyOn(console, "error").mockImplementationOnce(() => {});
		expect((await handleCloud(hook({}, { "x-session-id": "cse_01NewChatAbcd" }), env, fakeLog(), account)).status).toBe(200);
		expect(followProject).toHaveBeenCalledExactlyOnceWith("cse_01NewChatAbcd");
		for (const id of ["", "uuid-1", "../bad"]) await handleCloud(hook({}, { "x-session-id": id }), env, fakeLog(), account);
		expect(followProject).toHaveBeenCalledOnce();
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

	it("відповідь на запит дозволу: лише JSON з явним allow, чужий запит → 409", async () => {
		const answer = vi.fn(async (_id: string, requestId: string) => (requestId === "r1" ? "ok" : "stale"));
		const post = (body: string, type = "application/json") => handleCloud(req("/api/cloud/sessions/session_1/answer", { method: "POST", body, headers: { "content-type": type } }), env, fakeLog(), { answer } as unknown as CloudAccountApi);
		expect((await post('{"request_id":"r1"}')).status).toBe(400);
		expect((await post('{"request_id":"r1","allow":true}', "text/plain")).status).toBe(400);
		expect(answer).not.toHaveBeenCalled();
		expect((await post('{"request_id":"r1","allow":true}')).status).toBe(200);
		expect(answer).toHaveBeenCalledWith("session_1", "r1", true);
		expect((await post('{"request_id":"old","allow":false}')).status).toBe(409);
	});

	it("вхід у Сільпо: редірект на сторінку Сільпо, чужий state і збій не підключають", async () => {
		const silpo = {
			silpoLoginUrl: vi.fn(async () => "https://mcp.silpo.ua/authorize?x=1"),
			silpoCallback: vi.fn(async (_code: string, state: string) => state === "good"),
			silpoToken: async () => undefined,
		};
		const get = (path: string) => handleCloud(req(`/api/cloud/silpo/${path}`), env, fakeLog(), undefined, silpo);
		const login = await get("login");
		expect(login.status).toBe(302);
		expect(login.headers.get("location")).toBe("https://mcp.silpo.ua/authorize?x=1");
		expect(silpo.silpoLoginUrl).toHaveBeenCalledWith("https://agent.example");
		expect((await get("callback?code=c&state=good")).status).toBe(200);
		expect((await get("callback?code=c&state=bad")).status).toBe(400);
		expect((await get("callback?error=denied")).status).toBe(400);
		silpo.silpoLoginUrl.mockRejectedValueOnce(new Error("register 500"));
		expect((await get("login")).status).toBe(502);
	});

	it("вхід і сесії: сторінка входу, обов'язкові параметри, помилка DO → 502", async () => {
		const account = {
			loginUrl: vi.fn(async () => "https://claude.com/cai/oauth/authorize?a=1&b=2"),
			finishLogin: vi.fn(async () => ({ loggedIn: true, refreshes: [] })),
			createSession: vi.fn(async () => ({ id: "session_1", raw: {} })),
			send: vi.fn(async () => {
				throw new Error("POST …: 404 nope");
			}),
		} as unknown as CloudAccountApi;
		const page = await handleCloud(req("/api/cloud/login"), env, fakeLog(), account);
		expect(account.loginUrl).toHaveBeenCalledWith("https://agent.example");
		expect(page.headers.get("content-type")).toContain("text/html");
		expect(await page.text()).toContain('href="https://claude.com/cai/oauth/authorize?a=1&amp;b=2"');

		const form = new FormData();
		form.set("code", "abc#st");
		expect(await (await handleCloud(req("/api/cloud/login", { method: "POST", body: form }), env, fakeLog(), account)).json()).toEqual({ loggedIn: true, refreshes: [] });
		expect(account.finishLogin).toHaveBeenCalledWith("abc#st");

		expect((await handleCloud(req("/api/cloud/sessions?text=a", { method: "POST" }), env, fakeLog(), account)).status).toBe(400);
		const log = fakeLog();
		const created = await (await handleCloud(req("/api/cloud/sessions", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ text: "a", repo: "o/r", env: { SPIKE: "1" } }) }), env, log, account)).json<{ id: string; ref: string }>();
		expect(created).toMatchObject({ id: "session_1" });
		expect(account.createSession).toHaveBeenCalledWith(expect.objectContaining({ text: fireText("a", created.ref), repo: "o/r", env: { SPIKE: "1" } }));
		expect(log.events.at(-1)).toMatchObject({ type: "fire", ref: created.ref, data: { source: "api", id: "session_1" } });
		// хук із тим самим ref зіставляється зі створеною сесією
		expect(await (await handleCloud(hook({}, { "x-cloud-ref": created.ref }), env, log)).json()).toEqual({ ok: true, matched: true });
		const failed = await handleCloud(req("/api/cloud/sessions/session_1/send?text=x", { method: "POST" }), env, fakeLog(), account);
		expect(failed.status).toBe(502);
		expect(await failed.json()).toEqual({ error: "POST …: 404 nope" });
	});

	it("без Access (не LOCAL_DEV) API закрите, без налаштування маршруту — 503", async () => {
		expect((await handleCloud(req("/api/cloud/events"), { CLOUD_HOOK_SECRET: "x" } as unknown as Env, fakeLog())).status).toBe(503);
		expect((await handleCloud(req("/api/cloud/fire?text=a"), { LOCAL_DEV: "1" } as unknown as Env, fakeLog())).status).toBe(503);
	});
});
