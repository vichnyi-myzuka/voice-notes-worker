import { execFile } from "node:child_process";
import { createServer } from "node:http";
import { mkdtempSync, writeFileSync } from "node:fs";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { encode as encodeJpeg } from "jpeg-js";
import { describe, expect, it, vi } from "vitest";
import type { Llm } from "@voice-notes/core";
import { CloudDevice } from "../src/application/device";
import type { CloudSessions } from "../src/domain/agent";
import type { Env } from "../src/env";
import type { ImageStorage } from "../src/infrastructure/cloud/images";
import { ChatPictures, PICTURES_KEPT, PICTURE_TTL_MS, pictureSize } from "../src/infrastructure/cloud/pictures";
import { handleCloudMedia } from "../src/interface/cloud";
import { handleDevice } from "../src/interface/device";

vi.mock("../../../packages/core/src/infrastructure/security", () => ({ safeEqual: async (a: string, b: string) => a === b }));

const jpeg = new Uint8Array(encodeJpeg({ width: 40, height: 24, data: Buffer.alloc(40 * 24 * 4, 255) }, 90).data);
const png = (bytes: number) => {
	const b = Buffer.alloc(bytes, 7);
	Buffer.from("89504e470d0a1a0a0000000d49484452", "hex").copy(b);
	b.writeUInt32BE(1024, 16);
	b.writeUInt32BE(600, 20);
	return new Uint8Array(b);
};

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

describe("картинки повідомлень для настінної панелі", () => {
	it("розмір із заголовка PNG і JPEG", () => {
		expect(pictureSize(png(30))).toEqual({ w: 1024, h: 600 });
		expect(pictureSize(jpeg)).toEqual({ w: 40, h: 24 });
		for (const bad of [new Uint8Array(), new Uint8Array([0xff, 0xd8, 0xff]), jpeg.slice(0, 30), new TextEncoder().encode("GIF89a.............................")]) expect(pictureSize(bad)).toBeUndefined();
	});

	it("великий файл лежить частинами; зайві й застарілі зникають повністю", async () => {
		let now = 0;
		const storage = memory();
		const pictures = new ChatPictures(storage, () => now);
		const big = png(2_500_000);
		expect(await pictures.save("a.0", big)).toBe(true);
		expect(Buffer.from((await pictures.get("a.0"))!).equals(Buffer.from(big))).toBe(true);
		expect(storage.data.size).toBe(4);
		expect(await pictures.save("b.0", new Uint8Array([1, 2]))).toBe(false);
		now = 1;
		for (let i = 0; i < PICTURES_KEPT; i++) await pictures.save(`c.${i}`, jpeg);
		expect(await pictures.get("a.0")).toBeUndefined();
		expect(storage.data.size).toBe(PICTURES_KEPT * 2);
		now = PICTURE_TTL_MS + 2;
		await pictures.save("d.0", jpeg);
		expect([...(await pictures.sizes())]).toEqual([["d.0", { w: 40, h: 24 }]]);
	});

	it("надіслане хуком віддається панелі як є", async () => {
		const pictures = new ChatPictures(memory());
		const cloud = { savePicture: (id: string, b: Uint8Array) => pictures.save(id, b), picture: (id: string) => pictures.get(id) } as unknown as CloudSessions;
		const agent = new CloudDevice({ cloud, fetchImage: async () => undefined });
		const upload = async (id: string, body: Uint8Array) =>
			(await handleCloudMedia(new Request(`https://a.example/device/cloud/media/cse_01PlainAbcd/${id}`, { method: "POST", headers: { "x-secret": "hook" }, body: body as BodyInit }), { CLOUD_HOOK_SECRET: "hook" }, cloud)).status;
		const get = (id: string, secret = "dev") => handleDevice(new Request(`https://a.example/device/pictures/${id}`, { headers: { "x-secret": secret } }), { DEVICE_SECRET: "dev" } as unknown as Env, { agent, llm: {} as Llm });
		expect(await upload("toolu_01Abcdefgh.0", jpeg)).toBe(200);
		expect(await upload("toolu_01Abcdefgh.1", new Uint8Array([1]))).toBe(415);
		expect(await upload("toolu_01Abcdefgh", jpeg)).toBe(400);
		expect(Buffer.from(await (await get("toolu_01Abcdefgh.0")).arrayBuffer()).equals(Buffer.from(jpeg))).toBe(true);
		expect((await get("toolu_01Abcdefgh.0", "hook")).status).toBe(403);
		expect((await get("toolu_01Abcdefgh.7")).status).toBe(404);
	});
});

describe("changed.sh", () => {
	it("каже про зміну, шле прикріплені картинки і каже ще раз", async () => {
		const got: { url?: string; body: Buffer }[] = [];
		const server = createServer(async (req, res) => {
			const parts: Buffer[] = [];
			for await (const part of req) parts.push(part as Buffer);
			got.push({ url: req.url, body: Buffer.concat(parts) });
			res.end("ok\n");
		});
		await new Promise<void>((ready) => server.listen(0, "127.0.0.1", ready));
		const dir = mkdtempSync(join(tmpdir(), "pic-"));
		const file = join(dir, "мій знімок, 1.PNG");
		writeFileSync(file, png(100));
		const script = join(import.meta.dirname, "../../../plugins/agent/scripts/changed.sh");
		const env = { PATH: process.env.PATH, NO_PROXY: "127.0.0.1", AGENT_URL: `http://127.0.0.1:${(server.address() as AddressInfo).port}`, CLAUDE_CODE_REMOTE_SESSION_ID: "cse_01PlainAbcd" };
		const run = (input: unknown) => new Promise<void>((done, fail) => execFile("sh", [script], { env }, (err) => (err ? fail(err) : done())).stdin!.end(JSON.stringify(input)));
		const hook = "/device/cloud/hook";
		await run({ hook_event_name: "UserPromptSubmit", prompt: "x" });
		await run({ tool_name: "mcp__hearthbot__post_message", tool_use_id: "toolu_01Abcdefgh", tool_input: { text: "Готово" } });
		expect(got.splice(0).map((r) => r.url)).toEqual([hook, hook]);
		const attached_outputs = [{ kind: "file", ref: join(dir, "план.md") }, { kind: "file", ref: file }, { kind: "file", ref: join(dir, "нема.png") }];
		await run({ tool_name: "mcp__hearthbot__post_message", tool_use_id: "toolu_01Abcdefgh", tool_input: { text: "Ось", attached_outputs } });
		expect(got.map((r) => r.url)).toEqual([hook, "/device/cloud/media/cse_01PlainAbcd/toolu_01Abcdefgh.1", hook]);
		expect(got[1].body.equals(Buffer.from(png(100)))).toBe(true);
		server.close();
	});
});
