import type { Agent, DeployInfo, ImageRef, OAuthMcpName, PostRef, AgentStatus, SessionReport, StartInput, WatchTarget } from "../src/domain/agent";

// Агент у пам'яті: те саме, що робить Durable Object з контейнером, але без контейнера й мережі.
// Поведінка як у реальної реалізації: start ідемпотентний за id, abort повертає сесію у idle,
// followUp будить сесію (working), а для невідомої сесії будь-яка дія — помилка. Веб-інтерфейс один на всі сесії.
export type FakeSession = { reply?: { rev: number; text: string; media?: Uint8Array }; title?: string; input: StartInput; messages: string[]; images?: ImageRef[]; posted?: boolean; status: AgentStatus; outcome?: SessionReport["outcome"]; cost?: number };

const CHAT = -1001; // чат, у якому «живе» пост сесії

export function fakeAgent(origin = "https://agent.example") {
	const sessions = new Map<string, FakeSession>();
	const served: string[] = [];
	const snapshots: string[] = [];
	const resets: string[] = [];
	const watches: { id: string; target: WatchTarget }[] = [];
	const choices = new Map<string, string[]>(); // id сесії → підписи варіантів поточного питання (тест задає)
	const refs = new Map<string, PostRef>();
	const deploys: { repo?: string; folder?: string; postId?: number; deploy: DeployInfo }[] = [];
	// Коди, якими завершено вхід у сервіси (хто вже ввійшов).
	const codes: Record<OAuthMcpName, string[]> = { silpo: [], calendar: [], cloudflare: [] };
	const authorize: Record<OAuthMcpName, string> = { silpo: "https://mcp.silpo.example/authorize", calendar: "https://accounts.google.example/auth", cloudflare: "https://mcp.cloudflare.example/authorize" };
	const mcpAnswers: { id: string; name: string; allow: boolean }[] = [];
	let snapshotError = "";
	const get = (id: string) => {
		const s = sessions.get(id);
		if (!s) throw new Error(`unknown session ${id}`);
		return s;
	};
	const agent: Agent = {
		// Диктофон: rev і текст відповіді задає тест (session.reply); resume — через followUp, як у реальній реалізації.
		async deviceSessions() {
			return [...sessions].reverse().slice(0, 20).map(([id, s]) => ({ id, status: s.status, title: s.title ?? s.input.prompt }));
		},
		async deviceReply(id) {
			const s = sessions.get(id);
			return s && { rev: s.reply?.rev ?? 0, status: s.status, text: s.reply?.text ?? "", media: !!s.reply?.media };
		},
		async deviceMedia(id) {
			return sessions.get(id)?.reply?.media;
		},
		async deviceResume(id, text, basedOn) {
			const s = sessions.get(id);
			if (!s) return "unknown";
			if ((s.reply?.rev ?? 0) !== basedOn) return "stale";
			await agent.followUp(id, text);
			return "ok";
		},
		url: (id) => `${origin}/s/${id}`,
		async begin(id, input, target) {
			await agent.start(id, input);
			if (target) await agent.watch(id, target);
		},
		async answer(id, choice) {
			get(id);
			const label = typeof choice === "number" ? choices.get(id)?.[choice] : undefined;
			return label && `Відповідь: ${label}`;
		},
		async resume(id, text, target, images) {
			await agent.followUp(id, text, images);
			if (target) await agent.watch(id, target);
		},
		async start(id, input) {
			if (!sessions.has(id)) sessions.set(id, { input, messages: [input.prompt], status: "working" });
			return { id, url: `${origin}/s/${id}` };
		},
		async followUp(id, text, images) {
			const s = get(id);
			s.messages.push(text);
			if (images) (s.images ??= []).push(...images);
			s.status = "working";
			s.outcome = undefined;
		},
		async setModel(id, model) {
			const s = get(id);
			if (model === "nope") return false;
			s.input = { ...s.input, model };
			return true;
		},
		async status(id) {
			return sessions.get(id)?.status ?? "stopped";
		},
		async report(id) {
			const s = sessions.get(id);
			return s ? { status: s.status, outcome: s.outcome, cost: s.cost } : { status: "stopped" };
		},
		async watch(id, target) {
			get(id);
			watches.push({ id, target });
		},
		async abort(id) {
			const s = get(id);
			s.status = "idle";
			s.outcome = "interrupted";
		},
		async remove(id) {
			sessions.delete(id);
		},
		async removeByBranch(repo, folder) {
			for (const [id, s] of sessions) {
				if (s.input.repo === repo && `${s.input.name}-${id.split("-").at(-1)}` === folder) {
					sessions.delete(id);
					return { id, chatId: CHAT, postId: 77 };
				}
			}
			return undefined;
		},
		async findByBranch(repo, folder) {
			for (const [id, s] of sessions) {
				if (s.input.repo === repo && `${s.input.name}-${id.split("-").at(-1)}` === folder) return { id, chatId: CHAT };
			}
			return undefined;
		},
		async serve(req) {
			served.push(new URL(req.url).pathname);
			return new Response("ui");
		},
		async link(id) {
			return sessions.has(id) ? `ses_${id}` : undefined;
		},
		async answerMcp(id, name, allow) {
			const s = get(id);
			mcpAnswers.push({ id, name, allow });
			if (!allow) return "declined";
			s.input = { ...s.input, [name]: true };
			return name === "silpo" && codes.silpo.length === 0 ? "login" : "connected";
		},
		async byThread(chatId, threadId) {
			return watches.find((w) => w.target.chatId === chatId && w.target.threadId === threadId)?.id;
		},
		async setDeploy(repo, folder, deploy) {
			for (const [id, s] of sessions) {
				if (s.input.repo === repo && `${s.input.name}-${id.split("-").at(-1)}` === folder && s.posted) {
					deploys.push({ repo, folder, deploy });
					return true;
				}
			}
			return false;
		},
		async setDeployByPost(postId, deploy, _force) {
			deploys.push({ postId, deploy });
			return postId === 77;
		},
		async saveRef(key, ref) {
			refs.set(key, ref);
		},
		async takeRef(key) {
			const ref = refs.get(key);
			refs.delete(key);
			return ref;
		},
		async pullTarget(id) {
			const s = sessions.get(id);
			return s?.input.repo ? { repo: s.input.repo, branch: `agent/${s.input.name ?? id}-${id.split("-").at(-1)}` } : undefined;
		},
		async connections() {
			return { running: true, ssh: { listening: true, connections: 1 }, opencode: { listening: true, connections: 2 } };
		},
		async info() {
			return { running: true, activeAt: 1, alarmAt: null, snapshot: null, streams: [] };
		},
		async loginUrl(name, o) {
			return `${authorize[name]}?redirect_uri=${o}/${name}/callback`;
		},
		async loginCallback(name, code, state) {
			if (state !== "good") return false;
			codes[name].push(code);
			return true;
		},
		async loginConnected(name) {
			return codes[name].length > 0;
		},
		async resetComputer(unlessBusy) {
			if (unlessBusy && [...sessions.values()].some((s) => s.status === "working")) return false;
			resets.push("reset");
			return true;
		},
		async snapshot() {
			if (snapshotError) throw new Error(snapshotError);
			snapshots.push("snap");
			return { id: `snap${snapshots.length}`, bytes: 1, ms: 2 };
		},
	};
	return { agent, mcpAnswers, deploys, choices, sessions, served, snapshots, resets, watches, failSnapshot: (message: string) => void (snapshotError = message) };
}
