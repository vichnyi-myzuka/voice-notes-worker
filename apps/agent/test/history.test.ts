import { afterEach, describe, expect, it, vi } from "vitest";
import type { Llm } from "@voice-notes/core";
import { ClaudeAccount, type Storage } from "../src/infrastructure/cloud/account";
import { GAP_PAGES, KEPT, addOlder, addRecent, carried, chatMessages, type ChatEvent } from "../src/infrastructure/cloud/history";
import { voiceMessage } from "../src/infrastructure/cloud/projects";
import { cardMessage, threadMessage } from "../src/infrastructure/cloud/threads";
import type { Env } from "../src/env";
import { handleDevice } from "../src/interface/device";

vi.mock("../../../packages/core/src/infrastructure/security", () => ({ safeEqual: async (a: string, b: string) => a === b }));
afterEach(() => vi.unstubAllGlobals());

const T = (n: number) => new Date(1_700_000_000_000 + n * 1000).toISOString();
const at = (n: number) => 1_700_000_000 + n;
const event = (n: number, type: string, content: unknown, more = {}): ChatEvent => ({ sequence_num: String(n), created_at: T(n), payload: { type, uuid: `u${n}`, message: { content }, ...more } });
const user = (n: number, content: unknown, more = {}) => event(n, "user", content, more);
const says = (n: number, text: string) => event(n, "assistant", [{ type: "text", text }]);
const posts = (n: number, text: string) => event(n, "assistant", [{ type: "tool_use", id: `t${n}`, name: "mcp__hearthbot__post_message", input: { text } }]);
const wake = (n: number, body: string, trust = "principal", id = `cmsg_${n}`) =>
	user(n, `<wake reason="mention" current-time="${T(n)}"><project id="chan_1"><thread ts="cmsg_t"><message trigger="true" from="human" trust="${trust}" author="Я" author-id="user_1" id="${id}" sent-at="${T(n)}">${body}</message></thread></project><system-note>службове</system-note></wake>`);
const page = (events: ChatEvent[]) => ({ events, ...(events[0] && Number(events[0].sequence_num) > 1 && { older: `before=${events[0].sequence_num}` }) });
const texts = (events: ChatEvent[], project: boolean) => chatMessages(events, project).map((m) => `${m.me ? "я" : "він"}: ${m.text}`);

describe("історія: розбір подій", () => {
	it("звичайна сесія: репліки обох без службового", () => {
		const events = [
			user(1, "Привіт"),
			user(2, [{ type: "text", text: "<system-reminder>x</system-reminder>" }, { type: "text", text: "З картинкою" }, { type: "image" }]),
			says(3, "Дивлюся"),
			user(4, [{ type: "tool_result", tool_use_id: "a", content: "вивід" }]),
			user(5, "This session is being continued", { isSynthetic: true }),
			user(6, "<command-name>/compact</command-name>"),
			says(7, "підагент"),
			says(8, "Готово"),
		];
		events[6].payload!.parent_tool_use_id = "x";
		expect(texts(events, false)).toEqual(["я: Привіт", "я: З картинкою", "він: Дивлюся", "він: Готово"]);
		expect(chatMessages([events[0]], false)).toEqual([{ n: 1, at: at(1), me: true, text: "Привіт" }]);
	});

	it("проєкт: повідомлення людини з пробуджень, вибір на картці, відповідь без цитати; чужих гілок і звичайного тексту нема", () => {
		const events = [
			wake(1, "Зроби &lt;b&gt; &amp;lt; &#34;так&#34;"),
			wake(2, "В іншу гілку", "peer"),
			says(3, "думки вголос"),
			posts(4, "> Зроби\n\nРоблю"),
			event(5, "assistant", [{ type: "tool_use", id: "c", name: "mcp__hearthbot__request_decision", input: { question: "Зливати?", options: [{ label: "Так" }] } }]),
			wake(6, "Chose &#34;Так&#34; on the decision card asking &#34;Зливати?&#34;"),
			user(7, "невідомо чиє"),
			user(8, "<relay from=\"thread\"><note>чуже</note></relay>"),
		];
		expect(texts(events, true)).toEqual(['я: Зроби <b> &lt; "так"', "він: Роблю", "він: Зливати?", "я: Так"]);
	});

	it("слова з диктофона й панелі без нашої примітки; голос позначено", () => {
		const card = { id: "cmsg_c", rev: 1, question: "Зливати?", options: [{ label: "Так" }] };
		const got = chatMessages([user(1, voiceMessage("Голос")), user(2, threadMessage("Набране", true)), user(3, cardMessage(0, card))], true);
		expect(got.map((m) => [m.text, m.voice])).toEqual([["Голос", true], ["Набране", undefined], ["Так", undefined]]);
	});

	it("картинки, прикріплені до повідомлення: id з виклику й місця файлу, решта файлів не рахується", () => {
		const attached_outputs = [{ kind: "file", ref: "/mnt/project-files/план.md" }, { kind: "file", ref: "/mnt/project-files/pi/Екран 1.PNG" }, { kind: "link", ref: "https://a.dev/x.png" }];
		const post = event(4, "assistant", [{ type: "tool_use", id: "toolu_01Abcdefgh", name: "mcp__hearthbot__post_message", input: { text: "Ось", attached_outputs } }]);
		expect(chatMessages([post], true)).toEqual([{ n: 4, at: at(4), text: "Ось", pictures: [{ id: "toolu_01Abcdefgh.1", name: "Екран 1.PNG" }] }]);
		expect(chatMessages([post], false)).toEqual([]);
	});

	it("гілка починається словами власника, які передав координатор", () => {
		const start = `A message from this project’s coordinator session.\n<coordinator-relay>\n&lt;wake reason="spawn"&gt;\n<relay from="coordinator"><cited id="cmsg_a" author="user" name="Я" at="${T(1)}">\n  Додай кнопку\n</cited><cited id="cmsg_c" author="user" at="${T(1)}" where="other-thread">Про інше</cited><cited id="cmsg_b" author="coordinator" at="${T(2)}">Роблю</cited></relay></coordinator-relay>`;
		expect(chatMessages([user(5, start)], true)).toEqual([{ n: 5, at: at(1), me: true, text: "Додай кнопку", key: "cmsg_a" }]);
	});
});

