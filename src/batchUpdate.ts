import { isDeepStrictEqual } from "node:util";
import { MCP_OPS, type ReviewedTask } from "./args.js";
import { batchTaskResults, taskResultCounts, type ExecutionOutput } from "./execution.js";
import { editSpec } from "./fieldSet.js";
import type { McpInvoker } from "./mcp.js";
import { batchFailure, callOk, listAllTasks, realSleep, StepError, type Sleep, type TaskResult, type TaskRow } from "./taskBatch.js";

interface Update {
  id: string;
  if_match: string;
  set?: { path: string; value: unknown }[];
  labels?: unknown;
}

function updateItem(task: ReviewedTask): Update {
  const item: Update = { id: task.task_id, if_match: task.if_match };
  for (const { path, after } of task.changes) {
    if (path === "labels") item.labels = after;
    else (item.set ??= []).push({ path, value: after });
  }
  return item;
}

function* batches(tasks: ReviewedTask[]) {
  const overhead = Buffer.byteLength(JSON.stringify({ body: { items: [] } }));
  let bytes = overhead;
  let items: Update[] = [];
  for (const task of tasks) {
    const item = updateItem(task);
    const size = Buffer.byteLength(JSON.stringify(item));
    if (items.length && (items.length === 50 || bytes + 1 + size > 500 * 1024)) {
      yield items;
      items = [];
      bytes = overhead;
    }
    bytes += size + (items.length ? 1 : 0);
    items.push(item);
  }
  if (items.length) yield items;
}

// Only an untouched version with outstanding changes can be retried.
function reconcile(item: Update, task: TaskRow | undefined, retried: boolean): TaskResult | undefined {
  if (!task) return { result: "failed", code: "not_found" };
  const sameVersion = item.if_match === `"${task.version}"`;
  const sets = item.set?.map(({ path, value }) => ({ path: path.split("."), value })) ?? [];
  const replay = editSpec(task.spec ?? {}, sets);
  const inPlace = !("skip" in replay) && replay.unchanged;
  if (inPlace && (item.labels === undefined || isDeepStrictEqual(item.labels, task.labels ?? []))) {
    return {
      result: sameVersion && item.labels === undefined ? "unchanged" : "changed",
      confirmed_by: "reread", version: task.version, sync_state: task.engine?.sync_state,
    };
  }
  if (sameVersion) return retried ? { result: "unknown" } : undefined;
  if (item.set && inPlace) return { result: "labels_unknown", version: task.version };
  return { result: "failed", code: "version_conflict" };
}

async function submit(invoker: McpInvoker, items: Update[], sleep: Sleep) {
  const outcomes: TaskResult[] = [];
  let pending = items.map((_, i) => i);
  for (let attempt = 0; pending.length && attempt < 2; attempt++) {
    const sending = pending.map(i => items[i]!);
    let answers: TaskResult[];
    try {
      const { response } = await callOk(invoker, MCP_OPS.taskBatchUpdate, { body: { items: sending } }, sleep);
      answers = batchTaskResults(response, sending, MCP_OPS.taskBatchUpdate);
    } catch (err) {
      if (err instanceof StepError && (err.detail as { error?: string })?.error === "MISSING_PERMISSION") {
        return { outcomes, missing: true };
      }
      answers = sending.map(() => batchFailure(err));
    }

    const lost: number[] = [];
    pending.forEach((index, i) => {
      const answer = answers[i]!;
      // A retry can race a late save. A first-send 412 is a stale preview.
      if (answer.result === "unknown" || (attempt > 0 && answer.status_code === 412)) {
        lost.push(index);
        outcomes[index] = { ...answer, result: "unknown" };
      } else outcomes[index] = answer;
    });
    if (!lost.length) break;
    let rows: TaskRow[];
    try {
      rows = await listAllTasks(invoker, MCP_OPS.taskList, sleep);
    } catch {
      // Without a fresh version we cannot safely retry any lost item.
      break;
    }
    const byId = new Map(rows.map(row => [row.task_id, row]));
    pending = [];
    for (const index of lost) {
      const item = items[index]!;
      const resolved = reconcile(item, byId.get(item.id), attempt > 0);
      if (resolved) outcomes[index] = resolved;
      else pending.push(index);
    }
  }
  return { outcomes, missing: false };
}

const NEXT_STEP =
  "Saved does not mean applied. Check the saved version and sync_state with 'apm-fun task list' until synced. On failed, the version is not in effect and the task may have stopped opening positions. Tell the user immediately with sync_error. For version_conflict preview and confirm again. Re-read unknown items before retrying. Never replay an old file with newer ETags.";

export async function executeBatchUpdate(invoker: McpInvoker, tasks: ReviewedTask[], sleep = realSleep): Promise<ExecutionOutput> {
  const results: TaskResult[] = [];
  for (const items of batches(tasks)) {
    const batch = await submit(invoker, items, sleep);
    for (const outcome of batch.outcomes) {
      const { task_id, name, chain } = tasks[results.length]!;
      results.push({ task_id, name, chain, ...outcome });
    }
    if (batch.missing) {
      const { exitCode: _, ...counts } = taskResultCounts(results);
      return {
        exitCode: 1,
        data: {
          ...counts, results, error: "MISSING_PERMISSION", operation: MCP_OPS.taskBatchUpdate,
          message: `batchUpdateStrategyTasks is unavailable. Nothing${results.length ? " more" : ""} was changed. There is no fallback.`,
          ...(results.length ? { next_step: NEXT_STEP } : {}),
        },
      };
    }
  }
  const { exitCode, ...counts } = taskResultCounts(results);
  const data = { ...counts, results, next_step: results.length ? NEXT_STEP : "Nothing to submit." };
  return { exitCode, data };
}
