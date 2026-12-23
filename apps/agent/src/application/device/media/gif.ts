import type { Rgba } from "./rmv1";

// GIF (87a/89a): повні кадри (з урахуванням позиції, прозорості й disposal), затримки з Graphic Control Extension.
const PIXELS_MAX = 4_000_000;
const FRAMES_READ_MAX = 2000;

export const isGif = (b: Uint8Array) => b[0] === 0x47 && b[1] === 0x49 && b[2] === 0x46 && b[3] === 0x38;

function lzw(data: Uint8Array, minBits: number, count: number): Uint8Array {
	const out = new Uint8Array(count);
	const clear = 1 << minBits;
	const end = clear + 1;
	const prefix = new Uint16Array(4096);
	const suffix = new Uint8Array(4096);
	const stack = new Uint8Array(4097);
	let size = minBits + 1, next = end + 1, prev = -1, first = 0;
	let bits = 0, acc = 0, at = 0, n = 0;
	for (let i = 0; i < clear; i++) suffix[i] = i;
	while (n < count) {
		while (bits < size && at < data.length) (acc |= data[at++] << bits), (bits += 8);
		if (bits < size) break;
		let code = acc & ((1 << size) - 1);
		acc >>= size;
		bits -= size;
		if (code === clear) {
			size = minBits + 1;
			next = end + 1;
			prev = -1;
			continue;
		}
		if (code === end) break;
		const inCode = code;
		let top = 0;
		if (prev === -1) {
			out[n++] = suffix[code];
			prev = first = code;
			continue;
		}
		if (code >= next) {
			stack[top++] = first;
			code = prev;
		}
		while (code >= clear) (stack[top++] = suffix[code]), (code = prefix[code]);
		first = suffix[code];
		stack[top++] = first;
		if (next < 4096) {
			prefix[next] = prev;
			suffix[next] = first;
			if (++next === 1 << size && size < 12) size++;
		}
		prev = inCode;
		while (top > 0 && n < count) out[n++] = stack[--top];
	}
	return out;
}

export function decodeGif(bytes: Uint8Array): Rgba[] | undefined {
	if (!isGif(bytes) || bytes.length < 13) return undefined;
	const u16 = (i: number) => bytes[i] | (bytes[i + 1] << 8);
	const width = u16(6), height = u16(8);
	if (!width || !height || width * height > PIXELS_MAX) return undefined;
	let at = 13;
	let globalPalette: Uint8Array = new Uint8Array(0);
	if (bytes[10] & 0x80) {
		const len = 3 * (2 << (bytes[10] & 7));
		globalPalette = bytes.subarray(at, at + len);
		at += len;
	}
	const frames: Rgba[] = [];
	let canvas = new Uint8Array(width * height * 4);
	let delay = 100, transparent = -1, disposal = 0;
	const skipBlocks = () => {
		while (at < bytes.length && bytes[at]) at += bytes[at] + 1;
		at++;
	};
	while (at < bytes.length && frames.length < FRAMES_READ_MAX) {
		const block = bytes[at++];
		if (block === 0x3b) break;
		if (block === 0x21) {
			const label = bytes[at++];
			if (label === 0xf9) {
				disposal = (bytes[at + 1] >> 2) & 7;
				delay = u16(at + 2) * 10;
				transparent = bytes[at + 1] & 1 ? bytes[at + 4] : -1;
			}
			skipBlocks();
		} else if (block === 0x2c) {
			const left = u16(at), top = u16(at + 2), w = u16(at + 4), h = u16(at + 6), flags = bytes[at + 8];
			at += 9;
			let palette: Uint8Array = globalPalette;
			if (flags & 0x80) {
				const len = 3 * (2 << (flags & 7));
				palette = bytes.subarray(at, at + len);
				at += len;
			}
			const minBits = bytes[at++];
			const chunks: Uint8Array[] = [];
			while (at < bytes.length && bytes[at]) (chunks.push(bytes.subarray(at + 1, at + 1 + bytes[at]))), (at += bytes[at] + 1);
			at++;
			if (minBits < 2 || minBits > 8) return undefined;
			const joined = new Uint8Array(chunks.reduce((n, c) => n + c.length, 0));
			chunks.reduce((n, c) => (joined.set(c, n), n + c.length), 0);
			const index = lzw(joined, minBits, w * h);
			const before = disposal === 3 ? canvas.slice() : undefined;
			// Рядки черезрядкового кадру йдуть у порядку проходів 0,4,2,1.
			const rows = Array.from({ length: h }, (_, i) => i);
			if (flags & 0x40) {
				const order: number[] = [];
				for (const [start, step] of [[0, 8], [4, 8], [2, 4], [1, 2]]) for (let r = start; r < h; r += step) order.push(r);
				order.forEach((target, i) => (rows[i] = target));
			}
			for (let i = 0; i < h; i++) {
				const y = top + rows[i];
				if (y >= height) continue;
				for (let x = 0; x < w; x++) {
					const px = left + x;
					const c = index[i * w + x];
					if (px >= width || c === transparent) continue;
					const o = (y * width + px) * 4;
					canvas[o] = palette[c * 3] ?? 0;
					canvas[o + 1] = palette[c * 3 + 1] ?? 0;
					canvas[o + 2] = palette[c * 3 + 2] ?? 0;
					canvas[o + 3] = 255;
				}
			}
			frames.push({ width, height, data: canvas.slice(), delay });
			if (disposal === 2) {
				for (let y = top; y < Math.min(height, top + h); y++) canvas.fill(0, (y * width + left) * 4, (y * width + Math.min(width, left + w)) * 4);
			} else if (disposal === 3 && before) canvas = before;
			delay = 100;
			transparent = -1;
			disposal = 0;
		} else return frames.length ? frames : undefined;
	}
	return frames.length ? frames : undefined;
}
