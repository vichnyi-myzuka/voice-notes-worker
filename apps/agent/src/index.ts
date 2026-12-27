// Розгортається через GitHub Actions після мержу в main зі схваленням (environment production-agent, див. README, «CI/CD»).
import type { Env } from "./env";
import { cloudCalendar, cloudLive, cloudLog, cloudSessions } from "./infrastructure/cloud";
import { firmware } from "./infrastructure/firmware";
import { elevenSpeech } from "./infrastructure/speech";
import { workersLlm } from "@voice-notes/core";
import { CALENDAR_LOGIN_PATH, CLOUD_API_PATH, CLOUD_FIRMWARE_PATH, CLOUD_HOOK_PATH, CLOUD_MCP_PATH, CLOUD_MEDIA_PATH, MCP_PATH, SHORTCUT_PATH, TODOIST_LOGIN_PATH, handleCloud, handleCloudFirmware, handleCloudMcp, handleCloudMedia, handleMcp, handleShortcut } from "./interface/cloud";
import { CloudDevice } from "./application/device";
import { parseRepos } from "./application/task";
import { CALENDAR_NOTIFY_PATH, DEVICE_PATH, handleDevice } from "./interface/device";
import { GITHUB_PATH } from "./interface/github";
import { MANAGED_PATH } from "./interface/managed-bots";
import { handleRetiredTelegram, retiredPage, retiredWebhook } from "./interface/retired";
import { TELEGRAM_PATH } from "./interface/telegram";

export { AgentSession } from "./infrastructure/container";
export { CloudLog } from "./infrastructure/cloud";
export { FirmwareBuild, FirmwareBuilder } from "./infrastructure/firmware";
export type { Env } from "./env";

// Картинка з відповіді хмарної сесії для диктофона: лише https і не більше 5 МБ
const IMAGE_MAX = 5_000_000;
async function fetchImage(url: string): Promise<Uint8Array | undefined> {
	const res = await fetch(url, { headers: { accept: "image/*" } });
	if (!res.ok || Number(res.headers.get("content-length") ?? 0) > IMAGE_MAX) return undefined;
	const bytes = new Uint8Array(await res.arrayBuffer());
	return bytes.byteLength <= IMAGE_MAX ? bytes : undefined;
}

export default {
	fetch: (req, env) => {
		const url = new URL(req.url);
		// Запис із Shortcut, диктофон (/device/*) і вебхуки стоять повз Access (див. docs/adr/0003-webhooks-bypass-access.md), решта — за Access.
		// Старий агент (бот і контейнер OpenCode) вимкнено, див. interface/retired
		if (url.pathname === TELEGRAM_PATH) return handleRetiredTelegram(req, env);
		if (url.pathname.startsWith(MANAGED_PATH) || url.pathname === GITHUB_PATH) return retiredWebhook();
		// Агенти працюють у хмарних сесіях Claude (docs/cloud-sessions.md)
		if (url.pathname === SHORTCUT_PATH) return handleShortcut(req, env, { llm: workersLlm(env), repos: parseRepos(env.AGENT_REPOS), cloud: cloudSessions(env.CLOUD_LOG) });
		if (url.pathname.startsWith(MCP_PATH)) return handleMcp(req, env, cloudLog(env.CLOUD_LOG)); // конектори claude.ai (Sure, Сільпо), вхід через Access Managed OAuth
		if (url.pathname.startsWith(CLOUD_MCP_PATH)) return handleCloudMcp(req, env, cloudLog(env.CLOUD_LOG)); // ті самі сервіси для плагінів sure і silpo в хмарних сесіях
		if (url.pathname.startsWith(CLOUD_FIRMWARE_PATH)) return handleCloudFirmware(req, env, firmware(env)); // recorder-build із хмарних сесій
		if (url.pathname.startsWith(CLOUD_MEDIA_PATH)) return handleCloudMedia(req, env, cloudSessions(env.CLOUD_LOG)); // картинки для диктофона із хмарних сесій
		if (url.pathname === CLOUD_HOOK_PATH || url.pathname.startsWith(CLOUD_API_PATH) || url.pathname.startsWith(CALENDAR_LOGIN_PATH) || url.pathname.startsWith(TODOIST_LOGIN_PATH)) {
			const cloud = cloudLog(env.CLOUD_LOG); // один DO: журнал маршруту, входи в claude.ai, Сільпо, Google Calendar і Todoist
			return handleCloud(req, env, cloud, cloud, cloud, cloud, cloudLive(env.CLOUD_LOG), cloud);
		}
		if (url.pathname.startsWith(`${DEVICE_PATH}/`)) return handleDevice(req, env, { agent: new CloudDevice({ cloud: cloudSessions(env.CLOUD_LOG), fetchImage }), llm: workersLlm(env), calendar: cloudCalendar(env.CLOUD_LOG, url.protocol === "https:" ? `${url.origin}${CALENDAR_NOTIFY_PATH}` : undefined), voices: elevenSpeech(env.AI), live: cloudLive(env.CLOUD_LOG) });
		return retiredPage();
	},
} satisfies ExportedHandler<Env>;
