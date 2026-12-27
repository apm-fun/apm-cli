# Strategy Tasks Reference

Supported chains: `solana`, `bsc`, `robinhood` and `hyperliquid` (copy tasks only).
Example kinds for the first three chains: `wallet_copy`, `snipe`, `x_callout`, `pump_callout`, `fomo_callout`.

## Create and Start on Solana, BSC and Robinhood

1. Get a server-maintained template via `listStrategyTaskExamples` (always `enabled: false`):
   ```bash
   npx -y @apm-fun/cli@0.3.0 task example --chain solana --kind wallet_copy
   ```
   `task example` returns an envelope (`{ status, headers, response }`); take one example's `request` object as your draft JSON.
2. Check available wallets so the user chooses which wallet funds the task:
   ```bash
   npx -y @apm-fun/cli@0.3.0 call listWallets
   ```
3. Validate the draft via `validateStrategyTask` (no DB write, no Kafka event):
   ```bash
   npx -y @apm-fun/cli@0.3.0 task validate --json @draft.json
   ```
4. Create the task via `createStrategyTask` (always created paused; prints `idempotency_key`, or pass `--idempotency-key <key>` when retrying):
   ```bash
   npx -y @apm-fun/cli@0.3.0 task create --json @draft.json
   ```
5. Read the current ETag (`etag` in the CLI output), recap chain, wallet, target/signal, amounts, slippage, and risk limits, and only after explicit confirmation start it:
   ```bash
   npx -y @apm-fun/cli@0.3.0 task get <task_id>
   npx -y @apm-fun/cli@0.3.0 task resume <task_id> --if-match "<etag>"
   ```

## fomo.family Callouts (`fomo_callout`)

`task example --chain <solana|bsc|robinhood> --kind fomo_callout` returns a buy task on the fomo.family thesis callout feed: `on` is one `social_mention` trigger with the single source `{ "platform": "fomo", "source_id": "thesis" }` (it cannot mix with other sources), and `when.all` starts with `signal.author` `in` the callers to follow.

- Replace the placeholder in `spec.strategies.0.entries.0.when.all.0.v` with 1–200 callers as `{ "handle": "<handle or fomo.family profile link>" }`. Every entry needs this list.
- On `task validate` / `task create` the server resolves each handle to the caller's stable user ID (renames do not change who is followed). `pump_caller_not_found` means an unknown handle; `pump_caller_lookup_failed` means the lookup failed, retry later. Nothing is saved in either case.
- Live mode only, on `solana`, `bsc` and `robinhood`, with market and limit buys.
- Optional caller conditions: `signal.author` `nin`, `caller.cost_basis_usd`, `caller.holding_usd` (a direct child of the root `all`), `caller.hold_sec`, `signal.caller_rank`. Pump.fun-only caller leaves and `signal.text` are rejected. Read `schema createStrategyTask` for the full rules.
- Recap the callers, chain, wallet, buy amount, slippage and conditions before resuming.

