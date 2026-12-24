import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

// Автодозволи плагінів: справжні hooks.json і команди, matcher перевіряється так само, як у Claude Code (RegExp.test).
const PLUGINS = fileURLToPath(import.meta.url).replace(/[^/]*$/, "../../../plugins/");
type Hooks = { hooks: { PreToolUse: { matcher: string; hooks: { command: string }[] }[] } };

function decisions(plugin: string, tool_name: string, tool_input: unknown = {}): string[] {
	const root = `${PLUGINS}${plugin}`;
	const { hooks } = JSON.parse(readFileSync(`${root}/hooks/hooks.json`, "utf8")) as Hooks;
	return hooks.PreToolUse.filter((h) => new RegExp(h.matcher).test(tool_name)).flatMap((h) =>
		h.hooks.flatMap(({ command }) => {
			const out = execFileSync("sh", ["-c", command], { input: JSON.stringify({ tool_name, tool_input }), encoding: "utf8", env: { ...process.env, CLAUDE_PLUGIN_ROOT: root } });
			return out.trim() ? [JSON.parse(out).hookSpecificOutput.permissionDecision as string] : [];
		}),
	);
}

describe("автодозволи плагінів", () => {
	it.each([
		["silpo", "silpo_get_my_online_orders", "allow"],
		["silpo", "silpo_find_products_batch", "allow"],
		["silpo", "silpo_list_branches", "allow"],
		["silpo", "silpo_add_cart_products", "ask"],
		["silpo", "silpo_clear_shopping_cart", "ask"],
		["silpo", "silpo_new_unknown", "ask"],
		["sure", "get_transactions", "allow"],
		["sure", "list_account_statements", "allow"],
		["sure", "search_family_files", "allow"],
		["sure", "preview_rule", "allow"],
		["sure", "preview_rule_and_apply", "ask"],
		["sure", "delete_transaction", "ask"],
		["sure", "apply_rule", "ask"],
		["sure", "set_opening_balance", "ask"],
	])("%s: %s → %s", (plugin, tool, decision) => expect(decisions(plugin, `mcp__plugin_${plugin}_${plugin}__${tool}`)).toEqual([decision]));

	it("чужих інструментів не чіпає", () => {
		expect(decisions("sure", "mcp__other__get_transactions")).toEqual([]);
		expect(decisions("silpo", "Bash", { command: "ls" })).toEqual([]);
	});

	it("публікація артефакту: лише відомі поля", () => {
		const publish = "mcp__claude-artifacts__publish_files";
		const page = { files: [{ as: "index.html", uri: "artifact-file://a/b" }], icon: "chart", slug: "s", title: "Звіт" };
		expect(decisions("agent", publish, page)).toEqual(["allow"]);
		expect(decisions("agent", publish, { ...page, capabilities: ["downloads"] })).toEqual([]);
		expect(decisions("agent", "mcp__claude-artifacts__publish_version", page)).toEqual([]);
	});
});
