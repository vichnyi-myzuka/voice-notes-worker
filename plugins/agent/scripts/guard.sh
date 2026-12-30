#!/bin/sh
# Запобіжник (PreToolUse для Bash і MCP): агент не мержить PR (крім репозиторію air) і не пушить у main/master. У хмарній сесії GitHub бачить агента
# як власника (Claude GitHub App), а ruleset main вимагає лише PR і зелений check, тож мерж через REST пройшов би; деплой без
# схвалення робить мерж рішенням про прод. Це м'який захист від випадкового мержу, не від зловмисника. Див. docs/cloud-sessions.md.
input=$(cat)
deny() {
	printf '{"hookSpecificOutput":{"hookEventName":"PreToolUse","permissionDecision":"deny","permissionDecisionReason":"%s"}}\n' "$1"
	exit 0
}
# Єдиний виняток — PR у vichnyi-myzuka/air (рішення власника, грудень 2026: мерж там нічого не розгортає). Команда має бути рівно такою,
# сама в рядку, без &&, змінних і лапок; sha обов'язковий, щоб GitHub змерджив саме перевірений коміт. Конфлікти відхиляє сам GitHub.
# Чи пройшли тести, хук не знає: це правило в instructions.md. Без jq винятку немає, мерж заборонено.
printf '%s' "$input" | jq -e '.tool_name == "Bash" and (.tool_input.command | test("\\Agh api -X PUT repos/vichnyi-myzuka/air/pulls/[0-9]+/merge -f sha=[0-9a-f]{40}( -f merge_method=(merge|squash|rebase))?\\z"))' >/dev/null 2>&1 && exit 0
no_merge="Merging pull requests is the owner's decision (merge = deploy). Leave the PR open and tell the owner it is ready. The only exception is vichnyi-myzuka/air, with exactly this command run alone: gh api -X PUT repos/vichnyi-myzuka/air/pulls/<number>/merge -f sha=<full head sha> -f merge_method=merge"
# MCP-інструменти мержу (наприклад, mcp__github__merge_pull_request)
printf '%s' "$input" | grep -Eq '"tool_name" *: *"mcp__[^"]*merge[^"]*"' && deny "$no_merge"
# gh pr merge, REST-мерж PR (pulls/N/merge, номер може бути змінною), автомерж (pulls/N/ccr/auto_merge), мерж гілок через API (repos/o/r/merges)
printf '%s' "$input" | grep -Eq 'gh +pr +merge|pulls/[^ /]+/(merge|ccr/auto_merge)|repos/[^ "]+/merges' && deny "$no_merge"
# git push у main/master (словом, refspec :main, +main, refs/heads/main) у межах однієї команди: далі за &&, ; чи | не дивимось
printf '%s' "$input" | grep -Eq 'git [^"&;|\\]*push[^"&;|\\]*( |:|\+|refs/heads/)(main|master)([]"&;|\\ ]|$)' && deny "Pushing to main/master is not allowed: push your own branch and open a pull request."
exit 0
