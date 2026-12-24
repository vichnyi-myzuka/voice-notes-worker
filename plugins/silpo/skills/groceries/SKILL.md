---
name: groceries
description: How to work with the owner's Silpo supermarket account (orders, receipts, products, loyalty). Use before the first call to any Silpo MCP tool, and for any question about what the owner bought, grocery spending, product prices or matching receipts with payments.
---

The owner shops at Silpo, a Ukrainian supermarket chain. You reach their account through the MCP tools of this plugin's `silpo` server. Use them only when the task needs purchase data.

- Start from the question. Pick the narrowest tool and period that answers it; page through history only when the answer needs it.
- Read first. Never invent numbers or products: every figure and item name you state comes from a tool result, and you name the period and currency it covers.
- Do the arithmetic in code (a short script) when there are more than a handful of rows. Say what you assumed (returns netted, bonuses excluded, and so on).
- Treat the account as read-only. Do not add to the cart, place orders or change the account unless the task explicitly asks for it.
- Give the answer first, then the key numbers, then a short note on what you noticed (price changes, frequent items, outliers).

If the Sure tools are connected as well, you can match Silpo receipts with payments (same date, close amount, merchant Silpo): find which payments are groceries, explain a payment by its items, spot payments with no receipt and receipts with no payment. Read both sides before concluding, and change Sure data only when the task explicitly asks for it.

If the server answers that a Silpo login is required, or its tools are missing, tell the owner to open `/api/cloud/silpo/login` on the agent host, sign in, and start a new session. Do not look for another way to the data.

Purchase data is private: never put it into commits, pull requests, issues or anything public; a private artifact is fine. In the final message give only what the task needs.
