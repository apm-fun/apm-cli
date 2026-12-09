import { asEnvelope, extractRawPayload, invokeTool, type ExecutionOutput } from "./execution.js";
import { PreSendError, type McpInvoker } from "./mcp.js";

interface WalletRef {
  wallet_id: string;
  address: string;
}

interface WalletRow extends WalletRef {
  chain: string;
  status?: string;
}

interface TaskRow {
  task_id: string;
  name?: string;
  chain: string;
  status?: string;
  spec?: { enabled?: boolean; wallets?: WalletRef[] };
  engine?: { sync_state?: string };
}

export interface SwapWalletParams {
  ops: {
    walletList: string; taskList: string; taskGet: string; taskPatch: string;
    taskPause: string; taskResume: string; taskPositions: string;
  };
  /** Test seam: wait between engine-sync polls. */
  sleep?: (ms: number) => Promise<void>;
  from: string;
  to: string;
  chain?: string;
  label?: string;
  apply: boolean;
}

const OLD_WALLET_NOTE =
  "Tokens the old wallet still holds stay there; nothing is moved or sold. Take-profit, stop-loss and trailing-stop orders already placed keep working for the old wallet, but follow-sell stops for it: when the copied wallet sells later, only the new wallet sells. Check 'apm-fun task positions <id>' first and decide with the user what to do with open positions.";

const RUNNING_NOTE =
  "Running tasks must be paused to change wallets. With --apply each one is paused (positions stay open), changed, then resumed. Resuming starts a new run: follow counts, loss streaks and creator counts reset. A task that fails to resume is left paused.";

const SYNC_POLLS = 30;
const SYNC_INTERVAL_MS = 2000;
const RATE_LIMIT_RETRIES = 5;
const RATE_LIMIT_WAIT_MS = 5000;

// EVM addresses differ only by checksum casing between the wallet list and stored specs; Solana is case-sensitive.
function sameAddress(a: string, b: string): boolean {
  return a.startsWith("0x") && b.startsWith("0x") ? a.toLowerCase() === b.toLowerCase() : a === b;
}

class StepError extends Error {
  constructor(
    message: string,
    readonly detail: unknown,
    readonly unknownOutcome: boolean,
  ) {
    super(message);
  }
}

type Sleep = (ms: number) => Promise<void>;

// A 429 means the request was not processed, so reads and writes alike are safe to send again.
async function callOk(
  invoker: McpInvoker,
  operation: string,
  args: Record<string, unknown>,
  sleep: Sleep,
): Promise<{ response: any; headers?: Record<string, string> }> {
  for (let attempt = 0; ; attempt += 1) {
    const { result, missingScope } = await invokeTool(invoker, operation, args);
    if (missingScope) throw new StepError(`missing permission for ${operation}`, missingScope.data, false);
    const payload = extractRawPayload(result!);
    const envelope = asEnvelope(payload);
    if (envelope?.status === 429 && attempt < RATE_LIMIT_RETRIES) {
      const retryAfter = Number(envelope.headers?.["retry-after"]);
      await sleep(Number.isFinite(retryAfter) && retryAfter > 0 ? retryAfter * 1000 : RATE_LIMIT_WAIT_MS);
      continue;
    }
    if (!envelope || envelope.status >= 300 || result!.isError) {
      throw new StepError(
        `${operation} failed${envelope ? ` (HTTP ${envelope.status})` : ""}`,
        envelope ? envelope.response : payload,
        (envelope?.status ?? 0) >= 500,
      );
    }
    return { response: envelope.response, headers: envelope.headers };
  }
}

function swapped(wallets: WalletRef[], from: string, to: WalletRef): WalletRef[] {
  const out: WalletRef[] = [];
  for (const wallet of wallets) {
    const next = sameAddress(wallet.address, from) ? to : wallet;
    if (!out.some((seen) => sameAddress(seen.address, next.address))) out.push(next);
  }
  return out;
}

