import { asEnvelope, extractRawPayload, invokeTool, taskResultCounts, type ExecutionOutput } from "./execution.js";
import { PreSendError, type McpInvoker } from "./mcp.js";

export interface TaskRow {
  task_id: string;
  name?: string;
  chain: string;
  status?: string;
  version: number;
  spec?: Record<string, any>;
  engine?: { sync_state?: string };
}

export interface BatchOps {
  taskList: string;
  taskGet: string;
  taskPatch: string;
  taskPause: string;
  taskResume: string;
}

export type Sleep = (ms: number) => Promise<void>;
export const realSleep: Sleep = (ms) => new Promise<void>((resolve) => setTimeout(resolve, ms));

export const RUNNING_NOTE =
  "Running tasks must be paused to be edited. With --apply each one is paused (positions stay open), changed, then resumed. Resuming starts a new run: follow counts, loss streaks and creator counts reset. A task that fails to resume is left paused.";

export const HL_EDIT_NOTE =
  "Running Hyperliquid tasks are changed without a pause: pausing one would turn its positions into manual holdings that the task no longer manages.";

const SYNC_POLLS = 30;
const SYNC_INTERVAL_MS = 2000;
const RATE_LIMIT_RETRIES = 5;
const RATE_LIMIT_WAIT_MS = 5000;

// The gateway can refuse a call outright instead of answering inside a tool result.
const isRateLimitError = (err: unknown): boolean => err instanceof Error && /rate_limited|\b429\b|Too many requests/i.test(err.message);

export class StepError extends Error {
  constructor(
    message: string,
    readonly detail: unknown,
    readonly unknownOutcome: boolean,
  ) {
    super(message);
  }
}

// A 429 means the request was not processed, so reads and writes alike are safe to send again.
export async function callOk(
  invoker: McpInvoker,
  operation: string,
  args: Record<string, unknown>,
  sleep: Sleep,
): Promise<{ response: any; headers?: Record<string, string> }> {
  for (let attempt = 0; ; attempt += 1) {
    const retry = attempt < RATE_LIMIT_RETRIES;
    // Wait longer each time: the limit is counted over a window, not per call.
    const wait = RATE_LIMIT_WAIT_MS * (attempt + 1);
    let invoked: Awaited<ReturnType<typeof invokeTool>>;
    try {
      invoked = await invokeTool(invoker, operation, args);
    } catch (err) {
      if (!retry || !isRateLimitError(err)) throw err;
      await sleep(wait);
      continue;
    }
    const { result, missingScope } = invoked;
    if (missingScope) throw new StepError(`missing permission for ${operation}`, missingScope.data, false);
    const payload = extractRawPayload(result!);
    const envelope = asEnvelope(payload);
    if (envelope?.status === 429 && retry) {
      const retryAfter = Number(envelope.headers?.["retry-after"]);
      await sleep(Number.isFinite(retryAfter) && retryAfter > 0 ? retryAfter * 1000 : wait);
      continue;
    }
    if (!envelope || envelope.status >= 300 || result!.isError) {
      throw new StepError(
        `${operation} failed${envelope ? ` (HTTP ${envelope.status})` : ""}`,
        envelope ? envelope.response : payload,
        envelope ? envelope.status >= 500 : !result!.isError,
      );
    }
    return { response: envelope.response, headers: envelope.headers };
  }
}

