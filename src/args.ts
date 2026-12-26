import crypto from "node:crypto";
import fs from "node:fs/promises";
import { parseArgs } from "node:util";
import type { TaskSelection } from "./taskMany.js";
import { parseFieldSet, type FieldSet, type Change } from "./fieldSet.js";
import type { Feedback } from "./feedback.js";

export const MCP_OPS = {
  taskCreate: "createStrategyTask",
  taskPatch: "updateStrategyTask",
  taskValidate: "validateStrategyTask",
  taskGet: "getStrategyTask",
  taskList: "listStrategyTasks",
  taskPause: "pauseStrategyTask",
  taskResume: "resumeStrategyTask",
  taskDelete: "deleteStrategyTask",
  taskExample: "listStrategyTaskExamples",
  taskTrades: "listStrategyTaskTrades",
  taskOrders: "listStrategyTaskOrders",
  taskPositions: "listStrategyTaskPositions",
  taskPerformance: "getStrategyTaskPerformance",
  taskPerformanceMany: "queryStrategyTaskPerformance",
  taskVersions: "listStrategyTaskVersions",
  taskVersion: "getStrategyTaskVersion",
  taskBatchUpdate: "batchUpdateStrategyTasks",
  feedback: "submitFeedback",
  taskBatchPause: "batchPauseStrategyTasks",
  walletList: "listWallets",
  orderPlace: "placeCellOrder",
  orderCancel: "cancelCellOrder",
  orderStatus: "getCellOrderStatus",
} as const;

export interface PerformanceQuery {
  selector: { task_ids: string[] } | { label: string } | { group_id: string } | { all: true };
  chain?: string;
  window?: string;
  sort?: string;
  limit?: number;
}

export interface ReviewedTask {
  task_id: string;
  name?: string;
  chain?: string;
  if_match: string;
  changes: Pick<Change, "path" | "after">[];
}

export type ParsedCliCommand =
  | { kind: "help" }
  | { kind: "version" }
  | { kind: "login"; headless: boolean; scope?: string }
  | { kind: "logout" }
  | { kind: "status" }
  | { kind: "ops"; keyword?: string; refresh: boolean }
  | { kind: "schema"; operation: string; refresh: boolean }
  | { kind: "call"; operation: string; args: Record<string, unknown>; summary?: boolean }
  | { kind: "task_create"; operation: string; idempotencyKey: string; body: Record<string, unknown> }
  | ({ kind: "task_performance_many" } & PerformanceQuery)
  | { kind: "task_get"; operation: string; id: string }
  | { kind: "task_patch"; operation: string; id: string; ifMatch: string; patch: Record<string, unknown> }
  | { kind: "task_swap_wallet"; from: string; to: string; chain?: string; label?: string }
  | { kind: "task_batch_update"; tasks: ReviewedTask[] }
  | { kind: "feedback"; feedback: Feedback; apply: boolean }
  | { kind: "task_many"; action: "patch" | "pause" | "resume"; select: TaskSelection; sets: FieldSet[]; apply: boolean }
  | { kind: "order_place"; operation: string; chain: string; side: "buy" | "sell"; requestId: string; body: Record<string, unknown> }
  | { kind: "order_cancel"; operation: string; chain: string; orderId: string };

export interface ParseDependencies {
  readFile?: (filePath: string) => Promise<string>;
  readStdin?: () => Promise<string>;
  generateRequestId?: () => string;
}

const FLAG_OPTIONS = {
  type: { type: "string" },
  title: { type: "string" },
  body: { type: "string" },
  tool: { type: "string" },
  headless: { type: "boolean" },
  refresh: { type: "boolean" },
  "close-position": { type: "boolean" },
  full: { type: "boolean" },
  apply: { type: "boolean" },
  all: { type: "boolean" },
  help: { type: "boolean", short: "h" },
  version: { type: "boolean", short: "v" },
  json: { type: "string" },
  "if-match": { type: "string" },
  "idempotency-key": { type: "string" },
  chain: { type: "string" },
  kind: { type: "string" },
  label: { type: "string" },
  limit: { type: "string" },
  cursor: { type: "string" },
  page: { type: "string" },
  outcome: { type: "string" },
  since: { type: "string" },
  "request-id": { type: "string" },
  scope: { type: "string" },
  from: { type: "string" },
  to: { type: "string" },
  ids: { type: "string" },
  group: { type: "string" },
  window: { type: "string" },
  sort: { type: "string" },
  set: { type: "string", multiple: true },
} as const;

