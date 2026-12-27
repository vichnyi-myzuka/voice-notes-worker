import type { CloudLog } from "./infrastructure/cloud";
import type { AgentSession } from "./infrastructure/container";
import type { FirmwareBuilder } from "./infrastructure/firmware";

// Прив'язки й секрети воркера агента (див. wrangler.toml і README), розкладені на групи: кожен модуль просить лише ту, що йому
// потрібна (`Pick`-подібні типи нижче), а повний `Env` складається лише в `index.ts` і в Durable Object.

// Cloudflare Access: team domain (`<team>.cloudflareaccess.com`) і AUD застосунку
export interface AccessEnv {
	ACCESS_TEAM_DOMAIN?: string;
	ACCESS_AUD?: string;
	LOCAL_DEV?: string; // лише `npm run dev`: вимикає перевірку Access
}

// Контейнер з OpenCode: пароль, ключі моделей і доступ до git, що передаються в нього, і тривалості для коротких перевірок
export interface ContainerEnv {
	// Пароль OpenCode V2 (basic auth, користувач `opencode`) усередині контейнера: воркер підставляє його сам
	OPENCODE_PASSWORD: string;
	// Ключі моделей, що передаються в контейнер (усе необов'язкове)
	ANTHROPIC_API_KEY?: string;
	OPENAI_API_KEY?: string; // також використовує мала модель, що описує дію агента в пості (gpt-6-luna)
	// Підписка Claude замість API-ключа: токен з `claude setup-token`; тоді сесії йдуть через провайдер Claude Agent
	CLAUDE_CODE_OAUTH_TOKEN?: string;
	// Модель Claude Agent (opus, sonnet, haiku, fable); за замовчуванням sonnet
	CLAUDE_MODEL?: string;
	// Тривалості в мс (за замовчуванням 1 година простою, 20 хвилин до зупинки; 5 хвилин — пауза до повтору знімка); коротші значення — для перевірки на Cloudflare
	AGENT_INACTIVITY_MS?: string;
	AGENT_SNAPSHOT_INTERVAL_MS?: string;
	// Скільки мс без роботи агентів і без змін (відкрита вкладка й опитування не рахуються) до зупинки контейнера; за замовчуванням 20 хв
	AGENT_IDLE_STOP_MS?: string;
	// Запобіжники сесії: вартість у USD (за замовчуванням 5) і токени без кешу (за замовчуванням 3 млн); понад ліміт сесію зупиняє alarm
	AGENT_MAX_COST_USD?: string;
	AGENT_MAX_TOKENS?: string;
	AGENT_PROGRESS_MS?: string; // мінімальний інтервал оновлення поста з прогресом (мс; типово 4000)
}

// Чат з агентом у Telegram (окремий бот): токен, секрет вебхука, єдиний дозволений користувач. Whisper — через Workers AI.
export interface ChatEnv {
	BOT_TOKEN?: string;
	NOTES_BOT_TOKEN?: string; // токен бота нотаток: ним іде нагадування про вхід у claude.ai (без нього — BOT_TOKEN старого бота агента)
	TG_WEBHOOK_SECRET?: string;
	TG_OWNER_ID?: string;
	SHORTCUT_SECRET?: string; // секрет (заголовок x-secret) для POST /shortcut: запис з iPhone Shortcut → сесія агента
	DEVICE_SECRET?: string; // секрет (заголовок x-secret) для /device/*: диктофон (ESP32) дивиться на сесії й відповідає голосом
	CHAT_ID?: string; // канал, у який публікуєш задачі (бот адмін): працює так само, як канал бота нотаток
	// JSON-масив [{repo: "owner/name", about: "як власник його називає"}]: з нього бот вибирає репозиторій за вільною фразою (не секрет, див. wrangler.toml)
	AGENT_REPOS?: string;
	AI: Ai;
}

// Диктофон: те, що потрібно /device/*
export type DeviceEnv = Pick<ChatEnv, "DEVICE_SECRET"> & Pick<McpEnv, "TODOIST_CLIENT_SECRET">;

// GitHub: токен для git у контейнері й API воркера, вебхук (/github): секрет підпису і токен для схвалення деплоїв з Telegram
// (Actions: read/write, лише у воркері, у контейнер не йде)
export interface GithubEnv {
	GITHUB_TOKEN?: string;
	GITHUB_WEBHOOK_SECRET?: string;
	GITHUB_APPROVE_TOKEN?: string;
}

