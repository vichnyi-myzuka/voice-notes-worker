// Кольори подій такими, як їх малює Google Calendar: API віддає старі («класичні») відтінки й номери, а застосунок показує сучасні.

// colorId події → колір
const EVENT: Record<string, string> = {
	1: "#7986cb",
	2: "#33b679",
	3: "#8e24aa",
	4: "#e67c73",
	5: "#f6bf26",
	6: "#f4511e",
	7: "#039be5",
	8: "#616161",
	9: "#3f51b5",
	10: "#0b8043",
	11: "#d50000",
};

// Класичний колір календаря → сучасний; власні кольори власника тут не значаться й лишаються як є
const CALENDAR: Record<string, string> = {
	"#ac725e": "#795548",
	"#d06b64": "#e67c73",
	"#f83a22": "#d50000",
	"#fa573c": "#f4511e",
	"#ff7537": "#ef6c00",
	"#ffad46": "#f09300",
	"#42d692": "#009688",
	"#16a765": "#0b8043",
	"#7bd148": "#7cb342",
	"#b3dc6c": "#c0ca33",
	"#fbe983": "#e4c441",
	"#fad165": "#f6bf26",
	"#92e1c0": "#33b679",
	"#9fe1e7": "#039be5",
	"#9fc6e7": "#4285f4",
	"#4986e7": "#3f51b5",
	"#9a9cff": "#7986cb",
	"#b99aff": "#b39ddb",
	"#c2c2c2": "#616161",
	"#cabdbf": "#a79b8e",
	"#cca6ac": "#ad1457",
	"#f691b2": "#d81b60",
	"#cd74e6": "#8e24aa",
	"#a47ae2": "#9e69af",
};

export type Colored = { colorId?: string; eventLabelId?: string };

// Власна мітка події, далі її колір, а без них колір календаря.
export function eventColor(event: Colored, calendar: string | undefined, labels: ReadonlyMap<string, string>): string | undefined {
	return labels.get(event.eventLabelId ?? "") ?? EVENT[event.colorId ?? ""] ?? (calendar && (CALENDAR[calendar.toLowerCase()] ?? calendar));
}
