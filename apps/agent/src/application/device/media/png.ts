import type { Rgba } from "./rmv1";

// PNG без черезрядковості (Adam7): усі типи кольору й глибини, tRNS для палітри. Розпакування — DecompressionStream (є і в workerd, і в Node).
const SIGNATURE = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];
const CHANNELS: Record<number, number> = { 0: 1, 2: 3, 3: 1, 4: 2, 6: 4 };
const PIXELS_MAX = 16_000_000;

export const isPng = (b: Uint8Array) => SIGNATURE.every((v, i) => b[i] === v);

async function inflate(data: Uint8Array): Promise<Uint8Array> {
	const stream = new Blob([data as unknown as ArrayBuffer]).stream().pipeThrough(new DecompressionStream("deflate"));
	return new Uint8Array(await new Response(stream).arrayBuffer());
}

export async function decodePng(bytes: Uint8Array): Promise<Rgba | undefined> {
	if (!isPng(bytes)) return undefined;
	const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
	let width = 0, height = 0, depth = 0, color = 0, interlace = 0;
	let palette: Uint8Array = new Uint8Array(0);
	let trns: Uint8Array = new Uint8Array(0);
	const idat: Uint8Array[] = [];
	for (let at = 8; at + 8 <= bytes.length; ) {
		const len = view.getUint32(at);
		const type = String.fromCharCode(...bytes.subarray(at + 4, at + 8));
		const body = bytes.subarray(at + 8, at + 8 + len);
		if (type === "IHDR") {
			width = view.getUint32(at + 8);
			height = view.getUint32(at + 12);
			[depth, color, , , interlace] = [...body.subarray(8, 13)];
		} else if (type === "PLTE") palette = body;
		else if (type === "tRNS") trns = body;
		else if (type === "IDAT") idat.push(body);
		else if (type === "IEND") break;
		at += 12 + len;
	}
	const channels = CHANNELS[color];
	if (!width || !height || !channels || interlace || width * height > PIXELS_MAX || ![1, 2, 4, 8, 16].includes(depth)) return undefined;

	const total = idat.reduce((n, c) => n + c.length, 0);
	const joined: Uint8Array = new Uint8Array(total);
	idat.reduce((n, c) => (joined.set(c, n), n + c.length), 0);
	const raw = await inflate(joined).catch(() => undefined);
	const bpp = Math.max(1, (channels * depth) >> 3); // байтів на піксель для фільтрів
	const stride = Math.ceil((width * channels * depth) / 8);
	if (!raw || raw.length < (stride + 1) * height) return undefined;

	// Знімаємо фільтри рядків.
	const px = new Uint8Array(stride * height);
	for (let y = 0; y < height; y++) {
		const filter = raw[y * (stride + 1)];
		const line = raw.subarray(y * (stride + 1) + 1, (y + 1) * (stride + 1));
		for (let i = 0; i < stride; i++) {
			const a = i >= bpp ? px[y * stride + i - bpp] : 0;
			const b = y ? px[(y - 1) * stride + i] : 0;
			const c = y && i >= bpp ? px[(y - 1) * stride + i - bpp] : 0;
			let add = 0;
			if (filter === 1) add = a;
			else if (filter === 2) add = b;
			else if (filter === 3) add = (a + b) >> 1;
			else if (filter === 4) {
				const p = a + b - c;
				const pa = Math.abs(p - a), pb = Math.abs(p - b), pc = Math.abs(p - c);
				add = pa <= pb && pa <= pc ? a : pb <= pc ? b : c;
			} else if (filter > 4) return undefined;
			px[y * stride + i] = (line[i] + add) & 0xff;
		}
	}

	// Вибірка значення каналу (приведене до 0..255, для палітри й 1-8 біт без приведення — «сире»).
	const sample = (y: number, index: number): number => {
		const row = y * stride;
		if (depth === 8) return px[row + index];
		if (depth === 16) return px[row + index * 2];
		const bit = index * depth;
		return (px[row + (bit >> 3)] >> (8 - depth - (bit & 7))) & ((1 << depth) - 1);
	};
	const max = (1 << Math.min(depth, 8)) - 1;
	const out = new Uint8Array(width * height * 4);
	for (let y = 0; y < height; y++) {
		for (let x = 0; x < width; x++) {
			const o = (y * width + x) * 4;
			const s = (c: number) => sample(y, x * channels + c);
			const scale = (v: number) => (depth < 8 ? Math.round((v * 255) / max) : v);
			let r: number, g: number, b: number, a = 255;
			if (color === 3) {
				const i = s(0);
				[r, g, b] = [palette[i * 3] ?? 0, palette[i * 3 + 1] ?? 0, palette[i * 3 + 2] ?? 0];
				a = trns[i] ?? 255;
			} else if (color === 0 || color === 4) {
				r = g = b = scale(s(0));
				if (color === 4) a = s(1);
				else if (trns.length >= 2 && depth <= 8 && s(0) === ((trns[0] << 8) | trns[1])) a = 0;
			} else {
				[r, g, b] = [s(0), s(1), s(2)];
				if (color === 6) a = s(3);
			}
			out.set([r, g, b, a], o);
		}
	}
	return { width, height, data: out, delay: 0 };
}
