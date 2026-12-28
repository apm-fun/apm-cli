import { batchErrorUnknown, batchTaskResults, type ExecutionOutput } from "./execution.js";
import type { McpInvoker } from "./mcp.js";
import {
  applyStep, callOk, isRunning, isSystemStopped, listAllTasks, realSleep, RUNNING_NOTE, StepError, stepErrorOutput, summarize,
  type BatchOps, type Sleep, type Step, type TaskResult, type TaskRow,
} from "./taskBatch.js";

export interface TaskSelection {
  label?: string;
  chain?: string;
  ids?: string[];
  all: boolean;
}

export interface FieldSet {
  path: string[];
  value: unknown;
}

export interface TaskManyParams {
  ops: BatchOps & { taskValidate: string; taskBatchPause: string };
  action: "patch" | "pause" | "resume";
  select: TaskSelection;
  sets: FieldSet[];
  apply: boolean;
  /** Test seam: wait between engine-sync polls. */
  sleep?: Sleep;
}

// The task's own state and identity are changed by pause/resume or not at all.
const RESERVED_ROOTS = new Set(["id", "schema", "enabled"]);

/** Parse `a.b.0.c=<json or text>`; the value is JSON when it parses, plain text otherwise. */
export function parseFieldSet(raw: string): FieldSet {
  const eq = raw.indexOf("=");
  if (eq <= 0) throw new Error(`Invalid --set '${raw}': expected <path>=<value>, e.g. exec.buy.fee.slippage_bps=1500`);
  const path = raw.slice(0, eq).trim().replace(/^spec\./, "").split(".");
  if (path.some((part) => part === "")) throw new Error(`Invalid --set path '${raw.slice(0, eq)}'`);
  if (RESERVED_ROOTS.has(path[0]!)) {
    throw new Error(`--set cannot change '${path[0]}'. Use 'task pause-many' or 'task resume-many' to stop or start tasks.`);
  }
  const text = raw.slice(eq + 1);
  let value: unknown = text;
  try {
    value = JSON.parse(text);
  } catch {
    // keep as text
  }
  return { path, value };
}

interface Change {
  path: string;
  before: unknown;
  after: unknown;
}

/** Apply the sets to a copy of the spec. The parent of every path must already exist in that task. */
function editSpec(spec: Record<string, any>, sets: FieldSet[]): { skip: string } | { spec: Record<string, any>; changes: Change[] } {
  const next = structuredClone(spec);
  const changes: Change[] = [];
  for (const { path, value } of sets) {
    let node: any = next;
    for (const part of path.slice(0, -1)) {
      node = node?.[part];
      if (node === null || typeof node !== "object") return { skip: `path not found in this task: ${path.join(".")}` };
    }
    const key = path[path.length - 1]!;
    if (Array.isArray(node) && !(Number(key) < node.length)) return { skip: `path not found in this task: ${path.join(".")}` };
    const before = node[key];
    // Amounts are decimal strings in a spec; accept an unquoted number where a string already is.
    const after = typeof before === "string" && typeof value === "number" ? String(value) : value;
    if (JSON.stringify(before) === JSON.stringify(after)) continue;
    node[key] = after;
    changes.push({ path: path.join("."), before: before ?? null, after });
  }
  return changes.length ? { spec: next, changes } : { skip: "already has these values" };
}

function patchBody(spec: Record<string, any>, sets: FieldSet[]): Record<string, unknown> {
  return Object.fromEntries([...new Set(sets.map((set) => set.path[0]!))].map((root) => [root, spec[root]]));
}

async function validate(invoker: McpInvoker, operation: string, spec: Record<string, any>, sleep: Sleep): Promise<unknown[] | null> {
  // The check takes a draft: no id, and paused like every newly submitted spec.
  const { id: _id, ...draft } = spec;
  const { response } = await callOk(invoker, operation, { body: { spec: { ...draft, enabled: false } } }, sleep);
  const data = response?.data;
  return data?.valid === false ? (data.issues ?? []) : null;
}

