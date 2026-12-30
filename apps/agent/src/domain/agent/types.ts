import type { HeaderParts } from "./header";
import type { McpAnswer, McpFlags, McpName, OAuthMcpName } from "./mcp";

// Порт агента: сесія з автономним агентом, якій можна поставити задачу, дописати уточнення, спитати статус і яку можна зупинити.
// Реалізація — infrastructure/container (Durable Object + контейнер з OpenCode).

// name: коротка назва за змістом задачі (kebab-case); з неї складаються тека й гілка сесії, без неї — технічний id
// model: модель сесії — «opus» (провайдер Claude Agent) або «провайдер/модель»; без неї — модель за замовчуванням воркера
// images: фото від користувача (id файлів Telegram): агент отримує їх як зображення, а не як опис
export type StartInput = { prompt: string; repo?: string; name?: string; model?: string; images?: ImageRef[] } & McpFlags;

// Зображення в Telegram: id файлу й тип (завантажує його Durable Object, у завданні лише посилання: сховище не тримає великих значень).
export type ImageRef = { fileId: string; mime: string };

// working — агент виконує задачу; idle — завершив або чекає на відповідь; stopped — контейнер не працює (заснув або зупинений).
export type AgentStatus = "working" | "idle" | "stopped";

export type SessionRef = { id: string; url: string };

// Докладний стан сесії для чату: статус плюс чим закінчилась остання робота й скільки вона коштувала.
// outcome з'являється, коли сесія вже щось виконала; без нього вільна сесія просто чекає на відповідь.
export type SessionReport = {
	status: AgentStatus;
	outcome?: "succeeded" | "failed" | "interrupted";
	cost?: number; // USD
	tokens?: number; // вхідні + вихідні + reasoning
};

// Куди повідомити про завершення роботи сесії (чат і посилання на неї).
// postId: пост сесії в чаті; поки сесія працює, на ньому стоїть 👨‍💻, після завершення реакцію знімає агент
// header: текст пост-шапки (завдання, репозиторій): агент оновлює пост на місці (шапка + стан/підсумок), тому потрібен його вміст;
// parts: з чого складено header (без блоку налаштувань), щоб перебудувати шапку після set-repo чи /model
// postId разом із header задається при першому спостереженні, далі пост сесії береться зі сховища
// threadId: тема приватного чату, створена під сесію (усі пости сесії йдуть у неї; тема видаляється разом із сесією)
export type WatchTarget = { chatId: number; url: string; postId?: number; header?: string; parts?: HeaderParts; threadId?: number; title?: string; turn?: boolean };

// Стан спільного контейнера для діагностики: що тримає його живим і коли був останній знімок.
export type ComputerInfo = {
	running: boolean;
	activeAt: number | null;
	alarmAt: number | null;
	snapshot: { id: string; at: number } | null;
	streams: { path: string; openedAt: number }[];
};

// Порт у контейнері: чи слухає і скільки встановлених з'єднань (SSH, OpenCode).
export type PortInfo = { listening: boolean; connections: number };

// Підключення до контейнера. Контейнер, що спить, не будиться: тоді лише running=false.
export type ConnectionsInfo = { running: boolean; ssh?: PortInfo; opencode?: PortInfo };

// Результат ручного знімка диска контейнера.
export type SnapshotInfo = { id: string; bytes: number; ms: number };

// Прибрана сесія і її пост у чаті (щоб прибрати й пост).
export type RemovedSession = { id: string; chatId?: number; postId?: number };
// Знайдена сесія гілки: де її пост у чаті (чат, тема), щоб надіслати туди повідомлення.
export type FoundSession = { id: string; chatId?: number; threadId?: number };
// Тема сесії видаляється разом із нею (у Durable Object, див. remove), тож викликачу про неї дбати не треба.

// Пост чату, який потім треба оновити (запит на схвалення деплою → його результат); живе у сховищі воркера.
export type PostRef = { chatId: number | string; messageId: number; text: string };

// Деплой PR сесії для її поста: text — рядки під станом сесії; repo+runId — чекає схвалення (кнопки); done — деплой завершено, сесію прибрано.
// stage — стадія деплою для іконки теми: чекає схвалення, змерджено/виконується, успіх, збій чи відхилення.
export type DeployStage = "approval" | "deploying" | "deployed" | "failed";
export type DeployInfo = { text: string; repo?: string; runId?: number; done?: boolean; stage?: DeployStage };