async function listAllTasks(invoker: McpInvoker, operation: string, sleep: Sleep, label?: string): Promise<TaskRow[]> {
  const tasks: TaskRow[] = [];
  let cursor: string | undefined;
  do {
    const query: Record<string, unknown> = { limit: 100 };
    if (label) query.label = label;
    if (cursor) query.cursor = cursor;
    const { response } = await callOk(invoker, operation, { query }, sleep);
    tasks.push(...((response?.data ?? []) as TaskRow[]));
    cursor = typeof response?.meta?.next_cursor === "string" ? response.meta.next_cursor : undefined;
  } while (cursor);
  return tasks;
}

async function readTask(invoker: McpInvoker, operation: string, id: string, sleep: Sleep): Promise<{ task: TaskRow; etag: string }> {
  const { response, headers } = await callOk(invoker, operation, { path: { id } }, sleep);
  const task = (response?.data ?? response) as TaskRow;
  if (!headers?.etag) throw new StepError("task has no ETag", response, false);
  return { task, etag: headers.etag };
}

// Edits are accepted only once the pause has reached the engine.
async function waitSynced(
  invoker: McpInvoker,
  operation: string,
  id: string,
  sleep: Sleep,
): Promise<{ task: TaskRow; etag: string }> {
  for (let attempt = 0; ; attempt += 1) {
    const current = await readTask(invoker, operation, id, sleep);
    if ((current.task.engine?.sync_state ?? "synced") === "synced") return current;
    if (attempt >= SYNC_POLLS) throw new StepError("engine did not finish synchronizing in time", current.task.engine, false);
    await sleep(SYNC_INTERVAL_MS);
  }
}

/**
 * Replace execution wallet `from` with `to` on every strategy task that uses it.
 * Preview by default; `apply` patches each task with its own fresh ETag and reports per-task results.
 */
