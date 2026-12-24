import { describe, expect, it, vi } from "vitest";
import { handleCloudFirmware } from "../src/interface/cloud";
import { type Builder, route } from "../src/infrastructure/firmware";

vi.mock("cloudflare:workers", () => ({ DurableObject: class {}, WorkerEntrypoint: class {} }));
// timingSafeEqual є лише в workerd: у Node мокаємо порівняння (мок за шляхом файлу в core).
vi.mock("../../../packages/core/src/infrastructure/security", () => ({ safeEqual: async (a: string, b: string) => a === b }));

const env = { CLOUD_HOOK_SECRET: "hook" };
const url = (path: string) => `https://agent.example/device/cloud/firmware/${path}`;
const builder = () => ({ start: vi.fn<Builder["start"]>(async () => ({ status: 200, text: "ab12cd34\n" })), status: vi.fn<Builder["status"]>(async () => ({ status: 200, text: "running 3\nlog" })) });

describe("збирач прошивки для хмарних сесій", () => {
	it("без x-secret — 403, збирач не викликається", async () => {
		const b = builder();
		expect((await handleCloudFirmware(new Request(url("jobs?mode=publish"), { method: "POST", body: "tar" }), env, (r) => route(r, () => b))).status).toBe(403);
		expect((await handleCloudFirmware(new Request(url("jobs/ab12cd34")), {}, (r) => route(r, () => b))).status).toBe(503);
		expect(b.start).not.toHaveBeenCalled();
	});

	it("передає режим, тіло й зсув журналу у збирач", async () => {
		const b = builder();
		const call = (path: string, init: RequestInit = {}) => handleCloudFirmware(new Request(url(path), { ...init, headers: { "x-secret": "hook" } }), env, (r) => route(r, () => b));
		expect(await (await call("jobs?mode=build", { method: "POST", body: "tar" })).text()).toBe("ab12cd34\n");
		expect(b.start.mock.calls[0][0]).toBe("build");
		expect(new TextDecoder().decode(b.start.mock.calls[0][1])).toBe("tar");
		await call("jobs/ab12cd34?from=5");
		expect(b.status).toHaveBeenCalledWith("ab12cd34", 5);
		expect((await call("other")).status).toBe(404);
	});
});
