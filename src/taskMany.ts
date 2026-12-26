import { batchTaskResults, type ExecutionOutput } from "./execution.js";
import { editSpec, type FieldSet } from "./fieldSet.js";
import type { McpInvoker } from "./mcp.js";
import {
  batchFailure, resumeTask, callOk, isRunning, listAllTasks, realSleep, stepErrorOutput, summarize,
  type BatchOps, type Sleep, type TaskResult, type TaskRow,
} from "./taskBatch.js";

export interface TaskSelection {
  label?: string;
  chain?: string;
  ids?: string[];
  all: boolean;
}

export interface TaskManyParams {
  ops: BatchOps & { taskBatchPause: string };
  action: "patch" | "pause" | "resume";
  select: TaskSelection;
  sets: FieldSet[];
  apply: boolean;
  sleep?: Sleep;
}

const OLD_WALLET_NOTE =
  "Tokens the old wallet still holds stay there. Nothing is moved or sold. Unfilled limit buys of a removed wallet may be cancelled. Take-profit, stop-loss and trailing-stop orders already placed keep working for the old wallet, but follow-sell stops for it. When the copied wallet sells later, only the new wallet sells. Check 'apm-fun task positions <id>' first and decide with the user what to do with open positions.";

function base(task: TaskRow) {
  return { task_id: task.task_id, name: task.name, chain: task.chain, status: task.status, running: isRunning(task) };
}

export function reviewTask(task: TaskRow) {
  return { ...base(task), run_reason: task.run_state?.reason ?? null, if_match: `"${task.version}"` };
}

export function editInstructions(command: string, tasks: ReturnType<typeof reviewTask>[], roots: string[]) {
  const notes = [];
  if (tasks.some(task => task.running)) notes.push("Running tasks are edited in place and keep trading without a pause.");
  if (roots.includes("wallets")) {
    notes.push(OLD_WALLET_NOTE);
    if (tasks.some(task => task.run_reason === "wallet_removed")) {
      notes.push("Adding a wallet to a wallet_removed task restarts live trading on it.");
    }
  }
  if (roots.includes("amount_unit")) {
    notes.push("Supply every buy amount and cap again in the new unit. Switch conditions such as leader.buy_native to leader.buy_usd or the reverse.");
  }
  return {
    notes,
    next_step: !tasks.length ? "Nothing to submit. No selected task can take this change (see skipped)." : `Save this output to a file and show the user the full list. After confirmation run 'apm-fun task ${command} --apply --json @<file>'. If you preview again, show the new list and confirm again.`,
  };
}

export async function executeTaskMany(invoker: McpInvoker, params: TaskManyParams): Promise<ExecutionOutput> {
  const sleep = params.sleep ?? realSleep;
  const { select, action } = params;
  let tasks: TaskRow[];
  try {
    tasks = await listAllTasks(invoker, params.ops.taskList, sleep, select.label);
  } catch (err) {
    return stepErrorOutput(err);
  }
  const wanted = select.ids ? new Set(select.ids) : null;
  const selected = tasks.filter((task) => (!select.chain || task.chain === select.chain) && (!wanted || wanted.has(task.task_id)));
  const skipped: Array<Record<string, unknown>> = (select.ids ?? [])
    .filter((id) => !selected.some((task) => task.task_id === id))
    .map((id) => ({ task_id: id, reason: "not found among your tasks with these filters" }));

  if (action === "patch") {
    const plan = [];
    for (const task of selected) {
      const edited = editSpec(task.spec ?? {}, params.sets, task.labels);
      if ("skip" in edited) skipped.push({ ...base(task), reason: edited.skip });
      else plan.push({ ...reviewTask(task), ...edited });
    }
    return {
      exitCode: 0,
      data: {
        preview: true, action, tasks: plan, skipped,
        ...editInstructions("patch-many", plan, params.sets.map(set => set.path[0]!)),
      },
    };
  }

  if (!params.apply) {
    const plan = [];
    for (const task of selected) {
      if (isRunning(task) === (action === "pause")) plan.push(base(task));
      else skipped.push({ ...base(task), reason: action === "pause" ? "already paused" : "already running" });
    }
    return {
      exitCode: 0,
      data: {
        preview: true, action, tasks: plan, skipped,
        notes: [action === "resume"
          ? "Resuming starts automated real-money trading on every listed task, and starts a new run: follow counts, loss streaks and creator counts reset."
          : "Pausing stops new buys. Positions stay open and exit orders already placed keep working."],
        next_step: plan.length
          ? "Nothing was changed. Show this list to the user; after they confirm, rerun the same command with --apply."
          : "No selected task needs this change.",
      },
    };
  }

  const results: TaskResult[] = [];
  if (action === "pause") {
    const running = selected.filter(isRunning);
    for (let i = 0; i < running.length; i += 100) {
      const batch = running.slice(i, i + 100);
      const items = batch.map(task => ({ id: task.task_id, if_match: `"${task.version}"` }));
      try {
        const { response } = await callOk(invoker, params.ops.taskBatchPause, { body: { items } }, sleep);
        const outcomes = batchTaskResults(response, items);
        batch.forEach((task, index) => results.push({ ...base(task), ...outcomes[index]! }));
      } catch (err) {
        const failure = batchFailure(err);
        for (const task of batch) results.push({ ...base(task), ...failure });
      }
    }
    for (const task of selected) {
      if (!isRunning(task)) results.push({ ...base(task), result: "skipped", reason: "already paused" });
    }
    return summarize(results, { action, skipped });
  }

  for (const task of selected) {
    const outcome = await resumeTask(invoker, params.ops, task.task_id, sleep);
    results.push({ ...base(task), ...outcome });
  }
  return summarize(results, { action, skipped });
}
