# Strategy Tasks Reference

Supported chains: `solana`, `bsc`, `robinhood`.
Example kinds: `wallet_copy`, `snipe`, `x_callout`, `pump_callout`, `fomo_callout`.

## Create and Start (Two-Step Safety)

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

## Safe Patching and State Transitions (`--if-match`)

`patch`, `pause`, `resume`, and `delete` all require `--if-match <etag>` from `task get` and never re-read automatically:

```bash
npx -y @apm-fun/cli@0.3.0 task get <task_id>
npx -y @apm-fun/cli@0.3.0 task patch <task_id> --if-match "<etag>" --json '{"name":"Updated Name"}'
npx -y @apm-fun/cli@0.3.0 task pause <task_id> --if-match "<etag>"
npx -y @apm-fun/cli@0.3.0 task delete <task_id> --if-match "<etag>"
```

- Send only the changed fields to `task patch` (`updateStrategyTask`, RFC 7386 Merge Patch). `null` removes a field.
- Show the chain, task and old and new values. Get confirmation before editing. Edit running tasks directly so they keep trading. Change shared settings on the group only.
- Re-read with `task list` or `task get`. Check that the version matches the saved one. Only `engine.sync_state=synced` means it is in effect. On `failed`, immediately report `sync_error` (the engine error code). If the engine rejected the configuration, the task has stopped opening positions. Otherwise the active version is unknown, even with `applied_version`.
- On 412 or an unknown outcome, re-read first. Never replay the old edit with a newer ETag. Review and confirm a fresh preview for `version_conflict`.
- Labels have no ETag protection. Replace them only on explicit request, showing the whole array first. Confirm `--close-position` separately for `pause` or `delete` because it sells holdings.

## Change, Pause or Resume Many Tasks (`patch-many`, `pause-many`, `resume-many`)

```bash
npx -y @apm-fun/cli@0.3.0 task patch-many --label alpha --set exec.buy.fee.slippage_bps=1500 > preview.json
# Show the saved list and wait for confirmation
npx -y @apm-fun/cli@0.3.0 task patch-many --apply --json @preview.json
```

- Select with `--label`, `--chain`, `--ids <id,id>` or `--all`. Repeat `--set path=value` in order. Use dotted paths and zero-based array indices. Values are JSON when possible, otherwise text. `null` removes a key. Use `--set 'labels=["alpha"]'` to replace all labels or `--set 'labels=[]'` to clear them.
- Review `skipped` for missing paths and `tasks` for every before/after pair. Even unchanged values are submitted. When switching `amount_unit`, supply every buy amount and cap again in the new unit and switch conditions such as `leader.buy_native` to `leader.buy_usd` or vice versa.
- One confirmation covers the displayed list. Show and confirm any new preview again. Submit the unchanged file or pass it on stdin with `--apply --json -`. The CLI sends only the reviewed IDs, versions and edits. The server checks each item at submission. Longer lists go out in groups of 50 without another confirmation. If `batchUpdateStrategyTasks` is unavailable, the command stops without fallback.
- Report `changed` and `unchanged` separately (exit 0). Report `failed` and `labels_failed` (exit 1), and `unknown` and `labels_unknown` (exit 2 takes priority). A label failure can follow a successful configuration edit. For lost answers the CLI re-reads tasks and retries outstanding edits once only if the reviewed version still matches. Check sync after saving.

```bash
npx -y @apm-fun/cli@0.3.0 task pause-many (--label <label> | --chain <chain> | --ids <id,id> | --all) [--apply]
npx -y @apm-fun/cli@0.3.0 task resume-many (--label <label> | --chain <chain> | --ids <id,id> | --all) [--apply]
```

- Preview both commands and confirm before adding `--apply`. `pause-many` leaves positions open and pauses up to 100 running tasks per call using quoted list versions. A missing batch pause tool returns an error. `resume-many` starts a new run of automated real-money trading for each listed task and resets follow counts, loss streaks and creator counts.
- Recheck conflicts and unknowns with `task get <id>`. Confirm raw `close_position=true` separately and verify filled sells with `task orders <id>`.
- Generic `call` preserves the raw response. On HTTP 200 tool success with a nonempty `response.data.results` and numeric `status_code` on every item, check item and label results. Any `code="unknown"` or status ≥ 500 takes priority (exit 2). Otherwise status ≥ 400 means exit 1, and the rest including 202 mean exit 0. Missing requested results for strategy batch update, pause or resume also mean exit 2.

## Change the Execution Wallet on Many Tasks (`task swap-wallet`)

Replaces execution wallet `--from` with `--to` on every task that uses it (all task kinds, including tasks created on the web or through the legacy copy-trade and sniper configs). `--to` must be one of the user's custodial wallets on the same chain; EVM wallets exist once per EVM chain.

```bash
npx -y @apm-fun/cli@0.3.0 task swap-wallet --from <old_address> --to <new_address> [--chain <chain>] [--label <label>] > preview.json
# Review the full wallet lists and open positions before confirming
npx -y @apm-fun/cli@0.3.0 task swap-wallet --apply --json @preview.json
```

- The same preview, confirmation, batch limits, results and sync checks apply. The destination must be an available custodial wallet on each task's chain. Review `changes` and `open_positions` before confirming. If positions are open, ask the user whether to sell first.
- Tokens in the removed wallet stay there. Nothing moves or sells. Existing take-profit, stop-loss and trailing-stop orders keep working. Follow-sell stops for that wallet and unfilled limit buys may be cancelled. Adding a wallet to a `wallet_removed` task restarts live trading.
- To reverse a swap, limit the preview with `--chain` or `--label`. Swapping the addresses without a filter also affects tasks that already used the destination.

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

`task list` prints a short summary per task (`task_id`, `name`, `chain`, `status`, `version`, `spec_hash` when available, `run_state`, `run_reason`, `sync_state`, `sync_error`, `labels`, `updated_at`) plus `next_cursor`. Read one task's full spec and ETag with `task get <task_id>`; use `task list --full` only when you need every spec at once.

### Compare tasks

Choose one selector. `--ids` deduplicates explicit IDs, including deleted tasks. Only `--label` and `--all` page through the task list. For `--group`, the server includes current and recently removed members in one query. Each `queryStrategyTaskPerformance` read requests up to 2,000 core rows for one analytics charge. Read rows using `columns`. Only tasks with fills appear. Check `batches`, `degraded`, `analytics_available` and `fees_available`. Missing analytics omit rows for the affected chain and batch. Missing fees leave rows with null fees. Mark incomplete totals.

The default window is seven UTC calendar days including today. Window realized PnL uses lifetime average cost and excludes changes in open holdings. Report fees separately. The CLI combines disjoint batch summaries before the display limit. Omit `--limit` for all rows. Use `pnl_abs_desc` (default), `pnl_desc`, `pnl_asc`, `window_realized_desc`, `window_realized_asc` or `avg_buy_tip_desc`. Compare native tips within a chain.

### Inspect historical configurations

`task versions <id>` returns the newest 20 distinct configurations in `response.data.items`. Continue with `call listStrategyTaskVersions` using `path.id` and the previous `response.data.next_cursor` as `query.cursor`. Historical versions describe first use. For backfilled entries the version and time are upper bounds. Always use the current ETag for writes.

When a signal's `decision.spec_hash` differs from the current hash or the current hash is unavailable, use `task version <id> <spec_hash>` with that signal hash. A missing hash or 404 leaves the historical configuration unverified. See [execution diagnosis](recipes.md#2-execution-diagnosis).
