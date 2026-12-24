// Збирач прошивки диктофона (vichnyi-myzuka/recorder): окремий контейнер з тулчейном ESP, яким володіє Durable Object FirmwareBuilder.
// Сесії агента живуть у звичайному контейнері (там тулчейну нема) і звертаються сюди командою `recorder-build` (payload/recorder-build.sh):
// вона шле HTTP на вигадану адресу http://firmware.build, а Computer перехоплює її (interceptOutboundHttp) у FirmwareBuild.
// Секрети прошивки (endpoints.toml і ключ підпису) лежать у воркері й потрапляють лише в контейнер збирача, не в контейнер сесій.

import { DurableObject, WorkerEntrypoint } from "cloudflare:workers";
import type { FirmwareEnv, GithubEnv } from "../../env";
import { FIRMWARE_HOST } from "./host";

export { FIRMWARE_HOST };

// Єдиний збирач: одна збірка за раз, спільний target/ (тепла інкрементальна збірка).
const BUILDER = "recorder";
// 2 vCPU, 8 ГіБ, 16 ГБ: fat LTO на ½ vCPU standard-1 ішла б десятки хвилин, а тулчейн і target/ не влізли б у 8 ГБ.
const INSTANCE = { vcpu: 2, memoryMib: 8192, diskMb: 16_000 };
// Контейнер зупиняється, коли його ніхто не питає стільки часу (диск із теплим target/ тоді зникає).
const IDLE_MS = 45 * 60_000;
// Тіло завдання: bundle з комітами, яких нема на GitHub, і патч незакоміченого.
export const JOB_MAX_BYTES = 16 * 1024 * 1024;
const BUSY_EXIT = 75;
const READY_ATTEMPTS = 60;

export const MODES = ["build", "publish", "publish-dirty"] as const;
export type Mode = (typeof MODES)[number];
const isMode = (mode: string | null): mode is Mode => (MODES as readonly string[]).includes(mode ?? "");
const JOB = /^\/jobs\/([a-z0-9-]{4,40})$/;

export type Reply = { status: number; text: string };

// Що FirmwareBuild бере від збирача (Durable Object); виділено для тестів.
export type Builder = {
	start(mode: Mode, job: ArrayBuffer): Promise<Reply>;
	status(id: string, from: number): Promise<Reply>;
};

// Маршрути http://firmware.build:
//   POST /jobs?mode=build|publish|publish-dirty  тіло: tar завдання → id завдання
//   GET  /jobs/<id>?from=<байт>                  стан і журнал з байта from (див. firmware-build status)
export async function route(req: Request, builder: () => Builder): Promise<Response> {
	const url = new URL(req.url);
	if (url.hostname !== FIRMWARE_HOST || url.protocol !== "http:") return text({ status: 403, text: "forbidden\n" });
	if (req.method === "POST" && url.pathname === "/jobs") {
		const mode = url.searchParams.get("mode");
		if (!isMode(mode)) return text({ status: 400, text: `mode must be one of: ${MODES.join(", ")}\n` });
		const length = Number(req.headers.get("content-length") ?? "0");
		if (length > JOB_MAX_BYTES) return text({ status: 413, text: "job is too large\n" });
		const body = await req.arrayBuffer();
		if (body.byteLength === 0 || body.byteLength > JOB_MAX_BYTES) return text({ status: body.byteLength ? 413 : 400, text: "job body (tar) is missing or too large\n" });
		return text(await builder().start(mode, body));
	}
	const job = JOB.exec(url.pathname);
	if (req.method === "GET" && job) {
		const from = Number(url.searchParams.get("from") ?? "0");
		if (!Number.isSafeInteger(from) || from < 0) return text({ status: 400, text: "bad from\n" });
		return text(await builder().status(job[1], from));
	}
	return text({ status: 404, text: "not found\n" });
}

const text = (r: Reply) => new Response(r.text, { status: r.status, headers: { "content-type": "text/plain; charset=utf-8" } });

// Збирач за прив'язкою воркера: для хмарних сесій (interface/cloud/firmware.ts) і для перехоплених запитів контейнера.
export const firmware = (env: Pick<FirmwareEnv, "FIRMWARE_BUILDER">) => (req: Request) => route(req, () => env.FIRMWARE_BUILDER.getByName(BUILDER));

