// Розгортається через GitHub Actions після мержу в main зі схваленням (environment production-agent, див. README, «CI/CD»).
import type { Env } from "./env";
import { cloudLog } from "./infrastructure/cloud";
import { durableAgent } from "./infrastructure/container";
import { workersLlm } from "@voice-notes/core";
import { handleFetch } from "./interface/http";
import { CLOUD_API_PATH, CLOUD_HOOK_PATH, handleCloud } from "./interface/cloud";
import { DEVICE_PATH, handleDevice } from "./interface/device";
import { GITHUB_PATH, handleGithub } from "./interface/github";
import { MANAGED_PATH, handleManagedBotCreated, handleManagedWebhook, sendNewBotLink, syncManagedUpdates } from "./interface/managed-bots";
import { SHORTCUT_PATH, TELEGRAM_PATH, handleShortcut, handleTelegram, parseRepos } from "./interface/telegram";

export { AgentSession } from "./infrastructure/container";
export { CloudLog } from "./infrastructure/cloud";
export { FirmwareBuild, FirmwareBuilder } from "./infrastructure/firmware";
export type { Env } from "./env";

export default {
	fetch: (req, env, ctx) => {
		const url = new URL(req.url);
		const agent = durableAgent(env.AGENT_SESSION, url.origin);
		// Вебхуки Telegram і GitHub, запис із Shortcut і диктофон (/device/*) стоять повз Access (див. docs/adr/0003-webhooks-bypass-access.md), решта — за Access.
		if (url.pathname === TELEGRAM_PATH) return handleTelegram(req, env, { agent, llm: workersLlm(env), repos: parseRepos(env.AGENT_REPOS), defer: (w) => ctx.waitUntil(w), syncCommands: true, managed: { newBot: sendNewBotLink, created: (bot, managed, origin) => handleManagedBotCreated(bot, env, managed, origin), sync: (bot) => syncManagedUpdates(bot, env) } });
		if (url.pathname.startsWith(MANAGED_PATH)) return handleManagedWebhook(req, env, (w) => ctx.waitUntil(w));
		if (url.pathname === SHORTCUT_PATH) return handleShortcut(req, env, { agent, llm: workersLlm(env), repos: parseRepos(env.AGENT_REPOS), defer: (w) => ctx.waitUntil(w) });
		if (url.pathname === CLOUD_HOOK_PATH || url.pathname.startsWith(CLOUD_API_PATH)) {
			const cloud = cloudLog(env.CLOUD_LOG); // один DO: і журнал маршруту, і вхід у claude.ai
			return handleCloud(req, env, cloud, cloud);
		}
		if (url.pathname.startsWith(`${DEVICE_PATH}/`)) return handleDevice(req, env, { agent, llm: workersLlm(env) });
		if (url.pathname === GITHUB_PATH) return handleGithub(req, env, { agent, defer: (w) => ctx.waitUntil(w) });
		return handleFetch(req, env, agent);
	},
} satisfies ExportedHandler<Env>;