export async function listAllTasks(invoker: McpInvoker, operation: string, sleep: Sleep, label?: string): Promise<TaskRow[]> {
  const tasks: TaskRow[] = [];
  let cursor: string | undefined;
  do {
    const query: Record<string, unknown> = { limit: 100 };
    if (label) query.label = label;
    if (cursor) query.cursor = cursor;
    const { response } = await callOk(invoker, operation, { query }, sleep);
    if (!Array.isArray(response?.data)) throw new StepError("Invalid task list response", response, false);
    tasks.push(...response.data);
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

// Edits and resumes are accepted only once the previous write has reached the engine.
async function waitSynced(invoker: McpInvoker, operation: string, id: string, sleep: Sleep): Promise<{ task: TaskRow; etag: string }> {
  for (let attempt = 0; ; attempt += 1) {
    const current = await readTask(invoker, operation, id, sleep);
    if ((current.task.engine?.sync_state ?? "synced") === "synced") return current;
    if (attempt >= SYNC_POLLS) throw new StepError("engine did not finish synchronizing in time", current.task.engine, false);
    await sleep(SYNC_INTERVAL_MS);
  }
}

export const isRunning = (task: TaskRow): boolean => task.spec?.enabled === true;

/** What to do with one task, decided from its freshly read state. */
export type Step =
  | { skip: string }
  | { patch: Record<string, unknown> }
  | { transition: "resume" };

export type TaskResult = Record<string, unknown> & { result: "changed" | "skipped" | "failed" | "unknown" | "changed_left_paused" };

/**
 * Apply one step to one task with fresh ETags. A running task is paused for a patch and resumed after it;
 * when the patch is rejected the task is resumed unchanged, so a bad value never leaves tasks stopped.
 * Running Hyperliquid tasks are patched in place: a pause that keeps positions hands them over to manual for good.
 */
export async function applyStep(
  invoker: McpInvoker,
  ops: BatchOps,
  id: string,
  sleep: Sleep,
  decide: (task: TaskRow) => Step | Promise<Step>,
): Promise<TaskResult> {
  const write = (operation: string, etag: string, body?: Record<string, unknown>) =>
    callOk(invoker, operation, { path: { id }, headers: { "If-Match": etag }, ...(body ? { body } : {}) }, sleep);
  // Where this task stands, so a failure says what state it was left in.
  let state = "not changed";
  let changed = false;
  let sent = false;
  try {
    let current = await readTask(invoker, ops.taskGet, id, sleep);
    const step = await decide(current.task);
    if ("skip" in step) return { result: "skipped", reason: step.skip };
    if ("transition" in step) {
      current = await waitSynced(invoker, ops.taskGet, id, sleep);
      sent = true;
      await write(ops.taskResume, current.etag);
      return { result: "changed" };
    }
    const pauseToEdit = isRunning(current.task) && current.task.chain !== "hyperliquid";
    if (pauseToEdit) {
      sent = true;
      await write(ops.taskPause, current.etag);
      sent = false;
      state = "paused, not changed";
    }
    current = await waitSynced(invoker, ops.taskGet, id, sleep);
    try {
      sent = true;
      await write(ops.taskPatch, current.etag, step.patch);
      sent = false;
      changed = true;
      state = pauseToEdit ? "changed, left paused" : "changed";
    } catch (err) {
      if (pauseToEdit && err instanceof StepError && !err.unknownOutcome) {
        sent = false;
        current = await waitSynced(invoker, ops.taskGet, id, sleep);
        await write(ops.taskResume, current.etag);
        state = "not changed, resumed";
      }
      throw err;
    }
    if (pauseToEdit) {
      current = await waitSynced(invoker, ops.taskGet, id, sleep);
      sent = true;
      await write(ops.taskResume, current.etag);
    }
    return { result: "changed", ...(pauseToEdit ? { resumed: true } : {}) };
  } catch (err) {
    const outcomeUnknown = err instanceof StepError ? err.unknownOutcome : sent && !(err instanceof PreSendError);
    return {
      result: outcomeUnknown ? "unknown" : changed ? "changed_left_paused" : "failed",
      task_state: state,
      error: err instanceof Error ? err.message : String(err),
      ...(err instanceof StepError ? { detail: err.detail } : {}),
    };
  }
}

export function summarize(results: TaskResult[], extra: Record<string, unknown>): ExecutionOutput {
  const { exitCode, changed, failed, unknown } = taskResultCounts(results);
  const nextStep = extra.action === "pause"
    ? "Check each failed or unknown task with 'apm-fun task get <id>'. Review its state and version before retrying."
    : "Check each failed or unknown task with 'apm-fun task get <id>' (task_state says what state it was left in; resume paused ones with 'apm-fun task resume'). Rerun without --apply to see what still differs.";
  return {
    exitCode,
    data: {
      changed,
      failed,
      unknown,
      results,
      ...extra,
      ...(exitCode ? { next_step: nextStep } : {}),
    },
  };
}

export function stepErrorOutput(err: unknown): ExecutionOutput {
  if (err instanceof StepError) return { exitCode: 1, data: { error: err.message, detail: err.detail } };
  throw err;
}
