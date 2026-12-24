import { safeEqual } from "@voice-notes/core";
import type { CloudEnv } from "../../env";

// Збирач прошивки диктофона для хмарних сесій: команда recorder-build плагіна agent шле сюди те саме, що контейнер сесій — на
// http://firmware.build (infrastructure/firmware). Шлях під /device/*, тож повз Access (ADR 0003); x-secret додає проксі Anthropic.
export const CLOUD_FIRMWARE_PATH = "/device/cloud/firmware/";

export async function handleCloudFirmware(req: Request, env: CloudEnv, firmware: (req: Request) => Promise<Response>): Promise<Response> {
	if (!env.CLOUD_HOOK_SECRET) return new Response("CLOUD_HOOK_SECRET is not configured\n", { status: 503 });
	if (!(await safeEqual(req.headers.get("x-secret") ?? "", env.CLOUD_HOOK_SECRET))) return new Response("forbidden\n", { status: 403 });
	const url = new URL(req.url);
	return firmware(new Request(`http://firmware.build/${url.pathname.slice(CLOUD_FIRMWARE_PATH.length)}${url.search}`, req));
}
