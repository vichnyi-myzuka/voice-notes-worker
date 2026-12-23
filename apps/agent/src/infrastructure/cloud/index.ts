import { DurableObject } from "cloudflare:workers";

// СПАЙК (docs/cloud-sessions.md): журнал подій хмарних сесій Claude. Один екземпляр (`cloud`) на воркер, бо запит `fire` і хук
// `Stop` приходять у різні ізоляти; пам'ять ізолята їх не зводить. Зберігається лише хвіст із MAX_EVENTS подій.
export type CloudEvent = {
	type: "fire" | "hook";
	at: number;
	ref?: string; // кореляційний id: воркер дописує `cloud-ref:<ref>` у текст запуску, хук дістає його з транскрипту
	sinceFireMs?: number;
	data: unknown;
};

export interface CloudLogStore {
	add(event: CloudEvent): Promise<void>;
	list(): Promise<CloudEvent[]>;
}

const MAX_EVENTS = 50;
const KEY = "events";

export class CloudLog extends DurableObject implements CloudLogStore {
	async add(event: CloudEvent): Promise<void> {
		const events = (await this.ctx.storage.get<CloudEvent[]>(KEY)) ?? [];
		events.push(event);
		await this.ctx.storage.put(KEY, events.slice(-MAX_EVENTS));
	}

	async list(): Promise<CloudEvent[]> {
		return (await this.ctx.storage.get<CloudEvent[]>(KEY)) ?? [];
	}
}

export function cloudLog(ns: DurableObjectNamespace<CloudLog>): CloudLogStore {
	const stub = ns.get(ns.idFromName("cloud"));
	return { add: (e) => stub.add(e), list: () => stub.list() };
}
