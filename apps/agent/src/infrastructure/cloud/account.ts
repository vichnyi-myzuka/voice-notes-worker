// СПАЙК (docs/cloud-sessions.md, «Звичайні сесії через HTTP API»): власний вхід воркера в claude.ai і виклики недокументованого
// API хмарних сесій, яким користується CLI `claude`. Формати записано з трафіку й коду CLI 2.1.318: можуть змінитися без попередження.
// Токени живуть лише в сховищі Durable Object і назовні (у відповіді API воркера) не віддаються.
import type { AgentStatus, ChatMessage, CloudAsk } from "../../domain/agent";
import { addOlder, addRecent, carried, pullsIn, type ChatEvent, type History, type Page } from "./history";
import { coordinatorId, lastPost, projectName, type ProjectEvent, type ProjectPost } from "./projects";
import { REMOTE_TITLE, advance, cardMessage, cardNote, cardRequestId, newest, threadIds, threadNotes, type Mark, type ThreadLog, type ThreadNotes } from "./threads";

// Константи CLI (`claude`): клієнт OAuth, сторінка входу claude.ai, обмін і оновлення токена, сторінка з кодом для ручного вставлення
export const CLIENT_ID = "9d1c250a-e61b-44d9-88ed-5944d1962f5e";
export const AUTHORIZE_URL = "https://claude.com/cai/oauth/authorize";
export const TOKEN_URL = "https://platform.claude.com/v1/oauth/token";
export const MANUAL_REDIRECT_URL = "https://platform.claude.com/oauth/code/callback";
export const API = "https://api.anthropic.com";
// Мінімум для сесій: профіль (організація), сесії Claude Code і inference (без нього сесію, можливо, не створити)
export const SCOPES = "user:profile user:inference user:sessions:claude_code";
const REFRESH_BEFORE_MS = 5 * 60_000;
const MAX_REFRESH_LOG = 20;

// repo необов'язковий: сесія без репозиторію (задачі з даними, питання). title — назва в застосунку Claude (інакше початок тексту).
export type NewSessionInput = { text: string; repo?: string; title?: string; branch?: string; model?: string; environmentId?: string; env?: Record<string, string>; mcpServers?: Record<string, unknown> };

export type Storage = { get<T>(key: string): Promise<T | undefined>; put(key: string, value: unknown): Promise<void>; delete(key: string): Promise<boolean> };

type Tokens = { access: string; refresh: string; expiresAt: number; refreshExpiresAt?: number; scope: string; orgUuid?: string; obtainedAt: number };
// was — попередні сесії чату: диктофон ще може тримати на екрані старий id
export type SavedProject = { id: string; name: string; was?: string[] };
// Гілка проєкту: стан сесії, останнє видиме повідомлення й незакрита картка рішення
export type ThreadState = { state: SessionState; log: ThreadLog; prs?: number[] };
type SavedThread = ThreadLog & { at?: string; requests: PendingAction[] };
type Pending = { verifier: string; state: string; at: number };
// Що показало кожне оновлення: чи прийшов новий refresh-токен і на скільки продовжено строки (без самих токенів)
export type RefreshNote = { at: number; ok: boolean; rotated?: boolean; expiresIn?: number; refreshExpiresIn?: number; status?: number; error?: string };
export type AuthStatus = { loggedIn: boolean; scope?: string; orgUuid?: string; obtainedAt?: number; expiresAt?: number; refreshExpiresAt?: number; refreshes: RefreshNote[] };

type TokenResponse = { access_token: string; refresh_token?: string; expires_in: number; refresh_token_expires_in?: number; scope?: string; organization?: { uuid?: string } };

const b64url = (bytes: ArrayBuffer | Uint8Array) => btoa(String.fromCharCode(...new Uint8Array(bytes))).replaceAll("+", "-").replaceAll("/", "_").replace(/=+$/, "");
const randomB64 = (n: number) => b64url(crypto.getRandomValues(new Uint8Array(n)));

export class ClaudeAccount {
	#refreshing: Promise<Tokens> | undefined;
	#threads = new Map<string, { at: number; threads: ThreadState[]; loading?: Promise<ThreadState[]> }>();
	#rechecked = new Map<string, number>();
	#filling = new Map<string, Promise<void>>();
	#histories = Promise.resolve(); // зміни історій ідуть по черзі: читання й запис у сховище не атомарні

	constructor(
		private readonly storage: Storage,
		private readonly now: () => number = Date.now,
	) {}

