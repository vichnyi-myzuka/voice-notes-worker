import type { CloudAccountApi } from "../../infrastructure/cloud";

// Проєкти claude.ai, які видно на диктофоні (docs/cloud-sessions.md, «Проєкти»). Усе за Access (перевіряє handleCloud).
//   GET    /api/cloud/projects             → сторінка: список, додати, прибрати
//   GET    /api/cloud/projects/list        → {projects: [{id, name}]}
//   POST   /api/cloud/projects  JSON {id}  → додати за id сесії координатора; 400, якщо це не чат проєкту
//   DELETE /api/cloud/projects/<id>        → прибрати з диктофона (сам проєкт лишається)
const headers = { "cache-control": "no-store" };
const json = (body: unknown, status = 200) => Response.json(body, { status, headers });

export async function handleProjects(req: Request, path: string, account: CloudAccountApi): Promise<Response | null> {
	if (path === "projects" && req.method === "GET") return new Response(PAGE, { headers: { ...headers, "content-type": "text/html; charset=utf-8" } });
	if (path === "projects/list" && req.method === "GET") return json({ projects: await account.savedProjects() });
	if (path === "projects" && req.method === "POST") {
		// Лише application/json: такий запит чужа сторінка не надішле з cookie Access без preflight
		const body = req.headers.get("content-type")?.includes("application/json") ? await req.json<{ id?: unknown }>().catch(() => null) : null;
		if (typeof body?.id !== "string" || !body.id.trim()) return json({ error: "id is required" }, 400);
		const added = await account.addProject(body.id);
		return added ? json({ project: added }) : json({ error: "це не id чату проєкту" }, 400);
	}
	const id = /^projects\/(session_\w+)$/.exec(path)?.[1];
	if (id && req.method === "DELETE") return json((await account.removeProject(id), { ok: true }));
	return null;
}

// Дані вставляються лише через textContent
const PAGE = `<!doctype html><html lang="uk"><meta charset="utf-8"><meta name="viewport" content="width=device-width">
<title>Проєкти на диктофоні</title>
<body style="font-family:system-ui;max-width:40rem;margin:2rem auto;padding:0 1rem;line-height:1.5">
<h1>Проєкти на диктофоні</h1>
<ul id="projects"></ul>
<h2>Додати проєкт</h2>
<ol><li>Напиши в чаті проєкту: <b>«Дай id своєї сесії звичайним текстом, лише частину після session_»</b>.</li>
<li>Встав відповідь сюди (вона починається з 01).</li></ol>
<form id="add"><input id="id" required autocomplete="off" aria-label="id сесії" style="width:100%;box-sizing:border-box;font:inherit;padding:.4rem"><p><button>Додати</button></p></form>
<p id="state" role="status"></p>
<script>
const $ = (id) => document.getElementById(id);
async function call(path, init) {
	const res = await fetch("/api/cloud/projects" + path, init);
	const body = await res.json().catch(() => ({}));
	if (!res.ok) throw new Error(body.error || res.status);
	return body;
}
const say = (text) => { $("state").textContent = text; };
async function show() {
	const { projects } = await call("/list");
	$("projects").replaceChildren(...projects.map((p) => {
		const li = document.createElement("li");
		const remove = document.createElement("button");
		remove.textContent = "Прибрати";
		remove.onclick = () => call("/" + p.id, { method: "DELETE" }).then(show).catch((e) => say("Помилка: " + e.message));
		li.append(p.name + " ", remove);
		return li;
	}));
	if (!projects.length) $("projects").textContent = "Поки жодного";
}
$("add").onsubmit = async (e) => {
	e.preventDefault();
	say("Перевіряю…");
	try {
		const { project } = await call("", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ id: $("id").value }) });
		$("id").value = "";
		say("Додано: " + project.name);
		await show();
	} catch (err) { say("Помилка: " + err.message); }
};
show().catch((e) => say("Помилка: " + e.message));
</script></body></html>`;
