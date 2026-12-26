# APM

Agent Skill for [APM](https://apm.fun): configure 24/7 on-chain strategy tasks (wallet copy trading, sniping, X, Pump.fun and fomo.family callouts) on Solana, BSC and Robinhood Chain, inspect their trades, orders, positions and performance, and place or cancel spot orders.

The Skill drives the `@apm-fun/cli@0.3.0` npm package, which signs in to your APM account with OAuth in the browser. Strategy tasks run on APM servers and keep trading after the agent session ends.

## Install

Claude Code:

```text
/plugin install apm-fun --marketplace apm-fun/apm-cli
```

Cursor: install **APM** from the Cursor Marketplace.

## Use

Ask your agent things like "show my APM copy-trading tasks", "how did my sniper task perform this week", or "pause every task labelled test". Trading actions ask for confirmation and need the trading scopes you grant at login.

The [seven recipes](skills/apm/references/recipes.md) include daily reviews and execution diagnosis. Use `task performance-many --all --window 1d` for realized sales at lifetime average cost since UTC midnight. Changes in open holdings are excluded. Compare `task list` versions and configuration hashes with `task versions <id>` and `task version <id> <spec_hash>`.

Use `task patch-many --label test --set exec.buy.fee.slippage_bps=1500 > preview.json` or `task swap-wallet --from <old> --to <new> > preview.json`. Review each chain, task and old/new value together. Once confirmed, use the same subcommand with only `--apply --json @preview.json`. Running tasks keep trading. Longer lists go out in groups of 50. There is no fallback if `batchUpdateStrategyTasks` is missing. Check `task list` for the saved version and `sync_state=synced`.

Check `changed` and `unchanged` (exit 0), `failed` and `labels_failed` (exit 1), `unknown` and `labels_unknown` (exit 2 takes priority). Re-read conflicts and unknowns before a new preview.

Preview `task pause-many --label test` before confirming `--apply`. It pauses up to 100 tasks per batch and leaves positions open. Recheck conflicts and unknown outcomes with `task get <id>`.

For every `call` operation, check the raw response even on HTTP 200. When the tool succeeds and `response.data.results` is nonempty with a numeric `status_code` on every item, `code="unknown"` or status ≥ 500 takes priority (exit 2). Otherwise a status ≥ 400 means exit 1. All other item statuses, including 202, mean exit 0. Check nested label statuses too. Strategy batch updates, pauses and resumes also exit 2 for missing results.

Use `feedback` for a bug, feature request or APM question. The agent shows the exact preview before asking for permission to send it to APM. Keep secrets and whole conversations out. The limit is 5 submissions per account per UTC day. Follow `reply_via` to read replies.

[CLI documentation](https://apm.fun/docs/openapi/cli-and-skills)

## Data

The Skill sends requests only to APM's own API at `https://api.apm.fun` (through `@apm-fun/cli`), using the account you sign in with. It reads your APM wallets, strategy tasks, orders, positions and performance, and writes the task settings and orders you ask for. APM keeps tasks and order history in your account until you delete them. OAuth tokens are stored on your machine and removed by `apm-fun logout`. Privacy policy: https://apm.fun/privacy
