#!/bin/sh
# Збирач прошивки recorder усередині контейнера FirmwareBuilder. Викликає лише Durable Object (exec):
#   firmware-build start <job> <mode>    stdin: tar з `meta` (SHA=<коміт>), необов'язково `bundle` (коміти, яких нема на GitHub)
#                                        і `patch` (незакомічене); запускає збірку у фоні й одразу виходить (75 — зайнято)
#   firmware-build status <job> <offset> перший рядок `running <розмір журналу>` чи `done <код> <розмір>`, далі журнал з offset (до 64 КБ)
#   firmware-build run <job> <mode>      сама збірка (фоном зі start)
#   firmware-build redact                фільтр stdin → stdout: замінює значення секретів на [redacted]
# mode: build (збірка й перевірки), publish (ще й scripts/publish-firmware.sh), publish-dirty (з --dirty).
# Секрети (endpoints.toml і firmware.key) Durable Object кладе в /root/.config/recorder перед кожним start; GITHUB_TOKEN приходить в env exec.
set -eu
export HOME=/root
export PATH="/root/.cargo/bin:/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin"
REPO_URL=https://github.com/vichnyi-myzuka/recorder.git
REPO=/work/recorder
JOBS=/work/jobs
LOCK=/work/build.lock
SECRETS=/root/.config/recorder

valid_job() { printf '%s' "$1" | grep -Eq '^[a-z0-9-]{4,40}$' || { echo "bad job id" >&2; exit 2; }; }
valid_mode() { case "$1" in build | publish | publish-dirty) ;; *) echo "bad mode: $1" >&2; exit 2 ;; esac; }

