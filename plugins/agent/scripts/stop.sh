#!/bin/sh
# Хук Stop: тіло хука (зокрема last_assistant_message) іде на воркер агента, щоб він знав, що сесія відповіла (журнал, диктофон).
# Адреса — CLOUD_HOOK_URL або ${AGENT_URL}/device/cloud/hook зі змінних середовища claude.ai; без них нічого не робить (локальні сесії).
# Секрет x-secret додає проксі Anthropic (network secret середовища на хост воркера), у сесії його немає.
# x-session-id — id сесії claude.ai (у тілі хука лише внутрішній UUID): за ним воркер помічає, що чат проєкту має нову сесію.
# Кореляцію із запуском дає рядок `cloud-ref:<ref>`, який воркер дописує в текст запуску: шукаємо його в транскрипті сесії.
url=${CLOUD_HOOK_URL:-${AGENT_URL:+$AGENT_URL/device/cloud/hook}}
[ -n "$url" ] || exit 0
body=$(cat)
transcript=$(printf '%s' "$body" | grep -o '"transcript_path" *: *"[^"]*"' | head -n 1 | sed 's/.*"\([^"]*\)"$/\1/')
ref=""
[ -f "$transcript" ] && ref=$(grep -o 'cloud-ref:[a-z0-9]*' "$transcript" | head -n 1 | cut -d: -f2)
printf '%s' "$body" | curl -sS -m 20 -X POST -H 'content-type: application/json' -H "x-cloud-ref: $ref" -H "x-session-id: ${CLAUDE_CODE_REMOTE_SESSION_ID:-}" --data-binary @- "$url" >/dev/null
exit 0
