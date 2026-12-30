import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

// Запобіжник плагіна agent (PreToolUse): справжній sh-скрипт, тіло хука йде в stdin.
const GUARD = fileURLToPath(import.meta.url).replace(/[^/]*$/, "../../../plugins/agent/scripts/guard.sh");
const denied = (tool_name: string, tool_input: unknown) => {
	const out = execFileSync("sh", [GUARD], { input: JSON.stringify({ tool_name, tool_input }), encoding: "utf8" });
	return out !== "" && JSON.parse(out).hookSpecificOutput.permissionDecision === "deny";
};

describe("запобіжник від мержу й push у main", () => {
	it.each([
		"gh pr merge 12 --squash",
		"gh api -X PUT repos/o/r/pulls/12/merge",
		"gh api repos/o/r/merges -f base=main -f head=x",
		"gh api -X PUT repos/o/r/pulls/$n/merge",
		"gh api -X PUT repos/o/r/pulls/12/ccr/auto_merge -f merge_method=squash",
		"git push origin main",
		"git push origin HEAD:main",
		"git push origin +main",
		"git push origin HEAD:refs/heads/main",
		"git -C /repo push origin main && ls",
		"git push origin master\nls",
	])("блокує: %s", (command) => expect(denied("Bash", { command })).toBe(true));

	it.each([
		"git push -u origin agent/fix-main-page",
		"git push -u origin agent/x && git checkout main",
		"git push origin agent/x\ngit checkout main",
		"git merge origin/main",
		"git fetch origin main && git rebase origin/main",
		"gh api repos/o/r/pulls/12",
	])("пропускає: %s", (command) => expect(denied("Bash", { command })).toBe(false));

	const SHA = "0123456789abcdef0123456789abcdef01234567";
	const AIR = "gh api -X PUT repos/vichnyi-myzuka/air/pulls/46/merge";

	it.each([`${AIR} -f sha=${SHA}`, `${AIR} -f sha=${SHA} -f merge_method=merge`])("виняток air, пропускає: %s", (command) =>
		expect(denied("Bash", { command })).toBe(false),
	);

	it.each([
		AIR,
		`${AIR} -f sha=0123456`,
		`${AIR} -f sha=$(git rev-parse HEAD)`,
		`${AIR} -f sha=${SHA} && git push origin main`,
		`${AIR} -f sha=${SHA}\ngh api -X PUT repos/o/r/pulls/12/merge`,
		`gh api -X PUT repos/vichnyi-myzuka/voice-notes-worker/pulls/46/merge -f sha=${SHA}`,
		`gh api -X PUT repos/vichnyi-myzuka/air-other/pulls/46/merge -f sha=${SHA}`,
		`gh api -X PUT repos/other/air/pulls/46/merge -f sha=${SHA}`,
		"gh pr merge 46 -R vichnyi-myzuka/air",
		"gh api repos/vichnyi-myzuka/air/merges -f base=main -f head=x",
		"git -C /home/user/air push origin main",
	])("виняток air не ширший, блокує: %s", (command) => expect(denied("Bash", { command })).toBe(true));

	it("MCP: мерж блокує, решту пропускає", () => {
		expect(denied("mcp__github__merge_pull_request", { pullNumber: 3 })).toBe(true);
		expect(denied("mcp__sure__get_transactions", {})).toBe(false);
	});
});
