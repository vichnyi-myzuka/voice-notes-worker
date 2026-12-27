// Текст для OLED диктофона: лише те, що є в шрифті (ISO 8859-5: ASCII і кирилиця). Той самий розрахунок, що в recorder/tasks-worker/src/text.ts.

// Markdown як прості слова: `[текст](посилання)` → `текст`, `**x**`, `` `x` ``, `# заголовок` → без розмітки.
export function plain(text: string): string {
	return text
		.replace(/!\[([^\]]*)\]\([^)]*\)/g, "$1")
		.replace(/\[([^\]]*)\]\([^)]*\)/g, "$1")
		.replace(/\*\*|__|`/g, "")
		.replace(/^\s{0,3}#{1,6}\s+/gm, "");
}

const REPLACE: Record<string, string> = {
	"ґ": "г",
	"Ґ": "Г",
	"‘": "'",
	"’": "'",
	"ʼ": "'",
	"“": '"',
	"”": '"',
	"„": '"',
	"«": '"',
	"»": '"',
	"–": "-",
	"—": "-",
	"−": "-",
	"…": "...",
	"•": "-",
	"×": "x",
};

// Лише символи зі шрифту: решту замінює схожим чи прибирає; пропуски, табуляції й переноси стискає до одного пробілу;
// довжину обрізає до max знаків з «...» наприкінці.
export function display(text: string, max: number): string {
	let out = "";
	for (const ch of plain(text).normalize("NFC")) {
		const code = ch.codePointAt(0)!;
		if (REPLACE[ch] !== undefined) out += REPLACE[ch];
		else if (code >= 0x20 && code <= 0x7e) out += ch;
		else if ((code >= 0x401 && code <= 0x45f && code !== 0x40d && code !== 0x45d) || ch === "№" || ch === "§") out += ch;
		else if (/\s/.test(ch)) out += " ";
	}
	out = out.replace(/ +/g, " ").trim();
	const chars = Array.from(out);
	if (chars.length <= max) return out;
	return chars.slice(0, max - 3).join("").trimEnd() + "...";
}

export const TITLE_MAX = 100;
export const REPLY_MAX = 1500;

// Для настінної панелі: розмітка, рядки й усі символи лишаються, зникають лише керівні.
export const FULL_MAX = 8000;
export function full(text: string, max: number): string {
	// eslint-disable-next-line no-control-regex
	const chars = Array.from(text.replace(/\r\n?/g, "\n").replace(/[\u0000-\u0008\u000b-\u001f\u007f]/g, "").trim());
	return chars.length <= max ? chars.join("") : chars.slice(0, max - 1).join("").trimEnd() + "…";
}
