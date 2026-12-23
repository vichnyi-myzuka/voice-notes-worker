# Агент (`apps/agent`, прототип)

Окремий воркер із **одним спільним контейнером** Cloudflare (Durable Object `main`), у якому працює `opencode serve` (OpenCode V2: веб-інтерфейс + API `/api/...`). Сесії агентів живуть усередині нього: кожна у своїй теці `/workspace/sessions/<id>`, для репозиторію це окремий `git worktree` з гілкою `agent/<id>` від свіжої default-гілки (спільний клон у `/workspace/repos/<owner>/<name>`), без репозиторію порожня тека. Воркер створює сесію, ставить агенту задачу і повертає посилання на неї. Усі сесії видно в одному веб-інтерфейсі. Доступ — лише через Cloudflare Access.

```
POST /api/sessions {prompt, repo?: "owner/name", id?}  → {id, url}   створити сесію й одразу поставити задачу (ідемпотентно за id; запит лише ставить завдання в чергу, запуск іде в alarm, а відповідь без чекання холодного старту; підсумку в чат немає)
GET  /api/sessions/<id>                                → {status}: working | idle | stopped
POST /api/sessions/<id>/messages {text}                → уточнення в ту саму сесію
POST /api/sessions/<id>/abort                          → зупинити поточну роботу агента (сесія лишається)
GET  /api/computer                                      → стан контейнера: running, час активності, alarm, знімок, відкриті SSE-потоки
GET  /api/computer/connections                          → running; з `?detail=1` ще й чи слухає SSH (порт 22), скільки SSH-з'єднань і скільки з'єднань воркера з OpenCode. Сплячий контейнер не будить, але `detail` читає `/proc` через `exec`, а `exec` продовжує життя контейнера (перевірено): не опитуй у циклі
POST /api/computer/snapshot                            → примусово зберегти диск контейнера (після змін поза сесіями, наприклад SSH)
GET  /s/<id>                                           → редірект на сторінку цієї сесії: /server/<base64url origin>/session/<id OpenCode>
будь-який інший шлях                                   → проксі у веб-інтерфейс OpenCode
```

