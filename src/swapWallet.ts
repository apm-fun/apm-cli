import type { ExecutionOutput } from "./execution.js";
import type { McpInvoker } from "./mcp.js";
import {
  applyStep, callOk, isRunning, listAllTasks, realSleep, RUNNING_NOTE, stepErrorOutput, summarize,
  type BatchOps, type Sleep, type TaskResult, type TaskRow,
} from "./taskBatch.js";

interface WalletRef {
  wallet_id: string;
  address: string;
}

interface WalletRow extends WalletRef {
  chain: string;
  status?: string;
}

export interface SwapWalletParams {
  ops: BatchOps & { walletList: string; taskPositions: string };
  /** Test seam: wait between engine-sync polls. */
  sleep?: Sleep;
  from: string;
  to: string;
  chain?: string;
  label?: string;
  apply: boolean;
}

const OLD_WALLET_NOTE =
  "Tokens the old wallet still holds stay there; nothing is moved or sold. Take-profit, stop-loss and trailing-stop orders already placed keep working for the old wallet, but follow-sell stops for it: when the copied wallet sells later, only the new wallet sells. Check 'apm-fun task positions <id>' first and decide with the user what to do with open positions.";

// EVM addresses differ only by checksum casing between the wallet list and stored specs; Solana is case-sensitive.
function sameAddress(a: string, b: string): boolean {
  return a.startsWith("0x") && b.startsWith("0x") ? a.toLowerCase() === b.toLowerCase() : a === b;
}

function swapped(wallets: WalletRef[], from: string, to: WalletRef): WalletRef[] {
  const out: WalletRef[] = [];
  for (const wallet of wallets) {
    const next = sameAddress(wallet.address, from) ? to : wallet;
    if (!out.some((seen) => sameAddress(seen.address, next.address))) out.push(next);
  }
  return out;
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

  const sleep = params.sleep ?? realSleep;
  let wallets: WalletRow[];
  let tasks: TaskRow[];
  try {
    wallets = ((await callOk(invoker, params.ops.walletList, {}, sleep)).response?.data ?? []) as WalletRow[];
    tasks = await listAllTasks(invoker, params.ops.taskList, sleep, params.label);
  } catch (err) {
    return stepErrorOutput(err);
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
    const before: WalletRef[] = task.spec?.wallets ?? [];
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
    running: isRunning(entry.task),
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
      return stepErrorOutput(err);
    }
    return {
      exitCode: 0,
      data: {
        preview: true,
        from: params.from,
        to: params.to,
        tasks: previews,
        skipped,
        notes: [OLD_WALLET_NOTE, ...(plan.some((entry) => isRunning(entry.task)) ? [RUNNING_NOTE] : [])],
        next_step: plan.length
          ? "Nothing was changed. Show this list to the user, including which tasks are running and which have open positions; after they confirm, rerun the same command with --apply."
          : "No task uses the --from wallet as an execution wallet.",
      },
    };
  }

  const results: TaskResult[] = [];
  for (const entry of plan) {
    const target = entry.after.find((wallet) => sameAddress(wallet.address, params.to))!;
    const outcome = await applyStep(invoker, params.ops, entry.task.task_id, sleep, (task: TaskRow) => {
      const before: WalletRef[] = task.spec?.wallets ?? [];
      return before.some((wallet) => sameAddress(wallet.address, params.from))
        ? { patch: { wallets: swapped(before, params.from, target) } }
        : { skip: "task no longer uses the --from wallet" };
    });
    results.push({ ...describe(entry), ...outcome });
  }
  return summarize(results, { from: params.from, to: params.to, skipped, notes: [OLD_WALLET_NOTE] });
}
