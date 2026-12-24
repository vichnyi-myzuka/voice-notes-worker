import { execFile } from "node:child_process";
import { createServer } from "node:http";
import { mkdtempSync, writeFileSync } from "node:fs";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { encode as encodeJpeg } from "jpeg-js";
import { describe, expect, it, vi } from "vitest";
import type { Llm } from "@voice-notes/core";
import { CloudDevice, toDeviceId } from "../src/application/device";
import type { CloudAsk, CloudSessions } from "../src/domain/agent";
import type { Env } from "../src/env";
import { IMAGE_TTL_MS, SessionImages, type ImageStorage } from "../src/infrastructure/cloud/images";
import { handleCloudMedia } from "../src/interface/cloud";
import { handleDevice } from "../src/interface/device";

vi.mock("../../../packages/core/src/infrastructure/security", () => ({ safeEqual: async (a: string, b: string) => a === b }));

const jpeg = new Uint8Array(encodeJpeg({ width: 128, height: 64, data: Buffer.alloc(128 * 64 * 4, 255) }, 90).data);
const [S, P, T] = ["session_01PlainAbcd", "session_01ProjectAbcd", "session_01ThreadAbcd"];

function memory(): ImageStorage & { data: Map<string, unknown> } {
	const data = new Map<string, unknown>();
	return {
		data,
		get: async <V>(k: string) => data.get(k) as V | undefined,
		put: async (k, v) => data.set(k, v),
		delete: async (k) => data.delete(k),
		list: async <V>({ prefix }: { prefix: string }) => new Map([...data].filter(([k]) => k.startsWith(prefix))) as Map<string, V>,
	};
}

function setup(opts: { text?: string; ask?: CloudAsk; fetched?: Uint8Array } = {}) {
	const images = new SessionImages(memory());
	const last = { rev: 5, text: opts.text ?? "Готово" };
	const cloud = {
		projects: async () => [{ id: P, name: "Recorder" }],
		info: async (id: string) => ({ id, title: "x", status: "idle", ...(opts.ask && { ask: opts.ask }) }),
		lastReply: async () => last,
		projectPost: async () => last,
		thread: async (id: string) => (id === T ? { id, title: "Гілка", status: "idle", done: false, post: last } : undefined),
		saveImage: (id: string, media: Uint8Array) => images.save(id, media),
		image: (id: string) => images.get(id),
	} as unknown as CloudSessions;
	const agent = new CloudDevice({ cloud, fetchImage: async () => opts.fetched });
	const device = (path: string) => handleDevice(new Request(`https://a.example/device/sessions/${path}`, { headers: { "x-secret": "dev" } }), { DEVICE_SECRET: "dev" } as unknown as Env, { agent, llm: {} as Llm });
	const upload = (id: string, body: Uint8Array | string = jpeg, secret = "hook", method = "POST") =>
		handleCloudMedia(new Request(`https://a.example/device/cloud/media/${id}`, { method, headers: { "x-secret": secret }, ...(method === "POST" && { body: body as BodyInit }) }), { CLOUD_HOOK_SECRET: "hook" }, cloud);
	return { device, upload };
}

