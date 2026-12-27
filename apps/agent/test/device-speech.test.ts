import { afterEach, describe, expect, it, vi } from "vitest";
import type { Llm } from "@voice-notes/core";
import { CloudDevice, askRev, speakable, toDeviceId } from "../src/application/device";
import type { CloudSessions, CloudThread, Speech } from "../src/domain/agent";
import type { Env } from "../src/env";
import { googleSpeech } from "../src/infrastructure/speech";
import { handleDevice } from "../src/interface/device";

vi.mock("../../../packages/core/src/infrastructure/security", () => ({ safeEqual: async (a: string, b: string) => a === b }));
afterEach(() => vi.unstubAllGlobals());

describe("speakable", () => {
	it("без розмітки, адрес, таблиць, коду, цитат і емодзі", () => {
		const md = "> твої слова\n\n# Готово 🎉\n\n**PR** [номер 5](https://x.y/5) відкрито\n\n- перше\n- `друге` *тут*\n\n| а | б |\n|---|---|\n\n```sh\nrm -rf\n```\nhttps://x.y\nКінець: snake_case_name";
		expect(speakable(md)).toBe("Готово. PR номер 5 відкрито. перше. друге тут. Кінець: snake_case_name.");
	});
	it("незакритий код теж зникає", () => {
		expect(speakable("Ось\n```\nкод\nще код")).toBe("Ось.");
	});
	it("довге: цілі речення, а задовге перше — на слові", () => {
		expect(speakable("Один два. Три чотири. П'ять шість.", 24)).toBe("Один два. Три чотири.");
		expect(speakable("один два три чотири", 12)).toBe("один два…");
	});
	it("нічого читати", () => {
		expect(speakable("```\nx\n```\n---\n🎉")).toBe("");
	});
});

describe("новини й голос", () => {
	const [P, A, B] = ["session_01Project000", "session_01Thread000A", "session_01Thread000B"];
	const [p, a, b] = [P, A, B].map(toDeviceId);
	const thread = (id: string, more: Partial<CloudThread>): CloudThread => ({ id, title: "Гілка", status: "idle", done: false, ...more });
	function setup(voices?: Speech, more: Partial<CloudSessions> = {}) {
		const threads = [
			thread(A, { post: { rev: 5, text: "**Готово.**" } }),
			thread(B, { post: { rev: 3, text: "Стара" }, ask: { requestId: "r", text: "Зливати?", allowable: false, question: { step: 0, options: ["Так"] } } }),
			thread("session_01Thread000C", {}),
		];
		const cloud = {
			projects: async () => [{ id: P, name: "Air" }],
			info: async (id: string) => ({ id, title: "Координатор", status: "idle" }),
			projectPost: async () => ({ rev: 7, text: "Чат" }),
			threads: async () => threads,
			thread: async (id: string) => threads.find((t) => t.id === id),
			image: async () => undefined,
			...more,
		} as unknown as CloudSessions;
		const agent = new CloudDevice({ cloud, fetchImage: async () => undefined });
		return (path: string, method = "GET") =>
			handleDevice(new Request(`https://a.example/device/${path}`, { method, headers: { "x-secret": "dev" } }), { DEVICE_SECRET: "dev" } as unknown as Env, { agent, llm: {} as Llm, voices });
	}

	it("новини: чат і гілки з повідомленням чи питанням", async () => {
		const res = await setup()("news");
		expect(await res.text()).toBe(`3\n${p}\t7\t${p}\tAir\n${a}\t5\t${p}\tГілка\n${b}\t${askRev("r")}\t${p}\tГілка`);
	});
	it("проєкт, що не відповів, пропущено", async () => {
		vi.spyOn(console, "error").mockImplementation(() => {});
		const call = setup(undefined, { projectPost: async () => Promise.reject(new Error("x")) });
		expect(await (await call("news")).text()).toBe("0");
	});
	it("голос: назва й текст, лише для актуального rev", async () => {
		const say = vi.fn(async () => new Uint8Array([1, 2]));
		const call = setup({ say });
		const res = await call(`sessions/${a}/speech?rev=5&voice=Puck`);
		expect([res.status, res.headers.get("content-type"), (await res.arrayBuffer()).byteLength]).toEqual([200, "audio/wav", 2]);
		await call(`sessions/${p}/speech?rev=7`);
		await call("speech?voice=Leda");
		expect(say.mock.calls).toEqual([["Гілка. Готово.", "Puck"], ["Air. Чат.", "Kore"], [expect.stringContaining("Привіт"), "Leda"]]);
		expect((await call(`sessions/${a}/speech?rev=4`)).status).toBe(409);
		expect((await call(`sessions/${a}/speech`)).status).toBe(400);
		expect((await call(`sessions/${a}/speech?rev=5&voice=../x`)).status).toBe(400);
		expect((await call(`sessions/${a}/speech?rev=5`, "POST")).status).toBe(405);
		expect(say).toHaveBeenCalledTimes(3);
	});
	it("без ключа 503, збій Google 502", async () => {
		vi.spyOn(console, "error").mockImplementation(() => {});
		expect((await setup()(`sessions/${a}/speech?rev=5`)).status).toBe(503);
		expect((await setup({ say: async () => Promise.reject(new Error("x")) })("speech")).status).toBe(502);
	});
});

describe("Google TTS", () => {
	it("ключ у заголовку, WAV із base64; помилка кидається", async () => {
		expect(googleSpeech(undefined)).toBeUndefined();
		const fetch = vi.fn(async (_url: string, _init: RequestInit) => Response.json({ audioContent: btoa("RIFF") }));
		vi.stubGlobal("fetch", fetch);
		expect(new TextDecoder().decode(await googleSpeech("k")!.say("Привіт", "Kore"))).toBe("RIFF");
		const [url, init] = fetch.mock.calls[0];
		expect(url).not.toContain("k=");
		expect((init.headers as Record<string, string>)["x-goog-api-key"]).toBe("k");
		expect(JSON.parse(init.body as string)).toMatchObject({ voice: { languageCode: "uk-UA", name: "uk-UA-Chirp3-HD-Kore" }, audioConfig: { audioEncoding: "LINEAR16", sampleRateHertz: 48000 } });
		vi.stubGlobal("fetch", async () => new Response("billing", { status: 403 }));
		await expect(googleSpeech("k")!.say("a", "Kore")).rejects.toThrow("403: billing");
	});
});
