import { StreamableHTTPError } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import type { TaskResult } from "./taskBatch.js";
import type { CachedTool } from "./cache.js";
import { PKG_NAME, PKG_VERSION } from "./config.js";
import { appendOrderJournal, type OrderJournalStatus } from "./journal.js";
import { PreSendError, type McpInvoker, type McpToolResult } from "./mcp.js";

export interface ExecutionOutput {
  exitCode: number;
  data: unknown;
}

export interface ServerEnvelope {
  status: number;
  headers?: Record<string, string>;
  response: unknown;
}

const GUARDED_ORDER_OPS = new Set(["placeCellOrder", "cancelCellOrder"]);

function isToolNotFoundText(text: string): boolean {
  const lower = text.toLowerCase();
  return (lower.includes("tool") && lower.includes("not found")) || lower.includes("unknown tool");
}

export function isInputValidationErrorText(text: string): boolean {
  return text.startsWith("MCP error -32602") || text.startsWith("Input validation error: Invalid arguments for tool ");
}

export function formatMissingPermissionMessage(operation: string): string {
  return `Operation '${operation}' is not offered to this login. Either the permission for it was not granted (buy, sell and cancel are opt-in on the consent page and need 2FA), or this server does not have the operation. Check 'apm-fun status' and 'apm-fun ops'; run 'apm-fun login' again to change permissions.`;
}

export function extractRawPayload(result: McpToolResult): unknown {
  if (result.structuredContent !== undefined) return result.structuredContent;
  const text = (result.content ?? []).find(
    (item) => item.type === "text" && typeof item.text === "string",
  )?.text;
  if (!text) return null;
  try {
    return JSON.parse(text);
  } catch {
    return text;
  }
}

export function asEnvelope(payload: unknown): ServerEnvelope | null {
  if (!payload || typeof payload !== "object" || Array.isArray(payload)) return null;
  const rec = payload as Record<string, unknown>;
  if (typeof rec.status !== "number" || !("response" in rec)) return null;
  const headers =
    rec.headers && typeof rec.headers === "object" && !Array.isArray(rec.headers)
      ? (rec.headers as Record<string, string>)
      : undefined;
  return { status: rec.status, headers, response: rec.response };
}

function extractOrderIdFromResponse(response: unknown): string | undefined {
  if (!response || typeof response !== "object" || Array.isArray(response)) return undefined;
  const rec = response as Record<string, unknown>;
  if (rec.data && typeof rec.data === "object" && !Array.isArray(rec.data)) {
    const dataOrderId = (rec.data as Record<string, unknown>).order_id;
    if (typeof dataOrderId === "string" && dataOrderId) return dataOrderId;
  }
  if (typeof rec.order_id === "string" && rec.order_id) return rec.order_id;
  if (rec.error && typeof rec.error === "object" && !Array.isArray(rec.error)) {
    const errOrderId = (rec.error as Record<string, unknown>).order_id;
    if (typeof errOrderId === "string" && errOrderId) return errOrderId;
  }
  return undefined;
}

function missingScopeOutput(operation: string): ExecutionOutput {
  return {
    exitCode: 1,
    data: {
      error: "MISSING_PERMISSION",
      operation,
      message: formatMissingPermissionMessage(operation),
    },
  };
}

function preconditionFailedOutput(envelope: ServerEnvelope): ExecutionOutput {
  return {
    exitCode: 1,
    data: {
      error: "PRECONDITION_FAILED",
      status: 412,
      message:
        "Task was modified remotely (412 Precondition Failed). Re-read with 'apm-fun task get', review the diff, and re-confirm before retrying with the new ETag.",
      response: envelope.response,
    },
  };
}

export async function invokeTool(
  invoker: McpInvoker,
  operation: string,
  args: Record<string, unknown>,
): Promise<{ result?: McpToolResult; missingScope?: ExecutionOutput }> {
  try {
    const result = await invoker.callTool(operation, args);
    if (result.isError) {
      const payload = extractRawPayload(result);
      if (typeof payload === "string" && isToolNotFoundText(payload)) {
        return { missingScope: missingScopeOutput(operation) };
      }
    }
    return { result };
  } catch (err) {
    if (err instanceof Error && isToolNotFoundText(err.message)) {
      return { missingScope: missingScopeOutput(operation) };
    }
    throw err;
  }
}