describe("картинка з хмарної сесії на диктофон", () => {
	it("звичайна сесія, чат проєкту й гілка: файл стає View з екранним PBM, інші сесії його не мають", async () => {
		for (const id of [S, P, T]) {
			const { device, upload } = setup();
			const path = toDeviceId(id);
			expect(await (await device(path)).text()).toBe("5\tidle\nГотово");
			expect((await upload(id.replace("session_", "cse_"))).status).toBe(200);
			expect(await (await device(path)).text()).toBe("5\tidle\tmedia\nГотово");
			const body = Buffer.from(await (await device(`${path}/media`)).arrayBuffer());
			expect(body.subarray(0, 2).toString()).toBe("P4");
			expect(body.length).toBeLessThan(1100);
			expect((await device(`${toDeviceId("session_01OtherAbcd")}/media`)).status).toBe(404);
		}
	});

	it("https-картинка з відповіді важливіша; якщо її не завантажити — надіслана", async () => {
		const text = "![x](https://sites.example/a.jpg)";
		const black = new Uint8Array(encodeJpeg({ width: 128, height: 64, data: Buffer.alloc(128 * 64 * 4) }, 90).data);
		const media = async (s: ReturnType<typeof setup>) => Buffer.from(await (await s.device(`${toDeviceId(S)}/media`)).arrayBuffer());
		const [sent, both, failed] = [setup(), setup({ text, fetched: black }), setup({ text })];
		for (const s of [sent, both, failed]) await s.upload(S);
		expect((await media(both)).equals(await media(sent))).toBe(false);
		expect((await media(failed)).equals(await media(sent))).toBe(true);
	});

	it("поки сесія питає, media не пропонується", async () => {
		const { device, upload } = setup({ ask: { requestId: "r", text: "Bash? ls", allowable: true } });
		await upload(S);
		expect(await (await device(toDeviceId(S))).text()).toMatch(/^\d+\tidle\t\tallow\n/);
	});

	it("приймання: секрет, метод, id, формат, розмір", async () => {
		const { upload } = setup();
		expect((await upload(S, jpeg, "dev")).status).toBe(403);
		expect((await upload(S, jpeg, "hook", "GET")).status).toBe(405);
		expect((await upload("chan_01ProjectAbcd")).status).toBe(400);
		expect((await upload(S, "RIFF....WEBP")).status).toBe(415);
		expect((await upload(S, new Uint8Array(5_000_001))).status).toBe(413);
	});

	it("зберігається остання картинка сесії й не довше доби", async () => {
		let now = 0;
		const storage = memory();
		const images = new SessionImages(storage, () => now);
		await images.save(S, new Uint8Array([1]));
		await images.save(S, new Uint8Array([2]));
		expect(await images.get(S)).toEqual(new Uint8Array([2]));
		now = IMAGE_TTL_MS + 1;
		await images.save(T, new Uint8Array([3])); // прибирає й чужу застарілу
		expect([...storage.data.keys()]).toEqual([`image:${T}`]);
		now *= 3;
		expect(await images.get(T)).toBeUndefined();
		expect(storage.data.size).toBe(0);
	});
});

describe("send-image.sh", () => {
	const script = join(import.meta.dirname, "../../../plugins/agent/skills/dictaphone-image/send-image.sh");
	const run = (file: string, url: string) =>
		new Promise<{ code: number; out: string }>((done) => {
			const env = { PATH: process.env.PATH, NO_PROXY: "127.0.0.1", AGENT_URL: url, CLAUDE_CODE_REMOTE_SESSION_ID: "cse_01PlainAbcd" };
			execFile("sh", [script, file], { env }, (err, stdout, stderr) => done({ code: err ? Number(err.code) : 0, out: stdout + stderr }));
		});

	it("шле байти файлу для своєї сесії; відмову воркера показує з кодом 1", async () => {
		const got: { url?: string; body: Buffer }[] = [];
		let status = 200;
		const server = createServer(async (req, res) => {
			const parts: Buffer[] = [];
			for await (const part of req) parts.push(part as Buffer);
			got.push({ url: req.url, body: Buffer.concat(parts) });
			res.writeHead(status).end(status === 200 ? "ok\n" : "unsupported\n");
		});
		await new Promise<void>((ready) => server.listen(0, "127.0.0.1", ready));
		const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
		const file = join(mkdtempSync(join(tmpdir(), "img-")), "мій знімок,1.jpg");
		writeFileSync(file, jpeg);
		expect(await run(file, url)).toMatchObject({ code: 0, out: expect.stringContaining("sent") });
		expect(got[0].url).toBe("/device/cloud/media/cse_01PlainAbcd");
		expect(got[0].body.equals(Buffer.from(jpeg))).toBe(true);
		status = 415;
		expect(await run(file, url)).toMatchObject({ code: 1, out: expect.stringContaining("unsupported") });
		expect((await run("/nope.png", url)).code).toBe(1);
		server.close();
	});
});