// Сесії агента: поставити задачу, дописати уточнення, спитати стан, зупинити, видалити.
export type Sessions = {
	// Адреса сесії в веб-інтерфейсі (від id, без звернення до контейнера): потрібна для посилання в пості до старту.
	url(id: string): string;
	// Приймає завдання й одразу повертається: холодний старт контейнера й клонування займають хвилини, а відповідь вебхуку
	// й waitUntil так довго не живуть. Запуск, стеження (target) і повтори ведe сам агент; збій він показує в пості (target.postId). Без target (веб-API) стеження й повідомлень у чат немає.
	begin(id: string, input: StartInput, target?: WatchTarget): Promise<void>;
	// Те саме для уточнення в наявну сесію.
	resume(id: string, text: string, target?: WatchTarget, images?: ImageRef[]): Promise<void>;
	// Ідемпотентно за ключем: повторний виклик з тим самим id не створює другу сесію.
	start(id: string, input: StartInput): Promise<SessionRef>;
	// Кнопка під питанням агента: номер варіанта (одиночний вибір — це відповідь, множинний — перемикає варіант) чи "ok" (підтвердити
	// множинний вибір). Повертає текст підказки для користувача; undefined, якщо питання вже неактуальне.
	answer(id: string, choice: number | "ok"): Promise<string | undefined>;
	// Уточнення в ту саму сесію (голос чи текст після транскрипції).
	followUp(id: string, text: string, images?: ImageRef[]): Promise<void>;
	// Змінює модель наявної сесії (діє з наступного ходу, поточний не переривається). false — такої моделі немає.
	setModel(id: string, model: string): Promise<boolean>;
	status(id: string): Promise<AgentStatus>;
	// Докладніше за status: результат останньої роботи, вартість. Контейнер, що спить, не будить.
	report(id: string): Promise<SessionReport>;
	// Стежить за сесією: коли робота закінчиться (чи впаде, чи впреться в ліміт), надсилає підсумок у чат. Контейнер не будить.
	watch(id: string, target: WatchTarget): Promise<void>;
	// Перериває поточну роботу агента; сесія лишається, їй можна дописати далі.
	abort(id: string): Promise<void>;
	// Видаляє сесію: історію в OpenCode і теку (worktree) в контейнері; гілка agent/<назва> з комітами лишається в клоні
	remove(id: string): Promise<void>;
	// Прибирає сесію, чия гілка agent/<folder> у репозиторії repo змерджена (PR у main). undefined, якщо такої сесії немає.
	removeByBranch(repo: string, folder: string): Promise<RemovedSession | undefined>;
	// Сесія гілки agent/<folder> у репозиторії repo без жодних змін (щоб написати їй про збій CI); undefined, якщо такої немає.
	findByBranch(repo: string, folder: string): Promise<FoundSession | undefined>;
	// Репозиторій і гілка сесії (agent/<тека>), щоб знайти її PR; undefined, якщо сесія без репозиторію чи невідома.
	pullTarget(id: string): Promise<{ repo: string; branch: string } | undefined>;
	// Id сесії в OpenCode для прямого посилання на сесію; undefined, якщо такої сесії немає.
	link(id: string): Promise<string | undefined>;
	// Сесія, пост якої живе в темі threadId чату chatId (повідомлення в темі без reply — уточнення в неї); undefined, якщо такої немає.
	byThread(chatId: number, threadId: number): Promise<string | undefined>;
	// Відповідь власника на запит агента підключити MCP посеред сесії (кнопки «Підключити / Ні»): підключає сервіс до сесії
	// (конфіг теки підхоплюється наживо) і повідомляє про це агента, чи повідомляє про відмову. Див. McpAnswer.
	answerMcp(id: string, name: McpName, allow: boolean): Promise<McpAnswer>;
};

