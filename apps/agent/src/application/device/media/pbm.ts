// Формат для OLED диктофона (прошивка: recorder/logic/src/media.rs): картинка чи GIF як PBM `P4` 128x64 (кілька підряд — анімація).
// Прошивка відкидає все, що не збігається з форматом точно (розмір, довжина, понад 40 кадрів, неправильний `# delay=`).

export const WIDTH = 128;
export const HEIGHT = 64;
export const FRAME_BYTES = (WIDTH / 8) * HEIGHT; // 1024
export const FRAMES_MAX = 40;
export const DELAY_MIN_MS = 40;
export const DELAY_MAX_MS = 0xffff;

// Декодований кадр: RGBA (4 байти на піксель) і затримка після нього.
export type Rgba = { width: number; height: number; data: Uint8Array; delay: number };

const lum = (r: number, g: number, b: number) => 0.299 * r + 0.587 * g + 0.114 * b;

// Яскравість кадру з урахуванням прозорості (прозоре — чорне).
function luminance(img: Rgba): Float32Array {
	const out = new Float32Array(img.width * img.height);
	for (let i = 0; i < out.length; i++) {
		const o = i * 4;
		out[i] = lum(img.data[o], img.data[o + 1], img.data[o + 2]) * (img.data[o + 3] / 255);
	}
	return out;
}

// Кадр 128x64 у 1024 байти. Уже 1-бітний (чисто чорно-білий) кадр рівно 128x64 копіюється як є; решта вписується
// у 128x64 зі збереженням пропорцій (поле чорне, картинка по центру) й дізериться за Флойдом-Стейнбергом.
export function toBits(img: Rgba): Uint8Array {
	const src = luminance(img);
	const exact = img.width === WIDTH && img.height === HEIGHT && src.every((v) => v === 0 || v === 255);
	const field = new Float32Array(WIDTH * HEIGHT);
	let box = { x: 0, y: 0, w: WIDTH, h: HEIGHT };
	if (exact) field.set(src);
	else {
		const scale = Math.min(WIDTH / img.width, HEIGHT / img.height);
		const w = Math.max(1, Math.min(WIDTH, Math.round(img.width * scale)));
		const h = Math.max(1, Math.min(HEIGHT, Math.round(img.height * scale)));
		box = { x: Math.floor((WIDTH - w) / 2), y: Math.floor((HEIGHT - h) / 2), w, h };
		for (let y = 0; y < h; y++) {
			// Клітинка джерела для пікселя: усереднюємо всі пікселі, що в неї потрапили (мінімум один).
			const y0 = Math.floor((y * img.height) / h);
			const y1 = Math.max(y0 + 1, Math.floor(((y + 1) * img.height) / h));
			for (let x = 0; x < w; x++) {
				const x0 = Math.floor((x * img.width) / w);
				const x1 = Math.max(x0 + 1, Math.floor(((x + 1) * img.width) / w));
				let sum = 0;
				for (let sy = y0; sy < y1; sy++) for (let sx = x0; sx < x1; sx++) sum += src[sy * img.width + sx];
				field[(box.y + y) * WIDTH + box.x + x] = sum / ((y1 - y0) * (x1 - x0));
			}
		}
	}
	const out = new Uint8Array(FRAME_BYTES);
	for (let y = 0; y < HEIGHT; y++) {
		for (let x = 0; x < WIDTH; x++) {
			const i = y * WIDTH + x;
			const old = field[i];
			const lit = old >= 128;
			if (lit) out[y * 16 + (x >> 3)] |= 0x80 >> (x & 7);
			if (exact) continue;
			// Похибка розходиться лише по сусідах усередині картинки: чорне поле не засвічується.
			const err = old - (lit ? 255 : 0);
			const spread = (dx: number, dy: number, k: number) => {
				const nx = x + dx;
				const ny = y + dy;
				if (nx >= box.x && nx < box.x + box.w && ny >= box.y && ny < box.y + box.h) field[ny * WIDTH + nx] += err * k;
			};
			spread(1, 0, 7 / 16);
			spread(-1, 1, 3 / 16);
			spread(0, 1, 5 / 16);
			spread(1, 1, 1 / 16);
		}
	}
	return out;
}

// Проріджує кадри до FRAMES_MAX, зберігаючи загальну тривалість: кожен лишений кадр отримує затримки пропущених.
export function thin(frames: Rgba[]): Rgba[] {
	if (frames.length <= FRAMES_MAX) return frames;
	const out: Rgba[] = [];
	for (let k = 0; k < FRAMES_MAX; k++) {
		const from = Math.floor((k * frames.length) / FRAMES_MAX);
		const to = Math.floor(((k + 1) * frames.length) / FRAMES_MAX);
		let delay = 0;
		for (let i = from; i < to; i++) delay += frames[i].delay;
		out.push({ ...frames[from], delay });
	}
	return out;
}

// Тіло для диктофона: послідовність PBM `P4` 128x64 без роздільників (1..FRAMES_MAX кадрів; більше проріджується).
// Кадр: `P4\n# delay=<мс>\n[# loop\n]128 64\n` і 1024 байти. Як у PBM, 1 = чорний: світиться піксель з нулем, тож біти
// інвертуються відносно toBits (там 1 = світиться). `# loop` лише в першому кадрі: крутити по колу, інакше стоп на останньому.
export function encodeMedia(frames: Rgba[], loop: boolean): Uint8Array {
	if (frames.length === 0) throw new Error("no frames");
	const used = thin(frames);
	const enc = new TextEncoder();
	const parts = used.map((frame, i) => {
		const delay = Math.min(DELAY_MAX_MS, Math.max(DELAY_MIN_MS, Math.round(frame.delay)));
		const head = enc.encode(`P4\n# delay=${delay}\n${loop && i === 0 ? "# loop\n" : ""}${WIDTH} ${HEIGHT}\n`);
		const out = new Uint8Array(head.length + FRAME_BYTES);
		out.set(head);
		const bits = toBits(frame);
		for (let k = 0; k < FRAME_BYTES; k++) out[head.length + k] = ~bits[k] & 0xff;
		return out;
	});
	const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
	let at = 0;
	for (const part of parts) (out.set(part, at), (at += part.length));
	return out;
}