type FlagValues = Partial<Record<keyof typeof FLAG_OPTIONS, string | boolean | string[]>>;
type QueryFlagKey = "chain" | "kind" | "label" | "limit" | "cursor" | "page" | "outcome" | "since";

function allow(values: FlagValues, allowed: ReadonlyArray<keyof typeof FLAG_OPTIONS>): void {
  const set = new Set<string>(allowed);
  for (const key of Object.keys(values)) {
    if (!set.has(key)) throw new Error(`Unknown flag: --${key}`);
  }
}

function req(value: string | undefined, label: string): string {
  const trimmed = value?.trim();
  if (!trimmed) throw new Error(`Missing required ${label}`);
  return trimmed;
}

async function readAllStdin(): Promise<string> {
  const chunks: Buffer[] = [];
  for await (const chunk of process.stdin) {
    chunks.push(typeof chunk === "string" ? Buffer.from(chunk, "utf8") : chunk);
  }
  return Buffer.concat(chunks).toString("utf8");
}

async function loadText(spec: string, deps: ParseDependencies): Promise<string> {
  if (spec === "-") return (deps.readStdin ?? readAllStdin)();
  if (!spec.startsWith("@")) return spec;
  const filePath = spec.slice(1);
  if (!filePath) throw new Error("Invalid @file path: filename is empty");
  return deps.readFile ? deps.readFile(filePath) : fs.readFile(filePath, "utf8");
}

export async function loadJsonObject(
  spec: string,
  deps: ParseDependencies = {},
): Promise<Record<string, unknown>> {
  const raw = await loadText(spec, deps);
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch (err) {
    throw new Error(`Invalid JSON payload: ${(err as Error).message}`);
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new Error("JSON payload must be a JSON object");
  }
  return { ...(parsed as Record<string, unknown>) };
}

async function jsonOf(
  values: FlagValues,
  deps: ParseDependencies,
  requiredCtx?: string,
): Promise<Record<string, unknown> | undefined> {
  if (typeof values.json !== "string") {
    if (requiredCtx) throw new Error(`${requiredCtx} requires --json <@file|-|inline>`);
    return undefined;
  }
  return loadJsonObject(values.json, deps);
}

function buildQuery(values: FlagValues, keys: ReadonlyArray<QueryFlagKey>): Record<string, unknown> {
  const query: Record<string, unknown> = {};
  for (const key of keys) {
    const raw = values[key];
    if (typeof raw !== "string") continue;
    if (key === "limit" || key === "page") {
      const n = Number(raw);
      if (!Number.isInteger(n) || n <= 0) throw new Error(`Invalid --${key} value: ${raw}`);
      query[key] = n;
    } else {
      query[key] = raw;
    }
  }
  return query;
}

type SubcommandBuilder = (
  arg: string | undefined,
  values: FlagValues,
  deps: ParseDependencies,
  arg4?: string,
) => Promise<ParsedCliCommand>;

function taskReadSpec(
  op: string,
  action: string,
  queryKeys: ReadonlyArray<QueryFlagKey>,
): SubcommandBuilder {
  return async (idArg, values) => {
    allow(values, queryKeys);
    const id = req(idArg, `task id: apm-fun task ${action} <id>`);
    const query = buildQuery(values, queryKeys);
    return {
      kind: "call",
      operation: op,
      args: Object.keys(query).length ? { path: { id }, query } : { path: { id } },
    };
  };
}

function taskTransitionSpec(op: string, action: string, allowClosePosition: boolean): SubcommandBuilder {
  return async (idArg, values) => {
    allow(values, allowClosePosition ? ["if-match", "close-position"] : ["if-match"]);
    const id = req(idArg, `task id: apm-fun task ${action} <id> --if-match <etag>`);
    const ifMatch = req(
      values["if-match"] as string | undefined,
      "--if-match <etag> (read from 'apm-fun task get <id>')",
    );
    const args: Record<string, unknown> = { path: { id }, headers: { "If-Match": ifMatch } };
    if (allowClosePosition && values["close-position"] === true) {
      args.query = { close_position: "true" };
    }
    return { kind: "call", operation: op, args };
  };
}

