import { safeEqual } from "@voice-notes/core";
import { toMedia } from "../../application/device";
import type { CloudSessions } from "../../domain/agent";
import type { CloudEnv } from "../../env";

// Картинка з хмарної сесії для диктофона (скіл dictaphone-image плагіна agent): файли VM воркеру недоступні, тож сесія шле їх сама.
//   POST /device/cloud/media/<id сесії>   тіло — PNG, JPEG чи GIF → 200 | 400 id | 413 завеликий | 415 формат
// Зберігається лише однобітна версія для екрана; віддає її тільки /device/sessions/<id>/media (DEVICE_SECRET).
//   POST /device/cloud/media/<id сесії>/<id картинки>   PNG чи JPEG, прикріплений до повідомлення (хук pictures.sh), → 200 | ті самі відмови
// Ці зберігаються як є, для чату настінної панелі: GET /device/pictures/<id картинки>.
// Шлях під /device/*, тож повз Access (ADR 0003); x-secret додає проксі Anthropic.
export const CLOUD_MEDIA_PATH = "/device/cloud/media/";
const MAX_BYTES = 5_000_000;

const text = (body: string, status = 200) => new Response(`${body}\n`, { status, headers: { "cache-control": "no-store" } });

export async function handleCloudMedia(req: Request, env: CloudEnv, cloud: Pick<CloudSessions, "saveImage" | "savePicture">): Promise<Response> {
	if (!env.CLOUD_HOOK_SECRET) return text("CLOUD_HOOK_SECRET is not configured", 503);
	if (!(await safeEqual(req.headers.get("x-secret") ?? "", env.CLOUD_HOOK_SECRET))) return text("forbidden", 403);
	if (req.method !== "POST") return text("method not allowed", 405);
	const [, id, picture] = /^(?:session|cse)_([A-Za-z0-9]{8,40})(?:\/(toolu_\w{8,60}\.\d{1,2}))?$/.exec(new URL(req.url).pathname.slice(CLOUD_MEDIA_PATH.length)) ?? [];
	if (!id) return text("bad session or picture id", 400);
	if (Number(req.headers.get("content-length") ?? 0) > MAX_BYTES) return text("image is over 5 MB", 413);
	const bytes = new Uint8Array(await req.arrayBuffer());
	if (bytes.byteLength > MAX_BYTES) return text("image is over 5 MB", 413);
	if (picture) return (await cloud.savePicture(picture, bytes)) ? text("ok") : text("unsupported or broken image: use png or jpg", 415);
	const media = await toMedia(bytes);
	if (!media) return text("unsupported or broken image: use png, jpg or gif", 415);
	await cloud.saveImage(`session_${id}`, media);
	return text("ok");
}
