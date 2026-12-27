import { afterEach, describe, expect, it, vi } from "vitest";
import type { Calendar } from "../src/domain/agent";
import type { Env } from "../src/env";
import { watchCalendars, watchDue } from "../src/infrastructure/calendar";
import { handleDevice } from "../src/interface/device";

vi.mock("../../../packages/core/src/infrastructure/security", () => ({ safeEqual: async (a: string, b: string) => a === b }));
afterEach(() => vi.unstubAllGlobals());

const DAY = 86_400_000;
const NOW = 1_000 * DAY;

function fakeGoogle(watch: Record<string, () => Response>) {
	const opened: { calendar: string; body: Record<string, string> }[] = [];
	vi.stubGlobal("fetch", async (input: string, init: RequestInit) => {
		const path = decodeURIComponent(new URL(input).pathname.replace("/calendar/v3", ""));
		if (path === "/users/me/calendarList") return Response.json({ items: [...Object.keys(watch).map((id) => ({ id, selected: true })), { id: "hidden", selected: true, hidden: true }, { id: "off" }] });
		const calendar = path.split("/")[2];
		expect([path, init.method]).toEqual([`/calendars/${calendar}/events/watch`, "POST"]);
		opened.push({ calendar, body: JSON.parse(init.body as string) as Record<string, string> });
		return watch[calendar]();
	});
	return opened;
}

describe("канали сповіщень Google Calendar", () => {
	it("відкриває відсутні й ті, що скоро спливуть; строк бере з відповіді Google", async () => {
		const ok = () => Response.json({ expiration: String(NOW + 5 * DAY) });
		const opened = fakeGoogle({ new: ok, soon: ok, fresh: ok });
		const watch = await watchCalendars("tok", "https://a.b/device/calendar/changed", { token: "t", channels: { soon: NOW + DAY / 2, fresh: NOW + 3 * DAY, gone: NOW + 3 * DAY } }, NOW);
		expect(opened.map((o) => o.calendar).sort()).toEqual(["new", "soon"]);
		expect(opened[0].body).toMatchObject({ type: "web_hook", address: "https://a.b/device/calendar/changed", token: "t", expiration: String(NOW + 7 * DAY) });
		expect(opened[0].body.id).not.toBe(opened[1].body.id);
		expect(watch).toEqual({ token: "t", checked: NOW, channels: { new: NOW + 5 * DAY, soon: NOW + 5 * DAY, fresh: NOW + 3 * DAY } });
	});

	it("календар без сповіщень не питає щогодини, а після збою пробує знову", async () => {
		vi.spyOn(console, "error").mockImplementationOnce(() => {});
		fakeGoogle({
			holidays: () => Response.json({ error: { errors: [{ reason: "pushNotSupportedForRequestedResource" }] } }, { status: 400 }),
			broken: () => new Response("no", { status: 500 }),
		});
		expect((await watchCalendars("tok", "https://a.b/c", { token: "t", channels: {} }, NOW)).channels).toEqual({ holidays: NOW + 7 * DAY });
	});

	it("перевіряє раз на годину", () => {
		expect(watchDue(undefined, NOW)).toBe(true);
		expect(watchDue({ token: "t", checked: NOW, channels: {} }, NOW + 60_000)).toBe(false);
		expect(watchDue({ token: "t", checked: NOW, channels: {} }, NOW + 3_600_000)).toBe(true);
	});

	it("сповіщення: без x-secret, але зі своїм токеном; sync нічого не робить", async () => {
		const notified = vi.fn(async (token: string) => token === "right-token-0000000");
		const send = (headers: Record<string, string>, method = "POST") =>
			handleDevice(new Request("https://a.b/device/calendar/changed", { method, headers }), { DEVICE_SECRET: "s" } as Env, { calendar: { notified } as unknown as Calendar } as Parameters<typeof handleDevice>[2]).then((r) => r.status);
		expect(await send({})).toBe(403);
		expect(await send({ "x-goog-channel-token": "right-token-0000000" }, "GET")).toBe(403);
		expect(await send({ "x-goog-channel-token": "right-token-0000000", "x-goog-resource-state": "sync" })).toBe(200);
		expect(notified).not.toHaveBeenCalled();
		expect(await send({ "x-goog-channel-token": "wrong-token-0000000", "x-goog-resource-state": "exists" })).toBe(403);
		expect(await send({ "x-goog-channel-token": "right-token-0000000", "x-goog-resource-state": "exists" })).toBe(200);
	});
});
