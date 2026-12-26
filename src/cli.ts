#!/usr/bin/env node
import { MCP_OPS, parseCliArgs } from "./args.js";
import { executeBatchUpdate } from "./batchUpdate.js";
import { executeFeedback } from "./feedback.js";
import { clearToolsCache } from "./cache.js";
import {
  getDefaultConfigDir,
  getMcpUrl,
  PKG_NAME,
  PKG_VERSION,
  refreshLockPath,
} from "./config.js";
import { deleteCredentials, formatStatus, readCredentials } from "./credentials.js";
import {
  executeCall,
  executeOps,
  executeOrderCancel,
  executeOrderPlace,
  executeSchema,
  executeTaskCreate,
  executeTaskGet,
  executeTaskPatch,
} from "./execution.js";
import { withFileLock } from "./lock.js";
import { executeTaskSwapWallet } from "./swapWallet.js";
import { executePerformanceMany } from "./performanceMany.js";
import { executeTaskMany } from "./taskMany.js";
import { createMcpClient } from "./mcp.js";
import { loginWithOAuth, revokeTokenBestEffort } from "./oauth.js";

const HELP_TEXT = `${PKG_NAME} ${PKG_VERSION} — Thin MCP CLI for APM (https://api.apm.fun/mcp)

Usage:
  apm-fun login [--headless] [--scope <scopes>]
  apm-fun logout
  apm-fun status

  apm-fun ops [keyword] [--refresh]
  apm-fun schema <operation> [--refresh]
  apm-fun call <operation> [--json <@file|-|inline>]

  apm-fun task example [--chain <solana|bsc|robinhood>] [--kind <wallet_copy|snipe|x_callout|pump_callout|fomo_callout>]
  apm-fun task validate --json <@file|-|inline>
  apm-fun task create --json <@file|-|inline> [--idempotency-key <key>]
  apm-fun task get <id>
  apm-fun task list [--label <label>] [--limit <n>] [--cursor <c>] [--full]
  apm-fun task patch <id> --if-match <etag> --json <@file|-|inline>
  apm-fun task swap-wallet --from <address> --to <address> [--chain <chain>] [--label <label>] > preview.json
  apm-fun task swap-wallet --apply --json <@file|->
  apm-fun task patch-many --set <path>=<value> [--set ...] (--label <l> | --chain <c> | --ids <id,id> | --all) > preview.json
  apm-fun task patch-many --apply --json <@file|->
  apm-fun task pause-many (--label <l> | --chain <c> | --ids <id,id> | --all) [--apply]
  apm-fun task resume-many (--label <l> | --chain <c> | --ids <id,id> | --all) [--apply]
  apm-fun task pause <id> --if-match <etag> [--close-position]
  apm-fun task resume <id> --if-match <etag>
  apm-fun task delete <id> --if-match <etag> [--close-position]
  apm-fun task trades <id> [--page <n>] [--limit <n>] [--outcome <success|failed|filtered>] [--since <rfc3339>]
  apm-fun task orders <id> [--limit <n>] [--cursor <c>]
  apm-fun task positions <id>
  apm-fun task performance <id>
  apm-fun task performance-many (--ids <id,id> | --label <label> | --group <id> | --all) [--chain <chain>] [--window <1d|7d|30d>] [--sort <sort>] [--limit <n>]
    --sort: pnl_abs_desc (default), pnl_desc, pnl_asc, window_realized_desc, window_realized_asc, avg_buy_tip_desc
  apm-fun task versions <id>
  apm-fun task version <id> <spec_hash>

  apm-fun order buy --chain <solana|bsc|robinhood> --json <@file|-|inline> [--request-id <id>]
  apm-fun order sell --chain <solana|bsc|robinhood> --json <@file|-|inline> [--request-id <id>]
  apm-fun order cancel <order_id> --chain <solana|bsc|robinhood>
  apm-fun order status <order_id> --chain <solana|bsc|robinhood>

  apm-fun feedback --type <bug|feature|question> --title <title> --body <text|@file|-> [--tool <name>] [--request-id <id>] [--apply]
    Preview locally. Send to APM only after confirmation. No secrets or full chats. Limit 5 per account per UTC day.

Batch edits:
  Show the chain, task and old/new values. After confirmation submit the same file with --apply --json @preview.json.
  Running tasks keep trading. Larger lists go out in groups of 50. No fallback without batchUpdateStrategyTasks.
  changed / unchanged (0), failed / labels_failed (1), unknown / labels_unknown (2 takes priority).
  Check saved versions and sync_state with task list. Re-read conflicts and unknowns before a new preview.

Exit codes:
  0  Success
  1  Definite error / rejected (4xx, order buy|sell answered with status "failed", missing permission, or local pre-send error)
  2  Outcome unknown (5xx or error after sending; check status first, reuse request_id for order retries)
`;