describe("історія: зберігання", () => {
	it("сторінки складаються, повтор і виправлення лишаються одним повідомленням", () => {
		const first = addRecent(undefined, page([wake(1, "раз", "principal", "cmsg_x"), posts(2, "два")]), true);
		expect(first).toMatchObject({ seq: 2, messages: [{ text: "раз" }, { text: "два" }] });
		expect(first.gap).toBeUndefined();
		const next = addRecent(first, page([posts(2, "два"), wake(3, "раз!", "principal", "cmsg_x")]), true);
		expect(next.messages.map((m) => [m.n, m.text])).toEqual([[1, "раз!"], [2, "два"]]);
	});

	it("прогалина дочитується до збереженого й має межі", () => {
		const saved = addRecent(undefined, page([says(1, "а"), says(2, "б")]), false);
		const late = addRecent(saved, page([says(20, "д"), says(21, "е")]), false);
		expect(late.gap).toEqual({ before: "before=20", until: 2, pages: 0 });
		const one = addOlder(late, page([says(10, "в"), says(19, "г")]), false, Infinity);
		expect(one.history.gap).toEqual({ before: "before=10", until: 2, pages: 1 });
		const two = addOlder(one.history, page([says(2, "б"), says(9, "ґ")]), false, one.oldest);
		expect(two.history.gap).toBeUndefined();
		expect(two.history.messages.map((m) => m.text).join("")).toBe("абґвгде");
		// API віддало те саме чи нічого
		expect(addOlder(one.history, page([says(10, "в")]), false, 10).history.gap).toBeUndefined();
		expect(addOlder(one.history, page([]), false, 10).history.gap).toBeUndefined();
		expect(addOlder({ ...one.history, gap: { before: "before=10", until: 2, pages: GAP_PAGES - 1 } }, page([says(9, "ґ")]), false, 10).history.gap).toBeUndefined();
	});

	it("зберігає лише останні повідомлення, довгих менше", () => {
		const many = addRecent(undefined, page(Array.from({ length: 100 }, (_, i) => says(i + 1, `${i + 1}`))), false);
		expect([many.messages.length, many.messages.at(-1)!.text]).toEqual([KEPT, "100"]);
		const long = addRecent(undefined, page(Array.from({ length: 20 }, (_, i) => says(i + 1, "ї".repeat(9000)))), false);
		expect(long.messages).toHaveLength(7);
		expect(long.messages[0].text).toHaveLength(8001);
	});

	it("різні повідомлення власника не зливаються, а злите раніше відкидається", () => {
		const chosen = wake(3, "Chose &#34;Так&#34; on the decision card asking &#34;Робити?&#34;").payload!.message!.content as string;
		const events = [wake(1, "раз"), wake(2, "два"), user(3, chosen.replace(/ id="cmsg_3"/, "")), wake(4, "три")];
		expect(addRecent(undefined, page(events), true).messages.map((m) => [m.n, m.text])).toEqual([[1, "раз"], [2, "два"], [3, "Так"], [4, "три"]]);
		const merged = { v: 2, seq: 4, messages: [{ n: 1, at: 1, me: true as const, text: "три", key: "user_1" }] };
		expect(addRecent(merged, page(events), true).messages.map((m) => m.text)).toEqual(["раз", "два", "Так", "три"]);
	});

	it("збережене до дочитування дочитується спочатку", () => {
		const { v: _, ...old } = addRecent(undefined, page([says(20, "д"), says(21, "е")]), false);
		const now = addRecent(old, page([says(21, "е"), says(22, "є")]), false);
		expect([now.gap, now.messages.length]).toEqual([{ before: "before=21", until: 0, pages: 0 }, 3]);
		expect(addRecent(now, page([says(22, "є")]), false).gap).toEqual(now.gap);
	});

	it("нова сесія того самого чату продовжує історію", () => {
		const moved = carried(addRecent(undefined, page([posts(500, "старе")]), true));
		expect(addRecent(moved, page([posts(1, "нове")]), true).messages.map((m) => m.text)).toEqual(["старе", "нове"]);
	});
});