function taskIds(raw: string): string[] {
  return raw.split(",").map((id) => id.trim()).filter(Boolean);
}

const performanceMany: SubcommandBuilder = async (_arg, values) => {
  allow(values, ["ids", "label", "group", "all", "chain", "window", "sort", "limit"]);
  if ([values.ids, values.label, values.group, values.all].filter((v) => v !== undefined).length !== 1) {
    throw new Error("task performance-many requires exactly one of --ids, --label, --group or --all.");
  }
  const option = (key: keyof typeof FLAG_OPTIONS) =>
    values[key] === undefined ? undefined : req(values[key] as string, `--${key}`);
  const ids = option("ids");
  const label = option("label");
  const group = option("group");
  let selector: PerformanceQuery["selector"];
  if (ids) {
    const task_ids = [...new Set(taskIds(ids))];
    if (!task_ids.length) throw new Error("Missing task IDs for --ids");
    selector = { task_ids };
  } else if (label) selector = { label };
  else if (group) selector = { group_id: group };
  else selector = { all: true };
  return {
    kind: "task_performance_many", selector, chain: option("chain"), window: option("window"),
    sort: option("sort"), ...buildQuery(values, ["limit"]),
  };
};

async function applyPreview(action: string, values: FlagValues, deps: ParseDependencies): Promise<ParsedCliCommand> {
  const source = values.json;
  if (!values.apply || typeof source !== "string" || !(source === "-" || source.startsWith("@")) ||
      Object.keys(values).some(key => key !== "apply" && key !== "json")) {
    throw new Error(`Use 'task ${action} --apply --json <@file|->' with the saved preview only. Selectors, --set, --from and --to belong to preview.`);
  }
  const { tasks } = await loadJsonObject(source, deps);
  if (!Array.isArray(tasks) || !tasks.every(task =>
    typeof task?.task_id === "string" && typeof task.if_match === "string" &&
    Array.isArray(task.changes) && task.changes.length &&
    task.changes.every((change: Partial<Change>) => typeof change?.path === "string" && Object.hasOwn(change, "after"))
  )) throw new Error("Invalid preview: expected tasks with task_id, if_match and nonempty changes containing path and after.");
  return { kind: "task_batch_update", tasks };
}

function taskManySpec(action: "patch" | "pause" | "resume"): SubcommandBuilder {
  return async (_arg, values) => {
    allow(values, action === "patch" ? ["set", "label", "chain", "ids", "all"] : ["label", "chain", "ids", "all", "apply"]);
    const name = `task ${action}-many`;
    const ids = typeof values.ids === "string" ? taskIds(values.ids) : undefined;
    const select: TaskSelection = {
      label: (values.label as string | undefined)?.trim() || undefined,
      chain: (values.chain as string | undefined)?.trim() || undefined,
      ids: ids?.length ? ids : undefined,
      all: values.all === true,
    };
    const narrowed = select.label !== undefined || select.chain !== undefined || select.ids !== undefined;
    if (!narrowed && !select.all) {
      throw new Error(`${name} needs to know which tasks: pass --label, --chain or --ids, or --all for every task.`);
    }
    if (narrowed && select.all) throw new Error(`${name}: --all cannot be combined with --label, --chain or --ids.`);
    const rawSets = Array.isArray(values.set) ? values.set : [];
    if (action === "patch" && rawSets.length === 0) {
      throw new Error(`${name} requires at least one --set <path>=<value>, e.g. --set exec.buy.fee.slippage_bps=1500`);
    }
    return { kind: "task_many", action, select, sets: rawSets.map(parseFieldSet), apply: values.apply === true };
  };
}

function orderPlaceSpec(side: "buy" | "sell"): SubcommandBuilder {
  return async (_arg, values, deps) => {
    allow(values, ["chain", "json", "request-id"]);
    const chain = req(values.chain as string | undefined, "--chain <chain>");
    const payload = (await jsonOf(values, deps, `order ${side}`))!;
    if ("side" in payload && payload.side !== side) {
      throw new Error(`Conflicting side: command is 'order ${side}' but --json has side '${String(payload.side)}'`);
    }
    const flagReqId = (values["request-id"] as string | undefined)?.trim();
    const jsonReqId =
      typeof payload.request_id === "string" && payload.request_id.trim()
        ? payload.request_id.trim()
        : undefined;
    if (flagReqId && jsonReqId && flagReqId !== jsonReqId) {
      throw new Error(`Conflicting request_id: --request-id is '${flagReqId}' but --json has '${jsonReqId}'`);
    }
    const requestId = flagReqId ?? jsonReqId ?? (deps.generateRequestId ?? (() => crypto.randomUUID()))();
    return {
      kind: "order_place",
      operation: MCP_OPS.orderPlace,
      chain,
      side,
      requestId,
      body: { ...payload, side, request_id: requestId },
    };
  };
}