// Спільний комп'ютер агента: веб-інтерфейс, діагностика, знімки диска й скидання контейнера.
export type Computer = {
	// Веб-інтерфейс: проксі запиту в спільний контейнер (усі сесії в одному інтерфейсі).
	serve(req: Request): Promise<Response>;
	// Внутрішній стан контейнера для діагностики (наприклад, чому він не засинає).
	info(): Promise<ComputerInfo>;
	// Чи працює контейнер; з detail ще й скільки SSH-з'єднань (і з'єднань воркера з OpenCode) відкрито. Контейнер не будить, але
	// detail читає /proc через exec, а exec продовжує життя контейнера (перевірено): не опитуй у циклі.
	connections(detail: boolean): Promise<ConnectionsInfo>;
	// Примусово зберігає диск контейнера (зміни, зроблені поза сесіями агента, наприклад через SSH).
	snapshot(): Promise<SnapshotInfo>;
	// Викидає збережений знімок і зупиняє контейнер: наступний старт іде з чистого образу (сесії й клони зникають)
	// unlessBusy: не чіпати, поки хтось працює. Повертає true, якщо скинуто
	resetComputer(unlessBusy?: boolean): Promise<boolean>;
};

// Деплой PR сесії в її пості та пости, які пізніше оновлює вебхук GitHub.
export type Deploys = {
	// Показує деплой у пості сесії гілки agent/<folder>; false — сесії з постом немає. setDeployByPost: те саме за постом, лише якщо він уже показує деплой.
	setDeploy(repo: string, folder: string, deploy: DeployInfo): Promise<boolean>;
	setDeployByPost(postId: number, deploy: DeployInfo, force?: boolean): Promise<boolean>;
	// Запам'ятовує пост за ключем і віддає його один раз (take забирає): так результат деплою редагує пост зі схваленням.
	saveRef(key: string, ref: PostRef): Promise<void>;
	takeRef(key: string): Promise<PostRef | undefined>;
};

// Входи OAuth у сервіси власника (Сільпо, Google Calendar, Cloudflare): токени живуть у сховищі агента, у контейнер іде лише короткий access-токен.
export type McpLogin = {
	// Адреса входу в сервіс (origin — адреса воркера, куди сервіс поверне користувача).
	loginUrl(name: OAuthMcpName, origin: string): Promise<string>;
	// Завершує вхід кодом з повернення; false — state не збігся.
	loginCallback(name: OAuthMcpName, code: string, state: string): Promise<boolean>;
	loginConnected(name: OAuthMcpName): Promise<boolean>;
};

// Диктофон (/device/*): список активних сесій, остання відповідь агента й голосова відповідь. Контейнер, що спить, не будиться.
// asks: сесія чекає дозволу власника. Для списку настінної панелі: at — коли щось сталося востаннє, line — що саме одним рядком,
// prs — номери пул-реквестів, про які писав агент, найновіший перший.
export type DeviceSession = { id: string; status: AgentStatus; title: string; asks?: boolean; at?: string; line?: string; prs?: number[] };
// rev: лічильник відповідей агента, що лише росте й змінюється також коли текст поточної відповіді виріс; рівність rev — «текст не змінився».
// media: до відповіді є картинка чи GIF для диктофона (GET /device/sessions/<id>/media).
// ask: замість відповіді показано запит дозволу (text і rev — його): "allow" — можна дозволити чи відхилити, "deny" — лише відхилити
// (дозволити можна тільки в застосунку Claude).
// options: ask — питання агента, це назви його варіантів (deny відхиляє саме питання).
// project: це чат проєкту: відповідь приймається на будь-який rev. Ні його, ні гілку проєкту (thread) з диктофона не видалити.
export type DeviceReply = { rev: number; status: AgentStatus; text: string; media: boolean; ask?: "allow" | "deny"; options?: string[]; project?: true; thread?: true };
export type AnswerOutcome = ReplyOutcome | "unsupported";
export type ReplyOutcome = "ok" | "stale" | "unknown";

export type Device = {
	// Найновіші за активністю першими, не більше 20; назви сирі (чистить інтерфейс).
	deviceSessions(): Promise<DeviceSession[]>;
	// undefined — сесії немає. Для сесії зі сплячим контейнером — останній відомий текст зі сховища (rev 0 і порожньо, якщо його нема).
	deviceReply(id: string): Promise<DeviceReply | undefined>;
	// Тіло PBM (P4) до поточної відповіді; undefined — сесії чи картинки немає (картинка іншої, старішої відповіді не віддається).
	deviceMedia(id: string): Promise<Uint8Array | undefined>;
	// Передає text у сесію як уточнення (як resume), але лише якщо rev відповіді досі дорівнює basedOn; перевірка й постановка
	// в чергу йдуть без переривань усередині Durable Object. stale — агент написав нове, у сесію нічого не передано.
	// typed — текст набрано на настінній панелі, а не розпізнано з голосу.
	deviceResume(id: string, text: string, basedOn: number, typed?: boolean): Promise<ReplyOutcome>;
};

