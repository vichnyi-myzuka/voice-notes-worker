import { deflateSync } from "node:zlib";
import { encode as encodeJpeg } from "jpeg-js";
import { describe, expect, it, vi } from "vitest";
import type { Llm } from "@voice-notes/core";
import { Device } from "../src/application/device";
import { FRAME_BYTES, FRAMES_MAX, HEIGHT, WIDTH, decodeGif, decodePng, encodeMedia, toBits, toMedia, type Rgba } from "../src/application/device/media";
import type { Env } from "../src/env";
import { handleDevice } from "../src/interface/device";
import { fakeAgent } from "./fake-agent";
import { fakeOpencode, fakeStore } from "./fake-ports";

vi.mock("../../../packages/core/src/infrastructure/security", () => ({ safeEqual: async (a: string, b: string) => a === b }));

// Кадр з функції кольору піксела (0..255 сірого).
const frame = (w: number, h: number, gray: (x: number, y: number) => number, delay = 100): Rgba => {
	const data = new Uint8Array(w * h * 4);
	for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) data.set([gray(x, y), gray(x, y), gray(x, y), 255], (y * w + x) * 4);
	return { width: w, height: h, data, delay };
};
// Розбір тіла: кадри PBM P4 без роздільників. lit(x,y): світиться піксель з нулем (1 = чорний).
function parse(body: Uint8Array) {
	const frames: { delay?: number; loop: boolean; header: string; px: Uint8Array; lit: (x: number, y: number) => boolean }[] = [];
	let at = 0;
	while (at < body.length) {
		// Заголовок: рядки до розмірів `128 64`.
		let end = at;
		while (!/^\d+ \d+$/.test(String.fromCharCode(...body.subarray(end, body.indexOf(10, end))))) end = body.indexOf(10, end) + 1;
		end = body.indexOf(10, end) + 1;
		const header = new TextDecoder().decode(body.subarray(at, end));
		const px = body.subarray(end, end + FRAME_BYTES);
		if (px.length !== FRAME_BYTES) throw new Error("truncated");
		frames.push({ header, delay: Number(/# delay=(\d+)/.exec(header)?.[1]), loop: /# loop/.test(header), px, lit: (x, y) => ((px[y * 16 + (x >> 3)] >> (7 - (x & 7))) & 1) === 0 });
		at = end + FRAME_BYTES;
	}
	return frames;
}
const bit = (bits: Uint8Array, x: number, y: number) => (bits[y * 16 + (x >> 3)] >> (7 - (x & 7))) & 1;

// PNG (8 біт RGBA, без фільтрів): CRC не перевіряється декодером.
function png(img: Rgba, color: 6 | 0 = 6): Uint8Array {
	const ch = color === 6 ? 4 : 1;
	const raw = new Uint8Array((img.width * ch + 1) * img.height);
	for (let y = 0; y < img.height; y++) {
		for (let x = 0; x < img.width; x++) {
			const o = (y * img.width + x) * 4;
			if (color === 6) raw.set(img.data.subarray(o, o + 4), y * (img.width * 4 + 1) + 1 + x * 4);
			else raw[y * (img.width + 1) + 1 + x] = img.data[o];
		}
	}
	const chunk = (type: string, body: Uint8Array) => {
		const out = new Uint8Array(12 + body.length);
		new DataView(out.buffer).setUint32(0, body.length);
		out.set(new TextEncoder().encode(type), 4);
		out.set(body, 8);
		return out;
	};
	const ihdr = new Uint8Array(13);
	new DataView(ihdr.buffer).setUint32(0, img.width);
	new DataView(ihdr.buffer).setUint32(4, img.height);
	ihdr.set([8, color, 0, 0, 0], 8);
	return Buffer.concat([Uint8Array.of(0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a), chunk("IHDR", ihdr), chunk("IDAT", deflateSync(raw)), chunk("IEND", new Uint8Array(0))]);
}

// GIF 2x2 з палітрою чорний/білий: LZW з очищенням кожні 3 пікселі (3-бітні коди, таблиця не встигає вирости).
function gif(frames: { pixels: number[]; delay: number }[]): Uint8Array {
	const out: number[] = [...Buffer.from("GIF89a"), 2, 0, 2, 0, 0x80, 0, 0, 0, 0, 0, 255, 255, 255];
	for (const f of frames) {
		out.push(0x21, 0xf9, 4, 0, f.delay & 255, f.delay >> 8, 0, 0, 0x2c, 0, 0, 0, 0, 2, 0, 2, 0, 0, 2);
		let acc = 0, bits = 0;
		const bytes: number[] = [];
		const put = (code: number) => {
			acc |= code << bits;
			bits += 3;
			while (bits >= 8) (bytes.push(acc & 255), (acc >>= 8), (bits -= 8));
		};
		put(4);
		f.pixels.forEach((p, i) => (put(p), i % 2 === 1 && put(4)));
		put(5);
		if (bits) bytes.push(acc & 255);
		out.push(bytes.length, ...bytes, 0);
	}
	out.push(0x3b);
	return Uint8Array.from(out);
}

describe("PBM P4", () => {
	it("кадри P4 128x64 підряд, затримка в коментарі (мін. 40 мс), # loop у першому кадрі", () => {
		const body = encodeMedia([frame(128, 64, () => 0, 10), frame(128, 64, () => 255, 70000)], true);
		const frames = parse(body);
		expect(frames).toHaveLength(2);
		expect(frames[0].header).toBe("P4\n# delay=40\n# loop\n128 64\n");
		expect(frames[1].header).toBe("P4\n# delay=65535\n128 64\n");
		expect(body).toHaveLength(frames.reduce((n, f) => n + f.header.length + FRAME_BYTES, 0));
		expect(parse(encodeMedia([frame(128, 64, () => 0)], false))[0].loop).toBe(false);
	});

	it("орієнтація бітів: світиться нуль, тло — одиниці (чорний екран = 0xFF, білий = 0x00)", () => {
		const [dark, white] = parse(encodeMedia([frame(128, 64, () => 0), frame(128, 64, () => 255)], false));
		expect(dark.px.every((v) => v === 0xff)).toBe(true);
		expect(white.px.every((v) => v === 0)).toBe(true);
	});

	it("не більше 40 кадрів: проріджує зі збереженням загальної тривалості", () => {
		const frames = parse(encodeMedia(Array.from({ length: 100 }, () => frame(128, 64, () => 0, 50)), true));
		expect(frames).toHaveLength(FRAMES_MAX);
		expect(frames.reduce((n, f) => n + f.delay!, 0)).toBe(5000);
		expect(() => encodeMedia([], false)).toThrow();
	});

	it("1-бітний кадр 128x64 копіюється як є: старший біт зліва, 1 світиться", () => {
		const bits = toBits(frame(128, 64, (x, y) => (x === 0 && y === 0) || (x === 127 && y === 63) || (x === 9 && y === 5) ? 255 : 0));
		expect(bits[0]).toBe(0x80); // піксель (0,0): старший біт першого байта
		expect(bits[1023]).toBe(0x01); // (127,63): молодший біт останнього
		expect(bits[5 * 16 + 1]).toBe(0x40); // (9,5): другий зліва біт другого байта
		expect(bits.reduce((n, b) => n + b.toString(2).replaceAll("0", "").length, 0)).toBe(3);
	});

	it("масштаб зберігає пропорції: біла 64x64 картинка стає квадратом по центру, поля чорні", () => {
		const bits = toBits(frame(256, 256, () => 255));
		expect(bit(bits, 31, 32)).toBe(0);
		expect(bit(bits, 32, 32)).toBe(1);
		expect(bit(bits, 95, 63)).toBe(1);
		expect(bit(bits, 96, 32)).toBe(0);
		expect(bit(bits, 64, 0)).toBe(1);
	});

	it("дізеринг: сірий дає приблизно половину світних пікселів, чорний — жодного", () => {
		const lit = (b: Uint8Array) => b.reduce((n, v) => n + v.toString(2).replaceAll("0", "").length, 0);
		expect(lit(toBits(frame(300, 150, () => 128)))).toBeGreaterThan(WIDTH * HEIGHT * 0.4);
		expect(lit(toBits(frame(300, 150, () => 128)))).toBeLessThan(WIDTH * HEIGHT * 0.6);
		expect(lit(toBits(frame(300, 150, () => 0)))).toBe(0);
	});
});

describe("декодери й toMedia", () => {
	it("PNG: RGBA і сірий 8 біт", async () => {
		const src = frame(4, 2, (x) => (x < 2 ? 0 : 255));
		for (const color of [6, 0] as const) {
			const out = await decodePng(png(src, color));
			expect([out?.width, out?.height]).toEqual([4, 2]);
			expect(out?.data[0]).toBe(0);
			expect(out?.data[(2 * 4) | 0]).toBe(255);
		}
		expect(await decodePng(new Uint8Array([1, 2, 3]))).toBeUndefined();
	});

	it("toMedia: PNG 128x64 чорно-білий повертається біт у біт, один кадр без циклу", async () => {
		const src = frame(128, 64, (x, y) => ((x * 7 + y) % 5 === 0 ? 255 : 0));
		const body = (await toMedia(png(src)))!;
		const [f] = parse(body);
		expect(f.loop).toBe(false);
		for (const [x, y] of [[0, 0], [7, 0], [3, 1], [127, 63], [64, 32]]) expect(f.lit(x, y)).toBe((x * 7 + y) % 5 === 0);
	});

	it("toMedia: JPEG масштабується й дізериться", async () => {
		const white = frame(100, 100, () => 255);
		const jpg = encodeJpeg({ data: Buffer.from(white.data), width: 100, height: 100 }, 90).data;
		const body = (await toMedia(jpg))!;
		const [f] = parse(body);
		expect(f.lit(64, 32)).toBe(true);
		expect(f.lit(10, 32)).toBe(false); // 100x100 → 64x64 по центру, ліве поле чорне
	});

	it("GIF: кадри, затримки (мін. 40 мс), цикл", async () => {
		const g = gif([
			{ pixels: [1, 0, 0, 0], delay: 1 }, // 10 мс → 40
			{ pixels: [0, 1, 1, 1], delay: 25 }, // 250 мс
		]);
		const frames = decodeGif(g)!;
		expect(frames.map((f) => f.delay)).toEqual([10, 250]);
		expect(frames[0].data[0]).toBe(255);
		expect(frames[1].data[0]).toBe(0);
		const body = (await toMedia(g))!;
		const out = parse(body);
		expect(out.map((f) => f.delay)).toEqual([40, 250]);
		expect(out.map((f) => f.loop)).toEqual([true, false]);
	});

	it("сміття й WebP: undefined", async () => {
		expect(await toMedia(new Uint8Array([1, 2, 3, 4]))).toBeUndefined();
		expect(await toMedia(new TextEncoder().encode("RIFF....WEBPVP8 "))).toBeUndefined();
	});
});

describe("Device: media з відповіді агента", () => {
	const shot = png(frame(128, 64, (x) => (x < 64 ? 255 : 0)));
	async function setup(text: string, files: Record<string, Uint8Array>) {
		const store = fakeStore();
		await store.saveSession("sess-aaaa", { ocId: "oc1" });
		const oc = fakeOpencode({ active: [], replies: { oc1: { id: "m1", text } } });
		const readImage = vi.fn(async (path: string) => files[path]);
		const device = new Device({ store, opencode: oc.client, container: { running: true, readImage }, resume: async () => {} });
		return { device, store, oc, readImage };
	}

	it("![..](/шлях.png) у відповіді дає media; тіло — PBM, прив'язане до rev", async () => {
		const { device, readImage } = await setup("Ось екран\n![Екран](/tmp/shot.png)", { "/tmp/shot.png": shot });
		const reply = await device.deviceReply("sess-aaaa");
		expect(reply?.media).toBe(true);
		const body = (await device.deviceMedia("sess-aaaa"))!;
		const [f] = parse(body);
		expect(f.lit(10, 10)).toBe(true);
		expect(f.lit(100, 10)).toBe(false);
		await device.deviceReply("sess-aaaa"); // без змін: файл удруге не читається
		expect(readImage).toHaveBeenCalledTimes(1);
	});

	it("нова відповідь без картинки прибирає media; нечитабельний файл і https — без media", async () => {
		const { device, oc } = await setup("![a](/tmp/shot.png)", { "/tmp/shot.png": shot });
		expect((await device.deviceReply("sess-aaaa"))?.media).toBe(true);
		oc.client.lastReply = vi.fn(async () => ({ id: "m2", text: "Просто текст" }));
		expect(await device.deviceReply("sess-aaaa")).toMatchObject({ rev: 2, media: false });
		expect(await device.deviceMedia("sess-aaaa")).toBeUndefined();
		oc.client.lastReply = vi.fn(async () => ({ id: "m3", text: "![a](/tmp/missing.png)" }));
		expect((await device.deviceReply("sess-aaaa"))?.media).toBe(false);
		oc.client.lastReply = vi.fn(async () => ({ id: "m4", text: "![a](https://x.test/a.png)" }));
		expect((await device.deviceReply("sess-aaaa"))?.media).toBe(false);
	});
});

describe("HTTP /device/sessions/<id>/media", () => {
	const env = { DEVICE_SECRET: "dev" } as unknown as Env;
	const headers = { "x-secret": "dev" };
	const llm = {} as unknown as Llm;
	const get = (path: string, h: HeadersInit = headers) => new Request(`https://agent.example/device${path}`, { headers: h });
	async function setup(media?: Uint8Array) {
		const t = fakeAgent();
		await t.agent.start("sess-aaaa", { prompt: "x" });
		t.sessions.get("sess-aaaa")!.reply = { rev: 3, text: "Ось ![екран](/tmp/a.png) тут", ...(media && { media }) };
		return { deps: { agent: t.agent, llm } };
	}

	it("перший рядок: `rev<TAB>стан<TAB>media` лише з картинкою; у тексті розмітки картинки нема", async () => {
		const withMedia = await setup(encodeMedia([frame(128, 64, () => 0)], false));
		expect(await (await handleDevice(get("/sessions/sess-aaaa"), env, withMedia.deps)).text()).toBe("3\tworking\tmedia\nОсь екран тут");
		expect(await (await handleDevice(get("/sessions/sess-aaaa?since=3"), env, withMedia.deps)).text()).toBe("3\tworking\tmedia");
		const without = await setup();
		expect((await (await handleDevice(get("/sessions/sess-aaaa?since=3"), env, without.deps)).text())).toBe("3\tworking");
	});

	it("/media віддає тіло як є; без медіа, невідома сесія — 404; без секрету 403; не GET — 405", async () => {
		const body = encodeMedia([frame(128, 64, () => 255)], false);
		const { deps } = await setup(body);
		const res = await handleDevice(get("/sessions/sess-aaaa/media"), env, deps);
		expect(res.status).toBe(200);
		expect(res.headers.get("content-type")).toBe("application/octet-stream");
		expect(new Uint8Array(await res.arrayBuffer())).toEqual(body);
		expect((await handleDevice(get("/sessions/sess-aaaa/media", {}), env, deps)).status).toBe(403);
		expect((await handleDevice(get("/sessions/unknown-1/media"), env, deps)).status).toBe(404);
		expect((await handleDevice(get("/sessions/sess-aaaa/media"), env, (await setup()).deps)).status).toBe(404);
		expect((await handleDevice(new Request("https://agent.example/device/sessions/sess-aaaa/media", { method: "POST", headers }), env, deps)).status).toBe(405);
	});
});