export async function executeOps(
  invoker: McpInvoker,
  keyword?: string,
  refresh = false,
): Promise<ExecutionOutput> {
  const tools = await invoker.listTools({ refresh });
  const needle = keyword?.trim().toLowerCase();
  const filtered = needle
    ? tools.filter(
        (t) =>
          t.name.toLowerCase().includes(needle) ||
          (t.description ?? "").toLowerCase().includes(needle),
      )
    : tools;
  return {
    exitCode: 0,
    data: filtered.map((t) => ({ name: t.name, description: t.description ?? "" })),
  };
}

export async function executeSchema(
  invoker: McpInvoker,
  operation: string,
  refresh = false,
): Promise<ExecutionOutput> {
  let tools = await invoker.listTools({ refresh });
  let match: CachedTool | undefined = tools.find((t) => t.name === operation);
  if (!match && !refresh) {
    tools = await invoker.listTools({ refresh: true });
    match = tools.find((t) => t.name === operation);
  }
  if (!match) return missingScopeOutput(operation);
  return {
    exitCode: 0,
    data: {
      name: match.name,
      description: match.description ?? "",
      inputSchema: match.inputSchema ?? {},
      ...(match.annotations ? { annotations: match.annotations } : {}),
    },
  };
}

// One line of facts per task: the full spec (hundreds of lines each) stays behind `task get` / `--full`.
function summarizeTaskList(envelope: { response?: unknown }): unknown {
  const response = envelope.response as { data?: unknown; meta?: { next_cursor?: unknown } } | undefined;
  if (!Array.isArray(response?.data)) return undefined;
  const tasks = response.data.map((task: Record<string, unknown>) => {
    const engine = task.engine as { sync_state?: string; error_code?: string } | undefined;
    const runState = task.run_state as { state?: unknown; reason?: unknown } | undefined;
    return {
      task_id: task.task_id,
      name: task.name,
      chain: task.chain,
      status: task.status,
      version: task.version,
      spec_hash: task.spec_hash,
      run_state: runState?.state,
      run_reason: runState?.reason ?? null,
      sync_state: engine?.sync_state ?? null,
      sync_error: engine?.error_code ?? null,
      labels: task.labels,
      updated_at: task.updated_at,
    };
  });
  return { tasks, next_cursor: response.meta?.next_cursor ?? null, hint: "Full spec: task get <task_id>, or task list --full." };
}

interface BatchItem {
  id: string;
  status_code: number;
  code?: string;
  version?: number;
  sync_state?: string;
  changes?: unknown[];
  labels?: { status_code: number; code?: string };
}

function classifyBatchItem(item: BatchItem, requestedLabels = false): TaskResult {
  if (item.code === "unknown" || item.status_code >= 500) return { ...item, result: "unknown" };
  if (item.status_code >= 400) return { ...item, result: "failed" };
  if (item.labels) {
    if (item.labels.code === "unknown" || item.labels.status_code >= 500) return { ...item, result: "labels_unknown" };
    if (item.labels.status_code >= 400) return { ...item, result: "labels_failed" };
  }
  const unchanged = !requestedLabels && !item.labels && Array.isArray(item.changes) && item.changes.length === 0;
  return { ...item, result: unchanged ? "unchanged" : "changed" };
}

export function batchTaskResults(
  response: unknown, items?: { id: string; labels?: unknown }[], operation?: string,
): TaskResult[] {
  const results = (response as { data?: { results?: BatchItem[] } } | null)?.data?.results;
  if (!items) {
    // Search results and other unrelated arrays also use data.results.
    if (!Array.isArray(results) || !results.every(item =>
      item !== null && typeof item === "object" && typeof item.status_code === "number"
    )) return [];
    return results.map(item => classifyBatchItem(item));
  }
  // Update IDs are unique. A missing result must not hide a later refusal.
  // Transitions can repeat an ID and must keep positional matching.
  const byId = operation === "batchUpdateStrategyTasks" && Array.isArray(results)
    ? new Map(results.map(item => [item?.id, item]))
    : undefined;
  return items.map(({ id, labels }, index) => {
    const item = byId ? byId.get(id) : results?.[index];
    if (!item || item.id !== id || typeof item.status_code !== "number") return { id, result: "unknown" };
    return classifyBatchItem(item, labels !== undefined);
  });
}

export function batchErrorUnknown(err: unknown): boolean {
  if (err instanceof StreamableHTTPError && err.code !== undefined && err.code >= 400 && err.code < 500) return false;
  return !(err instanceof PreSendError || (err instanceof Error && isInputValidationErrorText(err.message)));
}

