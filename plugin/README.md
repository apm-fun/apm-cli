# APM

Agent Skill for [APM](https://apm.fun): configure 24/7 on-chain strategy tasks (wallet copy trading, sniping, X, Pump.fun and fomo.family callouts) on Solana, BSC and Robinhood Chain, inspect their trades, orders, positions and performance, and place or cancel spot orders.

The Skill drives the `@apm-fun/cli` npm package, which signs in to your APM account with OAuth in the browser. Strategy tasks run on APM servers and keep trading after the agent session ends.

## Install

Claude Code:

```text
/plugin install apm-fun --marketplace apm-fun/apm-cli
```

Cursor: install **APM** from the Cursor Marketplace.

## Use

Ask your agent things like "show my APM copy-trading tasks", "how did my sniper task perform this week", or "pause every task labelled test". Trading actions ask for confirmation and need the trading scopes you grant at login.

Documentation: https://apm.fun/docs/openapi/cli-and-skills

## Data

The Skill sends requests only to APM's own API at `https://api.apm.fun` (through `@apm-fun/cli`), using the account you sign in with. It reads your APM wallets, strategy tasks, orders, positions and performance, and writes the task settings and orders you ask for. APM keeps tasks and order history in your account until you delete them. OAuth tokens are stored on your machine and removed by `apm-fun logout`. Privacy policy: https://apm.fun/privacy
