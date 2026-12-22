import { describe, expect, it } from "vitest";
import { SessionStore } from "../src/infrastructure/container/state/store";

// Мінімальне сховище Durable Object в пам'яті: лише те, що використовує SessionStore.
function memory(entries: Record<string, unknown>) {
	const map = new Map(Object.entries(entries));
	const storage = {
		list: async ({ prefix }: { prefix: string }) => new Map([...map].filter(([k]) => k.startsWith(prefix))),
		delete: async (key: string) => void map.delete(key),
		get: async (k: string) => map.get(k),
	};
	return { map, store: new SessionStore(storage as never) };
}

describe("скидання диска: записи сесій", () => {
	it("dropAll видаляє сесії, спостереження, завдання, питання, ліміти й відповіді, але не пости й стан контейнера", async () => {
		const { map, store } = memory({
			"session:a": { ocId: "x" },
			"watch:a": {},
			"job:a": {},
			"form:a": {},
			"limit:a": {},
			"reply:a": {},
			"deploy:5": {},
			"snapshot": {},
		});
		await store.dropAll();
		expect([...map.keys()].sort()).toEqual(["deploy:5", "snapshot"]);
		expect(await store.sessions()).toEqual([]);
	});

	it("видаляє багато записів", async () => {
		const { map, store } = memory(Object.fromEntries(Array.from({ length: 300 }, (_, i) => [`session:${i}`, { ocId: String(i) }])));
		await store.dropAll();
		expect(map.size).toBe(0);
	});
});
