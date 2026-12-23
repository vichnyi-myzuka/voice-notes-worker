# Хмарні сесії Claude замість контейнера (дослідження і спайк)

Ідея: замість сесій OpenCode у нашому контейнері запускати Claude Code cloud sessions (claude.ai/code, застосунок Claude), які йдуть з підписки. Статус: **спайк**, нічого з цього не замінює контейнерний шлях.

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
POST /device/cloud/hook         (x-secret, x-cloud-ref) → приймає тіло хука (шлях під /device/*, тож повз Access, ADR 0003)
```

Секрети воркера: `CLAUDE_ROUTINE_URL`, `CLAUDE_ROUTINE_TOKEN` (Fire URL і токен API-тригера), `CLOUD_HOOK_SECRET` (будь-який випадковий рядок).

Події лежать у Durable Object `CloudLog` (`src/infrastructure/cloud`, прив'язка `CLOUD_LOG`, один екземпляр `cloud`): `fire` і хук приходять у різні ізоляти воркера, тож журнал у пам'яті ізолята хук не бачив.

**Зіставлення запуску з відповіддю.** `session_id` у тілі хука — внутрішній UUID сесії (`f80382cd-…`), а не `cse_…` з відповіді `fire`. Тому воркер дописує в текст запуску рядок `cloud-ref:<ref>` (12 символів `[a-z0-9]`), хук знаходить його в транскрипті сесії (`transcript_path` з тіла хука) і передає заголовком `x-cloud-ref`, а воркер шукає запуск із тим самим ref. Від моделі нічого не вимагається: рядок лежить у транскрипті як частина запиту.

Хук лежить у `.claude/settings.json` репозиторію (команда — `.claude/hooks/cloud-stop.sh`) (діє лише після мержу в `main`, бо маршрут клонує default-гілку). Він нічого не робить без змінної середовища маршруту `CLOUD_HOOK_URL` (`https://<агент>/device/cloud/hook`; не секрет). Секрет хук не знає: його додає проксі Anthropic як **network secret** середовища (Allowed websites — хост воркера, Header name `x-secret`, Prefix порожній, Value — те саме, що `CLOUD_HOOK_SECRET` воркера), тож у змінних сесії його немає. Хост воркера цим секретом заодно потрапляє в дозволені.

Що міряє спайк: чи виконується `Stop` у хмарній VM і чи доходить `curl`; затримка від `fire` до відповіді; чи є в тілі хука текст останньої відповіді агента.

## Результат першого заміру

- `Stop` у хмарній VM виконується, `curl` до воркера доходить (`cwd=/home/user/voice-notes-worker`). Для цього в маршруті має бути вибраний репозиторій, інакше `.claude/settings.json` не потрапляє в сесію.
- Затримка від `fire` до хука: ~5–6 с для простої відповіді (запит «виконай `date -u`»: відповідь `fire` за 1,1 с, хук через 6,1 с після неї).
- Текст відповіді агента в тілі хука є: поле `last_assistant_message`. Повний набір ключів: `session_id`, `transcript_path`, `cwd`, `scratchpad_dir`, `prompt_id`, `permission_mode`, `effort`, `model`, `context_window`, `hook_event_name`, `stop_hook_active`, `last_assistant_message`, `background_tasks`, `session_crons`.
- Дві вади першої версії, виправлені далі: журнал у пам'яті ізолята не бачив хука (`/api/cloud/events` показував лише `fire`, хук було видно тільки в логах), і `session_id` хука не збігається з `cse_…`, тож запуск і відповідь не зіставлялись.
