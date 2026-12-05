# Strategy Tasks Reference

Supported chains: `solana`, `bsc`, `robinhood`.
Example kinds: `wallet_copy`, `snipe`, `x_callout`, `pump_callout`.

## Create and Start (Two-Step Safety)

1. Get a server-maintained template via `listStrategyTaskExamples` (always `enabled: false`):
   ```bash
   npx -y @apm-fun/cli@0.1.0 task example --chain solana --kind wallet_copy
   ```
   `task example` returns an envelope (`{ status, headers, response }`); take one example's `request` object as your draft JSON.
2. Check available wallets so the user chooses which wallet funds the task:
   ```bash
   npx -y @apm-fun/cli@0.1.0 call listWallets
   ```
3. Optional pre-flight check via `validateStrategyTask` (no DB write, no Kafka event):
   ```bash
   npx -y @apm-fun/cli@0.1.0 task validate --json @draft.json
   ```
4. Create the task via `createStrategyTask` (always created paused; prints `idempotency_key`, or pass `--idempotency-key <key>` when retrying):
   ```bash
   npx -y @apm-fun/cli@0.1.0 task create --json @draft.json
   ```
5. Read the current ETag (`headers.etag`), recap chain, wallet, target/signal, amounts, slippage, and risk limits, and only after explicit confirmation start it:
   ```bash
   npx -y @apm-fun/cli@0.1.0 task get <task_id>
   npx -y @apm-fun/cli@0.1.0 task resume <task_id> --if-match "<etag>"
   ```

## Safe Patching and State Transitions (`--if-match`)

`patch`, `pause`, `resume`, and `delete` all require `--if-match <etag>` from `task get` and never re-read automatically:

```bash
npx -y @apm-fun/cli@0.1.0 task get <task_id>
npx -y @apm-fun/cli@0.1.0 task patch <task_id> --if-match "<etag>" --json '{"name":"Updated Name"}'
npx -y @apm-fun/cli@0.1.0 task pause <task_id> --if-match "<etag>"
npx -y @apm-fun/cli@0.1.0 task delete <task_id> --if-match "<etag>"
```

- Send **only the changed fields** to `task patch` (`updateStrategyTask`; RFC 7386 Merge Patch; `null` removes a field).
- On `412 Precondition Failed`: re-run `task get`, show the diff to the user, and re-confirm before retrying with the new ETag.
- `labels` are not covered by ETag versioning. Only include `labels` when the user explicitly asks to change them, and show the full replacement first.
- Adding `--close-position` to `pause` or `delete` sends `query: { close_position: "true" }` and sells the task's holdings — this **requires a separate confirmation** from the user.

## List and Inspect Results

```bash
npx -y @apm-fun/cli@0.1.0 task list [--label <label>] [--limit <n>] [--cursor <c>] [--full]
npx -y @apm-fun/cli@0.1.0 task trades <task_id> [--page <n>] [--limit <n>] [--outcome <success|failed|filtered>] [--since <rfc3339>]
npx -y @apm-fun/cli@0.1.0 task orders <task_id> [--limit <n>] [--cursor <c>]
npx -y @apm-fun/cli@0.1.0 task positions <task_id>
npx -y @apm-fun/cli@0.1.0 task performance <task_id>
```

`task list` prints a short summary per task (`task_id`, `name`, `chain`, `status`, `version`, `run_state`, `run_reason`, `labels`, `updated_at`) plus `next_cursor`. Read one task's full spec and ETag with `task get <task_id>`; use `task list --full` only when you need every spec at once.
