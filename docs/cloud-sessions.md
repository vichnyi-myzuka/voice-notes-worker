# Хмарні сесії Claude замість контейнера (дослідження і спайк)

Ідея: замість сесій OpenCode у нашому контейнері запускати Claude Code cloud sessions (claude.ai/code, застосунок Claude), які йдуть з підписки. Статус: **перехід**. Shortcut і диктофон уже працюють із хмарними сесіями (нижче, «Входи агента → хмарні сесії»); бот агента в Telegram і контейнер OpenCode вимкнено (`interface/retired`), код і дані (DO `AgentSession`, знімок диска) видалить окремий PR. Без заміни лишились Google Calendar, Cloudflare лише для читання, SolidCraft і оновлення старих сайтів. SolidCraft не переносимо; Calendar і Cloudflare власник підключає конекторами claude.ai (сесії зі Shortcut їх не мають).

## Що з'ясовано (документація code.claude.com, грудень 2026)

- Програмно створити хмарну сесію можна лише через **API-тригер маршруту** (routine / cloud scheduled task): `POST https://api.anthropic.com/v1/claude_code/routines/<trig_…>/fire` з bearer-токеном маршруту, заголовками `anthropic-beta: experimental-cc-routine-2026-04-01` і `anthropic-version: 2023-06-01`, тілом `{"text": "…"}`. Відповідь: `claude_code_session_id` і `claude_code_session_url`. Бета, лише claude.ai, не Platform API.
- Маршрут фіксує промпт, репозиторії, середовище, модель і конектори; з запиту йде лише `text` (обгорнутий як недовірені дані, тож промпт маршруту мусить явно його використовувати). Ліміти: 30 запусків на годину на маршрут, 100 на акаунт.
- API для статусу, подій, зупинки сесії чи вартості нема. Дописати в наявну сесію можна лише CLI `claude -p "…" --cloud <id>`, який потребує повного логіну claude.ai: наш довгий `CLAUDE_CODE_OAUTH_TOKEN` (`setup-token`) падає з `Unable to get organization UUID` (перевірено в контейнері).
- Самохостні середовища (свій раннер під застосунком Claude) — бета лише для Team/Enterprise.
- Хмарна VM: Ubuntu 24.04, 4 vCPU, 16 ГБ, 30 ГБ; мережа за allowlist; хуки й `.mcp.json` з репозиторію підхоплюються; конектори MCP ходять через сервери Anthropic.

## Спайк: відповідь агента назад через хук `Stop`

Замість опитування Anthropic хмарна сесія сама штовхає відповідь на воркер. Модуль `src/interface/cloud`:

```
GET  /api/cloud/fire?text=…     (за Access)  → запускає сесію маршруту: {ref, session_id, url, ms}
GET  /api/cloud/events          (за Access)  → останні 50 подій: запуски і хуки (sinceFireMs — затримка від запуску з тим самим ref)
POST /device/cloud/hook         (x-secret, x-cloud-ref, x-session-id) → приймає тіло хука (шлях під /device/*, тож повз Access, ADR 0003)
```

Секрети воркера: `CLAUDE_ROUTINE_URL`, `CLAUDE_ROUTINE_TOKEN` (Fire URL і токен API-тригера), `CLOUD_HOOK_SECRET` (будь-який випадковий рядок).

