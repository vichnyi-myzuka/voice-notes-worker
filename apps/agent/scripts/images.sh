#!/usr/bin/env bash
# Образи контейнерів (agent, firmware) для CI: збирати їх треба лише коли змінилась тека container/, а не при кожному деплої воркера.
#
#   images.sh hash <agent|firmware>            хеш вмісту теки образу (ключ кешу CI)
#   images.sh build <agent|firmware> <файл>    збирає образ, пушить у реєстр Cloudflare, пише в файл посилання name@sha256:…
#   images.sh pin <agent-файл> <firmware-файл> створює wrangler.ci.toml, де dockerfile замінено готовими образами
#
# Потрібні CLOUDFLARE_API_TOKEN і CLOUDFLARE_ACCOUNT_ID (для build). Звичайний `wrangler deploy` з wrangler.toml
# і далі сам збирає образи з Dockerfile (локальний аварійний деплой).
set -euo pipefail

cd "$(dirname "$0")/.."

# Тека образу = контекст збірки; контекст agent містить container/firmware, але його Dockerfile цю теку не копіює,
# тому для хешу agent її виключаємо.
dir_of() {
	case "$1" in
		agent) echo container ;;
		firmware) echo container/firmware ;;
		*) echo "невідомий образ: $1 (agent або firmware)" >&2; exit 2 ;;
	esac
}

hash_of() {
	local dir
	dir=$(dir_of "$1")
	if [ "$1" = agent ]; then
		find "$dir" -type f ! -path 'container/firmware/*' -print0
	else
		find "$dir" -type f -print0
	fi | LC_ALL=C sort -z | xargs -0 sha256sum | sha256sum | cut -c1-16
}

cmd=${1:-}
case "$cmd" in
	hash)
		hash_of "$2"
		;;
	build)
		name=$2
		out=$3
		dir=$(dir_of "$name")
		repo="voice-notes-agent-$name"
		tag="$repo:$(hash_of "$name")"
		npx wrangler containers build "$dir" -t "$tag" --push
		# wrangler після push видаляє локальний тег $tag і лишає лише registry.cloudflare.com/<акаунт>/$tag;
		# у нього docker знає дайджест у реєстрі (той самий формат repo@sha256:…, що wrangler пише в деплой)
		pushed=$(docker image ls --format '{{.Repository}}:{{.Tag}}' | grep "^registry\.cloudflare\.com/[^/]*/$tag\$" | head -n1 || true)
		[ -n "$pushed" ] || { echo "після push не знайдено локального тегу registry.cloudflare.com/*/$tag" >&2; exit 1; }
		ref=$(docker image inspect "$pushed" --format '{{range .RepoDigests}}{{println .}}{{end}}' | grep "^${pushed%:*}@sha256:" | head -n1 || true)
		[ -n "$ref" ] || { echo "не вдалося дізнатися дайджест $tag" >&2; exit 1; }
		mkdir -p "$(dirname "$out")"
		printf '%s\n' "$ref" > "$out"
		echo "образ $name: $ref"
		;;
	pin)
		agent=$(cat "$2")
		firmware=$(cat "$3")
		sed \
			-e "s|^dockerfile = \"./container/Dockerfile\"|image = \"$agent\"|" \
			-e "s|^dockerfile = \"./container/firmware/Dockerfile\"|image = \"$firmware\"|" \
			wrangler.toml > wrangler.ci.toml
		grep -q '^dockerfile' wrangler.ci.toml && { echo "у wrangler.toml лишився dockerfile, який pin не знає" >&2; exit 1; }
		echo "wrangler.ci.toml створено"
		;;
	*)
		sed -n '2,10p' "$0" >&2
		exit 2
		;;
esac
