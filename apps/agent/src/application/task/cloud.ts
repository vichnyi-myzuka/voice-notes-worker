import type { Llm } from "@voice-notes/core";
import type { CloudSessions } from "../../domain/agent";
import { planTask } from "./plan";
import type { KnownRepo } from "./repos";

// Моделі Claude за назвами, які дає роутер чи префікс «@opus». За замовчуванням sonnet, як у контейнерних сесіях.
const MODELS: Record<string, string> = { opus: "claude-opus-5-5", sonnet: "claude-sonnet-5-5", haiku: "claude-haiku-5-5", fable: "claude-fable-5-1" };
export const DEFAULT_CLOUD_MODEL = MODELS.sonnet;
export const cloudModel = (name?: string) => (name && (MODELS[name.toLowerCase()] ?? (name.startsWith("claude-") ? name : undefined))) || DEFAULT_CLOUD_MODEL;

// Нова задача з голосу чи тексту → хмарна сесія Claude: роутер вибирає репозиторій, назву гілки (`agent/<назва>`, сервер Claude
// додає суфікс) і назву сесії. Без репозиторію сесія стартує порожньою (задачі з даними, питання). MCP власника тут не вмикаються:
// у хмарі вони підключені в акаунті Claude.
export async function startCloudTask(llm: Llm, repos: KnownRepo[], cloud: Pick<CloudSessions, "create">, transcript: string): Promise<{ id?: string; url?: string; title: string; repo?: string }> {
	const plan = await planTask(llm, repos, transcript);
	const title = plan.route.title ?? plan.prompt.slice(0, 80);
	const created = await cloud.create({
		text: plan.prompt,
		title,
		...(plan.repo && { repo: plan.repo, branch: `agent/${plan.route.name ?? "task"}` }),
		model: cloudModel(plan.model),
	});
	return { ...created, title, ...(plan.repo && { repo: plan.repo }) };
}
