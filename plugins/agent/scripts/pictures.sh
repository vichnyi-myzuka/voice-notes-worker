#!/bin/sh
# Картинки, прикріплені до повідомлення (post_message, attached_outputs), — воркеру агента, щоб настінна панель показала їх у чаті:
# файлів проєкту Claude воркеру не віддає. На вхід — тіло хука PostToolUse; код 0, якщо хоч одну прийнято.
# id картинки — номер виклику інструмента й місце файлу в переліку: за ним воркер знаходить її в подіях сесії.
# Адреса, секрет і id сесії — як у skills/dictaphone-image/send-image.sh.
[ -n "${AGENT_URL:-}" ] && [ -n "${CLAUDE_CODE_REMOTE_SESSION_ID:-}" ] && command -v jq >/dev/null || exit 1
jq -r 'select((.tool_name // "") | endswith("__post_message")) | (.tool_use_id // empty) as $id | .tool_input.attached_outputs
	| arrays | to_entries[] | select(.value.kind == "file" and ((.value.ref // "") | test("^/[^\n]*\\.(png|jpe?g)$"; "i"))) | "\($id).\(.key) \(.value.ref)"' 2>/dev/null | {
	sent=1
	while read -r id file; do
		[ -f "$file" ] || continue
		curl -sSf -m 40 --retry 2 -X POST -H 'content-type: application/octet-stream' --data-binary @- \
			"${AGENT_URL%/}/device/cloud/media/$CLAUDE_CODE_REMOTE_SESSION_ID/$id" <"$file" >/dev/null 2>&1 && sent=0
	done
	exit $sent
}
