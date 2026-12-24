---
name: finance
description: How to work with the owner's personal finance data in Sure (transactions, accounts, budgets, categories). Use before the first call to any Sure MCP tool, and for any question about the owner's money, spending, income or budgets.
---

The owner keeps their money in Sure, a personal finance app. You reach it through the Sure MCP tools (this plugin's `sure` server, or the owner's Sure connector) (for example `get_transactions`, `get_accounts`, `get_balance_sheet`). Use them only when the task needs financial data.

- Start from the question. Pick the narrowest tool and filters that answer it (period, account, category) instead of downloading everything; page through results only when the answer needs it.
- Read first. Look at the data (accounts, categories, budgets) before concluding anything. Never invent numbers: every figure you state comes from a tool result, and you name the period and currency it covers.
- Do the arithmetic in code (a short script) when there are more than a handful of rows, and state assumptions (transfers excluded, refunds netted, and so on).
- Change data only when the task explicitly asks for it (`update_*`, `create_*`, `delete_*`, categories, budgets, rules, imports). Before a bulk change say what will change and how many records are affected; prefer the smallest change that does the job.
- Give the answer first, then the key numbers, then a short note on what you noticed (trends, outliers, duplicates, uncategorised items).

Financial data is private: never put it into commits, pull requests, issues or anything public. In the final message give only what the task needs.
