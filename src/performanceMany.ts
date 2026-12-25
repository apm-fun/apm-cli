import { MCP_OPS, type PerformanceQuery } from "./args.js";
import type { ExecutionOutput } from "./execution.js";
import type { McpInvoker } from "./mcp.js";
import { callOk, listAllTasks, realSleep, stepErrorOutput } from "./taskBatch.js";

const BATCH_SIZE = 2000;
type Row = (string | boolean | number | null)[];
type Availability = Record<string, boolean>;

interface PerformancePage {
  fields: "core";
  columns: string[];
  rows: Row[];
  summary: Record<string, number | null | string[]>;
  analytics_available: Availability;
  fees_available: Availability;
}

async function batches(invoker: McpInvoker, { selector, chain }: PerformanceQuery) {
  // Only the server's group selector includes recently removed members.
  if ("group_id" in selector) return [selector];

  // Explicit IDs can refer to deleted tasks, which never appear in the task list.
  let ids: string[];
  if ("task_ids" in selector) {
    ids = selector.task_ids;
  } else {
    const tasks = await listAllTasks(invoker, MCP_OPS.taskList, realSleep, "label" in selector ? selector.label : undefined);
    ids = [...new Set(tasks.filter(task => !chain || task.chain === chain).map(task => task.task_id))];
    // The gateway supplies the empty summary and columns. An empty task_ids array is invalid.
    if (!ids.length) return [selector];
  }
  const parts = [];
  for (let i = 0; i < ids.length; i += BATCH_SIZE) {
    parts.push({ task_ids: ids.slice(i, i + BATCH_SIZE) });
  }
  return parts;
}

function mergeAvailability(pages: PerformancePage[], key: "analytics_available" | "fees_available") {
  const merged: Availability = {};
  for (const page of pages) {
    for (const [chain, available] of Object.entries(page[key])) {
      merged[chain] = merged[chain] !== false && available;
    }
  }
  return merged;
}

// Several USD totals are only in the summary. A missing price or fee makes its whole sum unknown.
function mergeSummary(pages: PerformancePage[]) {
  const sums: Record<string, number | null> = {};
  const unavailable = new Set<string>();
  for (const { summary } of pages) {
    for (const [key, value] of Object.entries(summary)) {
      if (Array.isArray(value)) {
        for (const chain of value) unavailable.add(chain);
      } else if (sums[key] !== null) {
        sums[key] = value === null ? null : (sums[key] ?? 0) + value;
      }
    }
  }
  return { ...sums, analytics_unavailable_chains: [...unavailable] };
}

function compareRows(columns: string[], sort = "pnl_abs_desc") {
  const id = columns.indexOf("task_id");
  const metric = columns.indexOf(sort === "avg_buy_tip_desc" ? "avg_buy_tip_native" :
    sort.startsWith("window_realized_") ? "window_realized_pnl_usd" : "total_pnl_usd");
  const score = (row: Row) => {
    const value = row[metric] as number | null;
    if (value === null) return Infinity;
    if (sort === "pnl_abs_desc") return -Math.abs(value);
    return sort.endsWith("_asc") ? value : -value;
  };
  return (a: Row, b: Row) => score(a) - score(b) || String(a[id]).localeCompare(String(b[id]));
}

export async function executePerformanceMany(invoker: McpInvoker, query: PerformanceQuery): Promise<ExecutionOutput> {
  const { chain, window, sort, limit } = query;
  const pages: PerformancePage[] = [];
  try {
    for (const selector of await batches(invoker, query)) {
      const body = { ...selector, fields: "core", limit: BATCH_SIZE,
        ...(chain && { chain }), ...(window && { window }), ...(sort && { sort }) };
      const { response } = await callOk(invoker, MCP_OPS.taskPerformanceMany, { body }, realSleep);
      pages.push(response.data);
    }
  } catch (err) {
    return stepErrorOutput(err);
  }

  const { fields, columns } = pages[0]!;
  const analytics_available = mergeAvailability(pages, "analytics_available");
  const fees_available = mergeAvailability(pages, "fees_available");
  const rows = pages.flatMap(page => page.rows);
  if (pages.length > 1) rows.sort(compareRows(columns, sort));
  const returned = Math.min(rows.length, limit ?? rows.length);
  return {
    exitCode: 0,
    data: {
      batches: pages.length,
      degraded: Object.values(analytics_available).includes(false) || Object.values(fees_available).includes(false),
      analytics_available, fees_available, summary: mergeSummary(pages),
      total_rows: rows.length, returned, truncated: returned < rows.length,
      fields, columns, rows: rows.slice(0, returned),
    },
  };
}
