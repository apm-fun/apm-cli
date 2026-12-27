# Hyperliquid Reference

Check `npx -y @apm-fun/cli@0.3.0 status`. Use `portfolio:read` for account and funding reads and add `portfolio:write` for account opening, deposits and withdrawals. Find Hyperliquid operations with `npx -y @apm-fun/cli@0.3.0 ops Perp`.

Inspect `schema <op>` first. Pass the full MCP argument object (`{ path, query, headers, body }`) to `call`, including only the parts the schema accepts. Replace placeholders and example amounts with confirmed values. Use [order commands](orders.md#hyperliquid) for placements and cancellations.

On `429 perp_upstream_busy`, the shared HL read budget is exhausted. Account limits use `rate_limited`. Wait the number of seconds in `headers.retry-after`, then retry the read once. Do not loop. A 429 on `getPerpDeposit` or `getPerpWithdrawal` tells you nothing about the transfer. **Retry only the status read. Never resend the transfer.**

## Account

Run `npx -y @apm-fun/cli@0.3.0 call getPerpAccount`. Note the returned `account_id` (for `/v1/perp` calls and as the copy task `wallet_id`) and `address` (the HL master wallet for orders and the copy task `address`). If `data` is `null`, inspect `npx -y @apm-fun/cli@0.3.0 schema openPerpAccount`.

Before calling `openPerpAccount`, explain that the user owns the Privy wallet and can export its private key on the website. Warn the user that **only their login protects funds in the HL account**. Anyone with access to that login can move funds out without APM verification codes or waiting periods. The user authorizes three things:

1. APM's trading agent may trade, cancel and set leverage. It cannot withdraw.
2. APM may charge a platform fee up to 1%.
3. APM may transfer USDC to the APM settlement address.

Show this fee note **verbatim** in the user's language:

- 中文：「现在不收平台费。以后预计永续约 0.05%、现货卖出约 0.1%。授权的 1% 只是上限。」
- English: "No platform fee for now. Later, about 0.05% on perps and 0.1% on spot sells. The 1% you approve is only a cap."

**Get explicit confirmation**, then run `npx -y @apm-fun/cli@0.3.0 call openPerpAccount --json '{}'` to open or resume provisioning. For `409 perp_owner_login_required` or `perp_owner_login_server_issued`, ask the user to link a self-controlled login on the website first.

The account stays `receivable` until the first credited deposit activates it as `tradable`. The first deposit to a new address incurs a **1 USDC Hyperliquid activation fee**.

## Funding and overview

Check USDC balance, used and available funds, source chains and the activation fee with `getPerpFunding`. Use `getPerpOverview` for balances, perp positions with per-task shares, spot balances and open orders.

```bash
npx -y @apm-fun/cli@0.3.0 call getPerpFunding --json '{"path":{"account_id":"<account_id>"}}'
npx -y @apm-fun/cli@0.3.0 call getPerpOverview --json '{"path":{"account_id":"<account_id>"}}'
```

For `getPerpOverview` and `getPerpTrader`, use top-level `account_value_usdc` for USDC equity. It includes spot USDC and excludes other spot assets. Never add spot USDC again or use `margin_summary.account_value_usdc` for trader equity. Use `total_assets_usd` for total assets, including non-USDC spot assets and staked HYPE. Staked HYPE is unavailable for trading or withdrawal.

Both deposits and withdrawals require an authenticator bound for at least 72 hours and a linked security channel (login email or Telegram). The account must be free of freezes, locks and pending authenticator resets. Never ask the user for verification codes.

Generate and save one unique `request_id` and the parameters per transfer. On a retry, reuse that ID and identical parameters. Never generate a new ID for the same transfer. See [funding refusals](#funding-refusals) before retrying.

### Deposit

Check that withdrawals are enabled on the APM account. MCP deposits require no per-call code. Tell the user to deposit only what they plan to trade.

Confirm the source chain, owned custodial wallet, native amount and destination HL account explicitly. This moves real funds immediately via Relay. Use SOL for `solana`, BNB for `bsc` or ETH for `robinhood`. Check status until credited.

```bash
npx -y @apm-fun/cli@0.3.0 schema createPerpDeposit
npx -y @apm-fun/cli@0.3.0 call createPerpDeposit --json '{"body":{"request_id":"<deposit_key>","account_id":"<account_id>","chain":"solana","wallet":"<source_wallet>","amount":"0.5"}}'
npx -y @apm-fun/cli@0.3.0 call getPerpDeposit --json '{"path":{"deposit_id":"<deposit_id>"}}'
```

### Withdrawal

APM withdrawal access need not be enabled. Confirm the HL account, USDC amount, destination chain (`solana|bsc|robinhood`) and recipient explicitly.

- Use the owner's active APM wallets directly once any 24-hour hold after creation, import or reactivation ends. Eligible first wallets and existing wallets without a hold can receive immediately.
- Every other address, including a wallet still on hold, must be on the active destination whitelist. Have the owner add it on the website under **Wallets → Withdraw → Addresses**. New entries take effect after 3 hours. Older single-channel entries retain their 24-hour wait.

Give the owner the returned `sign_url`. On the website they verify a recent login, enter an authenticator code and, for large amounts, a trusted channel code, then sign within the signing window. Nothing moves before signing. Check status before reporting completion.

```bash
npx -y @apm-fun/cli@0.3.0 schema createPerpWithdrawal
npx -y @apm-fun/cli@0.3.0 call createPerpWithdrawal --json '{"body":{"request_id":"<withdrawal_key>","account_id":"<account_id>","chain":"bsc","recipient":"<recipient>","amount_usdc":"25"}}'
npx -y @apm-fun/cli@0.3.0 call getPerpWithdrawal --json '{"path":{"withdrawal_id":"<withdrawal_id>"}}'
```

### Funding refusals

On the **first attempt** at `createPerpDeposit` or `createPerpWithdrawal`, the 403/409 refusals below mean no funds moved. No withdrawal request was created. Deposits are checked twice. A refusal before quoting creates nothing, but a refusal before dispatch can leave a `quoted` deposit.

Treat **every other error** (including any `5xx`) and **any refusal on a retry** as an unknown outcome, even on exit 1. Check `getPerpDeposit` or `getPerpWithdrawal`, or retry with the same `request_id` and parameters.

Have the user resolve account issues on the website under **Settings → Security** or the destination whitelist. Never bypass a refusal.

| HTTP | Code | Action |
| --- | --- | --- |
| 403 | `perp_withdrawal_not_enabled` | Deposit only. Wait for withdrawal access. |
| 403 | `perp_withdraw_security_frozen` | Unfreeze withdrawals. If someone else used the account, contact APM support first. |
| 409 | `perp_authenticator_not_bound`, `perp_two_factor_required` | Bind an authenticator. |
| 409 | `perp_withdraw_security_cooling` | Wait for the security period to end. |
| 409 | `perp_withdraw_security_locked` | Wait for the temporary lock to clear. |
| 409 | `perp_authenticator_reset_pending` | Cancel the reset or rebind the authenticator. |
| 409 | `perp_security_channel_required` | Link a security channel. |
| 409 | `perp_destination_not_whitelisted` | Withdrawal only. Add the confirmed recipient. |
| 409 | `perp_destination_not_active` | Withdrawal only. Wait for activation. |
| 503 | `perp_withdraw_security_unavailable` | Wait for `headers.retry-after` before retrying. |

## Markets, traders and account history

Use `portfolio:read` for all ten tools. For the leaderboard and both stats calls, set `query.window` to `day|week|month|allTime` (default `month`). If either stats call returns `fills_truncated: true`, tell the user that only the latest 2,000 fills are included and totals for the window are incomplete.

**Markets and leaderboard.** Call `listPerpMarkets` without arguments for active perps on the main and builder DEXs, including mark and oracle prices, 24h change, hourly funding, open interest, 24h volume and leverage limits. Rank traders with `listPerpLeaderboard`. Set `sort` to `pnl|roi|vlm|accountValue` (default `pnl`) and `dir` to `desc|asc` (default `desc`). Use `search` for a case-insensitive match within an address or display name (up to 128 characters). Page with a zero-based `offset` (default 0) and `limit` (1–100, default 50).

```bash
npx -y @apm-fun/cli@0.3.0 call listPerpMarkets
npx -y @apm-fun/cli@0.3.0 call listPerpLeaderboard --json '{"query":{"window":"week","sort":"roi","dir":"desc","offset":0,"limit":20}}'
```

**Any trader.** Pass any public HL address (`0x` + 40 hex digits) as `path.address`. Use `getPerpTrader` for positions, spot balances, open orders, margin summary and portfolio history across time windows. On the leaderboard and trader profile, `copiers` counts running APM copy tasks following the address. Use `getPerpTraderStats` for realized PnL, daily results, fees, volume, maximum drawdown, annualized Sharpe ratio, long/short bias and ROI based on the first positive portfolio value in the window.

Use `listPerpTraderFills` for trades and `listPerpTraderFunding` for funding payments. For these and the corresponding account calls, pass `query.start_ms` (≥ 0) and optionally `query.end_ms` (positive and ≥ `start_ms`). Use inclusive Unix timestamps in milliseconds. Both fills tools return up to 2,000 fills per call. Pass a non-null `next_start_ms` as `query.start_ms` for the next page.

```bash
npx -y @apm-fun/cli@0.3.0 call getPerpTrader --json '{"path":{"address":"<HL_address>"}}'
npx -y @apm-fun/cli@0.3.0 call listPerpTraderFills --json '{"path":{"address":"<HL_address>"},"query":{"start_ms":1735689600000,"end_ms":1735775999999}}'
npx -y @apm-fun/cli@0.3.0 call listPerpTraderFunding --json '{"path":{"address":"<HL_address>"},"query":{"start_ms":1735689600000}}'
npx -y @apm-fun/cli@0.3.0 call getPerpTraderStats --json '{"path":{"address":"<HL_address>"},"query":{"window":"week"}}'
```

**Your account.** Pass the `account_id` from `getPerpAccount` as `path.account_id`. Expect `404 not_found` for a missing account and `409 perp_account_not_ready` if the account is not ready. Use `listPerpAccountFills` for each fill's `source` (`manual|copy|tpsl|other_frontend`) and `task_splits`. Use `listPerpAccountFundingPayments` for funding allocations by task and the `manual_usdc` remainder. Use `getPerpAccountStats` for the same metrics as trader stats, with ROI based on APM net deposits (credited deposits minus completed withdrawals).

Use `listPerpAccountTransfers` for deposits, withdrawals and transfers from APM (`origin: "apm"`) and external sources (`origin: "external"`), newest first. Set `limit` to 1–100 (default 50). Pass a non-null `next_before_ms` as `query.before_ms` to fetch earlier transfers, excluding that timestamp.

```bash
npx -y @apm-fun/cli@0.3.0 call listPerpAccountFills --json '{"path":{"account_id":"<account_id>"},"query":{"start_ms":1735689600000}}'
npx -y @apm-fun/cli@0.3.0 call listPerpAccountFundingPayments --json '{"path":{"account_id":"<account_id>"},"query":{"start_ms":1735689600000}}'
npx -y @apm-fun/cli@0.3.0 call listPerpAccountTransfers --json '{"path":{"account_id":"<account_id>"},"query":{"limit":20}}'
npx -y @apm-fun/cli@0.3.0 call getPerpAccountStats --json '{"path":{"account_id":"<account_id>"},"query":{"window":"week"}}'
```

## Leverage

Require `orders:leverage` and **separate explicit confirmation** of wallet, coin, whole-number leverage (at least 1) and margin mode (`cross|isolated`). The change applies immediately to the entire account on that coin, including open positions, manual orders and every copy task.

```bash
npx -y @apm-fun/cli@0.3.0 schema updateHLLeverage
npx -y @apm-fun/cli@0.3.0 call updateHLLeverage --json '{"body":{"wallet":"<HL_address>","coin":"BTC","leverage":2,"margin_mode":"isolated"}}'
```

Check `status` for `applied` or `rejected` with `error_code`. For `AGENT_NOT_AUTHORIZED`, follow the [order guidance](orders.md#hyperliquid). Treat `502 EXECUTOR_UNAVAILABLE` as unknown.

## Copy records

Use `copytrade:read` for [HL copy tasks](strategy-tasks.md#hyperliquid-copy-tasks). Omit `kind` for all records or filter by `sync|unfollowed|warning|quality`. Pass the previous `next_before_ms` as `query.before_ms` for the next page.

```bash
npx -y @apm-fun/cli@0.3.0 call listPerpCopyRecords --json '{"path":{"task_id":"<task_id>"},"query":{"kind":"warning","limit":20}}'
```
