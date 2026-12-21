# Hyperliquid Reference

Check `npx -y @apm-fun/cli@0.2.0 status`. Use `portfolio:read` for account and funding reads and add `portfolio:write` for account opening, deposits and withdrawals. Find Hyperliquid operations with `npx -y @apm-fun/cli@0.2.0 ops Perp`.

Inspect `schema <op>` first. Pass the full MCP argument object (`{ path, query, headers, body }`) to `call`, including only the parts the schema accepts. Replace placeholders and example amounts with confirmed values. Use [order commands](orders.md#hyperliquid) for placements and cancellations.

## Account

Run `npx -y @apm-fun/cli@0.2.0 call getPerpAccount`. Note the returned `account_id` (for `/v1/perp` calls and as the copy task `wallet_id`) and `address` (the HL master wallet for orders and the copy task `address`). If `data` is `null`, inspect `npx -y @apm-fun/cli@0.2.0 schema openPerpAccount`.

Before calling `openPerpAccount`, explain that the user owns the Privy wallet and can export its private key on the website. The user authorizes three things:

1. APM's trading agent may trade, cancel and set leverage. It cannot withdraw.
2. APM may charge a platform fee up to 1%.
3. APM may transfer USDC to the APM settlement address.

Show this fee note **verbatim** in the user's language:

- 中文：「现在不收平台费。以后预计永续约 0.05%、现货卖出约 0.1%。授权的 1% 只是上限。」
- English: "No platform fee for now. Later, about 0.05% on perps and 0.1% on spot sells. The 1% you approve is only a cap."

**Get explicit confirmation**, then run `npx -y @apm-fun/cli@0.2.0 call openPerpAccount --json '{}'` to open or resume provisioning. For `409 perp_owner_login_required` or `perp_owner_login_server_issued`, ask the user to link a self-controlled login on the website first.

The account stays `receivable` until the first credited deposit activates it as `tradable`. The first deposit to a new address incurs a **1 USDC Hyperliquid activation fee**.

## Funding and overview

Check USDC balance, used and available funds, source chains and the activation fee with `getPerpFunding`. Use `getPerpOverview` for balances, perp positions with per-task shares, spot balances and open orders.

```bash
npx -y @apm-fun/cli@0.2.0 call getPerpFunding --json '{"path":{"account_id":"<account_id>"}}'
npx -y @apm-fun/cli@0.2.0 call getPerpOverview --json '{"path":{"account_id":"<account_id>"}}'
```

For each deposit or withdrawal, generate a unique `request_id` once and save it with the parameters. Reuse that idempotency key and identical parameters on retry. Use a different key for each distinct transfer. Any error or `5xx` from `createPerpDeposit` or `createPerpWithdrawal` is an unknown outcome, even on exit 1: check `getPerpDeposit` / `getPerpWithdrawal` or retry with the same `request_id`. Never use a new key for it.

### Deposit

Confirm the source chain, owned custodial wallet, native amount and destination HL account explicitly. This moves real funds immediately via Relay. Use SOL for `solana`, BNB for `bsc` or ETH for `robinhood`. Check status until credited.

```bash
npx -y @apm-fun/cli@0.2.0 schema createPerpDeposit
npx -y @apm-fun/cli@0.2.0 call createPerpDeposit --json '{"body":{"request_id":"<deposit_key>","account_id":"<account_id>","chain":"solana","wallet":"<source_wallet>","amount":"0.5"}}'
npx -y @apm-fun/cli@0.2.0 call getPerpDeposit --json '{"path":{"deposit_id":"<deposit_id>"}}'
```

### Withdrawal

Confirm the HL account, USDC amount, destination chain (`solana|bsc|robinhood`) and recipient explicitly. Give the owner the returned `sign_url`. Nothing moves until the owner opens it on the website and signs within the signing window. Check status before reporting completion.

```bash
npx -y @apm-fun/cli@0.2.0 schema createPerpWithdrawal
npx -y @apm-fun/cli@0.2.0 call createPerpWithdrawal --json '{"body":{"request_id":"<withdrawal_key>","account_id":"<account_id>","chain":"bsc","recipient":"<recipient>","amount_usdc":"25"}}'
npx -y @apm-fun/cli@0.2.0 call getPerpWithdrawal --json '{"path":{"withdrawal_id":"<withdrawal_id>"}}'
```

## Markets, traders and account history

Use `portfolio:read` for all ten tools. For the leaderboard and both stats calls, set `query.window` to `day|week|month|allTime` (default `month`).

**Markets and leaderboard.** Call `listPerpMarkets` without arguments for active perps on the main and builder DEXs, including mark and oracle prices, 24h change, hourly funding, open interest, 24h volume and leverage limits. Rank traders with `listPerpLeaderboard`. Set `sort` to `pnl|roi|vlm|accountValue` (default `pnl`) and `dir` to `desc|asc` (default `desc`). Use `search` for a case-insensitive match within an address or display name (up to 128 characters). Page with a zero-based `offset` (default 0) and `limit` (1–100, default 50).

```bash
npx -y @apm-fun/cli@0.2.0 call listPerpMarkets
npx -y @apm-fun/cli@0.2.0 call listPerpLeaderboard --json '{"query":{"window":"week","sort":"roi","dir":"desc","offset":0,"limit":20}}'
```

**Any trader.** Pass any public HL address (`0x` + 40 hex digits) as `path.address`. Use `getPerpTrader` for positions, spot balances, open orders, margin summary and portfolio history across time windows. On the leaderboard and trader profile, `copiers` counts running APM copy tasks following the address. Use `getPerpTraderStats` for realized PnL, daily results, fees, volume, maximum drawdown, annualized Sharpe ratio, long/short bias and ROI based on the first positive portfolio value in the window.

Use `listPerpTraderFills` for trades and `listPerpTraderFunding` for funding payments. For these and the corresponding account calls, pass `query.start_ms` (≥ 0) and optionally `query.end_ms` (positive and ≥ `start_ms`). Use inclusive Unix timestamps in milliseconds. Both fills tools return up to 2,000 fills per call. Pass a non-null `next_start_ms` as `query.start_ms` for the next page.

```bash
npx -y @apm-fun/cli@0.2.0 call getPerpTrader --json '{"path":{"address":"<HL_address>"}}'
npx -y @apm-fun/cli@0.2.0 call listPerpTraderFills --json '{"path":{"address":"<HL_address>"},"query":{"start_ms":1735689600000,"end_ms":1735775999999}}'
npx -y @apm-fun/cli@0.2.0 call listPerpTraderFunding --json '{"path":{"address":"<HL_address>"},"query":{"start_ms":1735689600000}}'
npx -y @apm-fun/cli@0.2.0 call getPerpTraderStats --json '{"path":{"address":"<HL_address>"},"query":{"window":"week"}}'
```

**Your account.** Pass the `account_id` from `getPerpAccount` as `path.account_id`. Expect `404 not_found` for a missing account and `409 perp_account_not_ready` if the account is not ready. Use `listPerpAccountFills` for each fill's `source` (`manual|copy|tpsl|other_frontend`) and `task_splits`. Use `listPerpAccountFundingPayments` for funding allocations by task and the `manual_usdc` remainder. Use `getPerpAccountStats` for the same metrics as trader stats, with ROI based on APM net deposits (credited deposits minus completed withdrawals).

Use `listPerpAccountTransfers` for deposits, withdrawals and transfers from APM (`origin: "apm"`) and external sources (`origin: "external"`), newest first. Set `limit` to 1–100 (default 50). Pass a non-null `next_before_ms` as `query.before_ms` to fetch earlier transfers, excluding that timestamp.

```bash
npx -y @apm-fun/cli@0.2.0 call listPerpAccountFills --json '{"path":{"account_id":"<account_id>"},"query":{"start_ms":1735689600000}}'
npx -y @apm-fun/cli@0.2.0 call listPerpAccountFundingPayments --json '{"path":{"account_id":"<account_id>"},"query":{"start_ms":1735689600000}}'
npx -y @apm-fun/cli@0.2.0 call listPerpAccountTransfers --json '{"path":{"account_id":"<account_id>"},"query":{"limit":20}}'
npx -y @apm-fun/cli@0.2.0 call getPerpAccountStats --json '{"path":{"account_id":"<account_id>"},"query":{"window":"week"}}'
```

## Leverage

Require `orders:leverage` and **separate explicit confirmation** of wallet, coin, whole-number leverage (at least 1) and margin mode (`cross|isolated`). The change applies immediately to the entire account on that coin, including open positions, manual orders and every copy task.

```bash
npx -y @apm-fun/cli@0.2.0 schema updateHLLeverage
npx -y @apm-fun/cli@0.2.0 call updateHLLeverage --json '{"body":{"wallet":"<HL_address>","coin":"BTC","leverage":2,"margin_mode":"isolated"}}'
```

Check `status` for `applied` or `rejected` with `error_code`. Treat `502 EXECUTOR_UNAVAILABLE` as unknown.

## Copy records

Hyperliquid tasks do not support sharing, templates, backtests or cross-chain strategies.

Use `copytrade:read` for [HL copy tasks](strategy-tasks.md#hyperliquid-copy-tasks). Omit `kind` for all records or filter by `sync|unfollowed|warning|quality`. Pass the previous `next_before_ms` as `query.before_ms` for the next page.

```bash
npx -y @apm-fun/cli@0.2.0 call listPerpCopyRecords --json '{"path":{"task_id":"<task_id>"},"query":{"kind":"warning","limit":20}}'
```
