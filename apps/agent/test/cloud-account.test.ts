import { afterEach, describe, expect, it, vi } from "vitest";
import { CLIENT_ID, ClaudeAccount, MANUAL_REDIRECT_URL, REMIND_BEFORE_MS, TOKEN_URL, loginReminder, summarize, type Storage } from "../src/infrastructure/cloud/account";

// Сховище DO у пам'яті
function memory(): Storage & { map: Map<string, unknown> } {
	const map = new Map<string, unknown>();
	return { map, get: async <T>(k: string) => map.get(k) as T | undefined, put: async (k, v) => void map.set(k, structuredClone(v)), delete: async (k) => map.delete(k) };
}

type Call = { url: string; init: RequestInit };
function stubFetch(handler: (url: string, body: Record<string, unknown> | undefined, init: RequestInit) => Response | Promise<Response>): Call[] {
	const calls: Call[] = [];
	vi.stubGlobal("fetch", vi.fn(async (url: string, init: RequestInit = {}) => {
		calls.push({ url, init });
		return handler(url, init.body ? JSON.parse(init.body as string) : undefined, init);
	}));
	return calls;
}

const tokenResponse = (n: number, extra: Record<string, unknown> = {}) => Response.json({ access_token: `access-${n}`, refresh_token: `refresh-${n}`, expires_in: 3600, refresh_token_expires_in: 30 * 86400, scope: "user:profile user:sessions:claude_code", organization: { uuid: "org-1" }, ...extra });

async function loggedIn(now: () => number = Date.now) {
	const storage = memory();
	const account = new ClaudeAccount(storage, now);
	const url = new URL(await account.startLogin());
	stubFetch(() => tokenResponse(1));
	await account.finishLogin(`the-code#${url.searchParams.get("state")}`);
	return { storage, account };
}

afterEach(() => vi.unstubAllGlobals());

describe("вхід воркера в claude.ai", () => {
	it("startLogin дає адресу claude.ai з PKCE, finishLogin міняє код на токени і не віддає їх у стані", async () => {
		const storage = memory();
		const account = new ClaudeAccount(storage);
		const url = new URL(await account.startLogin());
		expect(url.searchParams.get("client_id")).toBe(CLIENT_ID);
		expect(url.searchParams.get("redirect_uri")).toBe(MANUAL_REDIRECT_URL);
		expect(url.searchParams.get("code_challenge_method")).toBe("S256");
		expect(url.searchParams.get("scope")).toContain("user:sessions:claude_code");
		const state = url.searchParams.get("state");

		const calls = stubFetch(() => tokenResponse(1));
		const status = await account.finishLogin(`the-code#${state}`);
		expect(calls[0].url).toBe(TOKEN_URL);
		const sent = JSON.parse(calls[0].init.body as string);
		expect(sent).toMatchObject({ grant_type: "authorization_code", code: "the-code", state, client_id: CLIENT_ID });
		expect(sent.code_verifier).toMatch(/^[\w-]{43}$/);
		expect(status).toMatchObject({ loggedIn: true, orgUuid: "org-1" });
		expect(JSON.stringify(status)).not.toContain("access-1");
		expect(JSON.stringify(status)).not.toContain("refresh-1");
		expect(storage.map.has("pending")).toBe(false);
	});

	it("чужий state відхиляється", async () => {
		const account = new ClaudeAccount(memory());
		await account.startLogin();
		await expect(account.finishLogin("code#other")).rejects.toThrow(/state/);
	});

	it("оновлює токен перед кінцем строку і записує, чи ротувався refresh-токен", async () => {
		let now = 1_000_000;
		const { account } = await loggedIn(() => now);
		expect((await account.tokens()).access).toBe("access-1"); // ще чинний: без оновлення

		now += 3600_000 - 60_000; // хвилина до кінця
		const calls = stubFetch(() => tokenResponse(2));
		expect((await account.tokens()).access).toBe("access-2");
		expect(JSON.parse(calls[0].init.body as string)).toMatchObject({ grant_type: "refresh_token", refresh_token: "refresh-1", client_id: CLIENT_ID });
		expect((await account.status()).refreshes.at(-1)).toMatchObject({ ok: true, rotated: true, refreshExpiresIn: 30 * 86400 });

		// без нового refresh_token лишається старий
		stubFetch(() => tokenResponse(3, { refresh_token: undefined }));
		await account.tokens(true);
		expect((await account.status()).refreshes.at(-1)).toMatchObject({ ok: true, rotated: false });
		const again = stubFetch(() => tokenResponse(4));
		await account.tokens(true);
		expect(JSON.parse(again[0].init.body as string).refresh_token).toBe("refresh-2");
	});

	it("паралельні запити роблять одне оновлення, збій записується в журнал", async () => {
		const { account } = await loggedIn();
		const calls = stubFetch(() => tokenResponse(2));
		await Promise.all([account.tokens(true), account.tokens(true)]);
		expect(calls).toHaveLength(1);

		stubFetch(() => new Response("invalid_grant", { status: 400 }));
		await expect(account.tokens(true)).rejects.toThrow(/400/);
		expect((await account.status()).refreshes.at(-1)).toMatchObject({ ok: false, status: 400, error: "invalid_grant" });
	});
});

