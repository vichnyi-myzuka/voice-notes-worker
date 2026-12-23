#!/bin/sh
# Запобіжник (PreToolUse для Bash і MCP): агент не мержить PR і не пушить у main/master. У хмарній сесії GitHub бачить агента
# як власника (Claude GitHub App), а ruleset main вимагає лише PR і зелений check, тож мерж через REST пройшов би; деплой без
# схвалення робить мерж рішенням про прод. Це м'який захист від випадкового мержу, не від зловмисника. Див. docs/cloud-sessions.md.
input=$(cat)
deny() {
	printf '{"hookSpecificOutput":{"hookEventName":"PreToolUse","permissionDecision":"deny","permissionDecisionReason":"%s"}}\n' "$1"
	exit 0
}
# MCP-інструменти мержу (наприклад, mcp__github__merge_pull_request)
printf '%s' "$input" | grep -Eq '"tool_name" *: *"mcp__[^"]*merge[^"]*"' && deny "Merging pull requests is the owner's decision (merge = deploy). Leave the PR open and tell the owner it is ready."
# gh pr merge, REST-мерж PR (pulls/N/merge), мерж гілок через API (repos/o/r/merges)
printf '%s' "$input" | grep -Eq 'gh +pr +merge|pulls/[0-9]+/merge|repos/[^ "]+/merges' && deny "Merging pull requests is the owner's decision (merge = deploy). Leave the PR open and tell the owner it is ready."
# git push у main/master (словом, refspec :main, +main, refs/heads/main) у межах однієї команди: далі за &&, ; чи | не дивимось
printf '%s' "$input" | grep -Eq 'git [^"&;|\\]*push[^"&;|\\]*( |:|\+|refs/heads/)(main|master)([]"&;|\\ ]|$)' && deny "Pushing to main/master is not allowed: push your own branch and open a pull request."
exit 0
