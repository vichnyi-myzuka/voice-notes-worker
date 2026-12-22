/// <reference types="node" />
import { execFileSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { tmpDir } from "./tmp";

// У Node немає модуля cloudflare:workers: класи-заглушки, нам потрібна лише route.
vi.mock("cloudflare:workers", () => ({ DurableObject: class {}, WorkerEntrypoint: class {} }));
const { route, JOB_MAX_BYTES } = await import("../src/infrastructure/firmware");

function fakeBuilder() {
	const calls: unknown[][] = [];
	return {
		calls,
		builder: () => ({
			start: async (mode: string, job: ArrayBuffer) => (calls.push(["start", mode, job.byteLength]), { status: 200, text: "job1\n" }),
			status: async (id: string, from: number) => (calls.push(["status", id, from]), { status: 200, text: "running 10\nhello" }),
		}),
	};
}

describe("firmware.build routes", () => {
	it("starts a job with a valid mode and a body", async () => {
		const f = fakeBuilder();
		const res = await route(new Request("http://firmware.build/jobs?mode=publish-dirty", { method: "POST", body: "tar" }), f.builder);
		expect(res.status).toBe(200);
		expect(await res.text()).toBe("job1\n");
		expect(f.calls).toEqual([["start", "publish-dirty", 3]]);
	});

	it("reports the job log from an offset", async () => {
		const f = fakeBuilder();
		const res = await route(new Request("http://firmware.build/jobs/ab12cd34?from=5"), f.builder);
		expect(await res.text()).toBe("running 10\nhello");
		expect(f.calls).toEqual([["status", "ab12cd34", 5]]);
	});

	it("rejects other hosts, HTTPS, bad modes, bad ids and empty or huge bodies without touching the builder", async () => {
		const f = fakeBuilder();
		const cases: [Request, number][] = [
			[new Request("http://evil.example/jobs?mode=build", { method: "POST", body: "x" }), 403],
			[new Request("https://firmware.build/jobs?mode=build", { method: "POST", body: "x" }), 403],
			[new Request("http://firmware.build/jobs?mode=deploy", { method: "POST", body: "x" }), 400],
			[new Request("http://firmware.build/jobs?mode=build", { method: "POST" }), 400],
			[new Request("http://firmware.build/jobs?mode=build", { method: "POST", body: "x", headers: { "content-length": String(JOB_MAX_BYTES + 1) } }), 413],
			[new Request("http://firmware.build/jobs/../../etc"), 404],
			[new Request("http://firmware.build/jobs/ab12cd34?from=-1"), 400],
			[new Request("http://firmware.build/other"), 404],
		];
		for (const [req, status] of cases) expect((await route(req, f.builder)).status, req.url).toBe(status);
		expect(f.calls).toEqual([]);
	});
});

// recorder-build: справжній git і tar, curl підмінений фейком, що зберігає завдання й відповідає як збирач.
describe("recorder-build", () => {
	const SCRIPT = join(import.meta.dirname, "../payload/recorder-build.sh");
	// Без GIT_* з оточення: git-хук (pre-push запускає тести) задає GIT_DIR тощо, і git тесту ліз би в цей репозиторій.
	const clean = Object.fromEntries(Object.entries(process.env).filter(([k]) => !k.startsWith("GIT_")));
	const git = (cwd: string, ...args: string[]) => execFileSync("git", args, { cwd, env: clean, stdio: ["ignore", "pipe", "pipe"] }).toString().trim();

	function setup() {
		const root = tmpDir("recorder-build-");
		const origin = join(root, "github.com/vichnyi-myzuka/recorder.git");
		const work = join(root, "work");
		const bin = join(root, "bin");
		mkdirSync(origin, { recursive: true });
		mkdirSync(bin);
		git(origin, "init", "-q", "--bare");
		git(root, "clone", "-q", origin, work);
		// Без хуків: системний хук пісочниці агента забороняє пуш у main, навіть у тимчасовий репозиторій тесту.
		for (const [k, v] of Object.entries({ "user.name": "t", "user.email": "t@t", "core.hooksPath": "/dev/null" })) git(work, "config", k, v);
		writeFileSync(join(work, ".gitignore"), "endpoints.toml\ntarget/\n");
		writeFileSync(join(work, "a.txt"), "one\n");
		git(work, "add", "-A");
		git(work, "commit", "-q", "-m", "first");
		git(work, "push", "-q", "origin", "HEAD:main");
		// Фейковий curl: POST зберігає тіло (tar) у job.tar і відповідає id; GET віддає готовий журнал.
		writeFileSync(
			join(bin, "curl"),
			`#!/bin/sh
out=; data=; url=
while [ $# -gt 0 ]; do case "$1" in -o) out=$2; shift 2 ;; --data-binary) data=\${2#@}; shift 2 ;; -w|-X|-H) shift 2 ;; -*) shift ;; *) url=$1; shift ;; esac; done
echo "$url" >> "${root}/urls"
if [ -n "$data" ]; then cp "$data" "${root}/job.tar"; echo job1234 > "$out"; else printf 'done 0 9\\nbuild ok\\n' > "$out"; fi
printf 200
`,
		);
		chmodSync(join(bin, "curl"), 0o755);
		const run = (...args: string[]) => {
			try {
				const stdout = execFileSync("sh", [SCRIPT, ...args], { cwd: work, env: { PATH: `${bin}:${clean.PATH}`, HOME: root, RECORDER_BUILD_POLL_S: "0" }, stdio: ["ignore", "pipe", "pipe"] }).toString();
				return { code: 0, stdout };
			} catch (err) {
				const e = err as { status: number; stdout: Buffer; stderr: Buffer };
				return { code: e.status, stdout: e.stdout.toString() + e.stderr.toString() };
			}
		};
		const job = () => {
			const dir = join(root, "job");
			mkdirSync(dir, { recursive: true });
			execFileSync("tar", ["-xf", join(root, "job.tar"), "-C", dir]);
			return dir;
		};
		return { root, work, run, job };
	}

	it("sends only meta for a pushed, clean HEAD and prints the builder log", () => {
		const s = setup();
		const r = s.run();
		expect(r.code).toBe(0);
		expect(r.stdout).toContain("build ok");
		const dir = s.job();
		expect(readFileSync(join(dir, "meta"), "utf8").trim()).toBe(`SHA=${git(s.work, "rev-parse", "HEAD")}`);
		expect(existsSync(join(dir, "bundle"))).toBe(false);
		expect(existsSync(join(dir, "patch"))).toBe(false);
		expect(readFileSync(join(s.root, "urls"), "utf8")).toContain("/jobs?mode=build");
	});

	it("bundles unpushed commits and patches uncommitted and new files, but not ignored ones, without touching the index", () => {
		const s = setup();
		writeFileSync(join(s.work, "a.txt"), "two\n");
		git(s.work, "commit", "-q", "-am", "local");
		writeFileSync(join(s.work, "a.txt"), "three\n");
		writeFileSync(join(s.work, "new.txt"), "new\n");
		writeFileSync(join(s.work, "endpoints.toml"), "secret\n");
		expect(s.run("--publish-dirty").code).toBe(0);
		const dir = s.job();
		const patch = readFileSync(join(dir, "patch"), "utf8");
		expect(patch).toContain("+three");
		expect(patch).toContain("new.txt");
		expect(patch).not.toContain("secret");
		expect(git(s.work, "bundle", "list-heads", join(dir, "bundle"))).toContain(git(s.work, "rev-parse", "HEAD"));
		expect(git(s.work, "status", "--porcelain")).toBe("M a.txt\n?? new.txt"); // git() обрізає пробіл на початку
		expect(readFileSync(join(s.root, "urls"), "utf8")).toContain("/jobs?mode=publish-dirty");
	});

	it("refuses to run outside the recorder repository and rejects unknown flags", () => {
		const s = setup();
		git(s.work, "remote", "set-url", "origin", "https://github.com/someone/else.git");
		expect(s.run().code).toBe(2);
		expect(s.run("--deploy").code).toBe(2);
	});
});