// Календар власника для настінної панелі. start і end — київський час `2026-12-27T14:30` або день `2026-12-27` для події на весь день
// (end тоді — наступний день після останнього). color — колір події, а без власного колір календаря, `#rrggbb`.
// id — непрозорий для панелі: за ним вона просить деталі й зміну.
export type CalendarEvent = { id: string; title: string; start: string; end: string; place?: string; color?: string };
export type Calendar = {
	// Події, що зачіпають days днів від from (`YYYY-MM-DD`); undefined — входу в Google немає.
	events(from: string, days: number): Promise<CalendarEvent[] | undefined>;
	event(id: string): Promise<CalendarDetails | CalendarRefusal>;
	change(id: string, change: CalendarChange): Promise<"ok" | CalendarRefusal>;
	// Кілька змін підряд; відповідей стільки ж, у тому ж порядку
	apply(steps: CalendarStep[]): Promise<CalendarDone[]>;
	notified?(token: string): Promise<boolean>; // сповіщення Google, що календар змінився; false — чужий токен
};
export type CalendarDetails = CalendarEvent & {
	etag: string; // зміна їде з ним: подію, яку тим часом змінили деінде, не затерти
	calendar: string;
	description?: string;
	repeat?: string; // «щотижня: нд»; є лише в повторюваної
	guests?: { name: string; reply: "yes" | "no" | "maybe" | "none" }[]; // без самого власника
	edit: "yes" | "no" | "login"; // login — змінювати можна після нового входу в Google
};
// Лише те, що міняється. start і end разом, у тому ж вигляді, що в CalendarEvent. series — усі повторення (день тоді лишається), notify — лист гостям.
export type CalendarChange = { etag: string; title?: string; place?: string; start?: string; end?: string; series?: boolean; notify?: boolean };
// login — нема входу чи дозволу на зміну; gone — події нема; stale — її змінили; refused — Google цього не дозволяє
export type CalendarRefusal = "login" | "gone" | "stale" | "refused";
export type CalendarRepeat = "daily" | "weekdays" | "weekly" | "monthly" | "yearly";
// Одна зміна календаря: з надиктованого плану або скасування такої зміни. add іде в основний календар з id, який ми придумали самі:
// повтор того самого запиту другої події не створить. restore — повернути видалену.
export type CalendarStep =
	| { do: "add"; id: string; title: string; start: string; end: string; place?: string; repeat?: CalendarRepeat }
	| ({ do: "change"; id: string } & CalendarChange)
	| { do: "delete"; id: string; etag?: string; series?: boolean; notify?: boolean }
	| { do: "restore"; id: string; notify?: boolean };
export type CalendarDone = { result: "ok" | "failed" | CalendarRefusal; undo?: CalendarStep };
// Що вийшло з надиктованого, для екрана. step панель не розбирає, а повертає як є; з problem зміну зробити не можна.
export type CalendarPlanItem = {
	kind: "add" | "change" | "delete";
	title: string;
	start: string;
	end: string;
	place?: string;
	color?: string;
	was?: { title: string; start: string; end: string; place?: string };
	repeat?: string;
	series?: boolean;
	guests?: string[]; // отримають лист
	step?: CalendarStep;
	problem?: string;
};
// missed — скільки змін модель назвала хибно, їх у items нема
export type CalendarPlan = { items: CalendarPlanItem[]; missed?: number; question?: string; options?: string[] };

// Для голосу настінної панелі: останнє повідомлення чату проєкту чи гілки (project — id проєкту, у чату той самий, що й id)
export type DeviceNews = { id: string; rev: number; project: string; title: string };
export type SpokenReply = { text: string };
// Голос: MP3 24 кГц, один канал
export type Speech = { say(text: string, voice: string): Promise<Uint8Array> };