// Обробник перехоплених запитів контейнера сесій до http://firmware.build.
export class FirmwareBuild extends WorkerEntrypoint<FirmwareEnv & GithubEnv> {
	fetch(req: Request): Promise<Response> {
		return firmware(this.env)(req);
	}
}

// Власник контейнера-збирача: запускає його, кладе секрети й викликає `firmware-build` (образ container/firmware).
export class FirmwareBuilder extends DurableObject<FirmwareEnv & GithubEnv> {
	async start(mode: Mode, job: ArrayBuffer): Promise<Reply> {
		if (!this.env.RECORDER_ENDPOINTS) return { status: 503, text: "firmware builds are not configured: RECORDER_ENDPOINTS is not set in the agent worker\n" };
		if (mode !== "build" && !this.env.RECORDER_FIRMWARE_KEY) return { status: 503, text: "publishing is not configured: RECORDER_FIRMWARE_KEY is not set in the agent worker\n" };
		await this.ensure();
		const id = crypto.randomUUID().slice(0, 8);
		const out = await this.run(["firmware-build", "start", id, mode], job);
		if (out.exitCode === BUSY_EXIT) return { status: 409, text: "busy: another firmware build is running, try again later\n" };
		if (out.exitCode !== 0) return { status: 500, text: `firmware-build start failed (${out.exitCode}): ${out.stderr}\n` };
		return { status: 200, text: `${id}\n` };
	}

	async status(id: string, from: number): Promise<Reply> {
		const container = this.ctx.container!;
		if (!container.running) return { status: 410, text: "the builder container has stopped (job lost); start the build again\n" };
		await container.setInactivityTimeout(IDLE_MS); // поки агент питає про збірку, контейнер не засинає
		const out = await this.run(["firmware-build", "status", id, String(from)]);
		if (out.exitCode === 3) return { status: 404, text: "no such job\n" };
		if (out.exitCode !== 0) return { status: 500, text: `firmware-build status failed (${out.exitCode}): ${out.stderr}\n` };
		return { status: 200, text: out.stdout };
	}

	// Запускає контейнер, якщо треба, чекає, поки exec запрацює, і (щоразу: так підхоплюється й новий секрет) кладе секрети.
	private async ensure(): Promise<void> {
		const container = this.ctx.container!;
		if (!container.running) {
			container.start({ image: container.images.firmware, instance: INSTANCE, enableInternet: true });
			await this.waitReady();
		}
		await container.setInactivityTimeout(IDLE_MS);
		await this.writeSecret("endpoints.toml", this.env.RECORDER_ENDPOINTS!);
		if (this.env.RECORDER_FIRMWARE_KEY) await this.writeSecret("firmware.key", `${this.env.RECORDER_FIRMWARE_KEY.trim()}\n`);
	}

	private async waitReady(): Promise<void> {
		for (let attempt = 0; attempt < READY_ATTEMPTS; attempt++) {
			try {
				if ((await this.run(["true"])).exitCode === 0) return;
			} catch {
				// контейнер ще стартує
			}
			await scheduler.wait(1000);
		}
		throw new Error("firmware builder did not start");
	}

	// Секрет іде через stdin у файл з правами 600: не в env (його бачив би кожен процес) і не в аргументи.
	private async writeSecret(name: string, value: string): Promise<void> {
		const out = await this.run(["sh", "-c", 'umask 077 && mkdir -p /root/.config/recorder && cat > "/root/.config/recorder/$1"', "sh", name], new TextEncoder().encode(value));
		if (out.exitCode !== 0) throw new Error(`cannot write ${name} (${out.exitCode}): ${out.stderr}`);
	}

	// exec не успадковує env контейнера: HOME і токен GitHub (для клону приватного репозиторію) передаються явно.
	private async run(cmd: string[], stdin?: ArrayBuffer | Uint8Array): Promise<{ exitCode: number; stdout: string; stderr: string }> {
		const env: Record<string, string> = { HOME: "/root" };
		if (this.env.GITHUB_TOKEN) env.GITHUB_TOKEN = this.env.GITHUB_TOKEN;
		const proc = await this.ctx.container!.exec(cmd, { cwd: "/work", env, ...(stdin ? { stdin: new Blob([stdin]).stream() } : {}) });
		const out = await proc.output();
		const decode = (b: ArrayBuffer) => new TextDecoder().decode(b);
		return { exitCode: out.exitCode, stdout: decode(out.stdout), stderr: decode(out.stderr).trim() };
	}
}
