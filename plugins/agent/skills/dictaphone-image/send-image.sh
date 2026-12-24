#!/bin/sh
# Надсилає картинку (PNG, JPEG, GIF до 5 МБ) з VM цієї хмарної сесії на диктофон власника: send-image.sh ФАЙЛ
# Воркер агента зводить її до екрана 128x64 і віддає лише диктофону; секрет x-secret додає проксі Anthropic.
set -eu
[ $# -eq 1 ] || { echo "usage: send-image.sh FILE" >&2; exit 2; }
[ -f "$1" ] || { echo "send-image: no such file: $1" >&2; exit 1; }
[ -n "${AGENT_URL:-}" ] || { echo "send-image: AGENT_URL is not set in this environment" >&2; exit 1; }
[ -n "${CLAUDE_CODE_REMOTE_SESSION_ID:-}" ] || { echo "send-image: not a cloud session" >&2; exit 1; }
out=$(curl -sS -m 60 -w '\n%{http_code}' -X POST -H 'content-type: application/octet-stream' --data-binary @- \
	"${AGENT_URL%/}/device/cloud/media/$CLAUDE_CODE_REMOTE_SESSION_ID" <"$1") || { echo "send-image: worker is unreachable" >&2; exit 1; }
case "$out" in
*200) echo "sent: the owner can open it with View on the dictaphone" ;;
*) printf 'send-image: %s\n' "$out" >&2; exit 1 ;;
esac