const SUBCOMMANDS: Record<string, Record<string, SubcommandBuilder>> = {
  task: {
    create: async (_arg, values, deps) => {
      allow(values, ["json", "idempotency-key"]);
      const body = (await jsonOf(values, deps, "task create"))!;
      const explicitKey = (values["idempotency-key"] as string | undefined)?.trim();
      const idempotencyKey =
        explicitKey || (deps.generateRequestId ?? (() => crypto.randomUUID()))();
      return { kind: "task_create", operation: MCP_OPS.taskCreate, idempotencyKey, body };
    },
    validate: async (_arg, values, deps) => {
      allow(values, ["json"]);
      return { kind: "call", operation: MCP_OPS.taskValidate, args: { body: (await jsonOf(values, deps, "task validate"))! } };
    },
    get: async (idArg, values) => {
      allow(values, []);
      return { kind: "task_get", operation: MCP_OPS.taskGet, id: req(idArg, "task id: apm-fun task get <id>") };
    },
    list: async (_arg, values) => {
      allow(values, ["label", "limit", "cursor", "full"]);
      const query = buildQuery(values, ["label", "limit", "cursor"]);
      return {
        kind: "call",
        operation: MCP_OPS.taskList,
        args: Object.keys(query).length ? { query } : {},
        summary: values.full !== true,
      };
    },
    patch: async (idArg, values, deps) => {
      allow(values, ["if-match", "json"]);
      const id = req(idArg, "task id: apm-fun task patch <id> --if-match <etag> --json ...");
      const ifMatch = req(values["if-match"] as string | undefined, "--if-match <etag> (read from 'apm-fun task get <id>')");
      const patch = (await jsonOf(values, deps, "task patch"))!;
      if (Object.keys(patch).length === 0) throw new Error("task patch requires at least one field in --json");
      return { kind: "task_patch", operation: MCP_OPS.taskPatch, id, ifMatch, patch };
    },
    "swap-wallet": async (_arg, values) => {
      allow(values, ["from", "to", "chain", "label"]);
      const usage = "apm-fun task swap-wallet --from <address> --to <address>";
      return {
        kind: "task_swap_wallet",
        from: req(values.from as string | undefined, `--from <address>: ${usage}`),
        to: req(values.to as string | undefined, `--to <address>: ${usage}`),
        chain: (values.chain as string | undefined)?.trim() || undefined,
        label: (values.label as string | undefined)?.trim() || undefined,
      };
    },
    "patch-many": taskManySpec("patch"),
    "pause-many": taskManySpec("pause"),
    "resume-many": taskManySpec("resume"),
    pause: taskTransitionSpec(MCP_OPS.taskPause, "pause", true),
    resume: taskTransitionSpec(MCP_OPS.taskResume, "resume", false),
    delete: taskTransitionSpec(MCP_OPS.taskDelete, "delete", true),
    example: async (_arg, values) => {
      allow(values, ["chain", "kind"]);
      const query = buildQuery(values, ["chain", "kind"]);
      return { kind: "call", operation: MCP_OPS.taskExample, args: Object.keys(query).length ? { query } : {} };
    },
    trades: taskReadSpec(MCP_OPS.taskTrades, "trades", ["page", "limit", "outcome", "since"]),
    orders: taskReadSpec(MCP_OPS.taskOrders, "orders", ["limit", "cursor"]),
    positions: taskReadSpec(MCP_OPS.taskPositions, "positions", []),
    performance: taskReadSpec(MCP_OPS.taskPerformance, "performance", []),
    "performance-many": performanceMany,
    versions: taskReadSpec(MCP_OPS.taskVersions, "versions", []),
    version: async (idArg, values, _deps, hashArg) => {
      allow(values, []);
      const id = req(idArg, "task id: apm-fun task version <id> <spec_hash>");
      const spec_hash = req(hashArg, "spec_hash: apm-fun task version <id> <spec_hash>");
      return { kind: "call", operation: MCP_OPS.taskVersion, args: { path: { id, spec_hash } } };
    },
  },
  order: {
    buy: orderPlaceSpec("buy"),
    sell: orderPlaceSpec("sell"),
    cancel: async (orderIdArg, values) => {
      allow(values, ["chain"]);
      const chain = req(values.chain as string | undefined, "--chain <chain>");
      const orderId = req(orderIdArg, "order_id: apm-fun order cancel <order_id> --chain <chain>");
      return { kind: "order_cancel", operation: MCP_OPS.orderCancel, chain, orderId };
    },
    status: async (orderIdArg, values) => {
      allow(values, ["chain"]);
      const chain = req(values.chain as string | undefined, "--chain <chain>");
      const orderId = req(orderIdArg, "order_id: apm-fun order status <order_id> --chain <chain>");
      return { kind: "call", operation: MCP_OPS.orderStatus, args: { path: { chain, order_id: orderId } } };
    },
  },
};

