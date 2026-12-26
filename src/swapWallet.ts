import type { ExecutionOutput } from "./execution.js";
import type { McpInvoker } from "./mcp.js";
import {
  callOk, listAllTasks, realSleep, stepErrorOutput,
  type Sleep, type TaskRow,
} from "./taskBatch.js";
import { editInstructions, reviewTask } from "./taskMany.js";

interface WalletRef {
  wallet_id: string;
  address: string;
}

interface WalletRow extends WalletRef {
  chain: string;
  status?: string;
}

export interface SwapWalletParams {
  ops: { taskList: string; walletList: string; taskPositions: string };
  sleep?: Sleep;
  from: string;
  to: string;
  chain?: string;
  label?: string;
}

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

  const previews = [];
  try {
    for (const { task, before, after } of plan) {
      const { response } = await callOk(invoker, params.ops.taskPositions, { path: { id: task.task_id } }, sleep);
      const positions = response?.data?.positions;
      previews.push({
        ...reviewTask(task),
        changes: [{ path: "wallets", before, after }],
        open_positions: Array.isArray(positions) ? positions.length : null,
      });
    }
  } catch (err) {
    return stepErrorOutput(err);
  }
  return {
    exitCode: 0,
    data: {
      preview: true, action: "swap-wallet", from: params.from, to: params.to, tasks: previews, skipped,
      ...editInstructions("swap-wallet", previews, ["wallets"]),
    },
  };
}
