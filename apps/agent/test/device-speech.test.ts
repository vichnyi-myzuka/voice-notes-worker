import { afterEach, describe, expect, it, vi } from "vitest";
import type { Llm } from "@voice-notes/core";
import { CloudDevice, askRev, speakable, toDeviceId } from "../src/application/device";
import type { CloudSessions, CloudThread, Speech } from "../src/domain/agent";
import type { Env } from "../src/env";
import { elevenSpeech } from "../src/infrastructure/speech";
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
		const res = await call(`sessions/${a}/speech?rev=5&voice=alex`);
		expect([res.status, res.headers.get("content-type"), (await res.arrayBuffer()).byteLength]).toEqual([200, "audio/mpeg", 2]);
		await call(`sessions/${p}/speech?rev=7`);
		await call("speech?voice=vira");
		expect(say.mock.calls).toEqual([["Гілка. Готово.", "9Sj8ugvpK1DmcAXyvi3a"], ["Air. Чат.", "X1WtgMmQUBwtiAPn4j1P"], [expect.stringContaining("Привіт"), "nCqaTnIbLdME87OuQaZY"]]);
		expect((await call(`sessions/${a}/speech?rev=4`)).status).toBe(409);
		expect((await call(`sessions/${a}/speech`)).status).toBe(400);
		expect((await call(`sessions/${a}/speech?rev=5&voice=constructor`)).status).toBe(400);
		expect((await call(`sessions/${a}/speech?rev=5`, "POST")).status).toBe(405);
		expect(say).toHaveBeenCalledTimes(3);
	});
	it("збій голосу 502", async () => {
		vi.spyOn(console, "error").mockImplementation(() => {});
		expect((await setup({ say: async () => Promise.reject(new Error("x")) })("speech")).status).toBe(502);
	});
});

describe("ElevenLabs через Cloudflare", () => {
	it("просить українську й завантажує готовий файл", async () => {
		const run = vi.fn(async (..._: unknown[]) => ({ state: "Completed", result: { audio: "https://x.y/a.mp3" } }));
		vi.stubGlobal("fetch", vi.fn(async (url: string) => new Response(url === "https://x.y/a.mp3" ? "ID3" : null)));
		const voices = elevenSpeech({ run } as unknown as Ai);
		expect(new TextDecoder().decode(await voices.say("Привіт", "v"))).toBe("ID3");
		expect(run.mock.calls[0]).toEqual(["elevenlabs/eleven-flash-v2-5", { text: "Привіт", voice_id: "v", language_code: "uk", output_format: "mp3_24000_48" }, { gateway: { id: "default" } }]);
	});
	it("без аудіо чи з помилкою файлу кидає", async () => {
		const answer = (value: unknown) => elevenSpeech({ run: async () => value } as unknown as Ai).say("a", "v");
		await expect(answer({})).rejects.toThrow("немає аудіо");
		vi.stubGlobal("fetch", async () => new Response("", { status: 404 }));
		await expect(answer({ audio: "https://x.y/a.mp3" })).rejects.toThrow("404");
	});
});