export function taskResultCounts(results: TaskResult[]) {
  const count = (kind: TaskResult["result"]) => results.filter(item => item.result === kind).length;
  const failed = count("failed");
  const unknown = count("unknown");
  const labels_failed = count("labels_failed");
  const labels_unknown = count("labels_unknown");
  return {
    changed: count("changed"), unchanged: count("unchanged"), failed, unknown, labels_failed, labels_unknown,
    exitCode: unknown || labels_unknown ? 2 : failed || labels_failed ? 1 : 0,
  };
}

export async function executeCall(
  invoker: McpInvoker,
  operation: string,
  args: Record<string, unknown>,
  summary = false,
): Promise<ExecutionOutput> {
  if (GUARDED_ORDER_OPS.has(operation)) {
    return {
      exitCode: 1,
      data: {
        error: "USE_ORDER_COMMAND",
        operation,
        message: `Refusing to invoke '${operation}' via generic 'call'. Use 'apm-fun order buy|sell|cancel' instead so order journaling and unknown-outcome handling run.`,
      },
    };
  }
  const batch = operation === "batchUpdateStrategyTasks" || operation === "batchPauseStrategyTasks" || operation === "batchResumeStrategyTasks";
  let invoked;
  try {
    invoked = await invokeTool(invoker, operation, args);
  } catch (err) {
    if (!batch) throw err;
    const error = err instanceof Error ? err.message : String(err);
    return { exitCode: batchErrorUnknown(err) ? 2 : 1, data: { error } };
  }
  const { result, missingScope } = invoked;
  if (missingScope) return missingScope;
  const payload = extractRawPayload(result!);
  const envelope = asEnvelope(payload);
  if (envelope?.status === 200 && !result!.isError) {
    const items = batch ? (args.body as { items: { id: string }[] }).items : undefined;
    const outcomes = batchTaskResults(envelope.response, items, operation);
    if (outcomes.length) return { exitCode: taskResultCounts(outcomes).exitCode, data: payload };
  } else if (batch) {
    const unknown = envelope ? envelope.status >= 500 : !result!.isError;
    return { exitCode: unknown ? 2 : 1, data: payload };
  }
  const hasIfMatch =
    typeof args.headers === "object" &&
    args.headers !== null &&
    "If-Match" in (args.headers as Record<string, unknown>);
  if (hasIfMatch && envelope?.status === 412) {
    return preconditionFailedOutput(envelope);
  }
  const summarized = summary && envelope?.status === 200 ? summarizeTaskList(envelope) : undefined;
  return { exitCode: result!.isError ? 1 : 0, data: summarized ?? payload ?? result };
}

export async function executeTaskCreate(
  invoker: McpInvoker,
  params: { operation: string; idempotencyKey: string; body: Record<string, unknown> },
): Promise<ExecutionOutput> {
  const retryHint = `Retry with --idempotency-key ${params.idempotencyKey} and the same --json`;
  let result: McpToolResult;
  try {
    const invoked = await invokeTool(invoker, params.operation, {
      headers: { "Idempotency-Key": params.idempotencyKey },
      body: { ...params.body },
    });
    if (invoked.missingScope) return invoked.missingScope;
    result = invoked.result!;
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    if (err instanceof PreSendError) {
      return { exitCode: 1, data: { idempotency_key: params.idempotencyKey, error: message } };
    }
    return {
      exitCode: 2,
      data: {
        idempotency_key: params.idempotencyKey,
        error: message,
        next_step: retryHint,
      },
    };
  }

  const payload = extractRawPayload(result);
  const envelope = asEnvelope(payload);
  if (envelope && envelope.status >= 500) {
    return {
      exitCode: 2,
      data: {
        idempotency_key: params.idempotencyKey,
        error: payload,
        next_step: retryHint,
      },
    };
  }

  return {
    exitCode: result.isError ? 1 : 0,
    data: { idempotency_key: params.idempotencyKey, result: payload ?? result },
  };
}

export async function executeTaskGet(
  invoker: McpInvoker,
  operation: string,
  id: string,
): Promise<ExecutionOutput> {
  const { result, missingScope } = await invokeTool(invoker, operation, { path: { id } });
  if (missingScope) return missingScope;
  const payload = extractRawPayload(result!);
  if (result!.isError) return { exitCode: 1, data: payload ?? result };
  const envelope = asEnvelope(payload);
  return {
    exitCode: 0,
    data: {
      etag: envelope?.headers?.etag ?? null,
      task: envelope ? envelope.response : (payload ?? result),
    },
  };
}