/**
 * Change the same fields on many tasks, or pause or resume many tasks.
 * Preview by default; with `apply` every task is handled on its own and reported on its own.
 */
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

  const base = (task: TaskRow) => ({ task_id: task.task_id, name: task.name, chain: task.chain, status: task.status, running: isRunning(task), run_reason: task.run_state?.reason ?? null });
  const decide = async (task: TaskRow): Promise<Step & { changes?: Change[] }> => {
    if (action === "resume") return isRunning(task) ? { skip: "already running" } : { transition: "resume" };
    const edited = editSpec(task.spec ?? {}, params.sets);
    if ("skip" in edited) return edited;
    const issues = await validate(invoker, params.ops.taskValidate, edited.spec, sleep);
    // Thrown before anything is written: the task is reported as failed and left exactly as it was.
    if (issues) throw new StepError("the new values are not valid for this task", issues, false);
    return { patch: patchBody(edited.spec, params.sets), changes: edited.changes };
  };

  if (!params.apply) {
    const plan: Array<Record<string, unknown>> = [];
    const invalid: Array<Record<string, unknown>> = [];
    for (const task of selected) {
      try {
        if (action === "pause") {
          if (isRunning(task) || isSystemStopped(task)) plan.push(base(task));
          else skipped.push({ ...base(task), reason: "already paused" });
          continue;
        }
        const step = await decide(task);
        if ("skip" in step) skipped.push({ ...base(task), reason: step.skip });
        else plan.push({ ...base(task), ...(step.changes ? { changes: step.changes } : {}) });
      } catch (err) {
        if (!(err instanceof StepError)) throw err;
        invalid.push({ ...base(task), error: err.message, detail: err.detail });
      }
    }
    const notes =
      action === "resume"
        ? ["Resuming starts automated real-money trading on every listed task, and starts a new run: follow counts, loss streaks and creator counts reset."]
        : action === "pause"
          ? ["Pausing stops new buys. Positions stay open and exit orders already placed keep working. A task the system already stopped (running false, with a run_reason) is recorded as stopped by you, so adding a wallet back does not restart it."]
          : plan.some((item) => item.running === true)
            ? [RUNNING_NOTE]
            : [];
    return {
      exitCode: invalid.length ? 1 : 0,
      data: {
        preview: true,
        action,
        tasks: plan,
        invalid,
        skipped,
        notes,
        next_step: invalid.length
          ? "Nothing was changed. Some tasks would be rejected (see invalid); fix the values and preview again before applying."
          : plan.length
            ? "Nothing was changed. Show this list to the user; after they confirm, rerun the same command with --apply."
            : "No selected task needs this change.",
      },
    };
  }

  const results: TaskResult[] = [];
  if (action === "pause") {
    const targets = selected.filter((task) => isRunning(task) || isSystemStopped(task));
    for (let i = 0; i < targets.length; i += 100) {
      const batch = targets.slice(i, i + 100);
      const items = batch.map(task => ({ id: task.task_id, if_match: `"${task.version}"` }));
      try {
        const { response } = await callOk(invoker, params.ops.taskBatchPause, { body: { items } }, sleep);
        const outcomes = batchTaskResults(response, items);
        batch.forEach((task, index) => results.push({ ...base(task), ...outcomes[index]! }));
      } catch (err) {
        const unknown = err instanceof StepError ? err.unknownOutcome : batchErrorUnknown(err);
        for (const task of batch) {
          results.push({
            ...base(task), result: unknown ? "unknown" : "failed",
            error: err instanceof Error ? err.message : String(err),
            ...(err instanceof StepError ? { detail: err.detail } : {}),
          });
        }
      }
    }
    // The batch reply has no stop reason, and an older server accepts the call without recording it: read the tasks back.
    const recorded = new Set(targets.filter(isSystemStopped).map((task) => task.task_id));
    const written = results.filter((row) => row.result === "changed" && recorded.has(row.task_id as string));
    if (written.length) {
      let after: Map<string, TaskRow> | undefined;
      try {
        after = new Map((await listAllTasks(invoker, params.ops.taskList, sleep, select.label)).map((task) => [task.task_id, task]));
      } catch {
        // Reported per task below: the call was accepted but its effect was not confirmed.
      }
      for (const row of written) {
        const reason = after?.get(row.task_id as string)?.run_state?.reason ?? null;
        if (reason === "manual") row.run_reason = reason;
        else Object.assign(row, after
          ? { result: "skipped", reason: "already paused; the stop reason was not changed", run_reason: reason }
          : { result: "unknown", error: "already paused; could not read back whether the stop reason was changed" });
      }
    }
    for (const task of selected) {
      if (!targets.includes(task)) results.push({ ...base(task), result: "skipped", reason: "already paused" });
    }
    return summarize(results, { action, skipped });
  }

  for (const task of selected) {
    let changes: Change[] | undefined;
    const outcome = await applyStep(invoker, params.ops, task.task_id, sleep, async (fresh) => {
      const step = await decide(fresh);
      changes = step.changes;
      return step;
    });
    results.push({ ...base(task), ...(changes ? { changes } : {}), ...outcome });
  }
  return summarize(results, { action, skipped });
}
