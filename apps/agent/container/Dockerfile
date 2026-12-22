# Образ сесії агента: OpenCode (веб-інтерфейс + API) і git для роботи з репозиторієм.
FROM node:22-bookworm-slim

RUN apt-get update \
	&& apt-get install -y --no-install-recommends git ca-certificates curl openssh-client rclone \
		python3 python3-pip python3-venv \
	&& rm -rf /var/lib/apt/lists/*
# GitHub CLI з офіційного репозиторію (у Debian bookworm версія застаріла). Авторизація — зі змінної GITHUB_TOKEN.
RUN mkdir -p -m 755 /etc/apt/keyrings \
	&& curl -fsSL https://cli.github.com/packages/githubcli-archive-keyring.gpg -o /etc/apt/keyrings/githubcli-archive-keyring.gpg \
	&& chmod go+r /etc/apt/keyrings/githubcli-archive-keyring.gpg \
	&& echo "deb [arch=$(dpkg --print-architecture) signed-by=/etc/apt/keyrings/githubcli-archive-keyring.gpg] https://cli.github.com/packages stable main" > /etc/apt/sources.list.d/github-cli.list \
	&& apt-get update \
	&& apt-get install -y --no-install-recommends gh \
	&& rm -rf /var/lib/apt/lists/*
# Лише OpenCode V2 (пакет @opencode/cli); версію зафіксовано, щоб образ збирався відтворювано.
ARG OPENCODE_VERSION=2.2.7
# Пакет тягне бінарники всіх платформ (~250 МБ кожен) і кеш npm; postinstall кладе потрібний у bin/opencode.exe
# жорстким посиланням, тож решту видаляємо в тому самому шарі (інакше образ ~1,6 ГБ і пуш у реєстр падає за таймаутом).
RUN npm install -g @opencode/cli@${OPENCODE_VERSION} \
	&& rm -rf /usr/local/lib/node_modules/@opencode/cli/node_modules/@opencode/cli-* \
	&& npm cache clean --force

# Claude Code для провайдера Claude Agent (сесії за підпискою Claude): OpenCode запускає незмінений `claude`.
# Токен підписки приходить зі змінної CLAUDE_CODE_OAUTH_TOKEN (див. README).
ARG CLAUDE_CODE_VERSION=2.1.322
RUN npm install -g @anthropic-ai/claude-code@${CLAUDE_CODE_VERSION} \
	&& npm cache clean --force

# MCP-сервер Google Calendar (https://github.com/nspady/google-calendar-mcp, MIT): сесія запускає його локально (stdio), коли просили Календар.
# Версія збігається з CALENDAR_MCP_VERSION у src/infrastructure/container/computer/payload.ts (там запасний запуск через npx, якщо образ старий).
ARG CALENDAR_MCP_VERSION=2.8.1
RUN npm install -g @cocal/google-calendar-mcp@${CALENDAR_MCP_VERSION} \
	&& npm cache clean --force

# SolidCraft CLI (https://github.com/tangency-labs/solidcraft, MIT/Apache-2.0): headless параметричний CAD — скрипти, експорт STEP/STL/3MF,
# виміри, PNG-знімки, MCP. Один статичний бінарник `solidcraft-cli`; версію й суми SHA-256 зафіксовано.
ARG SOLIDCRAFT_VERSION=0.69.1
ARG SOLIDCRAFT_SHA256_X86_64=7a074ace7f8bfff90c2e603c7e943d2888ae869f528a641fb73c448349562912
ARG SOLIDCRAFT_SHA256_AARCH64=216fc27e2c38f0ecdbc901efe44edc4cdf611f541741aeb1a5cba650fa04744b
RUN set -eu; \
	case "$(uname -m)" in \
		x86_64) arch=x86_64; sha="$SOLIDCRAFT_SHA256_X86_64" ;; \
		aarch64) arch=aarch64; sha="$SOLIDCRAFT_SHA256_AARCH64" ;; \
		*) echo "непідтримувана архітектура $(uname -m)" >&2; exit 1 ;; \
	esac; \
	name="solidcraft-cli-${SOLIDCRAFT_VERSION}-linux-${arch}"; \
	curl -fsSL -o /tmp/sc.tar.gz "https://github.com/tangency-labs/solidcraft/releases/download/v${SOLIDCRAFT_VERSION}/${name}.tar.gz"; \
	echo "${sha}  /tmp/sc.tar.gz" | sha256sum -c -; \
	tar -xzf /tmp/sc.tar.gz -C /tmp; \
	install -m 755 "/tmp/${name}/solidcraft-cli" /usr/local/bin/solidcraft-cli; \
	mkdir -p /usr/local/share/doc/solidcraft && cp /tmp/${name}/LICENSE-* /tmp/${name}/NOTICE /usr/local/share/doc/solidcraft/; \
	rm -rf /tmp/sc.tar.gz "/tmp/${name}"

# Скіли робочого процесу (Matt Pocock, MIT; див. skills/README.md): майже не змінюються, тож лежать в образі, а не в payload/.
# OpenCode читає ~/.config/opencode/skills, claude — ~/.claude/skills. Оновлення скілів потребує нового образу (знімок диска
# зі старим образом їх не побачить, доки його не скинути).
COPY skills /root/.config/opencode/skills
COPY skills /root/.claude/skills

COPY entrypoint.sh /entrypoint.sh
COPY git-auth.sh /usr/local/lib/git-auth.sh
# Те, що змінюється часто (AGENTS.md, publish, session-prep, git-хук), в образ не входить: воркер розкладає ці файли сам при
# кожному старті контейнера й після змін (див. payload/ і src/infrastructure/container/computer/payload.ts). Так оновлення інструкцій
# чи команд не потребує нового образу, а образ новим сесіям не потрібен; знімки зі старих образів відновлюються з історією.
RUN mkdir -p /root/.config/opencode /root/.claude /usr/local/lib/git-hooks \
	&& chmod +x /entrypoint.sh \
	&& git config --system core.hooksPath /usr/local/lib/git-hooks

WORKDIR /workspace
EXPOSE 4096
ENTRYPOINT ["/entrypoint.sh"]