Наш `id` лишається ключем ідемпотентності, відповідність `id → id сесії OpenCode` лежить у сховищі Durable Object. Підготовку теки (`git clone`/`fetch`, `git worktree add --no-track -b agent/<id>`, а для нового worktree з `package.json` — `npm ci` (є `package-lock.json`) або `npm install`; збій встановлення лише логується) робить ідемпотентний `session-prep` з образу: Durable Object запускає його через `container.exec` (exec не успадковує env контейнера, тож токен GitHub передається явно) і по черзі, щоб паралельні клони не псували один одного. Worktree видаляються лише вручну (автоприбирання потрібне в #7). Якщо репозиторій не визначили на старті, а агент дізнався про нього пізніше, він виконує `set-repo <owner>/<name>` (`payload/set-repo.sh`): скрипт перетворює порожню теку сесії на worktree через той самий `session-prep`, а воркер бачить цей виклик bash у потоці подій (`infrastructure/container/jobs/repo.ts`, як `request-mcp`) і записує репозиторій у сесію (шапка поста з `📦`/`🌿` одразу перемальовується: пост зберігає частини шапки, `Posts.refreshHeader` перебудовує її з поточних репозиторію, моделі й сервісів сесії; так само після `/model`); без цього кнопки «Змерджити», схвалення деплою й прибирання після мерджу не знаходили б сесію. Запасний шлях: вебхук GitHub для гілки `agent/<назва>` прив'язує сесію без репозиторію за назвою гілки (вона унікальна).

**Передача роботи в іншу сесію.** Якщо агент бачить окрему роботу, яку не хочеться робити в цьому треді (чи власник так просить), він виконує `handoff [--repo <owner/name|none>] [--name <назва>] <<'EOF' … EOF` (`payload/handoff.sh`, інструкція — у `payload/AGENTS.md`). Скрипт лише перевіряє, що текст задачі на stdin не порожній; воркер бачить виклик bash у потоці подій (`infrastructure/container/jobs/handoff.ts`, як `set-repo`), розбирає heredoc із тексту команди й створює нову сесію: у приваті — нова тема, у ній пост (`📦` репозиторій, `🌿` гілка, `↪️ Передано з іншої сесії`, а задача — у згорнутій цитаті, як розшифровка голосового; назва теми — з початку тексту задачі, а не з `--name`, щоб її потім могла перейменувати модель; іконка «працює» ставиться одразу), далі звичайна черга завдань. Репозиторій за замовчуванням той самий, що в батьківської сесії (`--repo none` — без репозиторію). Id нової сесії — `<id батьківської>-h<хеш виклику>`, тож повтор події не створює дубль. Нова сесія не бачить історії батьківської: весь контекст агент пише в тексті задачі. Результат батьківській сесії не повертається. Працює лише для сесій з постом у чаті (не для веб-API). Задачу воркер читає лише з heredoc: `echo … | handoff` скрипт пропустить, а сесії не буде, тому `payload/AGENTS.md` вимагає саме цю форму.

Порт `Agent` (`domain/agent`) складається з трьох частин: `Sessions` (start, followUp, status, abort, link…), `Computer` (serve, info, snapshot, resetComputer…) і `Deploys` (деплой у пості, refs); обробники беруть лише потрібні (наприклад, GitHub — `Sessions & Deploys`). Його реалізує `infrastructure/container` (Durable Object `AgentSession` + контейнер; назва історична, перейменування потребувало б міграції). Клас — фасад: RPC-методи порту, alarm, старт/уточнення/видалення сесії й складання модулів та адаптерів; правил у ньому немає.

Оркестрація й правила живуть в `application` і торкаються зовнішнього світу лише через порти `domain/agent/ports.ts`; лінтер забороняє `application` імпортувати `infrastructure` і `interface`. Порти: `SessionStore` (сесії, спостереження, завдання, форми, очікування лімітів), `Scheduler` (alarm), `Notices` (повідомлення, зображення й питання про MCP власнику), `LimitProbe` (ліміти Claude), `OpencodeClient` (запити, форми, стан і потік подій OpenCode), `PostBoard` (пост сесії: показ, реакція, іконка й назва теми), `PostChat` і `PostStore` (чат і сховище під правилами постів), `McpAccess` (токени, входи й підключення сервісів власника), `Container` (чи запущений контейнер, файли зображень), `PullRequests` (чи є PR гілки), `HandoffSpawner` (нова сесія з `handoff`). Модулі: `application/jobs` (`Jobs`, `Limits`, політика повторів, `isLimitError`), `application/progress` (`Progress`: опис дії, питання, іконка, назва теми; `Forms`: відповіді на питання агента; `Posts`: правила поста — шапка, кнопки, деплой; чисті `activity`, `narrate`, `title`, розбір зображень), `application/mcp` (`Mcp`: запит агента й відповідь власника, розбір `request-mcp`), `application/watch` (`Watcher`: опитування, потік подій, ліміти витрат, підсумок; розбір `set-repo` і `handoff`), `application/computer` (розбір з'єднань). Тести — на фейкових портах (`test/fake-ports.ts`), без Durable Object, чату й мережі.

`infrastructure/container` лишає адаптери: `adapters.ts` (`Scheduler`, `Notices`, `LimitProbe`, `Container`, `PullRequests`) та теки (кожна з `index.ts`, назовні імпорт лише через нього): `state` (ключі, `SessionStore` і `PostRecords` на сховищі DO), `opencode` (HTTP-клієнт і адаптер `opencodeClient`), `logins` (OAuth-входи), `mcp` (`McpServers`: токени, конфіг теки, оновлення в живому OpenCode), `computer` (контейнер, `Workspace`, `payload`, проксі, звіт-сайт, прибирання), `progress` (адаптер Telegram `telegramPosts`, надсилання зображень), `jobs` (`Handoffs`: тема й пост нової сесії); у корені лишаються `session.ts` (фасад), `agent.ts`, `config.ts`. Типи й ключі сховища — у `state/state.ts` і `domain/agent/records.ts`, ліміти й похідні від env — у `config.ts` (сам `Env` розкладено на групи в `env.ts`); HTTP-шар знає лише порт `Agent`. Статус не будить контейнер, що спить (`stopped`). Диск контейнера тимчасовий, тому стан зберігається знімками (див. «Знімки диска»).

Усі сесії ділять ресурси `standard-1` (4 ГБ, 1 vCPU), контейнер не засинає, поки хоч одна працює.

**Форматування повідомлень.** Повідомлення бота йдуть як HTML Telegram: посилання вбудовані в текст (`🔗 Відкрити сесію`, `me/app#13` замість повного URL, голі адреси скорочуються), а Markdown агента (`**жирний**`, `` `код` ``, `[текст](url)`, заголовки, списки) перетворюється на форматування; Markdown-таблиці, яких Telegram не вміє, стають списками-картками (`chat/tables.ts`: перша колонка жирним, решта «Колонка: значення», у двоколонкових — «• ключ — значення»; у блоках коду таблиці не чіпаються); HTML від моделі екранується, а якщо Telegram відхилить розмітку, повідомлення йде простим текстом. Відповідь-уточнення знаходить сесію й за прихованою адресою (`text_link`).

**Чат без сміття: один пост на сесію.** Бот не шле окремих повідомлень про стан: пост із задачею (шапка: завдання й репозиторій) оновлюється на місці. Спершу `⏳ Працює`, далі, поки агент працює, `⏳ Працює · редагує README.md` (дія береться з подій інструментів OpenCode `session.tool.input.started`/`session.tool.called`; оновлення не частіше ніж раз на 4 с, `AGENT_PROGRESS_MS`; підпис дії формує маленька модель (`gpt-6-luna`, fallback Gemma 4; ключ `OPENAI_API_KEY` воркера): вона бачить завдання з шапки поста, 8 останніх дій агента (інструмент, файл, шаблон пошуку, команда з вирізаними токенами) і попередній підпис та відповідає людською мовою, напр. `⏳ Працює · шукає, де формується підпис`, а не `виконує grep`; якщо модель не відповіла за 4 с чи збійнула, показується технічний підпис («редагує README.md», «виконує npm»; з команд bash — лише назва програми), по завершенні шапка (скорочена до 400 символів) і підсумок агента або `⏹ Зупинено`/помилка (403-челендж Cloudflare перед API моделі показується як тимчасове блокування з порадою повторити відповіддю на пост). Крім того, інструкції агента (`apps/agent/payload/AGENTS.md`, розділ «Narrate what you do») просять перед кожним кроком писати одне коротке речення українською, що він робить і навіщо, тож у самій сесії видно перебіг роботи. Коли для гілки сесії вже є PR, посилання на нього має бути в кожній фінальній відповіді агента (розділ «How to finish»). Відповідь-уточнення знову ставить у пості `⏳ Працює` (пост сесії агент пам'ятає, відповідати можна на нього), а саме уточнення видаляється з чату. Команди `/status`, `/stop`, `/delete`, `/update`, `/quota` теж видаляються після виконання, а їхні відповіді (з позначкою 💨) видаляються самі через 25 с (`EPHEMERAL_MS`, бо `waitUntil` живе ~30 с після відповіді вебхуку); `/start` лишається. Поки сесія працює, на пості ще й 👨‍💻. Якщо пост видалено чи Telegram не дав відредагувати, підсумок надходить новим повідомленням. Мінус редагування: Telegram не сповіщає про зміну поста, тож про завершення звук не лунає; історія завжди в самій сесії.

**Репозиторій із вільної мови.** Окрім префікса `owner/name: задача`, для нової сесії бот сам вибирає репозиторій із фрази («давай попрацюємо над нашим ботом»). Відомі репозиторії з описами задані змінною воркера `AGENT_REPOS` у `apps/agent/wrangler.toml` (JSON `[{repo, about}]`, `about` — як ти його називаєш). Один виклик моделі Workers AI обирає зі списку або «жоден»: за замовчуванням «жоден», створення нового (сайт, скрипт) ніколи не прив'язується до репозиторію. Модель мусить навести дослівну цитату з твоєї фрази, що вказує на репозиторій; якщо цитати у фразі немає, вибір відкидається, так само як відповідь поза списком. Що вибрано, видно в пості (`📦 owner/name`); помилився — видали сесію (`/delete`) і напиши з префіксом. Новий репозиторій: додай елемент у `AGENT_REPOS` і задеплой (зараз там `voice-notes-worker`, `flappy-bird-2d` і `recorder`).

**Прев'ю статичних сайтів.** Для репозиторіїв-сайтів (ознака: `index.html` у корені чи в збірці; наприклад, `flappy-bird-2d`) інструкції агента (`payload/AGENTS.md`) велять після відкриття PR опублікувати гілку як приватне прев'ю `<репозиторій>-<назва сесії>` (звичайний `publish`, без `--public`) і дати посилання у фінальному повідомленні; цей крок входить у чекліст розділу «How to finish» (зміни → коміт і пуш → PR → прев'ю → фінальне повідомлення з посиланнями). Прев'ю належить сесії, тому зникає, коли сесію прибрано після мержу (чи `/delete`). Основний публічний сайт оновлюється лише після мержу: якщо в елементі `AGENT_REPOS` задано `site` (назва сайту; зараз так для `flappy-bird-2d`), то після успішного `🔀 Змерджити` воркер дописує сесії завдання: взяти змерджений `origin/main`, опублікувати його `publish --public <site>`, видалити прев'ю й відповісти публічним посиланням. Мерж не через кнопку (на GitHub) цього не запускає. Деплой основного сайту з CI не налаштовано.

**Назва теки й гілки.** Тека сесії й гілка називаються за змістом задачі, із семантичним типом: `agent/feat-session-delete-18` (тека `/workspace/sessions/feat-session-delete-18`). Той самий виклик моделі, що вибирає репозиторій, дає тип (`feat`, `fix`, `docs`, `refactor`, `test`, `chore`) і коротку назву; суфікс — номер повідомлення Telegram (унікальність). Назва проходить очищення (kebab-case, до 40 символів); якщо модель не відповіла чи відповідь непридатна, лишається технічний id (`tg-<чат>-<повідомлення>`). Технічний id сесії лишається ключем у сховищі й посиланні.

**Видалення сесії:** `/delete` відповіддю на пост у Telegram (або `DELETE /api/sessions/<id>`): зникають сесія в OpenCode, її worktree, запис стеження, пост у чаті (у приваті з ботом ще й початкове повідомлення, з якого почалась сесія; у каналі його прибрано одразу) і **сайти, які вона опублікувала** (`publish` веде список назв у `/workspace/published/<тека сесії>`, `/delete` викликає для кожної `publish --delete`; перепублікація назви з іншої сесії забирає сайт собі, тож чужий сайт не видалиться; сайти, опубліковані до цієї зміни чи не з теки сесії, лишаються й видаляються вручну: `publish --delete <назва>`); бот при цьому нічого не пише (пост і команда просто зникають; повідомлення лише якщо сесії не знайдено). Гілка `agent/<назва>` у спільному клоні видаляється лише тоді, коли роботу не втрачено: її кінчик уже збігається з `origin/<гілка>` (запушено) або з головною гілкою (нічого не закомічено). Незапушені коміти лишаються в гілці, незакомічені зміни втрачаються.

**Деплой і контейнер: сесії не губляться.** Знімок відновлюється завжди, навіть якщо образ відтоді змінився (він сам визначає файлову систему, тож старий образ піднімається з усією історією сесій). Тому деплой нічого не скидає. Усе, що змінюється часто (`AGENTS.md` агента, `publish`, `session-prep`, git-хук), лежить у `apps/agent/payload/`, а не в образі: воркер розкладає ці файли в контейнер сам при кожному старті й коли їхній вміст змінився (відбиток у сховищі DO). Нові сесії одразу працюють з актуальним, старі зберігають історію зі своїм контекстом (OpenCode підхоплює зміну глобального `AGENTS.md` перед наступним запитом). Образ (`container/Dockerfile`: Node, Python 3 (pip, venv), git, `gh`, OpenCode, `claude`, `entrypoint.sh`) змінюється рідко й застосовується лише за командою `/update` у чаті: контейнер зупиняється, знімок видаляється, наступне завдання стартує з поточного образу, а сесії скидаються: записи про них у воркері (сесії, спостереження, завдання, питання, ліміти, відповіді для диктофона) видаляються, тож диктофон не показує «мертвих» сесій, а пости в чаті лишаються історією (відповідь на такий пост дає «Сесію не знайдено»). Поки агент працює, бот проситиме `/update force` (перериває роботу). Те саме робить `DELETE /api/computer/snapshot`.

Чат у Telegram і автоматизація GitHub — у [agent-chat.md](agent-chat.md); сайти агента й MCP-інтеграції (Sure, Сільпо, Google Calendar) — у [agent-integrations.md](agent-integrations.md).

## Інструкції агента

Агент не знає свого середовища сам, тому воркер кладе в контейнер `apps/agent/payload/AGENTS.md`: де він (спільний контейнер, своя тека й гілка `agent/<id>`), що переживає сон, як працювати з git і GitHub (пуш лише у свою гілку, PR через `gh` або REST API), команди чату (`/stop`, `/delete`, `/update`) і що вони роблять з роботою, чого не друкувати (секрети), як завершувати (короткий підсумок українською, бо він іде в Telegram), а також що уточнення він ставить інструментом `question` (форма з кнопками в чаті), а не звичайним текстом у відповіді. Файл лежить у `apps/agent/payload/AGENTS.md`, а воркер розкладає його в `~/.config/opencode/AGENTS.md` (читає OpenCode) і `~/.claude/CLAUDE.md` (читає `claude` за провайдером Claude Agent). Це глобальний рівень; `AGENTS.md` самого репозиторію агент читає додатково. Змінюєш файл: достатньо `wrangler deploy`, образ і сесії не чіпаються.

## Запобіжники агента

- **Секрети.** У контейнер передається лише `OPENCODE_PASSWORD`, `ANTHROPIC_API_KEY`, `OPENAI_API_KEY`, `GITHUB_TOKEN`, `CLAUDE_CODE_OAUTH_TOKEN` змінні публікації сайтів (`R2_*`, `SITES_BASE_URL`, `PUBLIC_*`) і доступ до Sure (`SURE_MCP_TOKEN`, `SURE_ACCESS_CLIENT_*`; білий список `containerEnv`, є тест). Токени Todoist і бота нотаток живуть в іншому воркері й у воркері агента їх немає; секрети чату (`BOT_TOKEN`, `TG_WEBHOOK_SECRET`, `CHAT_ID`) і Access до контейнера не потрапляють.
- **Гілки.** У образі системний `core.hooksPath` вказує на теку, куди воркер кладе `pre-push` (з `payload/`), що відхиляє пуш у `main` і `master`; агент працює в `agent/<id>`. Це запобіжник від випадковості (`--no-verify` його обходить), справжній захист налаштовується в GitHub: для кожного репозиторію, яким користується агент, увімкни **rule/branch protection** на `main` (вимагати PR, заборонити прямі пуші й force-push), а токен `GITHUB_TOKEN` зроби fine-grained лише для потрібних репозиторіїв із правами Contents і Pull requests (read/write), без Workflows і Administration. Токен не вміє пушити в захищену гілку.
- **Сон.** Воркер сам зупиняє контейнер (alarm), коли жоден агент не працює і 20 хв (`AGENT_IDLE_STOP_MS`) не було ні старту, ні роботи, ні змін (питання агента, що чекає відповіді в чаті, тримає контейнер до 3 год); перед зупинкою диск знімається. Відкрита вкладка, термінал і опитування інтерфейсу цього відліку не продовжують (їхні GET-запити не рахуються), а потік подій (SSE) не будить сплячий контейнер. Таймаут Cloudflare `AGENT_INACTIVITY_MS` (година) лишився запасним: його продовжує кожен запит, тож самого його замало (стан дивись у `GET /api/computer`).
- **Ліміти.** Поки хтось працює, alarm кожні 15 с перевіряє всі активні сесії (і з чату, і з веб-інтерфейсу): вартість понад `AGENT_MAX_COST_USD` (за замовчуванням 5) чи токенів (вхід + вихід + reasoning, без кешу) понад `AGENT_MAX_TOKENS` (за замовчуванням 3 млн) перериває сесію, а для сесій із чату приходить `⛔ Сесію зупинено: …`. Перша перевірка сесії з веб-інтерфейсу може відбутись із затримкою до 5 хв (до першого alarm). За підписки Claude `cost` у OpenCode може бути нульовим чи умовним, тож надійніший ліміт за токенами; реальні значення подивись у `/status`.

## Спостереження за затримками

Усі рядки затримок містять слово `latency` (Workers Logs → пошук `latency`, чи `wrangler tail` у `apps/agent`) і мітки часу UTC. Тексту повідомлень там немає.

- `latency telegram <чат>/<повідомлення>: …`: шлях вебхука. Поля: `flow` (`new-session` / `follow-up` / `ask-repo`; питання про MCP теж пишеться як `new-session`), `kind` (voice/text/image), `sent` (коли повідомлення відправлено в Telegram), `lag-s` (скільки секунд минуло до початку обробки: доставка вебхука й черга), етапи `react`, `link`, `transcribe` (Whisper), `route` (LLM-роутер), `topic`, `post` (пост «⏳ Запускаю»), `begin` (передача в Durable Object), `start`/`end`/`total`.
- `latency session-prep <id>: fetch=… worktree=… deps-cached|deps-install=…`: з яких кроків складається підготовка теки (`payload/session-prep.sh`). Раніше `npm ci` займав 30–50 с на кожну нову сесію; тепер `node_modules` будується раз на версію `package-lock.json` у `/workspace/.deps-cache/<репо>/<хеш>` і кладеться в worktree жорсткими посиланнями (`deps-cached` ≈ 1 с, `deps-install` — промах кешу після зміни lock-файлу). Кеш лежить на диску контейнера й відновлюється зі знімком.
- `latency job <id>: queued=…`: скільки завдання чекало на alarm у Durable Object від прийняття (`accepted`) до виконання; `cold=true`, якщо контейнер спав. Alarm лише запускає прийняті завдання у фоні (`waitUntil`) і одразу повертається, тож довгий старт (clone, контейнер) не блокує нові повідомлення: `queued` має бути близьким до нуля. Завдання виконуються одночасно (клони репозиторіїв по черзі в `computer.serial`, старт контейнера спільний). У завдання є `startedAt`: поки воно виконується (до 3 хв), alarm його не чіпає; якщо Durable Object вивантажили посеред роботи, наступний alarm запускає його знову (`start` і `session-prep` ідемпотентні). Спостереження за сесією, якої вже немає в OpenCode (`SessionNotFoundError`), знімається з повідомленням у чат, а не повторює 404 на кожному оберті alarm.
- `latency container: …`: лише холодний старт контейнера: `source` (snapshot/image), етапи `launch`, `ready` (OpenCode відповідає, модель доступна), `payload`.
- `latency session <id> start: …`: `container` (очікування контейнера), `queue` (черга серійних завдань), `prepare` (тека й клон), `create` (сесія OpenCode), `prompt` (відправка промпта).
- `latency session <id> first-busy=…`: від початку стеження (промпт відправлено) до першої ознаки, що модель працює.

Повна хронологія запиту: `sent` → `start` (lag) → `begin` → `accepted` → `queued` → `session … start` → `first-busy`.

Трейси Cloudflare (`[observability.traces]` у `wrangler.toml`) показують waterfall викликів воркера, Durable Object, R2 і `fetch`. Семплінг 0.2, бо інтерфейс OpenCode пінгує щосекунди; для розслідування конкретного запиту тимчасово постав 1.

## Збирач прошивки диктофона

Прошивка `vichnyi-myzuka/recorder` (ESP32-S3, Rust no_std, Xtensa) збирається не в контейнері сесій, а в окремому контейнері-збирачі: тулчейн ESP (espup, Xtensa Rust і GCC, espflash, stable Rust для тестів і `signer/`) важить ~2,5 ГБ, а fat LTO на ½ vCPU `standard-1` ішла б десятки хвилин. Збирачем володіє Durable Object `FirmwareBuilder` (`src/infrastructure/firmware`, один екземпляр `recorder`): образ `apps/agent/container/firmware/Dockerfile`, розмір 2 vCPU / 8 ГіБ / 16 ГБ (задається в `container.start`), без знімків (новий образ діє з наступного старту), засинає через 45 хв без запитів, і тоді теплий `target/` зникає.

- Агент у сесії запускає `recorder-build` (`payload/recorder-build.sh`) у worktree recorder. Команда пакує в tar `meta` (коміт HEAD), `bundle` з комітами, яких нема на GitHub, і `patch` з незакоміченим (власним індексом, ігноровані файли як `endpoints.toml` не потрапляють), шле `POST http://firmware.build/jobs?mode=build|publish|publish-dirty` і читає журнал `GET /jobs/<id>?from=<байт>`, поки збірка не скінчиться (код виходу — код збірки).
- `firmware.build` у DNS нема: `Computer` реєструє `interceptOutboundHttp("firmware.build", ctx.exports.FirmwareBuild)` перед кожним стартом контейнера сесій (і при оновленні payload у працюючому). `FirmwareBuild` (WorkerEntrypoint) пропускає лише ці два маршрути й передає їх у `FirmwareBuilder`.
- `FirmwareBuilder` запускає контейнер, щоразу кладе `RECORDER_ENDPOINTS` і `RECORDER_FIRMWARE_KEY` файлами з правами 600 у `/root/.config/recorder/` (через stdin exec: не в env і не в аргументи) і викликає `firmware-build` з образу. Той фоном (одна збірка за раз, `flock`) клонує репозиторій з `GITHUB_TOKEN` (передається лише в env exec), бере коміт, накладає патч, кладе `endpoints.toml` і запускає `cargo build --release` (рахує попередження, крім RWX), `scripts/check-stack.sh`, `scripts/test.sh`, `espflash save-image`, а для публікації `scripts/publish-firmware.sh` (`--dirty` для `publish-dirty`).
- Секрети прошивки є лише у воркері й контейнері-збирачі; контейнер сесій їх не бачить. Без `RECORDER_ENDPOINTS` збирач відповідає 503, без `RECORDER_FIRMWARE_KEY` працює лише `build`.
- Перевірити образ локально: `docker build -t fwb apps/agent/container/firmware` (на Apple Silicon збирається arm64-варіант тих самих інструментів).

## SSH у контейнер

`npm run ssh -w apps/agent` (сам знаходить інстанс `main`; зі своєю командою: `npm run ssh -w apps/agent -- ls /workspace`) або вручну `npx wrangler containers ssh <INSTANCE_ID>` (id: `npx wrangler containers instances`). Якщо ключ має пароль, додай його в агент: `ssh-add --apple-use-keychain ~/.ssh/id_ed25519` (інакше wrangler відповідає `Permission denied (publickey)`). Публічний ed25519-ключ лежить у `wrangler.toml` (`[[containers.authorized_keys]]`), порту назовні немає, вхід лише через твій акаунт Cloudflare. Контейнер має вже працювати: SSH його не будить і **не утримує від сну**. Зміни, зроблені через SSH, воркер не бачить, тож після роботи виконай `POST /api/computer/snapshot` (за Access), інакше вони зникнуть разом із диском при сні. Агент не має доступу до `wrangler` і акаунта Cloudflare.

Захист у два шари: Cloudflare Access перед воркером і перевірка його JWT (`Cf-Access-Jwt-Assertion`: підпис RS256 за ключами команди, `aud`, `iss`, `exp`) у самому воркері; без `ACCESS_TEAM_DOMAIN`/`ACCESS_AUD` воркер відповідає 503. Пароль OpenCode (basic auth) підставляє воркер, у браузері його вводити не треба.

## Налаштування (потрібні ваші дії)

```sh
# 1. Docker (Docker Desktop або Colima) має працювати: wrangler збирає образ із apps/agent/container/Dockerfile
cd apps/agent

# 2. Секрети
npx wrangler secret put OPENCODE_PASSWORD          # довгий випадковий рядок (пароль OpenCode V2, користувач завжди `opencode`)
npx wrangler secret put ANTHROPIC_API_KEY          # або OPENAI_API_KEY: ключ моделі для OpenCode; той самий OPENAI_API_KEY вмикає gpt-6-luna для маршрутизації задач і голосу в чаті (без нього Gemma 4)
npx wrangler secret put CLAUDE_CODE_OAUTH_TOKEN    # або замість ключа: токен підписки Claude (див. «Підписка Claude»)
npx wrangler secret put GITHUB_TOKEN               # необов'язково: для приватних репозиторіїв і пушу гілок
npx wrangler secret put RECORDER_ENDPOINTS < ~/code/recorder/endpoints.toml       # необов'язково: збирач прошивки диктофона (див. «Збирач прошивки»)
npx wrangler secret put RECORDER_FIRMWARE_KEY < ~/.config/recorder/firmware.key   # необов'язково: підпис і публікація прошивки

# 3. Деплой (перші хвилини після нього контейнери ще розгортаються)
npm run deploy
```

4. У Cloudflare Zero Trust створити застосунок Access (Self-hosted) для `agent.example.com` (або в налаштуваннях воркера увімкнути Cloudflare Access), політика: ваша пошта. З застосунку взяти **Application Audience (AUD) tag**, а team domain — `<team>.cloudflareaccess.com`.
5. `npx wrangler secret put ACCESS_AUD` і `npx wrangler secret put ACCESS_TEAM_DOMAIN`.
6. Перевірка (після входу через Access у браузері): `POST /api/sessions` з тілом `{"prompt":"…"}` (наприклад, з DevTools або `curl` із токеном Access Service Token) → відкрити `url` з відповіді з телефона.

Локально: `npm run dev -w apps/agent` (потрібен Docker; `LOCAL_DEV` вимикає перевірку Access).

## Відкриті питання прототипу

Перевірено на Cloudflare: кілька сесій в одному контейнері (worktree, порожня тека), прямі посилання `/s/<id>`, веб-термінал (WebSocket через проксі, потрібне прибирання `Origin`), SSH, ручний знімок, сон і відновлення зі знімком зі збереженням змін, зроблених через SSH. Не виміряно: ціна й холодний старт `standard-1`, час відновлення на великих репо. Раніше відкрита вкладка чи термінал тримали контейнер від сну; тепер його зупиняє alarm після простою (див. «Сон»), стан дивись у `GET /api/computer`. Варіант без контейнера (OpenCode SDK у Durable Object) прибрано: без файлової системи, shell і git він не вміє клонувати репозиторії (є в історії git).

## Знімки диска (стан сесії між снами)

Контейнер засинає після години без запитів і втрачає диск (база OpenCode з історією, `/workspace`). Щоб сесія це пережила, `AgentSession` знімає диск знімками Cloudflare (`snapshotContainer`, політика `durable_object`):

- Диск знімається лише перед зупинкою: після активності (`start`, `followUp`, зміни з веб-інтерфейсу) планується alarm, який чекає моменту простою (`AGENT_IDLE_STOP_MS`, 20 хв без роботи). Тоді, якщо жоден агент не працює і з минулого знімка були зміни, alarm знімає диск, а handle (`id`, образ, час) лягає в сховище Durable Object, після чого контейнер зупиняється; якщо за час знімка з'явилась робота, зупинка відкладається. Періодичних знімків немає: Cloudflare не вміє видаляти старі знімки (лише 30 днів зберігання), тож кожен зайвий лишається на місяць. Ціна: якщо контейнер загине без зупинки через простій, втрачаються зміни після останнього знімка (ручний знімок `POST /api/computer/snapshot` лишається). Поки контейнер спить, alarm не планується.
- Після сну `start`/`followUp`/веб-інтерфейс стартують контейнер зі знімка: ті самі сесії OpenCode з історією, клони й worktree, `entrypoint.sh` виконується знову (токен GitHub віддає credential helper з env (не `insteadOf`: той вшиває токен в URL, і `git remote -v` його друкує), на диск він не потрапляє, інтеграція `claude-agent` вже в базі й не підключається вдруге).
- Знімок відновлюється з образу, з якого створений (інший образ не підставляється), тож зміна Dockerfile сама сесій не скидає: новий образ застосовується командою `/update`. Якщо відновлення не вдалося (термін зберігання 30 днів від створення чи останнього відновлення), знімок видаляється й старт іде з образу.
- Діагностика в Workers Logs: `container start from image (<причина>)` — `no saved snapshot` (ключа знімка немає в сховищі) чи `snapshot restore failed`; `snapshot dropped: reset (…)` — хто видалив знімок (`reset`, команда `/update` чи `DELETE /api/computer/snapshot`); `snapshot saved (idle|manual): <id>, <байт>, <мс>` — причина, розмір і тривалість кожного знімка.
- Знімок не містить пам'яті й процесів, секрети передаються `env` при кожному старті. Максимум 20 ГБ, диск `standard-1` — 8 ГБ.

Перевірено на Cloudflare: сесія з файлом пережила сон контейнера й відкрилась зі знімка з історією (тоді ще контейнер на сесію). Знімок порожнього клону (~21–23 МБ) створюється за 7–10 с. Час відновлення й вартість зберігання на великих репозиторіях не виміряні.

Підводні камені, на які натрапили:
- `monitor()` у `waitUntil` тримає Durable Object в пам'яті до 15 хв, і таймаут простою не стартує, тому ми його не викликаємо.
- Service worker OpenCode кешує оболонку застосунку й віддає її на `/s/<id>` (помилка «Unrecognised route»): запит не доходить до воркера. Воркер сам віддає нейтральний `/sw.js` без кешу.
- Знімок диска триває десятки секунд, а alarm його чекає (знімок також у `waitUntil`); поки він іде, другий не стартує, контейнер не зупиняється, а нова робота, що з'явилась за цей час, скасовує зупинку (`settle` викликається знову).
- Для перевірки таймаути можна скоротити змінними `AGENT_INACTIVITY_MS`, `AGENT_IDLE_STOP_MS` і `AGENT_SNAPSHOT_INTERVAL_MS` (`wrangler deploy --var …`; остання тепер лише пауза до повтору, коли знімок не вдався чи агент зайнятий).

## Підписка Claude замість API-ключа

З OpenCode 2.2.3 є провайдер **Claude Agent**: OpenCode запускає встановлений у контейнері незмінений `claude` (Claude Code) через Agent SDK і дає йому свої інструменти (файли, shell). Образ ставить `@anthropic-ai/claude-code` (`CLAUDE_CODE_VERSION` у Dockerfile).

1. На своєму комп'ютері: `claude setup-token` (вхід у браузері, токен видається приблизно на рік).
2. `npx wrangler secret put CLAUDE_CODE_OAUTH_TOKEN` (з теки `apps/agent`). Необов'язково `CLAUDE_MODEL` (`opus`, `sonnet`, `haiku`, `fable`; за замовчуванням `sonnet`).

Із токеном воркер передає його в контейнер, після старту підключає інтеграцію `claude-agent` (інтеграції завантажуються трохи пізніше за `/api/info`, тож підключення повторюється в циклі очікування) і створює сесії з моделлю `claude-agent/<модель>`. Без токена працюють ключі `ANTHROPIC_API_KEY`/`OPENAI_API_KEY`.

Ліміт контексту: воркер розкладає глобальний `~/.config/opencode/opencode.json` (`payload.ts`), де для моделей `claude-agent` (opus, sonnet, haiku, fable) вікно задано 272 000 токенів, а `compaction.auto` увімкнено: коли розмова наближається до ліміту, OpenCode сам стискає її (AutoCompact). Ліміт один на всі сесії; змінюється константою `CONTEXT_LIMIT`.

Перевірено на Cloudflare (workers.dev + Access): сесія створюється, веб-інтерфейс відкривається, агент на `claude-agent/sonnet` виконав задачу (створив файл і запустив `git`) через інструменти `write`/`shell`. Воркер після старту чекає, поки моделі провайдера з'являться (інакше `Model unavailable`).

Перевірено локально в Docker: сесія на `claude-agent/sonnet` відповідає, агент створює файли й запускає команди (інструменти `write`, `shell`).

**Ризик.** Anthropic забороняє пропускати чужі запити через підписку й пропонувати вхід через claude.ai іншим; вхід власника в незмінений Claude Code на власному хості її умови не забороняють, але публічно провайдер OpenCode вона не схвалювала, і умови можуть змінитись без попередження. Довгі автономні запуски можуть швидко вичерпати ліміти підписки. Токен дає доступ до підписки: зберігай лише в `.env` і `wrangler secret`.

## Версії OpenCode

Використовується лише **OpenCode V2**. Контейнер ставить `@opencode/cli` (версія зафіксована в Dockerfile, `OPENCODE_VERSION`), запускає `opencode serve --hostname 0.0.0.0 --port 4096` (веб-інтерфейс віддає сам сервер) і приймає basic auth з паролем `OPENCODE_PASSWORD`. Клієнт воркера працює з API V2: `GET /api/info` (готовність), `POST /api/session`, `POST /api/session/{id}/prompt`, `GET /api/session/active`, `POST /api/session/{id}/interrupt`; відповіді загорнуті в `{data}`. Варіант на SDK (`@opencode/sdk/workerd`) теж V2. V1 не підтримується.

Перевірено локально в Docker (образ `apps/agent/container`, `-e OPENCODE_PASSWORD=…`): `/api/info`, створення сесії з `location.directory`, `prompt`, `session/active`, `interrupt` і історія відповідають клієнту воркера; без пароля API дає 401; веб-інтерфейс (`/`, статика `/_assets/*`, SSE `/api/event`) працює з basic auth, тож `opencode pair` для проксі не потрібен. Не перевірено: WebSocket/SSE саме через `getTcpPort().fetch` у Cloudflare, холодний старт і ціна `standard-1`.

## Образи в CI

Образи контейнерів (`agent` з `container/Dockerfile` і `firmware` з `container/firmware/Dockerfile`) не збираються при кожному деплої воркера. `apps/agent/scripts/images.sh`:

- `hash <agent|firmware>`: хеш вмісту теки образу (для `agent` без `container/firmware/`); це ключ кешу GitHub Actions;
- `build <agent|firmware> <файл>`: `wrangler containers build --push`, дайджест із реєстру Cloudflare пишеться в файл;
- `pin <agent-файл> <firmware-файл>`: створює `wrangler.ci.toml` (ігнорується git), де `dockerfile` замінено на `image = "registry.cloudflare.com/<акаунт>/…@sha256:…"`.

Крок деплою агента в `deploy-app.yml` (змінити `.github/workflows` може лише власник; агентський токен не має права `workflows`) має бути таким, замість одного `npm run deploy`:

```yaml
      - id: hash-agent
        if: inputs.app == 'agent'
        run: echo "h=$(apps/agent/scripts/images.sh hash agent)" >> "$GITHUB_OUTPUT"
      - id: hash-firmware
        if: inputs.app == 'agent'
        run: echo "h=$(apps/agent/scripts/images.sh hash firmware)" >> "$GITHUB_OUTPUT"
      - id: cache-agent
        if: inputs.app == 'agent'
        uses: actions/cache@v4
        with:
          path: .images/agent
          key: image-agent-${{ steps.hash-agent.outputs.h }}
      - id: cache-firmware
        if: inputs.app == 'agent'
        uses: actions/cache@v4
        with:
          path: .images/firmware
          key: image-firmware-${{ steps.hash-firmware.outputs.h }}
      - if: inputs.app == 'agent' && steps.cache-agent.outputs.cache-hit != 'true'
        run: apps/agent/scripts/images.sh build agent "$PWD/.images/agent"
        env:
          CLOUDFLARE_API_TOKEN: ${{ secrets.CLOUDFLARE_API_TOKEN }}
          CLOUDFLARE_ACCOUNT_ID: ${{ secrets.CLOUDFLARE_ACCOUNT_ID }}
      - if: inputs.app == 'agent' && steps.cache-firmware.outputs.cache-hit != 'true'
        run: apps/agent/scripts/images.sh build firmware "$PWD/.images/firmware"
        env:
          CLOUDFLARE_API_TOKEN: ${{ secrets.CLOUDFLARE_API_TOKEN }}
          CLOUDFLARE_ACCOUNT_ID: ${{ secrets.CLOUDFLARE_ACCOUNT_ID }}
      - if: inputs.app == 'agent'
        run: apps/agent/scripts/images.sh pin "$PWD/.images/agent" "$PWD/.images/firmware"
      - run: npm run deploy -w apps/${{ inputs.app }} -- ${{ inputs.app == 'agent' && '-c wrangler.ci.toml' || '' }} --domain "${{ inputs.app }}.${{ secrets.BASE_DOMAIN }}"
        env:
          CLOUDFLARE_API_TOKEN: ${{ secrets.CLOUDFLARE_API_TOKEN }}
          CLOUDFLARE_ACCOUNT_ID: ${{ secrets.CLOUDFLARE_ACCOUNT_ID }}
```

Кеш Actions живе 7 днів без звернень і обмежений 10 ГБ; промах кешу лише означає повторну збірку, нічого не ламається. Перший деплой після впровадження збере обидва образи.
