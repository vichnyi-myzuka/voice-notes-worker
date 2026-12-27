// Текст відповіді для голосу настінної панелі: без розмітки, адрес, таблиць і коду, лише початок (агенти починають із головного).

export const SPEECH_MAX = 300;

// Рядок закінчується крапкою, щоб голос зробив паузу там, де був кінець абзацу чи пункту
const sentence = (line: string) => (/[.!?…:;,]$/.test(line) ? line : `${line}.`);

export function speakable(markdown: string, max = SPEECH_MAX): string {
	const lines = markdown
		.replace(/\r\n?/g, "\n")
		.replace(/^ {0,3}(```|~~~)[\s\S]*?(^ {0,3}\1.*$|$(?![\s\S]))/gm, "\n")
		.replace(/<!--[\s\S]*?-->/g, "")
		.split("\n")
		// цитата — це слова самого власника; рядок таблиці чи лінія вголос нічого не кажуть
		.filter((line) => !/^\s*(>|\||[-*_=\s]{3,}$)/.test(line))
		.map((line) =>
			line
				.replace(/!\[[^\]]*\]\([^)]*\)/g, "")
				.replace(/\[([^\]]*)\]\([^)]*\)/g, "$1")
				.replace(/<?https?:\/\/[^\s>)]+>?/g, "")
				.replace(/^\s*(#{1,6}|[-*+•]|\[[ x]\])\s+/i, "")
				.replace(/\*\*|__|~~|`/g, "")
				.replace(/(^|[\s(])[*_](\S(?:.*?\S)?)[*_](?=[\s).,:;!?]|$)/g, "$1$2")
				.replace(/[\p{Extended_Pictographic}\u{1f1e6}-\u{1f1ff}\u{1f3fb}-\u{1f3ff}\ufe0f\u200d]/gu, "")
				.replace(/\s+/g, " ")
				.trim(),
		)
		.filter((line) => /[\p{L}\p{N}]/u.test(line));
	return beginning(lines.map(sentence).join(" "), max);
}

// Цілі речення, скільки влізе; задовге перше обривається на слові
function beginning(text: string, max: number): string {
	if (text.length <= max) return text;
	let out = "";
	for (const s of text.split(/(?<=[.!?…])\s+/)) {
		if (out.length + s.length + 1 > max) break;
		out += (out && " ") + s;
	}
	return out || `${text.slice(0, max - 1).replace(/\s+\S*$/, "")}…`;
}
