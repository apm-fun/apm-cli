# APM

Agent Skill for [APM](https://apm.fun): configure 24/7 on-chain strategy tasks (wallet copy trading, sniping, X and Pump.fun callouts) on Solana, BSC and Robinhood Chain, inspect their trades, orders, positions and performance, and place or cancel spot orders.

The Skill drives the `@apm-fun/cli` npm package, which signs in to your APM account with OAuth in the browser. Strategy tasks run on APM servers and keep trading after the agent session ends.

## Install

```text
/plugin install apm-fun --marketplace apm-fun/apm-cli
```

## Use

Ask Claude things like "show my APM copy-trading tasks", "how did my sniper task perform this week", or "pause every task labelled test". Trading actions ask for confirmation and need the trading scopes you grant at login.

Documentation: https://apm.fun/docs/openapi/cli-and-skills
