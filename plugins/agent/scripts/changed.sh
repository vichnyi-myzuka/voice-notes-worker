#!/bin/sh
# Хуки PostToolUse (повідомлення в чат проєкту чи гілку) й UserPromptSubmit (сесія взялася до роботи): кажуть воркеру, що сесія змінилася,
# щоб настінна панель перечитала її одразу. Самого тексту тут не шлемо: панель бере його у воркера, а той у Claude.
# Прикріплені картинки йдуть услід (pictures.sh), і тоді воркер дізнається про зміну ще раз.
# Адреса, секрет і id сесії — як у stop.sh. Хук асинхронний, агент на нього не чекає.
url=${CLOUD_HOOK_URL:-${AGENT_URL:+$AGENT_URL/device/cloud/hook}}
[ -n "$url" ] && [ -n "${CLAUDE_CODE_REMOTE_SESSION_ID:-}" ] || exit 0
tell() { curl -sS -m 10 --retry 2 -X POST -H 'x-event: changed' -H "x-session-id: $CLAUDE_CODE_REMOTE_SESSION_ID" "$url" >/dev/null 2>&1 </dev/null; }
tell
sh "$(dirname "$0")/pictures.sh" && tell
exit 0
