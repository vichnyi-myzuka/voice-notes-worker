import { decode as decodeJpeg } from "jpeg-js";
import { decodeGif, isGif } from "./gif";
import { decodePng, isPng } from "./png";
import { encodeMedia, type Rgba } from "./rmv1";

export { DELAY_MIN_MS, FLAG_LOOP, FRAMES_MAX, FRAME_BYTES, HEIGHT, WIDTH, encodeMedia, toBits, type Rgba } from "./rmv1";
export { decodeGif, decodePng };

// Картинка (PNG/JPEG) чи GIF → тіло RMV1 для диктофона. undefined — формат не підтримано чи файл пошкоджено
// (WebP не декодуємо). GIF крутиться по колу, якщо кадрів більше одного; картинка — один кадр без циклу.
export async function toMedia(bytes: Uint8Array): Promise<Uint8Array | undefined> {
	try {
		if (isGif(bytes)) {
			const frames = decodeGif(bytes);
			return frames && encodeMedia(frames, frames.length > 1);
		}
		let frame: Rgba | undefined;
		if (isPng(bytes)) frame = await decodePng(bytes);
		else if (bytes[0] === 0xff && bytes[1] === 0xd8) {
			const img = decodeJpeg(bytes, { useTArray: true, formatAsRGBA: true, maxResolutionInMP: 16 });
			frame = { width: img.width, height: img.height, data: img.data as unknown as Uint8Array, delay: 0 };
		}
		return frame && encodeMedia([frame], false);
	} catch (err) {
		console.error("media convert failed:", err);
		return undefined;
	}
}
