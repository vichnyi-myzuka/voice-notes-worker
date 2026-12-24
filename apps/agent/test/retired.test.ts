import { afterEach, describe, expect, it, vi } from "vitest";
import type { ChatEnv } from "../src/env";
import { RETIRED_TEXT, handleRetiredTelegram, retiredPage } from "../src/interface/retired";

vi.mock("../../../packages/core/src/infrastructure/security", () => ({ safeEqual: async (a: string, b: string) => a === b }));
afterEach(() => vi.unstubAllGlobals());

const env = { BOT_TOKEN: "t", TG_WEBHOOK_SECRET: "s", TG_OWNER_ID: "7" } as unknown as ChatEnv;
const update = (body: unknown, secret = "s") => new Request("https://agent.example/telegram", { method: "POST", body: JSON.stringify(body), headers: { "x-telegram-bot-api-secret-token": secret } });
const message = (from: number, type = "private") => ({ message: { message_id: 1, date: 0, chat: { id: 7, type }, from: { id: from }, text: "зроби" } });

describe("вимкнений старий агент", () => {
	it("власникові каже, де тепер агенти; чужим, каналу й без секрету мовчить", async () => {
		const fetchMock = vi.fn(async (_url: string, _init: RequestInit) => Response.json({ ok: true, result: { message_id: 2 } }));
		vi.stubGlobal("fetch", fetchMock);
		expect((await handleRetiredTelegram(update(message(7), "bad"), env)).status).toBe(403);
		expect((await handleRetiredTelegram(update(message(8)), env)).status).toBe(200);
		expect((await handleRetiredTelegram(update({ channel_post: message(7).message }), env)).status).toBe(200);
		expect(fetchMock).not.toHaveBeenCalled();
		expect((await handleRetiredTelegram(update(message(7)), env)).status).toBe(200);
		expect(fetchMock).toHaveBeenCalledTimes(1);
		expect(String(fetchMock.mock.calls[0][1].body)).toContain(RETIRED_TEXT);
	});

	it("вебінтерфейс відповідає 410", () => expect(retiredPage().status).toBe(410));
});