Події лежать у Durable Object `CloudLog` (`src/infrastructure/cloud`, прив'язка `CLOUD_LOG`, один екземпляр `cloud`): `fire` і хук приходять у різні ізоляти воркера, тож журнал у пам'яті ізолята хук не бачив.

**Зіставлення запуску з відповіддю.** `session_id` у тілі хука — внутрішній UUID сесії (`f80382cd-…`), а не `cse_…` з відповіді `fire`. Тому воркер дописує в текст запуску рядок `cloud-ref:<ref>` (12 символів `[a-z0-9]`), хук знаходить його в транскрипті сесії (`transcript_path` з тіла хука) і передає заголовком `x-cloud-ref`, а воркер шукає запуск із тим самим ref. Від моделі нічого не вимагається: рядок лежить у транскрипті як частина запиту.

Під час спайку хук лежав у `.claude/settings.json` цього репозиторію; тепер він у плагіні `agent` (`plugins/agent/scripts/stop.sh`) і діє для всіх репозиторіїв. Він нічого не робить без змінної середовища маршруту `CLOUD_HOOK_URL` (`https://<агент>/device/cloud/hook`; не секрет). Секрет хук не знає: його додає проксі Anthropic як **network secret** середовища (Allowed websites — хост воркера, Header name `x-secret`, Prefix порожній, Value — те саме, що `CLOUD_HOOK_SECRET` воркера), тож у змінних сесії його немає. Хост воркера цим секретом заодно потрапляє в дозволені.

Що міряє спайк: чи виконується `Stop` у хмарній VM і чи доходить `curl`; затримка від `fire` до відповіді; чи є в тілі хука текст останньої відповіді агента.

## Результат першого заміру

- `Stop` у хмарній VM виконується, `curl` до воркера доходить (`cwd=/home/user/voice-notes-worker`). Для цього в маршруті має бути вибраний репозиторій, інакше `.claude/settings.json` не потрапляє в сесію.
- Затримка від `fire` до хука: ~5–6 с для простої відповіді (запит «виконай `date -u`»: відповідь `fire` за 1,1 с, хук через 6,1 с після неї).
- Текст відповіді агента в тілі хука є: поле `last_assistant_message`. Повний набір ключів: `session_id`, `transcript_path`, `cwd`, `scratchpad_dir`, `prompt_id`, `permission_mode`, `effort`, `model`, `context_window`, `hook_event_name`, `stop_hook_active`, `last_assistant_message`, `background_tasks`, `session_crons`.
- Дві вади першої версії, виправлені далі: журнал у пам'яті ізолята не бачив хука (`/api/cloud/events` показував лише `fire`, хук було видно тільки в логах), і `session_id` хука не збігається з `cse_…`, тож запуск і відповідь не зіставлялись.

## Другий і третій заміри (журнал у DO, задача з PR)

- Після переходу на `CloudLog` хук видно в `/api/cloud/events` і зіставлено із запуском за `ref` (`sinceFireMs` 5900).
- Задача «створи гілку, файл, коміт, push і PR»: сесія маршруту зробила все сама. Гілка `claude/<випадкова назва>` (не наша `agent/…`), PR від імені акаунта власника (GitHub підключено до claude.ai), тож власник не може схвалити його як рев'ювер. `Stop` прийшов один раз, через 26 с, з посиланням на PR у `last_assistant_message`.

## Звичайні сесії через HTTP API (без маршруту)

Записано трафік CLI `claude` 2.1.318 (`claude --cloud "…"` і `claude -p "…" --cloud <id>`) через mitmproxy. CLI сам ходить на HTTP API, тож ті самі запити може робити воркер чи Durable Object. API не документоване: адреси, заголовки й beta можуть змінитися з будь-яким релізом CLI.

Спільні заголовки: `Authorization: Bearer <access token>`, `anthropic-version: 2023-06-01`, `anthropic-client-platform: claude_code_cli` (або `claude_code_sdk`), `content-type: application/json`.

```
GET  /v1/environment_providers?limit=100      (+ x-organization-uuid) → середовища; environment_id для створення
POST /v1/sessions                             (+ x-organization-uuid, anthropic-beta: ccr-byoc-2025-07-29) → нова сесія
     {title, events: [{type: "event", data: {uuid, session_id: "", type: "user", parent_tool_use_id: null,
       message: {role: "user", content: "<задача>"}}}],
      session_context: {sources: [{type: "git_repository", url: "https://github.com/<owner>/<repo>", revision: "main"}],
        outcomes: [{type: "git_repository", git_info: {type: "github", repo: "<owner>/<repo>", branches: ["claude/<гілка>"]}}],
        model: "claude-opus-5-5"},
      environment_id: "env_…"}
POST /v1/code/sessions/<id>/events            → дописати в наявну сесію
     {events: [{payload: {uuid, session_id: "<id>", type: "user", parent_tool_use_id: null, message: {role: "user", content: "…"}}}]}
GET  /v1/code/sessions/<id>                   → стан: worker_status (idle…), status_line («відповіла одним словом…»), title, теги
GET  /v1/sessions/<id>/events                 → уся історія: user, assistant, system/status, result {result: "<відповідь>"}, prompt_suggestion…
```

- Гілку для результату задає `outcomes[].git_info.branches`, тож можна давати свої назви (`agent/…`). Не перевірено.
- Після кожного ходу в подіях є `result` з текстом відповіді: читаючи події, можна обійтися без хука `Stop` і без маршрутів (і їхнього ліміту 30 запусків на годину). Ціна — опитування.
- **Токен.** Довгий `setup-token` (`CLAUDE_CODE_OAUTH_TOKEN`) на всіх цих адресах отримує 401 `oauth_scope_insufficient`. Потрібен токен повного входу (`claude auth login`): scopes `user:inference`, `user:profile`, `user:sessions:claude_code` та інші. Access-токен живе кілька годин, refresh-токен ~30 днів (у перевіреного лишалось 17); оновлення (з коду CLI) — `POST https://platform.claude.com/v1/oauth/token`, JSON `{grant_type: "refresh_token", refresh_token, client_id: "9d1c250a-e61b-44d9-88ed-5944d1962f5e", scope: "<scopes через пробіл>"}` → `{access_token, refresh_token?, expires_in, refresh_token_expires_in?, scope}`. CLI бере новий `refresh_token`, якщо він прийшов (інакше лишає старий), і рахує його строк з `refresh_token_expires_in`: схоже, строк ковзний, але це не перевірено. Якщо оновлення ротує refresh-токен, спільний з локальним CLI вхід зламав би один із двох, тож воркеру потрібен власний вхід (OAuth PKCE з тим самим `client_id`, код вставляється вручну через `https://platform.claude.com/oauth/code/callback`).
- Перевірено (сесія створена з CLI, дописування і читання — і з CLI, і `curl`): створення, дописування («ок», потім «два»), читання стану й подій.

## Спайк: власний вхід воркера і сесії з DO

Той самий DO `CloudLog` (`src/infrastructure/cloud`, `account.ts`) тримає вхід воркера в claude.ai, окремий від локального CLI власника (щоб ротація refresh-токена не ламала один із двох входів), і робить запити до API сесій. Токени лежать лише в сховищі DO (ключі `account:*`); відповіді воркера їх не містять. Усе за Access:

```
GET  /api/cloud/login                → сторінка: посилання на вхід claude.ai (PKCE, client_id CLI) і форма для коду з platform.claude.com
POST /api/cloud/login  (code)        → обмін коду на токени; стан входу
GET  /api/cloud/auth                 → стан: scope, організація, строки access- і refresh-токена, журнал оновлень (rotated, строки)
POST /api/cloud/auth/refresh         → примусове оновлення (перевірка, чи ротується refresh-токен і чи продовжується строк)
POST /api/cloud/auth/logout          → забути вхід
POST /api/cloud/sessions  JSON {text, repo: "owner/name", branch?, model?, environmentId?, env?, mcpServers?}
                                     → нова сесія (середовище — перше активне хмарне); у текст дописується cloud-ref, запуск іде в журнал
POST /api/cloud/sessions/<id>/send?text=                              → дописати
GET  /api/cloud/sessions/<id>                                         → стан сесії і стиснута історія (репліки, статуси, result)
```

Access-токен оновлюється сам, коли до кінця строку лишається менше 5 хвилин (одне оновлення на раз). Запитуються лише scopes `user:profile user:inference user:sessions:claude_code`.

## Результат: вхід і сесії з DO (перевірено на проді)

- **Вхід:** scopes `user:inference user:profile user:sessions:claude_code` видано, організація прийшла у відповіді обміну. Access-токен живе 8 годин.
- **Оновлення:** refresh-токен **ротується** (новий на кожне оновлення), але строк **не продовжується**: `refresh_token_expires_in` щоразу рахується до тієї самої межі (~28,7 дня від входу). Отже, вхід треба повторювати приблизно раз на місяць; DO знає межу (`refreshExpiresAt` у `/api/cloud/auth`), тож нагадування можна слати заздалегідь. Спільний вхід із локальним CLI зламав би один із двох після першого ж оновлення.
- **Сесія з DO:** створення, відповідь («ок»), дописування («два») і читання історії працюють. Гілку з `outcomes` сервер бере як префікс і додає суфікс (`agent/cloud-spike-5` → `agent/cloud-spike-5-3d53ls`).
- **Стан** (`GET /v1/code/sessions/<id>`) лежить у `response_shape`: `status_bucket` (working, completed), `worker_status` (idle…), `status_line` (підсумок ходу від Anthropic), `requires_action_details_list`, `session_url`. Там же `config.append_system_prompt`: системні вказівки Anthropic для сесії (зокрема, `gh pr`/`gh issue` і GraphQL заборонені, лише `gh api` REST).
- У відповіді створення є `session_context.environment_variables`, `mcp_config`, `allowed_tools`: схоже, їх можна задавати при створенні (не перевірено).
- Сесія сама виконала `/autocompact auto all` після першого ходу (видно в історії): так налаштовано акаунт або застосунок, не воркер.

## Спайк: відповідь на запит дозволу (Allow / Deny)

Мета: підтверджувати запити сесії з диктофона. `requires_action_details_list` містить `request_id`, `tool_name` і `input`. Воркер (`POST /api/cloud/sessions/<id>/answer`, JSON `{request_id, allow}`, за Access) шле в `/v1/code/sessions/<id>/events` подію `control_response`, як у stream-json протоколі Claude Code: `{subtype: "success", request_id, response: {behavior: "allow", updatedInput}}` або `{behavior: "deny", message}`. Перевірено на проді: deny і allow діють для звичайних інструментів (`update_tag` у Sure). Для `publish_files` allow замало: сервер артефактів відповідає `MCP tool call requires approval`, тож публікацію підтверджує лише застосунок. Диктофон користується цим через `/device/sessions/<id>/allow|deny` (docs/agent-chat.md). Дозвіл діє на один запит; якщо запит змінився, воркер відповідає 409.

**Питання агента (`AskUserQuestion`).** Сесія має `status_bucket: blocked`, а диктофон показував `idle` і попередню репліку: схоже, `requires_action_details_list` цього запиту не містить (висновок із поведінки, саму відповідь API не записано). У подіях він є: `control_request` з `subtype: can_use_tool`, `tool_name: AskUserQuestion` і `input.questions`. Тому для `blocked` без запиту в стані воркер шукає в подіях незакритий `control_request`. Відповідь — той самий `control_response` з `behavior: "allow"` і `updatedInput: {questions, answers: {"<питання>": "<текст>"}}`; відповіді на кілька питань збираються в DO (`answers:<id сесії>`) і йдуть разом (формат з документації Agent SDK, «Handle clarifying questions»). На проді ще не перевірено.

## Проєкти

Диктофон показує проєкти claude.ai окремо від сесій і пише в їхній чат. Документованого API для проєктів немає, тож усе йде через той самий API сесій: чат проєкту веде сесія координатора з назвою `Project coordinator ("<назва>")`.

Перевірено на проді (спайк, 24.12.2026):

- `GET /v1/code/sessions` координаторів і гілок **не віддає**, тож сам воркер проєктів не знайде. id проєкту (`chan_…`) API сесій відхиляє.
- За id сесії координатора читання подій працює. У чат він пише інструментами (`post_message`, `start_thread.project_ack`, `request_decision`), звичайний текст його сесії в чаті не видно. Тому для проєктів замість `lastReply` діє `lastPost` (`infrastructure/cloud/projects.ts`).
- Повідомлення через `/events` доходить, координатор відповідає в чаті за секунди. Саме повідомлення приходить без автора й id, у чаті його не видно, тож `voiceMessage` просить почати відповідь цитатою запису; для диктофона цитата відрізається.

Список проєктів власник веде на сторінці `/api/cloud/projects` (за Access): id сесії координатора дає Claude в чаті проєкту. Лише частину після `session_`, бо застосунок ховає повний id за посиланням. Список і останнє повідомлення кожного чату лежать у DO `CloudLog`.

**Нова сесія чату.** Чат проєкту інколи перезапускається: стару сесію координатора архівовано, API відповідає на запис 409 `session_not_active`, на диктофоні FAILED (так було 24.12.2026). Тому хук `Stop` плагіна `agent` передає id своєї сесії (`x-session-id`), і якщо це координатор проєкту з тією самою назвою, а збережену сесію архівовано, воркер ставить на її місце нову разом зі списком гілок (`ClaudeAccount.followProject`). Перехід стається після першого ходу нової сесії. Попередні id лишаються в проєкті (`was`): диктофон, на екрані якого ще старий id, читає й пише вже в новий чат. Не спрацює, якщо проєкт перейменовано, є два архівовані з однаковою назвою або середовище проєкту не має `AGENT_URL`: тоді id міняють на сторінці.

**Нова сесія не повідомила про себе.** Хук `Stop` інколи не приходить від нової сесії, хоч середовище й плагін ті самі: так було з проєктом Air 26.12.2026 (сигнал, надісланий із чату вручну, дійшов, а наступна сесія чату того ж вечора перейшла сама; чому мовчав хук, не з'ясовано). Воркер тоді писав в архівовану сесію: 409, на панелі 500. Тепер таке повідомлення чекає в DO (`queue:<id>`, до 20, `ClaudeAccount.tellProject`), пристрій отримує `ok`, а власник — повідомлення в Telegram. Коли id нової сесії додають на сторінці (чи його приносить хук), вона стає на місце архівованої з тією самою назвою разом із гілками й отримує чергу; старий запис прибирати не треба, бо з ним зникне й черга. Розархівовувати стару сесію не можна: чат веде вже нова.

### Гілки проєктів

Гілка проєкту — окрема сесія Claude (`infrastructure/cloud/threads.ts`). У списку сесій API її немає, але за id вона читається, як і чат (перевірено 24.12.2026).

- **Звідки id.** З подій координатора: результат `start_thread` і `list_threads` (`session_id` поруч із `thread_id`), пробудження (`<thread … session_id="cse_…">`, `author-id` повідомлення гілки). Знайдені id лежать у DO (`threads:<проєкт>`), тож гілка не зникає, коли подія стає старшою за останні 100. Гілка, про яку координатор давно не чув, з'явиться після першої події в ній.
- **Сесії Remote Control.** Гілка може запустити сесію на комп'ютері власника («Local session (from a project)»). `remote_control_status` у координатора показує її `session_id` поруч із `thread_id` гілки, тож вона потрапляла в перелік як гілка. Тепер об'єкти з `environment_id` не враховуються, а збережені раніше прибираються за назвою.
- **Завершені (resolved).** У стані сесії цього нема, тож позначку складаємо зі слідів у подіях (`threadNotes`), діє найновіший. Завершили: пробудження координатора з порожнім `<thread>` і приміткою `the person resolved this thread`, результат `set_thread_resolved` (у координатора чи в самій гілці), `resolved_at` у `list_threads`. Відкрили знову: повідомлення людини в гілці, `message_thread`, `list_threads` без `resolved`. Завершені не показуються й на стан проєкту не впливають; чи не написали в них, воркер дивиться у фоні раз на 20 с. Як виглядає відкриття в застосунку без повідомлення, ще не бачили: примітка `the person reopened this thread` — здогад, інакше гілка повернеться після наступного `list_threads` чи повідомлення.
- **Запитання.** Гілка питає переважно не дозволом, а карткою (`request_decision`); у `requires_action_details_list` її нема. Картка відкрита, доки в подіях не з'явиться `decision_id=…` (натиснули в застосунку), `close_decision` чи наша відповідь.
- **Відповідь на картку.** Натиснути її через API способу не знайдено, тож вибір іде в гілку текстом із позначкою `картка=<id>`, а закриває картку сам Claude. Deny пропускає картку без вибору. На справжній картці ще не перевірено.
- **Скільки запитів.** На гілку один запит стану; події читаються, лише коли в ній щось сталося. Для стану проєкту в переліку вистачає знімка (до 10 с, до хвилини — з оновленням у фоні); після пробудження воркера перелік чекає на гілки не довше секунди.

## Як воркер дізнається про відповіді: хук, а не опитування

Хук `Stop` приходить від **усіх** хмарних сесій цього репозиторію, а не лише від маршруту: і від створених з DO, і з CLI (у журналі «ок»/«два» сесій «Спайк 4» і «Спайк 5»). Причина: середовище в акаунті одне (Default), і `CLOUD_HOOK_URL` та network secret задано в ньому, а маршрут його ж і використовує. Затримка ~6 с від створення. Тому `POST /api/cloud/sessions` дописує в текст `cloud-ref` так само, як `fire`, і записує запуск у журнал: хук зіставляється з сесією.

Ці заміри зроблено з хуком у репозиторії. Тепер хук іде з плагіном `agent`, тож без увімкненого плагіна подій `Stop` у журналі не буде. Диктофон від хука не залежить: він читає сесії з Claude.

## Нагадування про повторний вхід

DO ставить alarm на межу строку входу мінус 3 дні (`loginReminder`), далі щодня: шле власникові в Telegram ботом нотаток (`NOTES_BOT_TOKEN`, а без нього старим `BOT_TOKEN`; `TG_OWNER_ID`) «вхід спливає через N дн.» з посиланням на `/api/cloud/login`, після межі — «вхід сплив». Новий вхід переставляє alarm, `logout` знімає. Для входу, зробленого до появи нагадувань, alarm ставить перший `GET /api/cloud/auth`. Перевірити надсилання: `POST /api/cloud/auth/remind`.

## Входи агента → хмарні сесії

Рішення власника: агенти працюють у застосунку Claude, бот агента в Telegram вимикається (лишається бот нотаток), синхронізації Telegram із сесіями Claude немає.

- **Shortcut** (`POST /shortcut`, `interface/cloud/shortcut.ts`): Whisper → роутер (`application/task`, `startCloudTask`: репозиторій, гілка `agent/<тип-назва>`, назва, модель; за замовчуванням sonnet) → `CloudSessions.create` → у відповідь посилання на сесію (Shortcut відкриває його).
- **Диктофон** (`/device/*`, формат той самий): `CloudDevice` (`application/device/cloud.ts`) поверх порту `CloudSessions` (`domain/agent`, реалізація — `cloudSessions` в `infrastructure/cloud`). Список — `GET /v1/code/sessions` (без архівованих), стан — `status_bucket`/`worker_status`, відповідь і `rev` — найновіша репліка в `GET /v1/code/sessions/<id>/events?sort_order=desc` і її `sequence_num` (на `/v1/sessions/…/events` `sort_order` не діє), уточнення — `send`, видалення — `POST /v1/code/sessions/<id>/archive` (з коду CLI; 409 — уже архівовано). id для диктофона — id сесії без `session_`, велика літера X → `-x`. Воркер нічого не зберігає.
- `cse_…` (з `fire`) і `session_…` — той самий id з різними префіксами.
- Картинки для диктофона: перше https-зображення з відповіді, інакше файл, який сесія надіслала сама (нижче, «Картинки для диктофона»).
- Роутерні прапорці MCP (`sure`, `silpo`…) для хмари ігноруються: сервіси вмикаються конекторами claude.ai.

## Картинки для диктофона

Файли VM воркеру недоступні, приватні артефакти теж, а повідомлення в чатах і гілках проєктів не приймають Markdown-картинок. Тому сесія надсилає файл сама: скіл `dictaphone-image` (`send-image.sh ФАЙЛ`) → `POST ${AGENT_URL}/device/cloud/media/<id сесії>` (`x-secret` додає проксі, id — `CLAUDE_CODE_REMOTE_SESSION_ID`). Воркер (`interface/cloud/media.ts`) приймає PNG, JPEG чи GIF до 5 МБ, одразу зводить до однобітного PBM 128x64 (оригінал не зберігається) і кладе в DO `CloudLog` (`infrastructure/cloud/images.ts`): лише остання картинка на сесію, не довше доби, архівування сесії її видаляє.

Віддає її тільки `GET /device/sessions/<id>/media` за `DEVICE_SECRET`, публічного посилання немає. Діє однаково для сесій, чатів проєктів і гілок. Доки картинка збережена, View доступний і з новішими відповідями; https-зображення в самій відповіді важливіше. Поки сесія чекає дозволу чи відповіді на питання, View немає (меню диктофона зайняте варіантами).

**Компроміс.** `x-secret` спільний для сесій середовища, тож сесія технічно може надіслати картинку й для чужої; прочитати чужу не може.

## Плагін `agent`

Плагіни, встановлені на комп'ютері, у хмарні сесії не потрапляють: їх вмикають в акаунті на claude.ai/customize/plugins. Тому цей репозиторій — маркетплейс (`.claude-plugin/marketplace.json`) з трьома плагінами: `plugins/agent`, `plugins/sure` і `plugins/silpo` (нижче). У `agent`:

- `instructions.md`: інструкції агента (замість `payload/AGENTS.md` контейнера); хук `SessionStart` виводить їх у контекст сесії.
- `skills/`: `grilling`, `grill-me`, `tdd`, `diagnosing-bugs`, `codebase-design`, `code-review`, переписані під інструменти Claude Code. Контейнерна копія живе до видалення контейнера.
- `scripts/guard.sh` (`PreToolUse`): забороняє мерж PR (`gh pr merge`, REST, автомерж, MCP) і push у `main`/`master`. Виняток — PR у `vichnyi-myzuka/air`: мерж там нічого не розгортає, тож агент мержить свій PR сам, коли тести пройшли й немає конфліктів. Хук пропускає лише одну точну команду REST з `sha` перевіреного коміту; умову про тести тримають інструкції (CI в `air` немає), конфлікти відхиляє GitHub. Це захист від випадковості, а не межа безпеки: агент діє від імені власника, а ruleset не вимагає схвалень. Тести — `apps/agent/test/cloud-guard.test.ts`.
- Скіл `dictaphone-image` зі скриптом `send-image.sh`: картинка з VM на диктофон (вище).
- Скіл `recorder-firmware` зі скриптом `recorder-build.sh`: збірка й публікація прошивки диктофона (нижче). Теки `bin/` у плагіні бути не може: claude.ai такий плагін мовчки не оновлює (причину видно в стані синхронізації маркетплейсу), а `claude plugin validate` про це не каже.
- `scripts/stop.sh` (`Stop`): шле відповідь на `/device/cloud/hook`.
- `scripts/changed.sh` (`PostToolUse` для повідомлень у чат проєкту чи гілку, `UserPromptSubmit`): туди ж, але лише id сесії з `x-event: changed`, у фоні. Воркер одразу передає сигнал настінній панелі (`/device/live`, docs/agent-chat.md). Чи спрацьовує в чаті проєкту (координатор), ще не перевірено. Картинки, прикріплені до повідомлення, `scripts/pictures.sh` надсилає услід (docs/agent-chat.md, `pictures`), потрібен `jq`.

### Налаштування плагінів

На claude.ai, робить лише власник:

1. Середовище Default: змінна `AGENT_URL=https://<агент>` (без `/` в кінці) для хука `Stop`. Network secret `x-secret` на хост воркера вже є; `CLOUD_HOOK_URL` можна прибрати.
2. claude.ai/customize/plugins → додати маркетплейс `vichnyi-myzuka/voice-notes-worker` → увімкнути `agent` і, за бажання, `sure` та `silpo`. Діє для нових сесій.

Перевірено в хмарі: інструкції (`SessionStart`), скіли обох плагінів, запобіжник і хук `Stop` працюють.

## Сільпо: плагін через воркер

Той самий проксі, що й для Sure: плагін `silpo` (скіл `groceries`) → `/device/cloud/mcp/silpo` з `x-secret` → `https://mcp.silpo.ua/mcp` з токеном власника. Для застосунку Claude є `/mcp/silpo` за Access, але окремий конектор не налаштовано.

Вхід окремий від контейнера: власник один раз відкриває `https://<агент>/api/cloud/silpo/login` (за Access). Клієнт OAuth і токени лежать у DO `CloudLog`, access-токен воркер оновлює сам. Без входу проксі відповідає 503 з адресою входу. Старий `/silpo/login` лишається для контейнера й зникне разом із ним.

Компроміс із `x-secret` той самий, що в Sure: будь-яка сесія середовища технічно дістане до Сільпо. Проксі пропускає й зміни (кошик, улюблене, сертифікати): їх стримують скіл і запит дозволу в плагіні. Оформити замовлення MCP не вміє.

Перевірено: сесія з API бачить 41 інструмент і прочитала історію замовлень.

## Звіти: артефакти замість `publish`

Рішення власника: хмарні сесії не публікують сайтів через воркер, а роблять артефакти claude.ai (інструмент `Artifact`, скіл `report-site` зі стартовою сторінкою `starter.html`). Вони приватні, оновлюються за тією самою адресою, а поділитися може лише сам власник. Токенів R2 і нового API у воркері не треба. Обмеження: одна HTML-сторінка до 23 МБ, без запитів на чужі сервери.

Дозволи: сесії з API зупиняються (`requires_action`) на `cp` стартової сторінки з теки плагіна, а `Read` і `Write` у scratchpad проходять без питань, тож скіл велить саме так.

Сесії з API також питають дозволу на кожен новий інструмент MCP. Рішення власника (хуки `PreToolUse` у плагінах):

| Дія | Рішення | Де |
| :- | :- | :- |
| читання Сільпо й Sure (`get_`, `find_`, `list_`, `search_`, `preview_rule`) | `allow` | `plugins/{silpo,sure}/hooks/hooks.json` |
| решта інструментів Сільпо й Sure, зокрема нові невідомі | `ask` | там само |

На конектор «Valentyi MCP» правила не діють. Перевірено: сесія з API читає Сільпо й Sure без питань; запит на зміну в хмарі не перевірено.

Публікацію артефакту (`mcp__claude-artifacts__publish_files`) власник підтверджує в застосунку. Хук `PreToolUse` з `allow` не допоміг: у VM він відповідав правильно, а сесія однаково зупинялась на `requires_action`, тож хук прибрано.

Якщо створення сесії падає з `GitHub repository access check failed`, треба заново підключити GitHub у claude.ai (конектор GitHub, а не плагін `github`).

`apps/sites` лишається для наявних сайтів і гри `flappy-bird-2d`; оновлювати їх уміє лише агент у контейнері. Заміну для гри відкладено.

## Прошивка диктофона

`recorder-build` з плагіна (той самий скрипт, що в контейнері, інша адреса) шле код на `${AGENT_URL}/device/cloud/firmware/jobs`. Воркер (`interface/cloud/firmware.ts`) перевіряє `x-secret` і передає запит у той самий `FirmwareBuilder` (docs/agent.md, «Збирач прошивки диктофона»). Ключ підпису в сесію не потрапляє.

`x-secret` мають усі хмарні сесії середовища, тож публікувати прошивку технічно може будь-яка; «лише на прохання власника» — правило в скілі, а не заборона.

## Sure: два входи через воркер

```
хмарна сесія (плагін sure) ──(x-secret)──────────────▶ /device/cloud/mcp/sure ─┐
застосунок Claude (конектор) ──(OAuth)──▶ Access ──▶ /mcp/sure ────────────────┴─(Bearer Sure + Service Token)──▶ Sure
```

- **Плагін `sure`**: MCP-клієнт працює у VM сесії й ходить через проксі середовища, який додає `x-secret`. OAuth там не підходить: увійти нікому, а хост `*.cloudflareaccess.com` закритий мережею сесії (`ERR_PROXY_TUNNEL`). Адреса — `${AGENT_URL}` із середовища; якщо claude.ai пропонує підключити цей сервер як конектор, вікно можна закрити.
- **Конектор claude.ai**: для сесій, відкритих у застосунку. Сервер OAuth — сам Access (Managed OAuth), JWT перевіряється за окремим `MCP_ACCESS_AUD`, тож токен конектора не відкриває решту агента.

**Компроміс.** `x-secret` спільний для всіх хмарних сесій середовища: з увімкненим плагіном кожна нова сесія має інструменти Sure (і на запис), а без плагіна технічно може дістатися до них через `curl`. Справжня ізоляція — окреме середовище claude.ai з власним секретом; не зроблено.

Перевірено: сесія з API бачить 48 інструментів `mcp__plugin_sure_sure__*`.

### Налаштування конектора

Налаштування (лише власник):

1. Cloudflare Zero Trust → Access controls → Applications → Self-hosted: хост агента, шлях `mcp`, політика **Allow** лише на свою пошту. Не Bypass.
2. Advanced settings → **Managed OAuth**: увімкнути; Allowed redirect URIs: `https://claude.ai/api/mcp/auth_callback`; Grant session duration — на скільки вистачає одного входу.
3. AUD цього застосунку: `cd apps/agent && npx wrangler secret put MCP_ACCESS_AUD`.
4. claude.ai/customize/connectors → власний конектор `https://<агент>/mcp/sure`, вхід OAuth, реєстрація DCR.

Шлях `/mcp/sure` → Sure перевірено на проді через `cloudflared access curl`.

**Сесії, створені через API, конекторів не мають:** `mcp_connector_ids` у config такої сесії порожній. Проби:

- `mcpServers` з адресою `/mcp/sure`: сесія бачить сервер і йде до нього через api.anthropic.com, але з'єднання падає (`-32013`).
- Публічний MCP без входу через `mcpServers` падає з тією самою `-32013`, тож справа не в Sure і не в OAuth.
- `session_context.mcp_connector_ids`: сервер поле мовчки відкидає (код прибрано).
- `claude --cloud` з повним входом CLI: конектора теж немає, тож річ не в scopes воркера.

Тому для таких сесій Sure дає плагін, а не конектор.