describe("сесії через HTTP API", () => {
	it("createSession бере перше хмарне середовище і шле задачу з репозиторієм і гілкою", async () => {
		const { account } = await loggedIn();
		const calls = stubFetch((url) =>
			url.includes("environment_providers") ? Response.json({ environments: [{ kind: "anthropic_cloud", state: "active", environment_id: "env_1" }] }) : Response.json({ id: "session_1" }),
		);
		const out = await account.createSession({ text: "Задача", repo: "owner/repo", branch: "agent/x" });
		expect(out.id).toBe("session_1");
		const create = calls.find((c) => c.url.endsWith("/v1/sessions"));
		const headers = create?.init.headers as Record<string, string>;
		expect(headers.authorization).toBe("Bearer access-1");
		expect(headers["x-organization-uuid"]).toBe("org-1");
		const body = JSON.parse(create?.init.body as string);
		expect(body.environment_id).toBe("env_1");
		expect(body.events[0].data.message).toEqual({ role: "user", content: "Задача" });
		expect(body.session_context.sources[0].url).toBe("https://github.com/owner/repo");
		expect(body.session_context.outcomes[0].git_info.branches).toEqual(["agent/x"]);
		expect(body.session_context).not.toHaveProperty("environment_variables");

		const withEnv = stubFetch(() => Response.json({ id: "session_2" }));
		await account.createSession({ text: "a", repo: "o/r", environmentId: "env_1", env: { SPIKE: "1" }, mcpServers: { wiki: { type: "http", url: "https://mcp.example/mcp" } } });
		const ctx = JSON.parse(withEnv[0].init.body as string).session_context;
		expect(ctx.environment_variables).toEqual({ SPIKE: "1" });
		expect(ctx.mcp_config).toEqual({ mcpServers: { wiki: { type: "http", url: "https://mcp.example/mcp" } } });
	});

	it("send дописує в сесію, помилка API несе статус", async () => {
		const { account } = await loggedIn();
		const calls = stubFetch(() => Response.json({}));
		await account.send("session_1", "ще");
		expect(calls[0].url).toBe("https://api.anthropic.com/v1/code/sessions/session_1/events");
		expect(JSON.parse(calls[0].init.body as string).events[0].payload).toMatchObject({ session_id: "session_1", type: "user", message: { content: "ще" } });

		stubFetch(() => new Response("nope", { status: 404 }));
		await expect(account.send("session_1", "ще")).rejects.toThrow(/404/);
	});

	it("answer відповідає лише на поточний запит, дозвіл повертає той самий input", async () => {
		const { account } = await loggedIn();
		const pending = { request_id: "r1", tool_name: "Bash", input: { command: "ls" } };
		const state = (actions: unknown[]) => stubFetch((url) => Response.json(url.endsWith("/events") ? {} : { response_shape: { id: "session_1", requires_action_details_list: actions } }));
		const sent = (calls: { url: string; init: RequestInit }[]) => calls.filter((c) => c.url.endsWith("/events")).map((c) => JSON.parse(c.init.body as string).events[0].payload);

		let calls = state([pending]);
		expect(await account.answer("session_1", "r1", true)).toBe("ok");
		expect(sent(calls)).toMatchObject([{ type: "control_response", response: { subtype: "success", request_id: "r1", response: { behavior: "allow", updatedInput: { command: "ls" } } } }]);

		calls = state([pending]);
		expect(await account.answer("session_1", "r1", false)).toBe("ok");
		expect(sent(calls)[0].response.response.behavior).toBe("deny");

		calls = state([pending]);
		expect(await account.answer("session_1", "old", true)).toBe("stale");
		expect(sent(calls)).toEqual([]);

		calls = state([{ ...pending, tool_name: "AskUserQuestion" }]);
		expect(await account.answer("session_1", "r1", true)).toBe("unsupported");
		expect(sent(calls)).toEqual([]);
	});

	it("session розгортає response_shape і не віддає config із системним промптом", async () => {
		const { account } = await loggedIn();
		stubFetch(() => Response.json({ response_shape: { id: "session_1", status_bucket: "completed", worker_status: "idle", status_line: "відповіла «два»", config: { append_system_prompt: "секретний промпт" }, requires_action_details_list: [] } }));
		const state = await account.session("session_1");
		expect(state).toMatchObject({ id: "session_1", bucket: "completed", worker: "idle", line: "відповіла «два»", requiresAction: [] });
		expect(JSON.stringify(state)).not.toContain("промпт");
	});

	it("нагадування про вхід: чекає до межі мінус 3 дні, потім щодня, після кінця строку — останнє", () => {
		const day = 86_400_000;
		const status = { loggedIn: true, refreshExpiresAt: 30 * day, refreshes: [] };
		expect(loginReminder(status, 0, "L")).toEqual({ next: 30 * day - REMIND_BEFORE_MS });
		const soon = loginReminder(status, 28 * day, "https://agent/api/cloud/login");
		expect(soon.text).toContain("через 2 дн.");
		expect(soon.text).toContain("https://agent/api/cloud/login");
		expect(soon.next).toBe(29 * day);
		const late = loginReminder(status, 30 * day - 1000, "L");
		expect(late.next).toBe(30 * day); // не пізніше межі
		const gone = loginReminder(status, 31 * day, "L");
		expect(gone.text).toContain("сплив");
		expect(gone.next).toBeUndefined();
		expect(loginReminder({ loggedIn: false, refreshes: [] }, 0, "L")).toEqual({});
	});

	it("lastReply: найновіша репліка з текстом (не виклик інструмента і не result, що її повторює); rev — sequence_num", async () => {
		const { account } = await loggedIn();
		const calls = stubFetch(() =>
			Response.json({
				data: [
					{ sequence_num: "9", payload: { type: "result", subtype: "success", result: "Готово" } },
					{ sequence_num: "8", payload: { type: "assistant", message: { content: [{ type: "text", text: "Готово" }] } } },
					{ sequence_num: "7", payload: { type: "assistant", message: { content: [{ type: "tool_use" }] } } },
				],
			}),
		);
		expect(await account.lastReply("session_1")).toEqual({ rev: 8, text: "Готово" });
		expect(calls[0].url).toBe("https://api.anthropic.com/v1/code/sessions/session_1/events?limit=100&sort_order=desc");

		stubFetch(() => Response.json({ data: [{ sequence_num: "3", payload: { type: "result", subtype: "success", result: "лише result" } }] }));
		expect(await account.lastReply("session_1")).toEqual({ rev: 3, text: "лише result" });
	});

	it("listSessions відкидає архівовані; archive терпить 409", async () => {
		const { account } = await loggedIn();
		stubFetch(() => Response.json({ data: [{ response_shape: { id: "session_1", title: "a", status: "running" } }, { response_shape: { id: "session_2", title: "b", status: "archived" } }] }));
		expect((await account.listSessions(10)).map((s) => s.id)).toEqual(["session_1"]);

		const calls = stubFetch(() => new Response("already", { status: 409 }));
		await account.archive("session_1");
		expect(calls[0].url).toBe("https://api.anthropic.com/v1/code/sessions/session_1/archive");
		stubFetch(() => new Response("boom", { status: 500 }));
		await expect(account.archive("session_1")).rejects.toThrow(/500/);
	});

	it("summarize лишає репліки, статуси й результати", () => {
		expect(summarize({ type: "assistant", message: { content: [{ type: "text", text: "ок" }, { type: "tool_use" }] } })).toEqual({ type: "assistant", text: "ок [tool_use]" });
		expect(summarize({ type: "result", subtype: "success", result: "два" })).toEqual({ type: "result", text: "два", error: false });
		expect(summarize({ type: "system", subtype: "status", status: "requesting" })).toEqual({ type: "status", status: "requesting" });
		expect(summarize({ type: "env_manager_log" })).toBeUndefined();
	});
});
