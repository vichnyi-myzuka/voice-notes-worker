// Картинки, які сесії надіслали для диктофона: остання на сесію, вже у форматі екрана (PBM), не довше доби.
export type ImageStorage = {
	get<T>(key: string): Promise<T | undefined>;
	put(key: string, value: unknown): Promise<unknown>;
	delete(key: string): Promise<unknown>;
	list<T>(options: { prefix: string }): Promise<Map<string, T>>;
};
type Saved = { media: Uint8Array; at: number };

export const IMAGE_TTL_MS = 24 * 3600_000;
const PREFIX = "image:";

export class SessionImages {
	constructor(
		private readonly storage: ImageStorage,
		private readonly now: () => number = Date.now,
	) {}

	// Заодно прибирає застарілі картинки інших сесій
	async save(sessionId: string, media: Uint8Array): Promise<void> {
		for (const [key, saved] of await this.storage.list<Saved>({ prefix: PREFIX })) if (this.#expired(saved)) await this.storage.delete(key);
		await this.storage.put(PREFIX + sessionId, { media, at: this.now() } satisfies Saved);
	}

	async get(sessionId: string): Promise<Uint8Array | undefined> {
		const saved = await this.storage.get<Saved>(PREFIX + sessionId);
		if (saved && this.#expired(saved)) return void (await this.drop(sessionId));
		return saved?.media;
	}

	async drop(sessionId: string): Promise<void> {
		await this.storage.delete(PREFIX + sessionId);
	}

	#expired(saved: Saved): boolean {
		return this.now() - saved.at > IMAGE_TTL_MS;
	}
}