This is not FOMO-handle copy trading (copying a FOMO user's own trades), which uses `createCopyTradeConfig` (see [exceptions](exceptions.md)).

## Hyperliquid copy tasks

Hyperliquid tasks do not support sharing, templates, backtests or cross-chain strategies.

Use the same StrategyTask tools. There is no `task example --chain hyperliquid`. Start with this trimmed task spec. Set `wallet_id` to the `account_id` and `address` to the `address` from `getPerpAccount`, and replace the leader addresses. Use exactly one [HL account](hyperliquid.md) wallet, one strategy, one entry, one `wallet_trade` trigger with `side: "buy"` and leader 0x addresses in `targets`, and only `copy` in `do`.

```json
{
  "schema": "apm.task/2",
  "name": "HL perp copy",
  "chain": "hyperliquid",
  "market_type": "perp",
  "signal_venue": "hyperliquid",
  "exec_venue": "hyperliquid",
  "mode": "live",
  "enabled": false,
  "exec": {},
  "wallets": [{"wallet_id": "hl_w_01", "address": "0x1111111111111111111111111111111111111111"}],
  "strategies": [{
    "id": "s1",
    "entries": [{
      "id": "copy_perp",
      "on": [{"kind": "wallet_trade", "side": "buy", "targets": ["0x2222222222222222222222222222222222222222"]}],
      "do": {
        "copy": {
          "sizing": {"mode": "equity_ratio", "budget_usd": "2000"},
          "price_protection_pct": "1.5",
          "slippage_pct": "0.5"
        }
      }
    }]
  }]
}
```

Set `market_type` to `perp` or `spot`. Require `price_protection_pct`, `slippage_pct` and one `sizing` object in `do.copy`:

- `{"mode":"equity_ratio","budget_usd":"2000"}` (minimum budget 10 USD)
- `{"mode":"fixed_multiple","multiple_pct":"50"}`
- `{"mode":"fixed_notional","notional_usd":"100"}`

Optional `do.copy` settings:

- `existing_positions` (`only_new|sync_now`), `open_limit_wait_sec` (0–300) and `on_leader_removed` (`close|keep_manual`).
- Perps only: `reverse`, either `leverage_max` or `leverage_fixed` (1–100), and `margin_mode` (`cross|isolated`). Manual orders and copy tasks share leverage and margin mode per account and coin.
- `caps` (`per_token_usd`, `task_usd` of at least 10, `wallet_usd`), `take_profit_pct`, `stop_loss_pct` and `drawdown_stop` (`amount_usd`, `close`).
- Spot only: `follow_transfer_out`.

Put the spec above under the top-level `spec` key in `draft.json`. Use `copytrade:read`, `copytrade:write` or `copytrade:delete` as appropriate.

1. **Always run `npx -y @apm-fun/cli@0.3.0 task validate --json @draft.json` first.** Check `response.data.valid` even on exit 0. The server decides which fields it accepts. If rejected, show the issues and stop. Never substitute another chain.
2. Recap the account, market, leaders, sizing, leverage mode, margin mode, reverse, caps, price protection and slippage. Get confirmation, then create paused with `npx -y @apm-fun/cli@0.3.0 task create --json @draft.json`.
3. Read `task get <task_id>`, confirm the live settings again and run `npx -y @apm-fun/cli@0.3.0 task resume <task_id> --if-match "<etag>"` only after approval.

For existing tasks use the patch, pause, resume and delete commands below, or select `--chain hyperliquid` for batch previews. `patch-many` uses the same draft validation, so check `invalid` for rejected tasks.

**Ask the user how to stop a running HL task.** Run `task pause <task_id> --if-match "<etag>"` with their explicit choice of `--keep-position` or `--close-position`. Omitting both returns `400 validation_error` with `close_position_required` in the details. Explain that keeping positions turns them into **manual holdings**: the task stops managing them for good, even after a resume. `pause-many` always does this. If the user may close them later, note the task's share in `getPerpOverview` **before** pausing.

**Never pause a running HL task just to edit it.** Patch it directly. To stop new opens while the task keeps following reductions and closes, use `call setStrategyTaskBuyPause --json '{"path":{"id":"<task_id>"},"body":{"paused":true}}'` (`false` to undo) instead of `task pause`.

Deleting a running task returns `409 task_must_stop_before_delete`. Pause it, read the new ETag, then delete it.

**Check HL results separately.** `task performance`, `task positions` and `task performance-many` cover Solana, BSC and Robinhood only. `task performance-many --all` silently omits HL tasks, as do queries by label or IDs. For [HL results](hyperliquid.md), use `getPerpOverview` for per-task position shares and `listPerpCopyRecords` for execution records. For fills, use `listPerpAccountFills` and inspect `task_splits`. `task trades` does not cover HL.

## Safe Patching and State Transitions (`--if-match`)

`patch`, `pause`, `resume`, and `delete` all require `--if-match <etag>` from `task get` and never re-read automatically:

```bash
npx -y @apm-fun/cli@0.3.0 task get <task_id>
npx -y @apm-fun/cli@0.3.0 task patch <task_id> --if-match "<etag>" --json '{"name":"Updated Name"}'
npx -y @apm-fun/cli@0.3.0 task pause <task_id> --if-match "<etag>" --keep-position
npx -y @apm-fun/cli@0.3.0 task delete <task_id> --if-match "<etag>"
```

- Before editing a running task on Solana, BSC or Robinhood, pause it and re-read until paused with `engine.sync_state=synced`. Report sync failure. Name-only or label-only edits can skip the pause. Patch running [HL tasks](#hyperliquid-copy-tasks) without pausing, then re-read until synced.
- Send **only the changed fields** to `task patch` (`updateStrategyTask`; RFC 7386 Merge Patch; `null` removes a field).
- On `412 Precondition Failed`: re-run `task get`, show the diff to the user, and re-confirm before retrying with the new ETag.
- `labels` are not covered by ETag versioning. Only include `labels` when the user explicitly asks to change them, and show the full replacement first.
- Use `--keep-position` on `pause` to leave positions open (`close_position: "false"`). On chains other than HL, omitting both flags has the same effect.
- Use `--close-position` on `pause` or `delete` to request closing the task's positions (`close_position: "true"`). Get **separate confirmation** first. Exit 0 means the request was accepted: verify the closing fills.
- **`pause --close-position` closes positions only when it stops a running task.** On a task that is already paused, including by `pause-many` or `--keep-position`, it returns exit 0 and closes nothing. To close positions afterwards, confirm the size with the user and place an [order](orders.md): `order sell` on Solana, BSC and Robinhood or for HL spot. For an HL perp, use the opposite side with `size` and `reduce_only: true`. Avoid `close_percent: 100` when manual holdings or other tasks share the coin.

## Change, Pause or Resume Many Tasks (`patch-many`, `pause-many`, `resume-many`)

```bash
npx -y @apm-fun/cli@0.3.0 task patch-many --set <path>=<value> [--set ...] (--label <label> | --chain <chain> | --ids <id,id> | --all) [--apply]
npx -y @apm-fun/cli@0.3.0 task pause-many (--label <label> | --chain <chain> | --ids <id,id> | --all) [--apply]
npx -y @apm-fun/cli@0.3.0 task resume-many (--label <label> | --chain <chain> | --ids <id,id> | --all) [--apply]
```

`--set` takes a dotted path inside the task spec (as `task get` shows it, array positions as numbers) and a value: JSON when it parses, text otherwise. Repeat `--set` to change several fields at once.

```bash
npx -y @apm-fun/cli@0.3.0 task patch-many --label alpha --set exec.buy.fee.slippage_bps=1500
npx -y @apm-fun/cli@0.3.0 task patch-many --chain solana --set strategies.0.entries.0.do.buy.sizing.amount=0.2 --apply
```

1. Run **without `--apply`** first. Nothing changes. `tasks` shows `before` and `after` for every field of every affected task; `skipped` lists tasks that already have the values or do not have that path; `invalid` lists tasks the server would reject, with the reason.
2. Show the list to the user and get explicit confirmation. For `patch-many`, running tasks are paused, changed, then resumed, and resuming starts a new run (follow counts, loss streaks and creator counts reset). Running HL tasks are changed in place without a pause. For `resume-many`, say plainly that every listed task starts automated real-money trading.
3. Rerun with `--apply`. Values are checked with the server before a task is touched, so a bad value never pauses anything. If a change is rejected after a running task was paused, the task is resumed unchanged.
4. A path that exists in only some tasks changes only those tasks. `--set` cannot change `enabled`; use `pause-many` and `resume-many`. `pause-many` never closes positions. On HL it turns them into manual holdings: say so, or stop those tasks one by one with the user's choice.
5. `pause-many --apply` sends running tasks to `batchPauseStrategyTasks` in groups of up to 100. It uses the listed version as a quoted ETag (version 7 becomes `"7"`). An older gateway without that operation returns an error.
6. Inspect every item in the raw response. For any `call` operation that succeeds at the tool level with HTTP 200, a nonempty `response.data.results` array with numeric `status_code` on every item determines the exit code. Any `code="unknown"` or status ≥ 500 takes precedence with exit 2. Otherwise any status ≥ 400, including `version_conflict` (412), gives exit 1. The rest give exit 0, including 202. Missing requested items in `batchPauseStrategyTasks` or `batchResumeStrategyTasks` also give exit 2. Re-read affected tasks before deciding whether to retry. A raw pause item with `close_position=true` requires separate confirmation. Verify closes with [HL fills and position shares](#hyperliquid-copy-tasks) or, on other chains, filled sell orders in `task orders <id>`.

## Change the Execution Wallet on Many Tasks (`task swap-wallet`)

For custodial wallets, this replaces execution wallet `--from` with `--to` on every task that uses it (all task kinds, including tasks created on the web or through the legacy copy-trade and sniper configs). `--to` must be one of the user's custodial wallets on the same chain; EVM wallets exist once per EVM chain. HL copy tasks use the HL account wallet. Do not substitute a custodial wallet for it.

```bash
npx -y @apm-fun/cli@0.3.0 task swap-wallet --from <old_address> --to <new_address> [--chain <chain>] [--label <label>]
npx -y @apm-fun/cli@0.3.0 task swap-wallet --from <old_address> --to <new_address> --apply
```

1. Run it **without `--apply`** first. It changes nothing and lists each affected task with `running`, `open_positions`, `wallets_before` and `wallets_after`.
2. Show that list to the user and get explicit confirmation. Point out:
   - **Running tasks are paused, changed, then resumed.** Wallets can only be edited while a task is paused. Positions stay open during the pause. Resuming starts a new run, so follow counts, loss streaks and creator counts reset.
   - **Tokens the old wallet still holds stay there.** Take-profit, stop-loss and trailing-stop orders already placed keep working for the old wallet. Follow-sell stops for it: when the copied wallet sells later, only the new wallet sells. For tasks with `open_positions > 0`, ask the user whether to sell those positions first.
3. Rerun with `--apply`. Each task gets one result: `changed`, `changed_left_paused` (wallet changed but resume was rejected; the task stays paused), `failed` (`task_state` says whether it was left paused), `skipped`, or `unknown`.
4. Exit code `1` means at least one task failed; `2` means at least one outcome is unknown. Check those tasks with `task get <task_id>` and resume paused ones with `task resume` after the user confirms.
5. To undo a swap, run it the other way round with `--label` or `--chain` to limit the scope. Reversing `--from` and `--to` without a filter also moves tasks that used the new wallet before the swap; say so before the user confirms.

## List and Inspect Results

```bash
npx -y @apm-fun/cli@0.3.0 task list [--label <label>] [--limit <n>] [--cursor <c>] [--full]
npx -y @apm-fun/cli@0.3.0 task trades <task_id> [--page <n>] [--limit <n>] [--outcome <success|failed|filtered>] [--since <rfc3339>]
npx -y @apm-fun/cli@0.3.0 task orders <task_id> [--limit <n>] [--cursor <c>]
npx -y @apm-fun/cli@0.3.0 task positions <task_id>
npx -y @apm-fun/cli@0.3.0 task performance <task_id>
npx -y @apm-fun/cli@0.3.0 task performance-many (--ids <id,id> | --label <label> | --group <id> | --all) [--chain <chain>] [--window <1d|7d|30d>] [--sort <sort>] [--limit <n>]
npx -y @apm-fun/cli@0.3.0 task versions <id>
npx -y @apm-fun/cli@0.3.0 task version <id> <spec_hash>
```

`task list` prints a short summary per task (`task_id`, `name`, `chain`, `status`, `version`, `spec_hash` when available, `run_state`, `run_reason`, `labels`, `updated_at`) plus `next_cursor`. Read one task's full spec and ETag with `task get <task_id>`; use `task list --full` only when you need every spec at once.

### Compare tasks

Choose one selector. `--ids` deduplicates explicit IDs, including deleted tasks. Only `--label` and `--all` page through the task list. For `--group`, the server includes current and recently removed members in one query. Each `queryStrategyTaskPerformance` read requests up to 2,000 core rows for one analytics charge. Read rows using `columns`. Only tasks with fills appear. Check `batches`, `degraded`, `analytics_available` and `fees_available`. Missing analytics omit rows for the affected chain and batch. Missing fees leave rows with null fees. Mark incomplete totals.

The default window is seven UTC calendar days including today. Window realized PnL uses lifetime average cost and excludes changes in open holdings. Report fees separately. The CLI combines disjoint batch summaries before the display limit. Omit `--limit` for all rows. Use `pnl_abs_desc` (default), `pnl_desc`, `pnl_asc`, `window_realized_desc`, `window_realized_asc` or `avg_buy_tip_desc`. Compare native tips within a chain.

### Inspect historical configurations

`task versions <id>` returns the newest 20 distinct configurations in `response.data.items`. Continue with `call listStrategyTaskVersions` using `path.id` and the previous `response.data.next_cursor` as `query.cursor`. Historical versions describe first use. For backfilled entries the version and time are upper bounds. Always use the current ETag for writes.

When a signal's `decision.spec_hash` differs from the current hash or the current hash is unavailable, use `task version <id> <spec_hash>` with that signal hash. A missing hash or 404 leaves the historical configuration unverified. See [execution diagnosis](recipes.md#2-execution-diagnosis).
