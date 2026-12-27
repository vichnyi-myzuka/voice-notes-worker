// Правило повторення події (RRULE з RFC 5545) словами: «щотижня: пн, ср до 31.12.2026».
const DAYS: Record<string, string> = { MO: "пн", TU: "вт", WE: "ср", TH: "чт", FR: "пт", SA: "сб", SU: "нд" };
// раз на один і раз на кілька; друге після числа 2-4, третє після решти
const EVERY: Record<string, [string, string, string]> = {
	DAILY: ["щодня", "дні", "днів"],
	WEEKLY: ["щотижня", "тижні", "тижнів"],
	MONTHLY: ["щомісяця", "місяці", "місяців"],
	YEARLY: ["щороку", "роки", "років"],
};

export function repeatWords(recurrence: string[]): string {
	const rule = recurrence.find((r) => r.startsWith("RRULE:"));
	const parts = new Map((rule?.slice(6) ?? "").split(";").map((p) => p.split("=", 2) as [string, string]));
	const words = EVERY[parts.get("FREQ") ?? ""];
	if (!words) return "повторюється";
	const n = Number(parts.get("INTERVAL") ?? 1);
	const few = n % 10 >= 2 && n % 10 <= 4 && !(n % 100 >= 12 && n % 100 <= 14);
	const every = n > 1 ? `раз на ${n} ${few ? words[1] : words[2]}` : words[0];
	// «друга середа місяця» (2WE) словами не розписуємо
	const days = (parts.get("BYDAY") ?? "").split(",").map((d) => DAYS[d]);
	const on = parts.get("FREQ") === "WEEKLY" && days.every(Boolean) ? `: ${days.join(", ")}` : "";
	const until = parts.get("UNTIL")?.match(/^(\d{4})(\d\d)(\d\d)/);
	const count = parts.get("COUNT");
	return `${every}${on}${until ? ` до ${until[3]}.${until[2]}.${until[1]}` : count ? `, разів: ${count}` : ""}`;
}