describe("історія: API", () => {
	const S = "session_01PlainAbcd";
	// cursors: чи дає API курсор старішої сторінки
	function setup(all: ChatEvent[], cursors: boolean) {
		const map = new Map<string, unknown>([["tokens", { access: "a", refresh: "r", expiresAt: 9e15, scope: "s", obtainedAt: 0 }]]);
		const storage: Storage = { get: async <T>(k: string) => structuredClone(map.get(k)) as T | undefined, put: async (k, v) => void map.set(k, structuredClone(v)), delete: async (k) => map.delete(k) };
		const calls: (string | null)[] = [];
		vi.stubGlobal("fetch", async (url: string) => {
			const q = new URL(url).searchParams;
			const before = q.get(cursors ? "cursor" : "before_id");
			calls.push(before);
			const end = !before ? all.length : cursors ? Number(before.slice(1)) : all.findIndex((e) => e.payload!.uuid === before);
			const start = Math.max(0, end - 100);
			return Response.json({ data: all.slice(start, end).reverse(), ...(cursors && { next_cursor: start ? `+${start}` : null }) });
		});
		return { account: new ClaudeAccount(storage, () => 1), calls };
	}

	it.each([
		[true, [null, "+150", "+50"]],
		[false, [null, "u151", "u51"]],
	])("віддає останнє одразу, а давнє дочитує у фоні один раз (курсор: %s)", async (cursors, pages) => {
		const all = Array.from({ length: 250 }, (_, i) => (i % 50 ? user(i + 1, [{ type: "tool_result", content: "x" }]) : says(i + 1, `м${i}`)));
		const { account, calls } = setup(all, cursors);
		expect((await account.chat(S))!.map((m) => m.text)).toEqual(["м150", "м200"]);
		await account.filling(S);
		expect(calls).toEqual(pages);
		expect((await account.chat(S))!.map((m) => m.text)).toEqual(["м0", "м50", "м100", "м150", "м200"]);
		expect(account.filling(S)).toBeUndefined();
		expect(calls).toHaveLength(4);
	});

	it("GET /chat: rev і повідомлення, без тіла за тим самим since, 404", async () => {
		const deviceChat = async (id: string) => (id === "01-plain-abcd" ? [{ n: 1, at: 2, me: true as const, text: "Так" }] : undefined);
		const get = (path: string) => handleDevice(new Request(`https://a.dev/device/sessions/${path}`, { headers: { "x-secret": "s" } }), { DEVICE_SECRET: "s" } as Env, { agent: { deviceChat } as never, llm: {} as Llm });
		const { rev, messages } = (await (await get("01-plain-abcd/chat")).json()) as { rev: string; messages: unknown };
		expect(messages).toEqual([{ n: 1, at: 2, me: true, text: "Так" }]);
		expect(await (await get(`01-plain-abcd/chat?since=${rev}`)).json()).toEqual({ rev });
		expect((await get("01-other-abcd/chat")).status).toBe(404);
	});
});
