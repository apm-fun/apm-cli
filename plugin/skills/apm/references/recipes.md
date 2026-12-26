# APM recipes

Prefix each command with `npx -y @apm-fun/cli@0.3.0`. For named tools inspect `schema <operation>` and use `call <operation> --json @args.json`. Read tool data under `response.data`. The CLI prints `task get` data under `task.data` and `task performance-many` results directly.

Use granted tools only. Mark missing checks **not checked** and stop before a write if a prerequisite is unavailable. On HTTP 429 wait for `Retry-After`. For feedback this is the daily limit. Do not retry automatically. The [Skill confirmation rules](../SKILL.md) apply to every write.

## 1. Daily review

1. Run `task performance-many --all --window 1d --sort window_realized_desc --limit 50`. Read each row in `columns` order. Report `batches`, missing analytics and missing fees by chain. Only tasks with fills appear. From this same result compare each task's lifetime `avg_buy_network_native` and `avg_buy_tip_native`, then the corresponding sell averages. Keep native units separate by chain.
2. Use `--limit 50` to keep the output short. The printed `summary` still covers every matching task across all batches, subject to reported data availability. For the day's laggards, run `task performance-many --all --window 1d --sort window_realized_asc --limit 50` as a second call. Do not add the two summaries together. Keep lifetime PnL separate from `window_realized_pnl_usd`, which covers sales since 00:00 UTC at lifetime average cost and excludes changes in open holdings. Show fees separately. Treat null as unknown.
3. Inspect leaders, laggards and unusual fees or fills with `task trades <id> --since <UTC-midnight-RFC3339>`. Page through settled trades and explain outliers using those fills.

## 2. Execution diagnosis

1. Get the task, token and time. Read `task get <id>` for status, run state, engine sync, mode and `spec_hash`. After an edit, match the saved version and check `sync_state` with `task list`. Only `synced` confirms it. Report `failed` immediately with `sync_error`. Check `getStrategyAccountBuyPause`. A buy pause allows sells and exits to continue.
2. Call `getStrategyTaskSignalCounts` with `path.id` and `query.window="7d"`. Check live counts, the breakdown and staleness. Counts exclude paper signals. Page through `listStrategyTaskSignalRecords` to the event and inspect `decision.outcome`, `reason` and condition nodes.
3. Compare `decision.spec_hash` with the task hash. If they differ or the current hash is missing, run `task version <id> <spec_hash>` with the **signal's** hash. If it is absent or the lookup returns 404, report the evidence gap. Never substitute current settings. Use `task versions <id>` for context and page with `listStrategyTaskVersions` if needed. A configuration can recur.
4. Check `listStrategyTaskEvents` for pauses, risk stops and sync failures at that time. Check `task orders <id>` for rejects and fills. Distinguish no signal, a skip, a rejection, a paper proposal and an unfilled order.
5. Use `listStrategyTaskVenueExclusions` with `query.taskId` for the last 24 hours. Currently selected venues are omitted. For a known successful swap in the last seven days, use `getBlockXray` with `query.chain`, `query.tx` and `query.scope="same_token"`. A 404 alone cannot explain a missed buy.

## 3. Account check-up

1. Check `listWallets` and page through `listBalances` for each chain. Distinguish unavailable wallets or unknown balances from measured zeros.
2. Read `getStrategyAccountBuyPause`, then `getStrategyAccountFailGuard` for the consecutive failure threshold and time window. Compare configured and applied revisions in `getStrategyAccountRules` per strategy chain.
3. Follow every cursor with `task list --full`. Report account-wide issues first, then stopped tasks, buy pauses, low funding and sync errors by chain and wallet. Separate intentional pauses from failures. Leave settings unchanged.

## 4. Fees and slippage

1. Use the same UTC window (`1d`, `7d` by default, or `30d`) throughout. Call `getAccountTradeCosts` with `query.chain` and `query.range`. Omit both wallet filters for all enabled wallets. Report platform, network and tip totals and separate manual and task fill counts. Only if the chain exceeds 100 wallets, use `listWallets` to identify enabled addresses and repeat the cost query in disjoint sets of up to 100.
2. For each chain in use, run `task performance-many --all --chain <chain> --window <w> --sort avg_buy_tip_desc --limit 50` with the window from step 1, so the rows are ranked by buy tip in that chain's native coin instead of by PnL. Use the core rows to compare per-fill network fee and tip averages for buys and sells, plus `total_fees_usd`. Only for outliers, call `queryStrategyTaskPerformance` with their `task_ids`, `fields: "full"` and the same window to compare lifetime `fees` with `window_fees`. Flag unavailable analytics and fees. Compare only USD across chains. Show fees separately without deducting them again. Window realized PnL uses lifetime average cost and excludes changes in open holdings.
3. If the detail response is truncated, fetch only the remaining outlier IDs in disjoint `task_ids` batches no larger than the row limit (default 30 for full). Sort the combined rows locally. The original summary already includes all available rows for its selection. Do not add the detail summaries to it.
4. Inspect `task get <id>` for outliers, including buy and sell slippage limits, units, tiers and execution settings. For speed-first forward wallet copies, use `getCopyTradeSlippageAdvice` with `body.chain` and `body.leaders`. Explain how estimated fill rates over the trailing seven days vary with slippage. Distinguish configured limits from realized slippage.

## 5. Position protection check

1. Page through `listBalances` by chain. For `listPositions` pass one enabled address at a time in `query.wallets` because the response aggregates addresses. Include disabled addresses only for Arc history. Follow all cursors and flag missing or stale values.
2. Page through `listTokenTaskExits` by chain and token. Match active exit amounts and triggers to holdings. Check manual stops with `listAccountOpenOrders` per chain.
3. Check enabled `listAutoSellTasks` rules for future buys and wallet coverage. Reconcile `listAutoSellTaskProtectionOrders` with exits already counted. Existing orders can survive a pause. Show overlaps and uncovered amounts by chain, wallet and token without double counting. Never place or cancel orders during this check.

## 6. Paper-mode trial run

1. Ask for chain and kind. **Pump and FOMO callouts are live only.** Stop for these kinds. Never substitute live trading. Get `task example --chain <chain> --kind <kind>`, then check `listWallets` and confirm the wallet.
2. Fill the example request, set `spec.mode="paper"` and `spec.enabled=false`, then run `task validate --json @draft.json`. Resolve issues and show warnings. After confirmation use `task create --json @draft.json` with the same draft. Retain the task ID and ETag. Reuse the same idempotency key for retries of this creation.
3. Verify paused paper mode with `task get <id>`. Recap saved chain, wallet, target, amount and slippage. Get explicit confirmation before `task resume <id> --if-match '<etag>'` with the quoted ETag. Recheck mode, engine sync and run state. Report pending or failed sync.
4. Inspect `listStrategyTaskSignalRecords` for `decision.mode`, `decision.proposed_order` and rejection reasons. Say when there are no signals. Paper proposals are simulations.

## 7. Cross-wallet asset summary

1. Page through `listBalances` by chain. Report native units separately, distinguishing unavailable balances from zeros.
2. Page through `listPositions` in disjoint sets of up to 50 enabled wallet addresses per chain, comma-separated in `query.wallets`. Include disabled addresses only for Arc history. Group by chain and token address. Count `total_wallet_value_usd` once per set across all pages.
3. Add **only USD valuations** across chains. EVM totals exclude native coins. Show those balances separately and mark missing or stale prices and incomplete totals.