export async function executeTaskSwapWallet(
  invoker: McpInvoker,
  params: SwapWalletParams,
): Promise<ExecutionOutput> {
  if (sameAddress(params.from, params.to)) {
    return { exitCode: 1, data: { error: "SAME_WALLET", message: "--from and --to are the same wallet." } };
  }

  const sleep = params.sleep ?? ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)));
  let wallets: WalletRow[];
  let tasks: TaskRow[];
  try {
    wallets = ((await callOk(invoker, params.ops.walletList, {}, sleep)).response?.data ?? []) as WalletRow[];
    tasks = await listAllTasks(invoker, params.ops.taskList, sleep, params.label);
  } catch (err) {
    if (err instanceof StepError) return { exitCode: 1, data: { error: err.message, detail: err.detail } };
    throw err;
  }

  const targets = wallets.filter((wallet) => sameAddress(wallet.address, params.to));
  if (targets.length === 0) {
    return {
      exitCode: 1,
      data: { error: "TO_WALLET_NOT_FOUND", message: `--to ${params.to} is not one of your custodial wallets (see 'apm-fun call listWallets').` },
    };
  }

  const plan: Array<{ task: TaskRow; before: WalletRef[]; after: WalletRef[] }> = [];
  const skipped: Array<{ task_id: string; name?: string; chain: string; reason: string }> = [];
  for (const task of tasks) {
    if (params.chain && task.chain !== params.chain) continue;
    const before = task.spec?.wallets ?? [];
    if (!before.some((wallet) => sameAddress(wallet.address, params.from))) continue;
    const target = targets.find((wallet) => wallet.chain === task.chain);
    if (!target) {
      skipped.push({ task_id: task.task_id, name: task.name, chain: task.chain, reason: `--to wallet does not exist on ${task.chain}` });
      continue;
    }
    if (target.status !== undefined && target.status !== "available") {
      skipped.push({ task_id: task.task_id, name: task.name, chain: task.chain, reason: `--to wallet is ${target.status} on ${task.chain}` });
      continue;
    }
    plan.push({ task, before, after: swapped(before, params.from, { wallet_id: target.wallet_id, address: target.address }) });
  }

  const describe = (entry: (typeof plan)[number]) => ({
    task_id: entry.task.task_id,
    name: entry.task.name,
    chain: entry.task.chain,
    status: entry.task.status,
    running: entry.task.spec?.enabled === true,
    wallets_before: entry.before.map((wallet) => wallet.address),
    wallets_after: entry.after.map((wallet) => wallet.address),
  });

  if (!params.apply) {
    const previews: Array<Record<string, unknown>> = [];
    try {
      for (const entry of plan) {
        const { response } = await callOk(invoker, params.ops.taskPositions, { path: { id: entry.task.task_id } }, sleep);
        const positions = response?.data?.positions;
        previews.push({ ...describe(entry), open_positions: Array.isArray(positions) ? positions.length : null });
      }
    } catch (err) {
      if (err instanceof StepError) return { exitCode: 1, data: { error: err.message, detail: err.detail } };
      throw err;
    }
    return {
      exitCode: 0,
      data: {
        preview: true,
        from: params.from,
        to: params.to,
        tasks: previews,
        skipped,
        notes: [OLD_WALLET_NOTE, ...(plan.some((entry) => entry.task.spec?.enabled === true) ? [RUNNING_NOTE] : [])],
        next_step: plan.length
          ? "Nothing was changed. Show this list to the user, including which tasks are running and which have open positions; after they confirm, rerun the same command with --apply."
          : "No task uses the --from wallet as an execution wallet.",
      },
    };
  }

  const results: Array<Record<string, unknown>> = [];
  let failed = 0;
  let unknown = 0;
  for (const entry of plan) {
    const base = describe(entry);
    const id = entry.task.task_id;
    // What has happened to this task so far, so a failure says where it stopped.
    let stage: "untouched" | "paused" | "changed" = "untouched";
    let sent = false;
    try {
      let current = await readTask(invoker, params.ops.taskGet, id, sleep);
      const before = current.task.spec?.wallets ?? [];
      if (!before.some((wallet) => sameAddress(wallet.address, params.from))) {
        results.push({ ...base, result: "skipped", reason: "task no longer uses the --from wallet" });
        continue;
      }
      const wasRunning = current.task.spec?.enabled === true;
      if (wasRunning) {
        sent = true;
        await callOk(invoker, params.ops.taskPause, { path: { id }, headers: { "If-Match": current.etag } }, sleep);
        stage = "paused";
        sent = false;
      }
      current = await waitSynced(invoker, params.ops.taskGet, id, sleep);
      const target = entry.after.find((wallet) => sameAddress(wallet.address, params.to))!;
      sent = true;
      await callOk(invoker, params.ops.taskPatch, {
        path: { id },
        headers: { "If-Match": current.etag },
        body: { wallets: swapped(before, params.from, target) },
      }, sleep);
      stage = "changed";
      sent = false;
      if (wasRunning) {
        current = await waitSynced(invoker, params.ops.taskGet, id, sleep);
        sent = true;
        await callOk(invoker, params.ops.taskResume, { path: { id }, headers: { "If-Match": current.etag } }, sleep);
      }
      results.push({ ...base, result: "changed", ...(wasRunning ? { resumed: true } : {}) });
    } catch (err) {
      const outcomeUnknown = err instanceof StepError ? err.unknownOutcome : sent && !(err instanceof PreSendError);
      if (outcomeUnknown) unknown += 1;
      else failed += 1;
      results.push({
        ...base,
        result: outcomeUnknown ? "unknown" : stage === "changed" ? "changed_left_paused" : "failed",
        task_state: stage === "untouched" ? "not changed" : stage === "paused" ? "paused, wallet not changed" : "wallet changed, task left paused",
        error: err instanceof Error ? err.message : String(err),
        ...(err instanceof StepError ? { detail: err.detail } : {}),
      });
    }
  }

  return {
    exitCode: unknown > 0 ? 2 : failed > 0 ? 1 : 0,
    data: {
      from: params.from,
      to: params.to,
      changed: results.filter((item) => item.result === "changed").length,
      failed,
      unknown,
      results,
      skipped,
      notes: [OLD_WALLET_NOTE],
      ...(unknown > 0 || failed > 0
        ? { next_step: "Check each failed or unknown task with 'apm-fun task get <id>' (task_state says where it stopped; resume paused ones with 'apm-fun task resume'). Rerun without --apply to see which tasks still use the --from wallet." }
        : {}),
    },
  };
}
