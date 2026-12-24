---
name: report-site
description: Use whenever the task is to build a page, dashboard, report, chart or diagram for the owner to look at in a browser, e.g. purchase statistics, personal finance reports, spending charts. Gives the starter page and the visual rules so all such pages look the same, and says how to publish them.
---

# Reports as artifacts

Publish pages with the `Artifact` tool or, in cloud sessions, `mcp__claude-artifacts__publish_files`: the page is private to the owner on claude.ai. There is no other hosting. If the tool is missing or refuses, say so and quote the error.

1. Read `${CLAUDE_SKILL_DIR}/starter.html` with the `Read` tool and create your page in the scratchpad directory with the `Write` tool. Do not use `cp`, `cat` or other shell commands for this: they stop the session on a permission prompt. The starter is a working example with KPI cards, a column chart, a bar list and a table.
2. Replace the data and the blocks with the ones the task needs; remove every sample value. Embed the data already aggregated (totals, averages, top lists), not thousands of raw rows.
3. Publish it (Claude asks the owner to approve this in the app), and put the URL in the final message. After changes publish the same artifact again: the URL stays.

## Visual rules

- Interface text in Ukrainian, short, no technical field names. Numbers and dates through `uk-UA`, money in ₴.
- Order: title with the period, 3-4 KPI cards, charts two in a row, then tables. One page, no side menus or tabs unless asked.
- Colours only from the tokens in the starter (`--chart-1…5` for series). No other colours, gradients, shadows or animations. It must read well in the light and the dark theme and on a phone; only tables scroll sideways.
- Time: columns or a line. Categories: horizontal bars. Shares: at most 5 parts, the rest as "Інше". Details: a table. Every chart has a title and a line with units and period.
- Relations and flows (architecture, sequence, life cycle): an inline SVG diagram with the same tokens, full width.
- If there is no data for a block, remove the block.

## Privacy

The owner's finance and purchase data may be shown in a private artifact when the task needs it, and nowhere else. Never put secrets or tokens on a page. Never share an artifact publicly: the owner does that with the Share button. If the owner has already shared an artifact, ask before you publish a new version of it: everyone with the link would see it.
