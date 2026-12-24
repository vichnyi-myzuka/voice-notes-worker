import type { CloudAccountApi } from "../../infrastructure/cloud";

// СПАЙК: чи може воркер працювати з проєктами claude.ai (docs/cloud-sessions.md, «Спайк: проєкти»). Усе за Access (перевіряє handleCloud).
//   GET  /api/cloud/projects                       → сторінка проби
//   GET  /api/cloud/projects/list                  → проєкти й гілки серед сесій акаунта
//   GET  /api/cloud/projects/<id>/chat             → останні повідомлення координатора
//   POST /api/cloud/projects/<id>/send JSON {text} → написати координаторові

const headers = { "cache-control": "no-store" };
const json = (body: unknown, status = 200) => Response.json(body, { status, headers });

export async function handleProjects(req: Request, path: string, account: CloudAccountApi): Promise<Response | null> {
	if (path === "projects" && req.method === "GET") return new Response(PAGE, { headers: { ...headers, "content-type": "text/html; charset=utf-8" } });
	if (path === "projects/list" && req.method === "GET") return json(await account.projects());
	const m = /^projects\/([\w-]+)\/(chat|send)$/.exec(path);
	if (m?.[2] === "chat" && req.method === "GET") return json(await account.projectChat(m[1]));
	if (m?.[2] === "send" && req.method === "POST") {
		// Лише application/json: такий запит чужа сторінка не надішле з cookie Access без preflight
		const body = req.headers.get("content-type")?.includes("application/json") ? await req.json<{ text?: unknown }>().catch(() => null) : null;
		const text = typeof body?.text === "string" ? body.text.trim() : "";
		if (!text) return json({ error: "text is required" }, 400);
		return json({ ok: true, result: await account.send(m[1], text) });
	}
	return null;
}

// Дані вставляються лише через textContent. Звіт не містить тексту чатів, крім відповіді на пробне повідомлення.
const PAGE = `<!doctype html><html lang="uk"><meta charset="utf-8"><meta name="viewport" content="width=device-width">
<title>Проба проєктів</title>
<body style="font-family:system-ui;max-width:42rem;margin:2rem auto;padding:0 1rem;line-height:1.5">
<h1>Проба проєктів (спайк)</h1>
<p id="state">Читаю список…</p>
<div id="projects"></div>
<h2>Пробне повідомлення</h2>
<p><label>Проєкт або id сесії координатора<br><input id="target" list="ids" style="width:100%;font:inherit;padding:.4rem"></label><datalist id="ids"></datalist></p>
<p><label>Текст<br><textarea id="text" rows="3" style="width:100%;font:inherit;padding:.4rem">Це перевірка зв'язку з диктофона. Напиши в чат проєкту одне слово: «чую». Нічого не запускай і не змінюй.</textarea></label></p>
<p><button id="read">Прочитати чат</button> <button id="send">Надіслати</button></p>
<pre id="chat" style="white-space:pre-wrap"></pre>
<h2>Звіт</h2>
<p>Скопіюй і встав у розмову з Claude. Текстів чату тут немає, крім відповіді на пробне повідомлення.</p>
<textarea id="report" readonly rows="14" style="width:100%;font:13px ui-monospace,monospace"></textarea>
<script>
const $ = (id) => document.getElementById(id);
const report = {};
const show = () => { $("report").value = JSON.stringify(report, null, 1); };
const wait = (ms) => new Promise((r) => setTimeout(r, ms));
async function call(path, init) {
	const res = await fetch("/api/cloud/projects/" + path, init);
	const body = await res.json().catch(() => ({ error: "не JSON" }));
	if (!res.ok) throw new Error(res.status + " " + (body.error || ""));
	return body;
}
const target = () => encodeURIComponent($("target").value.trim());
const lines = (chat) => chat.lines.map((l) => (l.kind === "post" ? "У чат: " : "Поза чатом: ") + l.text).join("\\n\\n");

async function list() {
	try {
		const p = await call("list");
		report.list = { total: p.total, others: p.others, orphans: p.orphans.length, fields: p.fields, projects: p.projects.map((x) => ({ id: x.id, name: x.name, status: x.status, origin: x.origin, threads: x.threads.length })) };
		$("state").textContent = "Сесій: " + p.total + ", проєктів: " + p.projects.length + ", гілок без проєкту в списку: " + p.orphans.length + ", інших сесій: " + p.others;
		for (const x of p.projects) {
			const h = document.createElement("h3");
			h.textContent = x.name + " (" + (x.status || "?") + ")";
			const ul = document.createElement("ul");
			for (const t of x.threads) { const li = document.createElement("li"); li.textContent = t.title + " (" + (t.status || "?") + ")"; ul.append(li); }
			$("projects").append(h, ul);
			const o = document.createElement("option"); o.value = x.id; o.label = x.name; $("ids").append(o);
		}
		if (p.projects[0]) $("target").value = p.projects[0].id;
	} catch (e) { report.list = { error: e.message }; $("state").textContent = "Помилка: " + e.message; }
	show();
}

$("read").onclick = async () => {
	try {
		const chat = await call(target() + "/chat");
		$("chat").textContent = lines(chat) || "Повідомлень не знайдено";
		report.read = { rev: chat.rev, posts: chat.lines.filter((l) => l.kind === "post").length, texts: chat.lines.filter((l) => l.kind === "text").length };
	} catch (e) { report.read = { error: e.message }; $("chat").textContent = "Помилка: " + e.message; }
	show();
};

$("send").onclick = async () => {
	$("send").disabled = true;
	const id = target();
	const started = Date.now();
	report.send = { ok: false };
	try {
		const before = (await call(id + "/chat")).rev;
		await call(id + "/send", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ text: $("text").value }) });
		report.send = { ok: true, replies: [] };
		$("chat").textContent = "Надіслано, чекаю на відповідь до 90 секунд…";
		while (Date.now() - started < 90000) {
			show();
			await wait(4000);
			const fresh = (await call(id + "/chat")).lines.filter((l) => l.rev > before);
			if (!fresh.length) continue;
			report.send = { ok: true, afterMs: Date.now() - started, replies: fresh };
			$("chat").textContent = lines({ lines: fresh });
			if (fresh.some((l) => l.kind === "post")) break;
		}
		if (!report.send.replies.length) $("chat").textContent = "Надіслано, але відповіді за 90 секунд немає";
	} catch (e) { report.send.error = e.message; $("chat").textContent = "Помилка: " + e.message; }
	$("send").disabled = false;
	show();
};
list();
</script></body></html>`;
