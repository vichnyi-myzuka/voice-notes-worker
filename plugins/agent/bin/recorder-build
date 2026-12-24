#!/bin/sh
# Збирає прошивку диктофона (vichnyi-myzuka/recorder) в окремому контейнері-збирачі з тулчейном ESP (у хмарній VM його нема).
# Запускати з теки репозиторію recorder:
#   recorder-build                   збірка й перевірки: cargo build --release, check-stack, test.sh, save-image
#   recorder-build --publish         і ще публікація на OTA-сервер (scripts/publish-firmware.sh; лише закомічене)
#   recorder-build --publish-dirty   публікація разом із незакоміченим (publish-firmware.sh --dirty), для тесту на платі
#   recorder-build --status <job>    знову стежити за вже запущеною збіркою (якщо команду перервали)
# Збирач бере коміт HEAD: що є на GitHub, тягне сам, решту (коміти без пушу й незакомічене, крім ігнорованого) отримує звідси.
# Журнал збирача друкується наживо; код виходу — код збірки. Запит іде на воркер агента
# (${AGENT_URL}/device/cloud/firmware); секрет x-secret додає проксі Anthropic.
set -eu
URL=${FIRMWARE_BUILD_URL:-${AGENT_URL:+${AGENT_URL%/}/device/cloud/firmware}}
[ -n "$URL" ] || { echo "recorder-build: AGENT_URL is not set in this environment" >&2; exit 1; }
POLL_S=${RECORDER_BUILD_POLL_S:-5}
usage() {
	echo "usage: recorder-build [--publish | --publish-dirty] | recorder-build --status <job>" >&2
	exit 2
}

mode=build
job=
case "${1:-}" in
"") ;;
--publish) mode=publish ;;
--publish-dirty) mode=publish-dirty ;;
--status)
	[ $# -eq 2 ] || usage
	job=$2
	;;
*) usage ;;
esac
[ -z "$job" ] && [ $# -gt 1 ] && usage

t=$(mktemp -d)
trap 'rm -rf "$t"' EXIT

# Стежить за збіркою: друкує журнал з місця, де зупинився, поки збирач не скаже `done <код>`.
follow() {
	off=0
	while :; do
		code=$(curl -sS -o "$t/resp" -w '%{http_code}' "$URL/jobs/$job?from=$off") || { echo "recorder-build: builder is unreachable" >&2; exit 1; }
		[ "$code" = 200 ] || { cat "$t/resp" >&2; exit 1; }
		set -- $(head -n 1 "$t/resp")
		tail -n +2 "$t/resp" > "$t/chunk"
		cat "$t/chunk"
		off=$((off + $(wc -c < "$t/chunk")))
		if [ "$1" = done ] && [ "$off" -ge "$3" ]; then
			echo
			echo "recorder-build: job $job finished with exit code $2"
			exit "$2"
		fi
		[ "$1" = running ] && [ "$off" -lt "$2" ] && continue
		sleep "$POLL_S"
	done
}

if [ -n "$job" ]; then
	follow
fi

root=$(git rev-parse --show-toplevel 2>/dev/null) || { echo "recorder-build: run it inside the recorder worktree" >&2; exit 2; }
cd "$root"
case "$(git remote get-url origin 2>/dev/null)" in
*vichnyi-myzuka/recorder*) ;;
*) echo "recorder-build: this is not the vichnyi-myzuka/recorder repository" >&2; exit 2 ;;
esac

git fetch -q origin
echo "SHA=$(git rev-parse HEAD)" > "$t/meta"
files=meta
# Коміти, яких ще нема на GitHub.
if [ -n "$(git rev-list -n 1 HEAD --not --remotes=origin)" ]; then
	git bundle create -q "$t/bundle" HEAD --not --remotes=origin
	files="$files bundle"
fi
# Незакомічене (і нові файли, крім ігнорованих) одним патчем; власний індекс, тож індекс worktree не змінюється.
GIT_INDEX_FILE="$t/index" git read-tree HEAD
GIT_INDEX_FILE="$t/index" git add -A
GIT_INDEX_FILE="$t/index" git diff --cached --binary HEAD > "$t/patch"
[ -s "$t/patch" ] && files="$files patch"
tar -C "$t" -cf "$t/job.tar" $files

code=$(curl -sS -o "$t/resp" -w '%{http_code}' -X POST -H "content-type: application/x-tar" --data-binary @"$t/job.tar" "$URL/jobs?mode=$mode") || { echo "recorder-build: builder is unreachable" >&2; exit 1; }
[ "$code" = 200 ] || { cat "$t/resp" >&2; exit 1; }
job=$(tr -d '[:space:]' < "$t/resp")
echo "recorder-build: job $job ($mode, $(echo "$files" | tr ' ' '+')); if interrupted, follow it again with: recorder-build --status $job"
follow