export async function executeTaskPatch(
  invoker: McpInvoker,
  operation: string,
  params: { id: string; ifMatch: string; patch: Record<string, unknown> },
): Promise<ExecutionOutput> {
  const { result, missingScope } = await invokeTool(invoker, operation, {
    path: { id: params.id },
    headers: { "If-Match": params.ifMatch },
    body: { ...params.patch },
  });
  if (missingScope) return missingScope;
  const payload = extractRawPayload(result!);
  const envelope = asEnvelope(payload);
  if (envelope?.status === 412) return preconditionFailedOutput(envelope);
  return { exitCode: result!.isError ? 1 : 0, data: payload ?? result };
}

function buildRetryCommand(
  side: "buy" | "sell",
  chain: string,
  requestId: string,
  body: Record<string, unknown>,
): string {
  const escapedJson = JSON.stringify(body).replace(/'/g, "'\\''");
  return `npx -y ${PKG_NAME}@${PKG_VERSION} order ${side} --chain ${chain} --request-id ${requestId} --json '${escapedJson}'`;
}

async function callOrderWithInvertedOutcome(
  invoker: McpInvoker,
  opts: {
    operation: string;
    args: Record<string, unknown>;
    context: Record<string, unknown>;
    retryCommand?: string;
    thrownNextStep: string;
    serverUnknownNextStep: (orderId?: string) => string;
    onEvent?: (status: OrderJournalStatus, extra?: { order_id?: string; error?: string }) => Promise<void>;
  },
): Promise<{
  output?: ExecutionOutput;
  envelope?: ServerEnvelope;
  payload?: unknown;
  orderId?: string;
}> {
  let result: McpToolResult;
  try {
    const invoked = await invokeTool(invoker, opts.operation, opts.args);
    if (invoked.missingScope) {
      await opts.onEvent?.("rejected", { error: "MISSING_PERMISSION" });
      return { output: invoked.missingScope };
    }
    result = invoked.result!;
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    // Pre-send errors (auth/credentials/connect) and -32602 input validation rejections never ran the handler.
    if (err instanceof PreSendError || isInputValidationErrorText(message)) {
      await opts.onEvent?.("rejected", { error: message });
      return {
        output: {
          exitCode: 1,
          data: { ...opts.context, error: message },
        },
      };
    }
    // Any other error thrown once tools/call was sent has an unknown outcome.
    await opts.onEvent?.("outcome_unknown", { error: message });
    return {
      output: {
        exitCode: 2,
        data: {
          status: "outcome_unknown",
          ...opts.context,
          error: message,
          ...(opts.retryCommand ? { retry_command: opts.retryCommand } : {}),
          next_step: opts.thrownNextStep,
        },
      },
    };
  }

  const payload = extractRawPayload(result);
  const envelope = asEnvelope(payload);
  const response = envelope ? envelope.response : payload;
  const orderId = extractOrderIdFromResponse(response);

  // Known rejection: server input validation (-32602) where no handler ran.
  if (result.isError && typeof payload === "string" && isInputValidationErrorText(payload)) {
    await opts.onEvent?.("rejected", { error: payload });
    return {
      output: {
        exitCode: 1,
        data: { ...opts.context, error: payload },
      },
    };
  }

  // Known rejection: 4xx server envelope.
  if (envelope && envelope.status >= 400 && envelope.status < 500) {
    await opts.onEvent?.("rejected", { order_id: orderId, error: `HTTP_${envelope.status}` });
    return {
      output: {
        exitCode: 1,
        data: { ...opts.context, error: payload },
      },
    };
  }

  // Success requires proof: non-error result with a 2xx server envelope.
  if (!result.isError && envelope && envelope.status >= 200 && envelope.status < 300) {
    return { envelope, payload, orderId };
  }

  // Everything else (5xx, 1xx/3xx, unparseable text, non-envelope object, empty content) is outcome_unknown.
  const errLabel = envelope ? `HTTP_${envelope.status}` : "UNPROVEN_OUTCOME";
  await opts.onEvent?.("outcome_unknown", { order_id: orderId, error: errLabel });
  return {
    output: {
      exitCode: 2,
      data: {
        status: "outcome_unknown",
        ...(envelope ? { http_status: envelope.status } : {}),
        ...opts.context,
        ...(orderId ? { order_id: orderId } : {}),
        ...(opts.retryCommand ? { retry_command: opts.retryCommand } : {}),
        result: payload,
        next_step: opts.serverUnknownNextStep(orderId),
      },
    },
  };
}

export async function executeOrderPlace(
  invoker: McpInvoker,
  opts: {
    configDir: string;
    operation: string;
    chain: string;
    side: "buy" | "sell";
    requestId: string;
    body: Record<string, unknown>;
    now?: () => Date;
    journalAppend?: typeof appendOrderJournal;
    warn?: (message: string) => void;
  },
): Promise<ExecutionOutput> {
  const now = opts.now ?? (() => new Date());
  const append = opts.journalAppend ?? appendOrderJournal;
  const warn = opts.warn ?? ((msg: string) => process.stderr.write(`${msg}\n`));
  const bodyCopy: Record<string, unknown> = { ...opts.body };
  const retryCommand = buildRetryCommand(opts.side, opts.chain, opts.requestId, bodyCopy);

  const buildEntry = (status: OrderJournalStatus, extra?: { order_id?: string; error?: string }) => ({
    timestamp: now().toISOString(),
    chain: opts.chain,
    side: opts.side,
    request_id: opts.requestId,
    params: bodyCopy,
    status,
    ...extra,
  });

  // Pre-send journal write is FATAL: never send an order without recording it first.
  await append(opts.configDir, buildEntry("pending"));

  // Post-send journal failures must warn on stderr and still return/print the order result.
  const safeRecord = async (
    status: OrderJournalStatus,
    extra?: { order_id?: string; error?: string },
  ) => {
    try {
      await append(opts.configDir, buildEntry(status, extra));
    } catch (err) {
      warn(
        `Warning: failed to update order journal for request_id ${opts.requestId}: ${err instanceof Error ? err.message : String(err)}`,
      );
    }
  };

  const outcome = await callOrderWithInvertedOutcome(invoker, {
    operation: opts.operation,
    args: { path: { chain: opts.chain }, body: bodyCopy },
    context: { chain: opts.chain, side: opts.side, request_id: opts.requestId },
    retryCommand,
    thrownNextStep: `Order outcome is UNKNOWN (error after sending; the gateway may have accepted it). Do NOT generate a new request_id. Retry with: ${retryCommand}`,
    serverUnknownNextStep: (orderId) =>
      `Order outcome is UNKNOWN.${orderId ? ` Check live status with 'order status ${orderId} --chain ${opts.chain}'.` : ""} Do NOT generate a new request_id. Retry with: ${retryCommand}`,
    onEvent: safeRecord,
  });
  if (outcome.output) return outcome.output;

  const summary = {
    request_id: opts.requestId,
    chain: opts.chain,
    side: opts.side,
    ...(outcome.orderId ? { order_id: outcome.orderId } : {}),
  };
  // A 2xx answer whose order status is "failed" is a refusal with nothing executed, not a placed order.
  const placed = (outcome.envelope?.response as { data?: { status?: unknown; error_code?: unknown } } | undefined)?.data;
  if (placed?.status === "failed") {
    const errorCode = typeof placed.error_code === "string" ? placed.error_code : "ORDER_FAILED";
    await safeRecord("rejected", { order_id: outcome.orderId, error: errorCode });
    return { exitCode: 1, data: { ...summary, error: errorCode, result: outcome.payload } };
  }

  await safeRecord("submitted", { order_id: outcome.orderId });
  return { exitCode: 0, data: { ...summary, result: outcome.payload } };
}

export async function executeOrderCancel(
  invoker: McpInvoker,
  opts: { operation: string; chain: string; orderId: string },
): Promise<ExecutionOutput> {
  const retryHint = `Check live status with 'order status ${opts.orderId} --chain ${opts.chain}', and retry cancel with the same order_id if still open.`;
  const outcome = await callOrderWithInvertedOutcome(invoker, {
    operation: opts.operation,
    args: { path: { chain: opts.chain, order_id: opts.orderId } },
    context: { chain: opts.chain, order_id: opts.orderId },
    thrownNextStep: `Cancel outcome is UNKNOWN. ${retryHint}`,
    serverUnknownNextStep: () => `Cancel outcome is UNKNOWN. ${retryHint}`,
  });
  if (outcome.output) return outcome.output;
  return { exitCode: 0, data: outcome.payload };
}
