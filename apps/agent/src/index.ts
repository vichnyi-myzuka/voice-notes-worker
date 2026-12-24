// Розгортається через GitHub Actions після мержу в main зі схваленням (environment production-agent, див. README, «CI/CD»).
import type { Env } from "./env";
import { cloudLog, cloudSessions } from "./infrastructure/cloud";
import { durableAgent } from "./infrastructure/container";
import { firmware } from "./infrastructure/firmware";
import { workersLlm } from "@voice-notes/core";
import { handleFetch } from "./interface/http";
import { CLOUD_API_PATH, CLOUD_FIRMWARE_PATH, CLOUD_HOOK_PATH, CLOUD_MCP_PATH, MCP_PATH, SHORTCUT_PATH, handleCloud, handleCloudFirmware, handleCloudMcp, handleMcp, handleShortcut } from "./interface/cloud";
import { CloudDevice } from "./application/device";
import { parseRepos } from "./application/task";
import { DEVICE_PATH, handleDevice } from "./interface/device";
import { GITHUB_PATH, handleGithub } from "./interface/github";
import { MANAGED_PATH, handleManagedBotCreated, handleManagedWebhook, sendNewBotLink, syncManagedUpdates } from "./interface/managed-bots";
import { TELEGRAM_PATH, handleTelegram } from "./interface/telegram";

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
	fetch: (req, env, ctx) => {
		const url = new URL(req.url);
		const agent = durableAgent(env.AGENT_SESSION, url.origin);
		// Вебхуки Telegram і GitHub, запис із Shortcut і диктофон (/device/*) стоять повз Access (див. docs/adr/0003-webhooks-bypass-access.md), решта — за Access.
		if (url.pathname === TELEGRAM_PATH) return handleTelegram(req, env, { agent, llm: workersLlm(env), repos: parseRepos(env.AGENT_REPOS), defer: (w) => ctx.waitUntil(w), syncCommands: true, managed: { newBot: sendNewBotLink, created: (bot, managed, origin) => handleManagedBotCreated(bot, env, managed, origin), sync: (bot) => syncManagedUpdates(bot, env) } });
		if (url.pathname.startsWith(MANAGED_PATH)) return handleManagedWebhook(req, env, (w) => ctx.waitUntil(w));
		// Агенти переїжджають у хмарні сесії Claude (docs/cloud-sessions.md): Shortcut і диктофон працюють із ними, а не з контейнером
		if (url.pathname === SHORTCUT_PATH) return handleShortcut(req, env, { llm: workersLlm(env), repos: parseRepos(env.AGENT_REPOS), cloud: cloudSessions(env.CLOUD_LOG) });
		if (url.pathname.startsWith(MCP_PATH)) return handleMcp(req, env, cloudLog(env.CLOUD_LOG)); // конектори claude.ai (Sure, Сільпо), вхід через Access Managed OAuth
		if (url.pathname.startsWith(CLOUD_MCP_PATH)) return handleCloudMcp(req, env, cloudLog(env.CLOUD_LOG)); // ті самі сервіси для плагінів sure і silpo в хмарних сесіях
		if (url.pathname.startsWith(CLOUD_FIRMWARE_PATH)) return handleCloudFirmware(req, env, firmware(env)); // recorder-build із хмарних сесій
		if (url.pathname === CLOUD_HOOK_PATH || url.pathname.startsWith(CLOUD_API_PATH)) {
			const cloud = cloudLog(env.CLOUD_LOG); // один DO: журнал маршруту, вхід у claude.ai і вхід у Сільпо
			return handleCloud(req, env, cloud, cloud, cloud);
		}
		if (url.pathname.startsWith(`${DEVICE_PATH}/`)) return handleDevice(req, env, { agent: new CloudDevice({ cloud: cloudSessions(env.CLOUD_LOG), fetchImage }), llm: workersLlm(env) });
		if (url.pathname === GITHUB_PATH) return handleGithub(req, env, { agent, defer: (w) => ctx.waitUntil(w) });
		return handleFetch(req, env, agent);
	},
} satisfies ExportedHandler<Env>;