// Публікація статичних сайтів (команда `publish` у контейнері): ключ R2 лише на бакет `agent-sites`, endpoint акаунта
// (`https://<account>.r2.cloudflarestorage.com`) і адреса воркера сайтів. Усе йде в контейнер.
export interface PublishEnv {
	R2_ACCESS_KEY_ID?: string;
	R2_SECRET_ACCESS_KEY?: string;
	R2_ENDPOINT?: string;
	SITES_BASE_URL?: string;
	// Публічні сайти (`publish --public`): окремий токен R2 лише на публічний бакет і адреса публічного хоста
	PUBLIC_R2_ACCESS_KEY_ID?: string;
	PUBLIC_R2_SECRET_ACCESS_KEY?: string;
	PUBLIC_SITES_BASE_URL?: string;
}

// MCP-сервіси власника (див. MCP_SERVICES у domain/agent/mcp.ts)
export interface McpEnv {
	// MCP-сервер Sure (`https://<host>/mcp`): адреса, Bearer-токен (MCP_API_TOKEN у Sure) і Service Token Cloudflare Access для тунелю.
	// Без адреси й токена MCP не підключається. Токен і Service Token йдуть у контейнер, а для конектора claude.ai їх підставляє
	// проксі /mcp/sure (interface/cloud/mcp.ts), клієнт їх не бачить.
	SURE_MCP_URL?: string;
	SURE_MCP_TOKEN?: string;
	SURE_ACCESS_CLIENT_ID?: string;
	SURE_ACCESS_CLIENT_SECRET?: string;
	MCP_ACCESS_AUD?: string; // AUD окремого застосунку Access на шлях /mcp (Managed OAuth); без нього /mcp/* відповідає 503
	// Клієнт OAuth у Google Cloud (веб-застосунок, redirect `https://<агент>/calendar/callback`)
	// для входу в Google Calendar (/calendar/login). Без них Календар не підключається, ні до сесій, ні до настінної панелі. У контейнер не йдуть: туди потрапляє лише короткий access-токен.
	GOOGLE_CLIENT_ID?: string;
	GOOGLE_CLIENT_SECRET?: string;
	// Застосунок у Todoist App Management Console (redirect `https://<агент>/todoist/callback`, вебхук `https://<агент>/device/todoist/changed`):
	// миттєві сповіщення про задачі для настінної панелі. Секретом підписано вебхуки.
	TODOIST_CLIENT_ID?: string;
	TODOIST_CLIENT_SECRET?: string;
}

// Збирач прошивки диктофона (vichnyi-myzuka/recorder, див. infrastructure/firmware): окремий контейнер з тулчейном ESP.
// Секрети потрапляють лише в нього (файлами в /root/.config/recorder), не в контейнер сесій.
export interface FirmwareEnv {
	FIRMWARE_BUILDER: DurableObjectNamespace<FirmwareBuilder>;
	// Вміст endpoints.toml прошивки (адреси й секрети, що build.rs вшиває в прошивку; [firmware] url і publish_secret для публікації)
	RECORDER_ENDPOINTS?: string;
	// Приватний ключ підпису Ed25519 (hex, як ~/.config/recorder/firmware.key): без нього лише збірка, без публікації
	RECORDER_FIRMWARE_KEY?: string;
}

// Спайк хмарних сесій Claude (interface/cloud): API-тригер маршруту claude.ai (Fire URL і токен) і секрет, яким хук `Stop` у хмарній
// сесії підписує запит на /device/cloud/hook (заголовок x-secret). Усе лише у воркері.
export interface CloudEnv {
	CLAUDE_ROUTINE_URL?: string;
	CLAUDE_ROUTINE_TOKEN?: string;
	CLOUD_HOOK_SECRET?: string;
}

export interface Env extends AccessEnv, ContainerEnv, ChatEnv, GithubEnv, PublishEnv, McpEnv, FirmwareEnv, CloudEnv {
	AGENT_SESSION: DurableObjectNamespace<AgentSession>;
	CLOUD_LOG: DurableObjectNamespace<CloudLog>; // спайк хмарних сесій: журнал запусків і хуків
}