function printJson(data: unknown): void {
  process.stdout.write(`${JSON.stringify(data, null, 2)}\n`);
}

async function main(): Promise<void> {
  const command = await parseCliArgs(process.argv.slice(2));
  const configDir = getDefaultConfigDir();

  if (command.kind === "help") {
    process.stdout.write(HELP_TEXT);
    return;
  }
  if (command.kind === "version") {
    process.stdout.write(`${PKG_VERSION}\n`);
    return;
  }

  const mcpUrl = getMcpUrl();

  if (command.kind === "login") {
    const creds = await loginWithOAuth({
      mcpUrl,
      configDir,
      headless: command.headless,
      scope: command.scope,
    });
    await clearToolsCache(configDir);
    printJson(formatStatus(creds, mcpUrl));
    return;
  }

  if (command.kind === "logout") {
    await withFileLock(refreshLockPath(configDir), async () => {
      const existing = await readCredentials(configDir);
      if (existing) await revokeTokenBestEffort(existing);
      await deleteCredentials(configDir);
      await clearToolsCache(configDir);
    });
    printJson({ logged_out: true });
    return;
  }

  if (command.kind === "status") {
    printJson(formatStatus(await readCredentials(configDir), mcpUrl));
    return;
  }

  const invoker = createMcpClient({ mcpUrl, configDir });
  let result;
  switch (command.kind) {
    case "ops":
      result = await executeOps(invoker, command.keyword, command.refresh);
      break;
    case "schema":
      result = await executeSchema(invoker, command.operation, command.refresh);
      break;
    case "call":
      result = await executeCall(invoker, command.operation, command.args, command.summary === true);
      break;
    case "task_create":
      result = await executeTaskCreate(invoker, {
        operation: command.operation,
        idempotencyKey: command.idempotencyKey,
        body: command.body,
      });
      break;
    case "task_get":
      result = await executeTaskGet(invoker, command.operation, command.id);
      break;
    case "task_patch":
      result = await executeTaskPatch(invoker, command.operation, {
        id: command.id,
        ifMatch: command.ifMatch,
        patch: command.patch,
      });
      break;
    case "feedback":
      result = await executeFeedback(invoker, command);
      break;
    case "task_batch_update":
      result = await executeBatchUpdate(invoker, command.tasks);
      break;
    case "task_swap_wallet":
      result = await executeTaskSwapWallet(invoker, { ...command, ops: MCP_OPS });
      break;
    case "task_performance_many":
      result = await executePerformanceMany(invoker, command);
      break;
    case "task_many":
      result = await executeTaskMany(invoker, {
        ops: MCP_OPS,
        action: command.action,
        select: command.select,
        sets: command.sets,
        apply: command.apply,
      });
      break;
    case "order_place":
      result = await executeOrderPlace(invoker, {
        configDir,
        operation: command.operation,
        chain: command.chain,
        side: command.side,
        requestId: command.requestId,
        body: command.body,
      });
      break;
    case "order_cancel":
      result = await executeOrderCancel(invoker, {
        operation: command.operation,
        chain: command.chain,
        orderId: command.orderId,
      });
      break;
  }

  printJson(result.data);
  if (result.exitCode !== 0) process.exitCode = result.exitCode;
}

main().catch((err) => {
  process.stderr.write(`Error: ${err instanceof Error ? err.message : String(err)}\n`);
  process.exitCode = 1;
});
