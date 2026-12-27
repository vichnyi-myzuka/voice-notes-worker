import { createHmac } from "node:crypto";
import { describe, expect, it, vi } from "vitest";
import type { Env } from "../src/env";
import type { CloudLogStore, CloudTodoist } from "../src/infrastructure/cloud";
import { handleCloud } from "../src/interface/cloud";
import { handleDevice } from "../src/interface/device";

vi.mock("../../../packages/core/src/infrastructure/security", () => ({ safeEqual: async (a: string, b: string) => a === b }));

describe("Todoist для настінної панелі", () => {
	it("вебхук із правильним підписом дає сигнал, інший — ні", async () => {
		const tell = vi.fn(async () => {});
		const body = '{"event_name":"item:added","event_data":{"content":"Хліб"}}';
		const send = (sign: string | undefined, env: Partial<Env> = { TODOIST_CLIENT_SECRET: "cs" }, method = "POST") =>
			handleDevice(new Request("https://a.b/device/todoist/changed", { method, ...(method === "POST" && { body }), headers: sign ? { "x-todoist-hmac-sha256": sign } : {} }), env as Env, { live: { tell } } as unknown as Parameters<typeof handleDevice>[2]).then((r) => r.status);
		const right = createHmac("sha256", "cs").update(body).digest("base64");
		expect(await send(undefined)).toBe(403);
		expect(await send(createHmac("sha256", "other").update(body).digest("base64"))).toBe(403);
		expect(await send(right, {})).toBe(503);
		expect(await send(right, undefined, "GET")).toBe(405);
		expect(tell).not.toHaveBeenCalled();
		expect(await send(right)).toBe(200);
		expect(tell).toHaveBeenCalledExactlyOnceWith({ type: "tasks" });
	});

	it("вхід: редірект у Todoist і повернення", async () => {
		const todoist: CloudTodoist = { todoistLoginUrl: async (o) => `https://todoist.example/?from=${o}`, todoistCallback: async (c, s) => c === "c" && s === "s" };
		const get = (path: string, env = { LOCAL_DEV: "1" }) => handleCloud(new Request(`https://a.b/todoist/${path}`), env as unknown as Env, {} as CloudLogStore, undefined, undefined, undefined, undefined, todoist);
		expect((await get("login")).headers.get("location")).toBe("https://todoist.example/?from=https://a.b");
		expect((await get("callback?code=c&state=s")).status).toBe(200);
		expect((await get("callback?code=c&state=x")).status).toBe(400);
		expect((await get("login", {} as never)).status).toBe(503);
	});
});