case "${1:-}" in
start)
	[ $# -eq 3 ] || exit 2
	valid_job "$2"
	valid_mode "$3"
	mkdir -p "$JOBS"
	# Одна збірка за раз: спільний worktree і target/ (тепла інкрементальна збірка).
	flock -n "$LOCK" true || { echo "busy: another build is running" >&2; exit 75; }
	dir=$JOBS/$2
	mkdir "$dir"
	tar -x -C "$dir"
	[ -f "$dir/meta" ] || { echo "no meta in job" >&2; exit 2; }
	: > "$dir/log"
	# Увесь журнал іде через redact: cargo друкує stdout build.rs, що впав, а там секрети з endpoints.toml (cargo:rustc-env=…_SECRET=…).
	setsid nohup sh -c '"$0" run "$1" "$2" 2>&1 | "$0" redact' "$0" "$2" "$3" > "$dir/log" 2>&1 < /dev/null &
	# Старі завдання: лишаємо 20 останніх.
	ls -1t "$JOBS" | tail -n +21 | while read -r old; do rm -rf "${JOBS:?}/$old"; done
	echo "$2"
	;;
status)
	[ $# -eq 3 ] || exit 2
	valid_job "$2"
	dir=$JOBS/$2
	[ -d "$dir" ] || { echo "no such job" >&2; exit 3; }
	size=$(wc -c < "$dir/log" | tr -d ' ')
	if [ -f "$dir/exit" ]; then echo "done $(cat "$dir/exit") $size"; else echo "running $size"; fi
	tail -c +"$(($3 + 1))" "$dir/log" | head -c 65536
	;;
run)
	[ $# -eq 3 ] || exit 2
	dir=$JOBS/$2
	mode=$3
	trap 'echo $? > "$dir/exit"' EXIT
	exec 9> "$LOCK"
	flock -n 9 || { echo "busy: another build is running"; exit 75; }
	step() { echo; echo "== $*"; }
	SHA=
	. "$dir/meta"
	[ -n "$SHA" ] || { echo "meta: no SHA"; exit 2; }
	[ -f "$SECRETS/endpoints.toml" ] || { echo "no endpoints.toml (RECORDER_ENDPOINTS is not set in the worker)"; exit 1; }

	# Токен лише в env процесу; credential helper, як у git-auth.sh образу сесій.
	if [ -n "${GITHUB_TOKEN:-}" ]; then
		export GIT_CONFIG_COUNT=1 GIT_CONFIG_KEY_0="credential.https://github.com.helper"
		export GIT_CONFIG_VALUE_0='!f() { echo username=x-access-token; echo "password=$GITHUB_TOKEN"; }; f'
	fi
	export GIT_TERMINAL_PROMPT=0

	step "git: $SHA"
	if [ ! -d "$REPO/.git" ]; then
		git clone -q "$REPO_URL" "$REPO"
	fi
	cd "$REPO"
	git fetch -q --prune origin
	[ -f "$dir/bundle" ] && git fetch -q "$dir/bundle" HEAD
	git checkout -q -f --detach "$SHA"
	# Чистий стан, але target/ (тепла збірка) лишається.
	git clean -q -fdx -e target -e /endpoints.toml
	if [ -s "$dir/patch" ]; then
		git apply --whitespace=nowarn "$dir/patch"
		echo "незакомічені зміни застосовано"
	fi
	cp "$SECRETS/endpoints.toml" endpoints.toml
	echo "версія $(git describe --always --dirty --abbrev=7), збірка #$(git rev-list --count HEAD)"

	. "$HOME/export-esp.sh"
	step "cargo build --release"
	start=$(date +%s)
	set +e
	{ cargo build --release 2>&1; echo $? > "$dir/cargo.code"; } | tee "$dir/cargo.log"
	set -e
	[ "$(cat "$dir/cargo.code")" = 0 ] || exit 1
	# Звичайна збірка дає лише попередження лінкера про RWX.
	extra=$(grep -E '^warning' "$dir/cargo.log" | grep -v -e 'RWX' -e 'generated 1 warning' || true)
	echo "збірка $(($(date +%s) - start)) с; попередження, крім RWX: $(printf '%s' "$extra" | grep -c . || true)"

	step "scripts/check-stack.sh"
	scripts/check-stack.sh

	step "scripts/test.sh"
	scripts/test.sh

	step "espflash save-image"
	image=target/xtensa-esp32s3-none-elf/release/recorder.bin
	espflash save-image --chip esp32s3 --flash-size 16mb --partition-table partitions.csv target/xtensa-esp32s3-none-elf/release/recorder "$image"
	echo "образ $(wc -c < "$image" | tr -d ' ') Б"

	case "$mode" in
	publish)
		step "scripts/publish-firmware.sh"
		scripts/publish-firmware.sh
		;;
	publish-dirty)
		step "scripts/publish-firmware.sh --dirty"
		scripts/publish-firmware.sh --dirty
		;;
	esac
	step "готово"
	;;
redact)
	# Секрети: рядкові значення ключів *secret* з endpoints.toml і вміст ключа підпису. Заміна буквальна (index), без регулярних виразів.
	{
		[ -f "$SECRETS/endpoints.toml" ] && sed -n 's/^[[:space:]]*[A-Za-z_]*secret[A-Za-z_]*[[:space:]]*=[[:space:]]*"\(.*\)".*$/\1/p' "$SECRETS/endpoints.toml"
		[ -f "$SECRETS/firmware.key" ] && tr -d '[:space:]' < "$SECRETS/firmware.key" && echo
	} | awk 'length($0) >= 4' > /tmp/redact.$$ || true
	awk -v list=/tmp/redact.$$ '
		BEGIN { while ((getline s < list) > 0) secrets[++n] = s }
		{
			for (i = 1; i <= n; i++) {
				out = ""; line = $0
				while ((p = index(line, secrets[i])) > 0) { out = out substr(line, 1, p - 1) "[redacted]"; line = substr(line, p + length(secrets[i])) }
				$0 = out line
			}
			print; fflush()
		}'
	rm -f /tmp/redact.$$
	;;
*)
	echo "usage: firmware-build start <job> <mode> | status <job> <offset>" >&2
	exit 2
	;;
esac