	// Крок 1 входу: PKCE і адреса сторінки claude.ai. Після входу platform.claude.com показує код (`<code>#<state>`), його вставляють у finishLogin.
	async startLogin(): Promise<string> {
		const verifier = randomB64(32);
		const state = randomB64(32);
		const challenge = b64url(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(verifier)));
		await this.storage.put("pending", { verifier, state, at: this.now() } satisfies Pending);
		const url = new URL(AUTHORIZE_URL);
		for (const [k, v] of Object.entries({ code: "true", client_id: CLIENT_ID, response_type: "code", redirect_uri: MANUAL_REDIRECT_URL, scope: SCOPES, code_challenge: challenge, code_challenge_method: "S256", state })) url.searchParams.append(k, v);
		return url.toString();
	}

	// Крок 2: обмін коду на токени. Повертає стан входу (без токенів).
	async finishLogin(pasted: string): Promise<AuthStatus> {
		const pending = await this.storage.get<Pending>("pending");
		if (!pending) throw new Error("немає незавершеного входу: спершу відкрий /api/cloud/login");
		const [code, state] = pasted.trim().split("#");
		if (state && state !== pending.state) throw new Error("state не збігається: почни вхід заново");
		const res = await fetch(TOKEN_URL, {
			method: "POST",
			headers: { "content-type": "application/json" },
			body: JSON.stringify({ grant_type: "authorization_code", code, redirect_uri: MANUAL_REDIRECT_URL, client_id: CLIENT_ID, code_verifier: pending.verifier, state: pending.state }),
		});
		if (!res.ok) throw new Error(`обмін коду не вдався: ${res.status} ${(await res.text()).slice(0, 300)}`);
		const body = await res.json<TokenResponse>();
		if (!body.refresh_token) throw new Error("у відповіді немає refresh_token");
		const at = this.now();
		await this.storage.put("tokens", { access: body.access_token, refresh: body.refresh_token, expiresAt: at + body.expires_in * 1000, refreshExpiresAt: body.refresh_token_expires_in ? at + body.refresh_token_expires_in * 1000 : undefined, scope: body.scope ?? SCOPES, orgUuid: body.organization?.uuid, obtainedAt: at } satisfies Tokens);
		await this.storage.delete("pending");
		await this.storage.put("refreshes", []);
		return this.status();
	}

	async status(): Promise<AuthStatus> {
		const t = await this.storage.get<Tokens>("tokens");
		const refreshes = (await this.storage.get<RefreshNote[]>("refreshes")) ?? [];
		if (!t) return { loggedIn: false, refreshes };
		return { loggedIn: true, scope: t.scope, orgUuid: t.orgUuid, obtainedAt: t.obtainedAt, expiresAt: t.expiresAt, refreshExpiresAt: t.refreshExpiresAt, refreshes };
	}

	async logout(): Promise<void> {
		await this.storage.delete("tokens");
		await this.storage.delete("pending");
	}

	// Чинний access-токен: оновлює його, коли до кінця строку лишилось менше REFRESH_BEFORE_MS (або force). Одне оновлення на раз:
	// якщо refresh-токен ротується, два паралельні оновлення зі старим зламали б вхід.
	async tokens(force = false): Promise<Tokens> {
		const t = await this.storage.get<Tokens>("tokens");
		if (!t) throw new Error("воркер не увійшов у claude.ai: відкрий /api/cloud/login");
		if (!force && t.expiresAt - this.now() > REFRESH_BEFORE_MS) return t;
		this.#refreshing ??= this.#refresh(t).finally(() => (this.#refreshing = undefined));
		return this.#refreshing;
	}

	async #refresh(t: Tokens): Promise<Tokens> {
		const at = this.now();
		const res = await fetch(TOKEN_URL, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ grant_type: "refresh_token", refresh_token: t.refresh, client_id: CLIENT_ID, scope: t.scope }) });
		if (!res.ok) {
			await this.#note({ at, ok: false, status: res.status, error: (await res.text()).slice(0, 300) });
			throw new Error(`оновлення токена не вдалося: ${res.status}`);
		}
		const body = await res.json<TokenResponse>();
		const next: Tokens = {
			...t,
			access: body.access_token,
			refresh: body.refresh_token ?? t.refresh,
			expiresAt: at + body.expires_in * 1000,
			refreshExpiresAt: body.refresh_token_expires_in ? at + body.refresh_token_expires_in * 1000 : t.refreshExpiresAt,
			scope: body.scope ?? t.scope,
		};
		await this.storage.put("tokens", next);
		await this.#note({ at, ok: true, rotated: !!body.refresh_token && body.refresh_token !== t.refresh, expiresIn: body.expires_in, refreshExpiresIn: body.refresh_token_expires_in });
		return next;
	}

	async #note(n: RefreshNote): Promise<void> {
		const list = (await this.storage.get<RefreshNote[]>("refreshes")) ?? [];
		await this.storage.put("refreshes", [...list, n].slice(-MAX_REFRESH_LOG));
	}

	async #orgUuid(t: Tokens): Promise<string> {
		if (t.orgUuid) return t.orgUuid;
		const profile = await this.#json<{ organization?: { uuid?: string } }>("GET", "/api/oauth/profile", t, { beta: "oauth-2025-04-20" });
		const uuid = profile.organization?.uuid;
		if (!uuid) throw new Error("профіль не містить organization.uuid");
		await this.storage.put("tokens", { ...t, orgUuid: uuid });
		return uuid;
	}

	async #json<T>(method: string, path: string, t: Tokens, opts: { org?: string; beta?: string; platform?: string; body?: unknown } = {}): Promise<T> {
		const res = await fetch(`${API}${path}`, {
			method,
			headers: {
				authorization: `Bearer ${t.access}`,
				"anthropic-version": "2023-06-01",
				"anthropic-client-platform": opts.platform ?? "claude_code_cli",
				"content-type": "application/json",
				...(opts.org && { "x-organization-uuid": opts.org }),
				...(opts.beta && { "anthropic-beta": opts.beta }),
			},
			body: opts.body === undefined ? undefined : JSON.stringify(opts.body),
		});
		const text = await res.text();
		if (!res.ok) throw new ApiError(res.status, `${method} ${path}: ${res.status} ${text.slice(0, 500)}`);
		return (text ? JSON.parse(text) : {}) as T;
	}

	// Нова хмарна сесія (як `claude --cloud "…"`): репозиторій GitHub, гілка для результату (сервер додає до неї суфікс), середовище
	// (за замовчуванням перше хмарне), змінні середовища і MCP-сервери сесії (поля session_context, які сервер повертає; перевіряє спайк)
	async createSession(input: NewSessionInput): Promise<{ id?: string; raw: unknown }> {
		const t = await this.tokens();
		const org = await this.#orgUuid(t);
		const environmentId = input.environmentId ?? (await this.#defaultEnvironment(t, org));
		const raw = await this.#json<Record<string, unknown>>("POST", "/v1/sessions", t, {
			org,
			beta: "ccr-byoc-2025-07-29",
			body: {
				title: (input.title ?? input.text).slice(0, 80),
				events: [{ type: "event", data: { uuid: crypto.randomUUID(), session_id: "", type: "user", parent_tool_use_id: null, message: { role: "user", content: input.text } } }],
				session_context: {
					sources: input.repo ? [{ type: "git_repository", url: `https://github.com/${input.repo}`, revision: "main" }] : [],
					outcomes: input.repo ? [{ type: "git_repository", git_info: { type: "github", repo: input.repo, branches: [input.branch ?? `claude/${crypto.randomUUID().slice(0, 8)}`] } }] : [],
					model: input.model ?? "claude-opus-5-5",
					...(input.env && { environment_variables: input.env }),
					...(input.mcpServers && { mcp_config: { mcpServers: input.mcpServers } }),
				},
				environment_id: environmentId,
			},
		});
		return { id: typeof raw.id === "string" ? raw.id : undefined, raw };
	}

	async #defaultEnvironment(t: Tokens, org: string): Promise<string> {
		const list = await this.#json<{ environments?: { kind?: string; state?: string; environment_id?: string }[] }>("GET", "/v1/environment_providers?limit=100", t, { org });
		const env = list.environments?.find((e) => e.kind === "anthropic_cloud" && e.state === "active");
		if (!env?.environment_id) throw new Error("немає активного хмарного середовища (environment_providers)");
		return env.environment_id;
	}

	// Дописати в наявну сесію (як `claude -p "…" --cloud <id>`)
	async send(sessionId: string, text: string): Promise<unknown> {
		const t = await this.tokens();
		return this.#json("POST", `/v1/code/sessions/${encodeURIComponent(sessionId)}/events`, t, {
			platform: "claude_code_sdk",
			body: { events: [{ payload: { uuid: crypto.randomUUID(), session_id: sessionId, type: "user", parent_tool_use_id: null, message: { role: "user", content: text } } }] },
		});
	}

	// Повідомлення в чат проєкту. Якщо збережену сесію архівовано, чат веде вже інша, а її id ми не знаємо: повідомлення чекає на неї
	// (followProject, addProject). Розархівовувати стару не можна: відповідав би координатор, якого в чаті вже нема.
	async tellProject(id: string, text: string): Promise<"sent" | "queued"> {
		try {
			await this.send(id, text);
			return "sent";
		} catch (err) {
			if (!(err instanceof ApiError && err.status === 409 && err.message.includes("session_not_active"))) throw err;
		}
		const now = (await this.savedProjects()).find((p) => p.was?.includes(id))?.id;
		await this.#enqueue(now ?? id, [text]);
		console.log(`project chat ${id}: archived, message queued`);
		if (!now) return "queued";
		// Поки надсилали, чат перейшов на нову сесію
		await this.#deliver(now);
		return "sent";
	}

	async #enqueue(id: string, texts: string[]): Promise<void> {
		await this.storage.put(`queue:${id}`, [...((await this.storage.get<string[]>(`queue:${id}`)) ?? []), ...texts].slice(-QUEUE_KEPT));
	}

	// Чергу забираємо до надсилання: паралельний хук не має надіслати те саме вдруге. Що не дійшло, повертається.
	async #deliver(id: string): Promise<void> {
		const texts = await this.storage.get<string[]>(`queue:${id}`);
		if (!texts?.length) return;
		await this.storage.delete(`queue:${id}`);
		for (let i = 0; i < texts.length; i++) {
			try {
				await this.send(id, texts[i]);
			} catch (err) {
				await this.#enqueue(id, texts.slice(i));
				throw err;
			}
		}
	}

	// Відповідь на запит дозволу (Allow / Deny) — подія control_response, як у stream-json протоколі Claude Code. Дозвіл одноразовий і лише
	// на той запит, який бачила людина: якщо його вже закрито чи сесія питає інше — "stale", нічого не шлемо.
	async answer(sessionId: string, requestId: string, allow: boolean): Promise<"ok" | "stale" | "unsupported"> {
		const pending = (await this.session(sessionId)).requiresAction.map((a) => a as PendingAction).find((a) => a.request_id === requestId);
		if (!pending) return "stale";
		if (allow && !allowable(pending)) return "unsupported";
		await this.#respond(sessionId, requestId, allow ? { behavior: "allow", updatedInput: pending.input ?? {} } : { behavior: "deny", message: "Власник відхилив запит" });
		return "ok";
	}

	// Відповідь на питання агента (AskUserQuestion), яке зараз на черзі: номер варіанта чи слова (власний варіант, «Other»). Агент чекає
	// відповіді на всі питання разом, тож попередні тримаємо в сховищі й шлемо з останньою. Вони лишаються там і далі: поки Claude не прибрав
	// запит зі стану, диктофон не має показати його знову.
	async answerQuestion(sessionId: string, requestId: string, step: number, reply: string | number): Promise<"ok" | "stale" | "unsupported"> {
		const { requiresAction, answers = {} } = await this.session(sessionId);
		const pending = requiresAction[0] as PendingAction | undefined;
		const questions = pending && questionsOf(pending);
		if (pending?.request_id !== requestId || !questions || nextQuestion(questions, answers) !== step) return "stale";
		const { question, options } = questions[step];
		const answer = typeof reply === "number" ? options?.[reply]?.label : reply;
		if (!answer) return "unsupported";
		const all = { ...answers, [question]: answer };
		if (nextQuestion(questions, all) === undefined) await this.#respond(sessionId, requestId, { behavior: "allow", updatedInput: { ...(pending.input as object), answers: all } });
		await this.storage.put(`answers:${sessionId}`, { requestId, answers: all } satisfies Answered);
		return "ok";
	}

	async #respond(sessionId: string, requestId: string, response: unknown): Promise<void> {
		const t = await this.tokens();
		await this.#json("POST", `/v1/code/sessions/${encodeURIComponent(sessionId)}/events`, t, {
			platform: "claude_code_sdk",
			body: { events: [{ payload: { uuid: crypto.randomUUID(), session_id: sessionId, type: "control_response", response: { subtype: "success", request_id: requestId, response } } }] },
		});
	}

	// Стан сесії: відповідь лежить у `response_shape`; лишаємо те, що читає людина (без config, де системний промпт сесії).
	// Сесія чекає на людину, а самого запиту в стані немає (так буває з AskUserQuestion) — шукаємо його в подіях.
	async session(sessionId: string): Promise<SessionState> {
		const state = await this.#state(sessionId);
		if (state.bucket === "blocked" && !hasRequest(state)) state.requiresAction = openRequests(await this.#recent<RequestEvent>(sessionId));
		return this.#withAnswers(sessionId, state);
	}

	// Додає вже дані відповіді на питання запиту, який зараз відкрито
	async #withAnswers(sessionId: string, state: SessionState): Promise<SessionState> {
		const pending = state.requiresAction[0] as PendingAction | undefined;
		const answered = pending && questionsOf(pending) && (await this.storage.get<Answered>(`answers:${sessionId}`));
		return answered && answered.requestId === pending.request_id ? { ...state, answers: answered.answers } : state;
	}

	async #state(sessionId: string): Promise<SessionState> {
		const raw = await this.#json<{ response_shape?: Record<string, unknown> }>("GET", `/v1/code/sessions/${encodeURIComponent(sessionId)}`, await this.tokens(), { platform: "claude_code_sdk" });
		return sessionState(raw.response_shape ?? {});
	}

	// 100 подій сесії, найновіші першими; older — з попередньої сторінки
	async #page<E extends { payload?: unknown }>(sessionId: string, older?: string): Promise<Page<E>> {
		const raw = await this.#json<{ data?: E[]; next_cursor?: string | null }>("GET", `/v1/code/sessions/${encodeURIComponent(sessionId)}/events?limit=100&sort_order=desc${older ? `&${older}` : ""}`, await this.tokens(), { platform: "claude_code_sdk" });
		const events = raw.data ?? [];
		// Курсор дає сам API; без нього просимо старіше за останню подію сторінки
		const last = (events.at(-1)?.payload as { uuid?: string } | undefined)?.uuid;
		const next = raw.next_cursor ? new URLSearchParams({ cursor: raw.next_cursor }) : last && events.length >= 100 ? new URLSearchParams({ before_id: last }) : undefined;
		return { events, ...(next && { older: `${next}` }) };
	}

	async #recent<E extends { payload?: unknown }>(sessionId: string): Promise<E[]> {
		return (await this.#page<E>(sessionId)).events;
	}

	// Історія чату (./history). undefined — сесії немає. Старіше дочитується у фоні: наступний запит панелі вже матиме його.
	async chat(sessionId: string): Promise<ChatMessage[] | undefined> {
		const project = (await this.savedProjects()).some((p) => p.id === sessionId) || (await this.#isThread(sessionId));
		let page: Page;
		try {
			page = await this.#page<ChatEvent>(sessionId);
		} catch (err) {
			if (err instanceof ApiError && err.status === 404) return undefined;
			throw err;
		}
		const { messages, gap } = await this.#keep(sessionId, page, project);
		if (gap && !this.#filling.has(sessionId)) {
			const work = this.#fill(sessionId, project)
				.catch((err) => console.error(`chat ${sessionId}: older events:`, err))
				.finally(() => this.#filling.delete(sessionId));
			this.#filling.set(sessionId, work);
		}
		return messages.map(({ key: _, ...m }) => m);
	}

	// Дочитування, що триває (для waitUntil)
	filling(sessionId: string): Promise<void> | undefined {
		return this.#filling.get(sessionId);
	}

	async #isThread(id: string): Promise<boolean> {
		for (const p of await this.savedProjects()) if ((await this.#threadIds(p.id)).includes(id)) return true;
		return false;
	}

	#change(id: string, change: (saved: History | undefined) => History): Promise<History> {
		const work = this.#histories.then(async () => {
			const saved = await this.storage.get<History>(`chat:${id}`);
			const next = change(saved);
			if (JSON.stringify(next) !== JSON.stringify(saved)) await this.storage.put(`chat:${id}`, next);
			return next;
		});
		this.#histories = work.then(
			() => undefined,
			() => undefined,
		);
		return work;
	}

	#keep(id: string, page: Page, project: boolean): Promise<History> {
		return this.#change(id, (saved) => addRecent(saved, page, project));
	}

	async #fill(id: string, project: boolean): Promise<void> {
		let newest = Infinity;
		for (;;) {
			const gap = (await this.storage.get<History>(`chat:${id}`))?.gap;
			if (!gap) return;
			const page = await this.#page<ChatEvent>(id, gap.before);
			await this.#change(id, (saved) => {
				// Поки читали, з'явилася новіша прогалина: почнемо з неї
				if (!saved || saved.gap?.before !== gap.before) return (newest = Infinity), saved ?? { seq: 0, messages: [] };
				const added = addOlder(saved, page, project, newest);
				if (page.events.length && added.oldest === newest) console.warn(`chat ${id}: ${gap.before.split("=")[0]} не дає старіших подій`);
				newest = added.oldest;
				return added.history;
			});
		}
	}

	// Сесії акаунта, найновіші першими (як `claude` CLI: /v1/code/sessions). Архівовані відкидаються.
	async listSessions(limit = 20): Promise<SessionState[]> {
		const t = await this.tokens();
		const raw = await this.#json<{ data?: { response_shape?: Record<string, unknown> }[] }>("GET", `/v1/code/sessions?limit=${Math.min(100, limit * 2)}`, t, { platform: "claude_code_sdk" });
		return (raw.data ?? [])
			.map((x) => sessionState(x.response_shape ?? (x as Record<string, unknown>)))
			.filter((s) => s.id && s.status !== "archived")
			.slice(0, limit);
	}

	// Проєкти, додані власником (id сесії координатора); назва береться з назви його сесії
	async savedProjects(): Promise<SavedProject[]> {
		return (await this.storage.get<SavedProject[]>("projects")) ?? [];
	}

	// undefined — вставлено не id чату проєкту (помилка мережі чи невідомий id — виняток). Якщо в списку є архівований чат з тією самою
	// назвою, новий стає на його місце з його гілками й повідомленнями, що чекали.
	async addProject(pasted: string): Promise<SavedProject | undefined> {
		const id = coordinatorId(pasted);
		const { title, status } = id ? await this.session(id) : {};
		const name = projectName(title);
		if (!id || !name) return undefined;
		if (status !== "archived" && !(await this.savedProjects()).some((p) => p.id === id) && (await this.#replaceArchived(id, name))) {
			await this.#deliver(id).catch((err) => console.error(`project chat ${id}: queue not delivered:`, err));
			return { id, name };
		}
		const saved = (await this.savedProjects()).filter((p) => p.id !== id);
		await this.storage.put("projects", [...saved, { id, name }]);
		return { id, name };
	}

	// Чат проєкту інколи перезапускається з новою сесією, а стару архівовано: писати в неї вже не можна. Нова сесія повідомляє про себе
	// хуком Stop; якщо вона координатор проєкту з тією самою назвою, а збережену сесію архівовано, займає її місце. Гілки лишаються.
	// Останнє повідомлення не переносимо: rev — номер події, у новій сесії він починається спочатку.
	// Сесія, що повідомила про себе, жива: віддаємо їй повідомлення з черги (tellProject).
	async followProject(reported: string): Promise<SavedProject | undefined> {
		const moved = await this.#follow(reported);
		const id = coordinatorId(reported);
		if (id) await this.#deliver(id).catch((err) => console.error(`project chat ${id}: queue not delivered:`, err));
		return moved;
	}

	async #follow(reported: string): Promise<SavedProject | undefined> {
		const id = coordinatorId(reported);
		const before = await this.savedProjects();
		if (!id || !before.length || before.some((p) => p.id === id || p.was?.includes(id))) return undefined;
		const { title, status } = await this.#state(id);
		const name = projectName(title);
		if (!name || status === "archived") return undefined;
		return this.#replaceArchived(id, name);
	}

	// Ставить сесію id на місце архівованого чату з тією самою назвою; undefined — такого нема або їх кілька
	async #replaceArchived(id: string, name: string): Promise<SavedProject | undefined> {
		const before = await this.savedProjects();
		const same = before.filter((p) => p.name === name);
		const archived = await Promise.all(same.map(async (p) => (await this.#state(p.id)).status === "archived"));
		const gone = same.filter((_, i) => archived[i]);
		if (gone.length !== 1) return undefined; // стара ще жива чи незрозуміло, яку з однойменних замінити
		const old = gone[0].id;
		const saved = await this.savedProjects();
		// Поки питали Claude, список міг змінити власник чи паралельний хук
		const replaced = saved.find((p) => p.id === old);
		if (!replaced || saved.some((p) => p.id === id)) return undefined;
		const moved: SavedProject = { id, name, was: [old, ...(replaced.was ?? [])].slice(0, WAS_KEPT) };
		const notes = await this.storage.get<ThreadNotes>(`notes:${old}`);
		await this.storage.put(`threads:${id}`, await this.#threadIds(old));
		if (notes) await this.storage.put(`notes:${id}`, notes);
		const chat = await this.storage.get<History>(`chat:${old}`);
		if (chat) await this.storage.put(`chat:${id}`, carried(chat));
		await this.storage.put("projects", saved.map((p) => (p === replaced ? moved : p)));
		const queued = await this.storage.get<string[]>(`queue:${old}`);
		if (queued?.length) await this.#enqueue(id, queued);
		for (const key of ["post", "threads", "notes", "queue", "chat"]) await this.storage.delete(`${key}:${old}`);
		this.#threads.delete(old);
		return moved;
	}

	async removeProject(id: string): Promise<void> {
		await this.storage.put("projects", (await this.savedProjects()).filter((p) => p.id !== id));
		await this.storage.delete(`post:${id}`);
		for (const thread of await this.#threadIds(id)) {
			await this.storage.delete(`thread:${thread}`);
			await this.storage.delete(`chat:${thread}`);
		}
		await this.storage.delete(`chat:${id}`);
		await this.storage.delete(`threads:${id}`);
		await this.storage.delete(`notes:${id}`);
		await this.storage.delete(`queue:${id}`);
		this.#threads.delete(id);
	}

	// Останнє повідомлення Claude в чаті проєкту. Серед останніх 100 подій його може не бути (координатор стежить за гілками мовчки),
	// тому попереднє знайдене зберігаємо.
	async projectPost(id: string): Promise<ProjectPost | undefined> {
		return (await this.#readProject(id)).post;
	}

	// Події чату проєкту дають і останнє повідомлення, і id гілок; давніші за 100 подій беремо зі збереженого
	async #readProject(id: string): Promise<{ post?: ProjectPost; threads: string[]; marks: Map<string, Mark> }> {
		const page = await this.#page<ProjectEvent>(id);
		const { events } = page;
		await this.#keep(id, page, true);
		const [savedPost, savedIds] = [await this.storage.get<ProjectPost>(`post:${id}`), await this.#threadIds(id)];
		const fresh = lastPost(events);
		const post = fresh && !(savedPost && savedPost.rev >= fresh.rev) ? fresh : savedPost;
		if (post && post !== savedPost) await this.storage.put(`post:${id}`, post);
		const threads = [...new Set([...threadIds(events, id), ...savedIds])].slice(0, THREADS_KEPT);
		if (threads.join() !== savedIds.join()) await this.storage.put(`threads:${id}`, threads);
		const savedNotes = await this.storage.get<ThreadNotes>(`notes:${id}`);
		const notes = Object.fromEntries(Object.entries(threadNotes(events, savedNotes)).filter(([, n]) => !n.id || threads.includes(n.id)).slice(-NOTES_KEPT));
		if (JSON.stringify(notes) !== JSON.stringify(savedNotes ?? {})) await this.storage.put(`notes:${id}`, notes);
		return { post, threads, marks: new Map(Object.values(notes).flatMap((n) => (n.id && n.mark ? [[n.id, n.mark] as const] : []))) };
	}

	async #threadIds(project: string): Promise<string[]> {
		return (await this.storage.get<string[]>(`threads:${project}`)) ?? [];
	}

	// Гілки проєкту без архівованих і завершених. cached: досить недавнього знімка (стан проєкту в переліку), а свіжий береться у фоні,
	// щоб список проєктів не чекав на всі гілки.
	async threads(project: string, cached = false): Promise<ThreadState[]> {
		const known = this.#threads.get(project);
		const age = known ? this.now() - known.at : Infinity;
		if (cached && known && age < THREADS_FRESH_MS) return known.threads;
		const loading = known?.loading ?? this.#loadThreads(project);
		if (!known?.loading) this.#threads.set(project, { at: known?.at ?? 0, threads: known?.threads ?? [], loading });
		if (cached && known && age < THREADS_STALE_MS) {
			loading.catch((err) => console.error(`threads ${project}:`, err));
			return known.threads;
		}
		if (!cached) return loading;
		// Знімка ще нема (воркер щойно прокинувся): перелік проєктів довго не тримаємо, наступне опитування за кілька секунд уже матиме гілки
		loading.catch((err) => console.error(`threads ${project}:`, err));
		return Promise.race([loading, new Promise<ThreadState[]>((resolve) => setTimeout(resolve, THREADS_WAIT_MS, []))]);
	}

	async #loadThreads(project: string): Promise<ThreadState[]> {
		try {
			const { threads: ids, marks } = await this.#readProject(project);
			const resolved = new Set<string>();
			for (const id of ids) if (newest(marks.get(id), (await this.storage.get<SavedThread>(`thread:${id}`))?.mark)?.resolved) resolved.add(id);
			this.#recheck(project, [...resolved]);
			const shown = ids.filter((id) => !resolved.has(id)).slice(0, THREADS_SHOWN);
			const read = await Promise.all(shown.map((id) => this.#readThread(id, false).catch((err: unknown) => void console.error(`thread ${id}:`, err))));
			const remote = new Set(shown.filter((_, i) => read[i]?.state.title === REMOTE_TITLE));
			if (remote.size) await this.storage.put(`threads:${project}`, (await this.#threadIds(project)).filter((id) => !remote.has(id)));
			const threads = read.filter((t, i): t is ThreadState => !!t && !remote.has(shown[i]) && t.state.status !== "archived" && !newest(marks.get(shown[i]), t.log.mark)?.resolved);
			this.#threads.set(project, { at: this.now(), threads });
			return threads;
		} catch (err) {
			const known = this.#threads.get(project);
			if (known?.at) this.#threads.set(project, { at: known.at, threads: known.threads });
			else this.#threads.delete(project);
			throw err;
		}
	}

	// Завершену гілку людина відкриває знову повідомленням, а його видно лише в подіях самої гілки. Дивимось у фоні, щоб перелік не чекав:
	// відкрита гілка з'явиться в наступному знімку.
	#recheck(project: string, resolved: string[]): void {
		if (this.now() - (this.#rechecked.get(project) ?? 0) < RECHECK_MS) return;
		this.#rechecked.set(project, this.now());
		for (const id of resolved.slice(0, THREADS_SHOWN)) this.#readThread(id, false, true).catch((err) => console.error(`thread ${id}:`, err));
	}

	// undefined — це не гілка доданого проєкту
	async thread(id: string): Promise<ThreadState | undefined> {
		for (const p of await this.savedProjects()) if ((await this.#threadIds(p.id)).includes(id)) return this.#readThread(id, true);
		return undefined;
	}

	// Події читаємо для відкритої гілки (fresh) або коли в ній щось сталося відтоді; поки гілка працює, для списку досить збереженого
	// чи завершена вона (resolved): там перше ж повідомлення людини її відкриває
	async #readThread(id: string, fresh: boolean, resolved = false): Promise<ThreadState> {
		const [state, saved] = await Promise.all([this.#state(id), this.storage.get<SavedThread>(`thread:${id}`)]);
		let log: SavedThread = saved ?? { seq: 0, requests: [] };
		if (fresh || ((resolved || agentStatus(state) !== "working") && (!saved || saved.at !== state.lastEventAt))) {
			const page = await this.#page<ProjectEvent & RequestEvent>(id);
			const { events } = page;
			await this.#keep(id, page, true);
			log = { ...advance(saved, events), at: state.lastEventAt, requests: openRequests(events) };
			if (JSON.stringify(log) !== JSON.stringify(saved)) await this.storage.put(`thread:${id}`, log);
		}
		const requiresAction = state.bucket === "blocked" && !hasRequest(state) ? log.requests : state.requiresAction;
		const prs = pullsIn((await this.storage.get<History>(`chat:${id}`))?.messages ?? []);
		return { state: await this.#withAnswers(id, { ...state, id: state.id ?? id, requiresAction }), ...(prs.length && { prs }), log: { seq: log.seq, post: log.post, card: log.card, mark: log.mark } };
	}

	// Відповідь на картку рішення гілки: номер варіанта, слова чи undefined (пропустити). Натиснути картку через API не можна, тож текст іде в гілку, а закриває картку сам Claude.
	async answerCard(id: string, requestId: string, reply: string | number | undefined): Promise<"ok" | "stale" | "unsupported"> {
		const thread = await this.thread(id);
		if (!thread?.log.card || cardRequestId(thread.log) !== requestId) return "stale";
		if (typeof reply === "number" && !thread.log.card.options[reply]) return "unsupported";
		await this.send(id, cardMessage(reply, thread.log.card));
		return "ok";
	}


	// Архівувати сесію (як «Archive» у застосунку; 409 — уже архівована)
	async archive(sessionId: string): Promise<void> {
		const t = await this.tokens();
		try {
			await this.#json("POST", `/v1/code/sessions/${encodeURIComponent(sessionId)}/archive`, t, { platform: "claude_code_sdk", body: {} });
		} catch (err) {
			if (!(err instanceof ApiError && err.status === 409)) throw err;
		}
		await this.storage.delete(`chat:${sessionId}`);
	}

	// Остання відповідь агента: найновіша подія assistant із текстом або result. Події йдуть від найновіших (sort_order=desc працює
	// лише на /v1/code/sessions), rev — sequence_num події: росте з кожною новою подією, тож рівність rev означає «відповідь та сама».
	async lastReply(sessionId: string): Promise<{ rev: number; text: string } | undefined> {
		const t = await this.tokens();
		const raw = await this.#json<{ data?: { sequence_num?: string | number; payload?: RawEvent }[] }>("GET", `/v1/code/sessions/${encodeURIComponent(sessionId)}/events?limit=100&sort_order=desc`, t, { platform: "claude_code_sdk" });
		// result повторює текст останньої репліки й приходить після неї: беремо репліку, щоб rev не мінявся без зміни тексту
		let fallback: { rev: number; text: string } | undefined;
		for (const e of raw.data ?? []) {
			const rev = Number(e.sequence_num) || 0;
			const text = e.payload && replyText(e.payload);
			if (!text) continue;
			if (e.payload?.type === "assistant") return { rev, text };
			fallback ??= { rev, text };
		}
		return fallback;
	}

	// Історія сесії, стиснута до того, що читає людина: репліки, статуси й результати ходів
	async events(sessionId: string): Promise<{ events: SessionEvent[]; hasMore?: boolean }> {
		const t = await this.tokens();
		const org = await this.#orgUuid(t);
		const raw = await this.#json<{ data?: RawEvent[]; has_more?: boolean }>("GET", `/v1/sessions/${encodeURIComponent(sessionId)}/events`, t, { org, beta: "ccr-byoc-2025-07-29" });
		return { events: (raw.data ?? []).map(summarize).filter((e): e is SessionEvent => !!e), hasMore: raw.has_more };
	}
}

// Гілок проєкту: скільки id пам'ятаємо і скільки показуємо; скільки знімок переліку вважається свіжим і скільки його ще можна віддати, оновлюючи у фоні;
// скільки перелік проєктів чекає на перший знімок
const THREADS_KEPT = 40;
const THREADS_SHOWN = 12;
const NOTES_KEPT = 80;
// Скільки попередніх сесій чату пам'ятаємо
const WAS_KEPT = 20;
// Скільки повідомлень чекають на нову сесію чату
const QUEUE_KEPT = 20;
// Як часто дивитись, чи не відкрили завершену гілку знову
const RECHECK_MS = 20_000;
const THREADS_FRESH_MS = 10_000;
const THREADS_STALE_MS = 60_000;
const THREADS_WAIT_MS = 1_000;

// Стан сесії Claude → стан для диктофона: працює, поки сесія в роботі (status_bucket working чи worker running), інакше чекає.
export function agentStatus(s: SessionState): AgentStatus {
	return s.bucket === "working" || s.worker === "running" || s.status === "running" ? "working" : "idle";
}

// Запитання гілки: справжній запит дозволу важливіший за картку
export function threadAsk({ state, log }: ThreadState): CloudAsk | undefined {
	const pending = pendingAsk(state);
	if (pending || !log.card) return pending;
	const text = [questionText(log.card, 0, 1), cardNote(log)].filter(Boolean).join(" --- ");
	return { requestId: cardRequestId(log)!, text, allowable: false, question: { step: 0, options: log.card.options.map((o) => o.label) } };
}

// Нагадування про повторний вхід: строк refresh-токена фіксований (~29 днів від входу) і з оновленням не продовжується.
// Повертає текст (якщо пора нагадати) і коли перевірити наступного разу (undefined — більше не треба).
export const REMIND_BEFORE_MS = 3 * 86_400_000;
const DAY = 86_400_000;
export function loginReminder(status: AuthStatus, now: number, loginUrl: string): { text?: string; next?: number } {
	if (!status.loggedIn || !status.refreshExpiresAt) return {};
	const left = status.refreshExpiresAt - now;
	if (left > REMIND_BEFORE_MS) return { next: status.refreshExpiresAt - REMIND_BEFORE_MS };
	const date = new Date(status.refreshExpiresAt).toISOString().slice(0, 16).replace("T", " ");
	if (left <= 0) return { text: `🔑 Вхід воркера в claude.ai сплив (${date} UTC): хмарні сесії не працюють. Увійди знову: ${loginUrl}` };
	const days = Math.ceil(left / DAY);
	return { text: `🔑 Вхід воркера в claude.ai спливає через ${days} дн. (${date} UTC). Увійди знову: ${loginUrl}`, next: now + Math.min(DAY, left) };
}

export function sessionState(s: Record<string, unknown>): SessionState {
	const pick = (k: string) => (typeof s[k] === "string" ? (s[k] as string) : undefined);
	// Що сесія робить зараз (task_summary) чи чим скінчився хід (post_turn_summary), якщо немає status_line
	const meta = (s.external_metadata ?? {}) as { task_summary?: unknown; post_turn_summary?: { status_detail?: unknown } | null };
	const said = [pick("status_line"), pick("task_summary"), meta.task_summary, meta.post_turn_summary?.status_detail].find((x): x is string => typeof x === "string" && !!x.trim());
	return { id: pick("id"), title: pick("title"), status: pick("status"), bucket: pick("status_bucket"), worker: pick("worker_status"), line: said, connection: pick("connection_status"), lastEventAt: pick("last_event_at") ?? pick("updated_at"), url: pick("session_url"), requiresAction: Array.isArray(s.requires_action_details_list) ? s.requires_action_details_list : [] };
}

const hasRequest = (s: SessionState) => !!(s.requiresAction[0] as PendingAction | undefined)?.request_id;

export type PendingAction = { request_id?: string; tool_name?: string; display_tool_name?: string; input?: unknown };

// Питанню з варіантами потрібна відповідь, а не згода; сервер артефактів вимагає ще й власного підтвердження в застосунку
// (перевірено: після allow — «MCP tool call requires approval»).
const allowable = (a: PendingAction) => a.tool_name !== "AskUserQuestion" && !a.tool_name?.startsWith("mcp__claude-artifacts__");

type Question = { question: string; options?: { label?: string; description?: string }[] };
function questionsOf(a: PendingAction): Question[] | undefined {
	const list = a.tool_name === "AskUserQuestion" ? (a.input as { questions?: Question[] } | undefined)?.questions : undefined;
	return Array.isArray(list) && list.length > 0 && list.every((q) => typeof q?.question === "string") ? list : undefined;
}

// Відповіді на перші питання запиту, поки не зібрано всі
type Answered = { requestId: string; answers: Record<string, string> };
// Номер першого питання без відповіді
function nextQuestion(questions: Question[], answers: Record<string, string>): number | undefined {
	const i = questions.findIndex((q) => !(q.question in answers));
	return i < 0 ? undefined : i;
}

// Питання з варіантами одним текстом для диктофона; пояснення варіантів відпадають, якщо разом із ними текст не вміщається
export const QUESTION_MAX = 1400;
function questionText({ question, options = [] }: Question, step: number, total: number): string {
	const render = (details: boolean) =>
		[total > 1 ? `[${step + 1}/${total}]` : "", question, options.map((o, n) => `${n + 1}) ${o.label ?? ""}${details && o.description ? `: ${o.description}` : ""}`).join("; ")].filter(Boolean).join(" ");
	const full = render(true);
	return full.length <= QUESTION_MAX ? full : render(false);
}

// Запити can_use_tool, на які ще нема відповіді, найстаріший першим. Події йдуть від найновіших; result — кінець ходу, старіші запити вже закриті.
type RequestEvent = { payload?: { type?: string; request_id?: string; request?: { subtype?: string; tool_use_id?: string } & PendingAction; response?: { request_id?: string }; message?: { content?: unknown } } };
export function openRequests(events: RequestEvent[]): PendingAction[] {
	const closed = new Set<string | undefined>();
	const open: PendingAction[] = [];
	for (const { payload: p } of events) {
		if (p?.type === "result") break;
		if (p?.type === "control_response") closed.add(p.response?.request_id);
		if (p?.type === "control_cancel_request") closed.add(p.request_id);
		if (p?.type === "user" && Array.isArray(p.message?.content)) for (const b of p.message.content as { tool_use_id?: string }[]) if (b?.tool_use_id) closed.add(b.tool_use_id);
		if (p?.type !== "control_request" || p.request?.subtype !== "can_use_tool" || !p.request_id) continue;
		const { tool_use_id, tool_name, display_tool_name, input } = p.request;
		if (closed.has(p.request_id) || (tool_use_id && closed.has(tool_use_id))) continue;
		closed.add(p.request_id);
		open.unshift({ request_id: p.request_id, tool_name, display_tool_name, input });
	}
	return open;
}

// Перший запит сесії для людини: інструмент і всі аргументи як є. Опис дії (description) пише сам агент, тож за згоду він не править.
export function pendingAsk(s: SessionState): CloudAsk | undefined {
	const a = s.requiresAction[0] as PendingAction | undefined;
	if (!a?.request_id) return undefined;
	const questions = questionsOf(a);
	if (questions) {
		const step = nextQuestion(questions, s.answers ?? {});
		if (step === undefined) return undefined;
		return { requestId: a.request_id, text: questionText(questions[step], step, questions.length), allowable: false, question: { step, options: (questions[step].options ?? []).map((o) => o.label ?? "") } };
	}
	const { description: _, ...input } = (a.input ?? {}) as Record<string, unknown>;
	const args = Object.entries(input).map(([k, v]) => `${k}: ${typeof v === "string" ? v : JSON.stringify(v)}`);
	return { requestId: a.request_id, text: [`${a.display_tool_name || a.tool_name || "?"}?`, ...args].join(" "), allowable: allowable(a) };
}

export class ApiError extends Error {
	constructor(
		readonly status: number,
		message: string,
	) {
		super(message);
	}
}

type RawEvent = { type?: string; subtype?: string; message?: { content?: unknown }; result?: unknown; status?: unknown; is_error?: unknown };
export type SessionEvent = { type: string; text?: string; status?: string; error?: boolean };
// bucket: working / completed…; worker: idle…; line — однорядковий підсумок від Anthropic; requiresAction — сесія чогось чекає від людини;
// answers — уже дані відповіді на питання першого запиту
export type SessionState = { id?: string; title?: string; status?: string; bucket?: string; worker?: string; line?: string; connection?: string; lastEventAt?: string; url?: string; requiresAction: unknown[]; answers?: Record<string, string> };

// Текст відповіді в події: лише текстові блоки репліки assistant (виклики інструментів — не відповідь) або текст result.
export function replyText(e: RawEvent): string | undefined {
	const content = e.message?.content;
	const text =
		e.type === "assistant" ? (typeof content === "string" ? content : Array.isArray(content) ? content.filter((b: { type?: string }) => b?.type === "text").map((b: { text?: string }) => b.text ?? "").join("\n") : "")
		: e.type === "result" && typeof e.result === "string" ? e.result
		: "";
	return text.trim() || undefined;
}

// Подія сесії → коротко. Службові (env_manager_log, autocompact_state, rate_limit_event…) відкидаються.
export function summarize(e: RawEvent): SessionEvent | undefined {
	const content = e.message?.content;
	const text = typeof content === "string" ? content : Array.isArray(content) ? content.map((b: { type?: string; text?: string }) => (b?.type === "text" ? b.text : b?.type ? `[${b.type}]` : "")).filter(Boolean).join(" ") : undefined;
	if (e.type === "user" || e.type === "assistant") return { type: e.type, text };
	if (e.type === "result") return { type: "result", text: typeof e.result === "string" ? e.result : undefined, error: e.is_error === true || e.subtype !== "success" };
	if (e.type === "system" && e.subtype === "status") return { type: "status", status: String(e.status) };
	return undefined;
}
