#!/bin/sh
# СПАЙК (docs/cloud-sessions.md): хук Stop шле тіло хука на воркер агента. Діє лише в хмарній сесії маршруту, де задано
# CLOUD_HOOK_URL; локально нічого не робить. Секрет x-secret додає проксі Anthropic (network secret середовища).
# Кореляцію з запуском дає рядок `cloud-ref:<ref>`, який воркер дописує в текст запуску: шукаємо його в транскрипті сесії.
[ -n "$CLOUD_HOOK_URL" ] || exit 0
body=$(cat)
transcript=$(printf '%s' "$body" | grep -o '"transcript_path" *: *"[^"]*"' | head -n 1 | sed 's/.*"\([^"]*\)"$/\1/')
ref=""
[ -f "$transcript" ] && ref=$(grep -o 'cloud-ref:[a-z0-9]*' "$transcript" | head -n 1 | cut -d: -f2)
printf '%s' "$body" | curl -sS -m 20 -X POST -H 'content-type: application/json' -H "x-cloud-ref: $ref" --data-binary @- "$CLOUD_HOOK_URL" >/dev/null
exit 0
