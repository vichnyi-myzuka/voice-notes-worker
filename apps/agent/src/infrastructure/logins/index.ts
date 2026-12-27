// Входи в сервіси власника для MCP-серверів у контейнері сесії (див. mcpConfig у payload.ts). Саму логіку OAuth дає @voice-notes/oauth.
// Власник один раз відкриває сторінку входу; токени живуть у сховищі Durable Object, у контейнер іде лише короткий access-токен.
import { OAuthLogin } from "@voice-notes/oauth";
import type { OAuthMcpName } from "../../domain/agent";

export const SILPO_MCP_URL = "https://mcp.silpo.ua/mcp";
const SILPO_ISSUER = "https://mcp.silpo.ua";

// Офіційний MCP Сільпо: OAuth 2.1 з PKCE і динамічною реєстрацією клієнта (/silpo/login; для хмарних сесій окремий вхід, CLOUD_SILPO_PATH).
export const silpoLogin = (storage: ConstructorParameters<typeof OAuthLogin>[0], callbackPath = "/silpo/callback") =>
	new OAuthLogin(storage, {
		name: "silpo",
		key: "silpo",
		authUrl: `${SILPO_ISSUER}/authorize`,
		tokenUrl: `${SILPO_ISSUER}/token`,
		callbackPath,
		register: { url: `${SILPO_ISSUER}/register`, clientName: "Agent" },
	});

// Вхід для хмарних сесій: свій клієнт і свої токени в DO CloudLog, тож він не залежить від контейнера і не ділить з ним refresh-токен.
export const CLOUD_SILPO_PATH = "/api/cloud/silpo/";

export const CLOUDFLARE_MCP_URL = "https://mcp.cloudflare.com/mcp";
const CLOUDFLARE_ISSUER = "https://mcp.cloudflare.com";
// Лише читання (`offline_access` потрібен для refresh-токена): права на запис навмисно не запитуємо.
export const CLOUDFLARE_SCOPE = "offline_access user:read account:read";

// Офіційний MCP Cloudflare: OAuth 2.1 з PKCE і динамічною реєстрацією клієнта (/cloudflare/login).
export const cloudflareLogin = (storage: ConstructorParameters<typeof OAuthLogin>[0]) =>
	new OAuthLogin(storage, {
		name: "cloudflare",
		key: "cloudflare",
		authUrl: `${CLOUDFLARE_ISSUER}/authorize`,
		tokenUrl: `${CLOUDFLARE_ISSUER}/token`,
		callbackPath: "/cloudflare/callback",
		scope: CLOUDFLARE_SCOPE,
		register: { url: `${CLOUDFLARE_ISSUER}/register`, clientName: "Agent" },
	});

export type GoogleClient = { id?: string; secret?: string };

// MCP-сервер nspady/google-calendar-mcp: звичайний OAuth 2.0 для веб-застосунку (/calendar/login).
// На відміну від Сільпо, Google не дає динамічної реєстрації: client id і secret беруться з секретів воркера
// (GOOGLE_CLIENT_ID, GOOGLE_CLIENT_SECRET; клієнт у Google Cloud з позначкою «Use this client for an AI-powered agent»).
export const calendarLogin = (storage: ConstructorParameters<typeof OAuthLogin>[0], client: GoogleClient, scope = "https://www.googleapis.com/auth/calendar") =>
	new OAuthLogin(storage, {
		name: "calendar",
		key: "calendar",
		authUrl: "https://accounts.google.com/o/oauth2/v2/auth",
		tokenUrl: "https://oauth2.googleapis.com/token",
		callbackPath: "/calendar/callback",
		// Те саме право, яке просить сам MCP-сервер (його перевірено з усіма інструментами: календарі, події, вільний час, кольори).
		scope,
		authParams: { access_type: "offline", prompt: "consent" }, // без цього Google не видає refresh_token, а без consent — при повторному вході
		client,
	});

// Вхід для настінної панелі (DO CloudLog): читати календарі й міняти події. Адреса повернення та сама, що й у старого агента: вона вже дозволена в Google Cloud.
export const CALENDAR_LOGIN_PATH = "/calendar/";
export const CALENDAR_EVENTS_SCOPE = "https://www.googleapis.com/auth/calendar.events";
export const CALENDAR_PANEL_SCOPE = `https://www.googleapis.com/auth/calendar.readonly ${CALENDAR_EVENTS_SCOPE}`;

// Вхід власника в Todoist: вебхуки застосунку Todoist починає слати лише після нього. Сам токен (лише читання) воркеру не потрібен.
export const TODOIST_LOGIN_PATH = "/todoist/";
export const todoistLogin = (storage: ConstructorParameters<typeof OAuthLogin>[0], client: { id?: string; secret?: string }) =>
	new OAuthLogin(storage, {
		name: "todoist",
		key: "todoist",
		authUrl: "https://app.todoist.com/oauth/authorize",
		tokenUrl: "https://api.todoist.com/oauth/access_token",
		callbackPath: `${TODOIST_LOGIN_PATH}callback`,
		scope: "data:read",
		client,
	});

// Входи всіх OAuth-сервісів реєстру (Sure входу не має). Сторінка /<сервіс>/login і /<сервіс>/callback однакова для всіх.
export const mcpLogins = (storage: ConstructorParameters<typeof OAuthLogin>[0], google: GoogleClient): Record<OAuthMcpName, OAuthLogin> => ({
	silpo: silpoLogin(storage),
	calendar: calendarLogin(storage, google),
	cloudflare: cloudflareLogin(storage),
});