export async function parseCliArgs(
  argv: string[],
  deps: ParseDependencies = {},
): Promise<ParsedCliCommand> {
  if (argv.length === 0) return { kind: "help" };

  let parsed: { values: FlagValues; positionals: string[] };
  try {
    parsed = parseArgs({ args: argv, options: FLAG_OPTIONS, strict: true, allowPositionals: true });
  } catch (err) {
    const e = err as NodeJS.ErrnoException;
    if (e.code === "ERR_PARSE_ARGS_UNKNOWN_OPTION") {
      throw new Error(e.message.replace("Unknown option", "Unknown flag"));
    }
    throw err;
  }

  const { values, positionals: pos } = parsed;
  if (values.help === true) return { kind: "help" };
  if (values.version === true && pos.length === 0) return { kind: "version" };

  const [cmd, sub, arg3] = pos;
  if (!cmd) return { kind: "help" };

  if (cmd in SUBCOMMANDS) {
    const group = SUBCOMMANDS[cmd]!;
    const action = req(sub, `${cmd} subcommand (${Object.keys(group).join("|")})`);
    if (cmd === "task" && (action === "patch-many" || action === "swap-wallet") && (values.apply || values.json !== undefined)) {
      return applyPreview(action, values, deps);
    }
    const builder = group[action];
    if (!builder) {
      throw new Error(`Unknown ${cmd} subcommand: ${action}. Expected: ${Object.keys(group).join(", ")}.`);
    }
    return builder(arg3, values, deps, pos[3]);
  }

  switch (cmd) {
    case "feedback": {
      allow(values, ["type", "title", "body", "tool", "request-id", "apply"]);
      const { type, title, body } = values;
      if (typeof type !== "string") throw new Error("Missing required --type");
      if (typeof title !== "string") throw new Error("Missing required --title");
      if (typeof body !== "string") throw new Error("Missing required --body");
      const feedback = {
        type, title, body: await loadText(body, deps),
        ...(typeof values.tool === "string" ? { tool: values.tool } : {}),
        ...(typeof values["request-id"] === "string" ? { request_id: values["request-id"] } : {}),
      };
      return { kind: "feedback", feedback, apply: values.apply === true };
    }
    case "login":
      allow(values, ["headless", "scope"]);
      return { kind: "login", headless: values.headless === true, scope: values.scope as string | undefined };
    case "logout":
      allow(values, []);
      return { kind: "logout" };
    case "status":
      allow(values, []);
      return { kind: "status" };
    case "ops":
      allow(values, ["refresh"]);
      return { kind: "ops", keyword: sub, refresh: values.refresh === true };
    case "schema":
      allow(values, ["refresh"]);
      return { kind: "schema", operation: req(sub, "operation name: apm-fun schema <operation>"), refresh: values.refresh === true };
    case "call":
      allow(values, ["json"]);
      return { kind: "call", operation: req(sub, "operation name: apm-fun call <operation>"), args: (await jsonOf(values, deps)) ?? {} };
    default:
      throw new Error(`Unknown command: ${cmd}. Run 'apm-fun --help' for usage.`);
  }
}
