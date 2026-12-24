import { afterEach, describe, expect, it, vi } from "vitest";
import type { Env } from "../src/env";
import type { CloudAccountApi, CloudLogStore } from "../src/infrastructure/cloud";
import { groupProjects, projectChat } from "../src/infrastructure/cloud/projects";
import { handleCloud } from "../src/interface/cloud";

const log: CloudLogStore = { add: async () => {}, list: async () => [] };
const env = { LOCAL_DEV: "1" } as unknown as Env;

afterEach(() => vi.unstubAllGlobals());

describe("спайк: проєкти", () => {
	it("групує гілки за координатором, решту рахує окремо", () => {
		const probe = groupProjects([
			{ id: "session_c1", title: 'Project coordinator ("Recorder")', status_bucket: "completed", origin: "claude-in-hearth" },
			{ id: "session_t1", title: "Гілка", parent_session_id: "cse_c1", origin: "claude-in-hearth" },
			{ id: "session_t2", title: "Чужа гілка", parent_session_id: "session_zz", origin: "claude-in-hearth" },
			{ id: "session_s1", title: "Звичайна", origin: "claude_code_cli" },
			{ id: "session_s2", title: "Архів", status: "archived" },
		]);
		expect(probe.projects).toMatchObject([{ id: "session_c1", name: "Recorder", threads: [{ id: "session_t1" }] }]);
		expect(probe.orphans.map((s) => s.id)).toEqual(["session_t2"]);
		expect(probe).toMatchObject({ total: 5, others: 1 });
		expect(probe.fields).toContain("parent_session_id");
	});

	it("чат: post_message і звичайний текст розрізняються, порядок від старих до нових, інші інструменти відкинуто", () => {
		const assistant = (n: number, ...content: unknown[]) => ({ sequence_num: String(n), payload: { type: "assistant", message: { content } } });
		const chat = projectChat([
			{ sequence_num: "9", payload: { type: "result" } },
			assistant(8, { type: "tool_use", name: "mcp__hearthbot__post_message", input: { text: "чую" } }),
			assistant(7, { type: "tool_use", name: "mcp__hearthbot__no_reply_needed", input: { reason: "x" } }),
			assistant(6, { type: "text", text: "думаю" }),
		]);
		expect(chat).toEqual({ rev: 9, lines: [{ rev: 6, kind: "text", text: "думаю" }, { rev: 8, kind: "post", text: "чую" }] });
		expect(projectChat([])).toEqual({ rev: 0, lines: [] });
	});

	it("маршрути: сторінка, список, надсилання лише JSON з текстом", async () => {
		const send = vi.fn(async () => ({}));
		const account = { projects: async () => groupProjects([]), projectChat: async () => ({ rev: 0, lines: [] }), send } as unknown as CloudAccountApi;
		const call = (path: string, init?: RequestInit) => handleCloud(new Request(`https://agent.example/api/cloud/${path}`, init), env, log, account);
		const post = (body: string, type = "application/json") => call("projects/session_c1/send", { method: "POST", body, headers: { "content-type": type } });

		expect((await call("projects")).headers.get("content-type")).toContain("text/html");
		expect(await (await call("projects/list")).json()).toMatchObject({ total: 0, projects: [] });
		expect((await call("projects/session_c1/chat")).status).toBe(200);
		expect((await post('{"text":"привіт"}', "text/plain")).status).toBe(400);
		expect((await post('{"text":" "}')).status).toBe(400);
		expect(send).not.toHaveBeenCalled();
		expect((await post('{"text":"привіт"}')).status).toBe(200);
		expect(send).toHaveBeenCalledWith("session_c1", "привіт");
		expect((await call("projects/session_c1/send")).status).toBe(404);
	});

	it("без Access сторінка й надсилання закриті", async () => {
		const res = await handleCloud(new Request("https://agent.example/api/cloud/projects"), {} as unknown as Env, log, {} as CloudAccountApi);
		expect(res.status).toBe(503);
	});
});