// Хмарні сесії Claude: агенти працюють у застосунку Claude (claude.ai/code), воркер лише створює сесії й читає їх для диктофона.
// Реалізує infrastructure/cloud; id — id сесії Claude (`session_…`). Усе береться з самого Claude, воркер зберігає лише проєкти, id їхніх гілок і останнє прочитане в них.
export type CloudTask = { text: string; title?: string; repo?: string; branch?: string; model?: string };
// Запит дозволу, на якому зупинилась сесія: що саме просить (інструмент і його аргументи). allowable — чи діє дозвіл через API.
// question: це питання агента з варіантами, на нього відповідають номером варіанта чи словами (answerQuestion). Кілька питань одного
// запиту йдуть по черзі, step — номер поточного.
export type CloudAsk = { requestId: string; text: string; allowable: boolean; question?: { step: number; options: string[] } };
export type CloudSessionInfo = { id: string; title: string; status: AgentStatus; asks?: boolean; ask?: CloudAsk; at?: string; line?: string; prs?: number[] };
// Повідомлення чату: n — порядок (росте), at — секунди від epoch, me — від власника, voice — сказане в диктофон чи на панелі
// Картинка, прикріплена до повідомлення; без розміру — у воркера її нема (надіслана до появи хука, завелика чи не PNG/JPEG)
export type ChatPicture = { id: string; name: string; w?: number; h?: number };
export type ChatMessage = { n: number; at: number; me?: true; voice?: true; text: string; pictures?: ChatPicture[] };
// Гілка проєкту claude.ai. ask — запит дозволу або картка рішення; post — останнє повідомлення Claude в гілці; done — роботу завершено.
export type CloudThread = CloudSessionInfo & { post?: { rev: number; text: string }; done: boolean };
export type CloudSessions = {
	create(task: CloudTask): Promise<{ id?: string; url?: string }>;
	// Найновіші першими, без архівованих
	list(limit: number): Promise<CloudSessionInfo[]>;
	// undefined — сесії немає
	info(id: string): Promise<CloudSessionInfo | undefined>;
	// rev — номер події з відповіддю (росте з кожною новою відповіддю)
	lastReply(id: string): Promise<{ rev: number; text: string } | undefined>;
	send(id: string, text: string): Promise<void>;
	// Проєкти claude.ai, додані власником: id — сесія, що веде чат проєкту
	projects(): Promise<{ id: string; name: string; was?: string[] }[]>; // was — попередні сесії того самого чату
	// Останнє повідомлення Claude в чаті проєкту
	projectPost(id: string): Promise<{ rev: number; text: string } | undefined>;
	// Повідомлення власника й агента від найстаршого; undefined — сесії немає. Давнє дочитується у фоні й з'являється в наступних відповідях.
	chat(id: string): Promise<ChatMessage[] | undefined>;
	// Гілки проєкту; cached — досить недавнього знімка
	threads(project: string, cached: boolean): Promise<CloudThread[]>;
	// undefined — це не гілка доданого проєкту
	thread(id: string): Promise<CloudThread | undefined>;
	// Повідомлення власника в гілку проєкту: голос із диктофона чи набране на панелі (typed)
	tellThread(id: string, text: string, typed?: boolean): Promise<void>;
	// Те саме в чат проєкту
	tellProject(id: string, text: string, typed?: boolean): Promise<void>;
	// Одноразова відповідь на запит дозволу; "stale" — сесія вже питає не це
	answer(id: string, requestId: string, allow: boolean): Promise<"ok" | "stale" | "unsupported">;
	// Відповідь на питання агента: номер варіанта (з 0) чи слова; "unsupported" — такого варіанта нема
	answerQuestion(id: string, requestId: string, step: number, reply: string | number): Promise<"ok" | "stale" | "unsupported">;
	archive(id: string): Promise<void>;
	// Картинка, яку сесія сама надіслала для диктофона (тіло PBM); зберігається лише остання і не довше доби
	saveImage(id: string, media: Uint8Array): Promise<void>;
	image(id: string): Promise<Uint8Array | undefined>;
	// Картинка, прикріплена до повідомлення (ChatPicture): файл PNG чи JPEG як є; false — інший формат
	savePicture(id: string, bytes: Uint8Array): Promise<boolean>;
	picture(id: string): Promise<Uint8Array | undefined>;
};

// Усе разом: те, що реалізує адаптер (infrastructure/container). Обробники беруть лише потрібну частину.
export type Agent = Sessions & Computer & Deploys & McpLogin & Device;
