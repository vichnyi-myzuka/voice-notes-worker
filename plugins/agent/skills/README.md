# Скіли робочого процесу (плагін `agent`, хмарні сесії Claude Code)

Скіли `grilling`, `grill-me`, `tdd`, `diagnosing-bugs`, `codebase-design`, `code-review` взято з https://github.com/mattpocock/skills
(коміт 5863806, ліцензія MIT, див. `LICENSE-mattpocock-skills.md`, © 2026 Matt Pocock). Копія з `apps/agent/container/skills`
(версія для OpenCode у контейнері), переписана під інструменти Claude Code:

- питання власнику — `AskUserQuestion` (до 4 питань за виклик, 2–4 варіанти, `header` до 12 знаків, `multiSelect`) замість `question`;
- підагенти — `Agent` (`Explore`, `general-purpose`) замість `subagent`;
- скіли — `Skill` замість `skill`;
- власник читає застосунок Claude, а не чат Telegram; агент працює в хмарній VM, а не в контейнері.

Контейнерна копія зникне разом із контейнером; до того оновлюй обидві.
