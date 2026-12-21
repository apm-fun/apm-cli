import { describe, expect, it, vi } from "vitest";
import { MCP_OPS, parseCliArgs } from "../src/args.js";
import { executePerformanceMany } from "../src/performanceMany.js";

const columns = [
  "task_id", "name", "chain", "enabled", "total_pnl_usd", "realized_pnl_usd", "window_realized_pnl_usd",
  "window_fill_count", "buy_count", "avg_buy_network_native", "avg_buy_tip_native", "sell_count",
  "avg_sell_network_native", "avg_sell_tip_native", "total_fees_usd",
];
const row = (id: string, pnl: number | null, window = 0, tip: number | null = 0.01) =>
  [id, id, "solana", true, pnl, 0, window, 1, 1, 0.001, tip, 0, null, null, 1];
const page = (rows: ReturnType<typeof row>[], extra = {}) => ({
  columns, fields: "core", rows, returned: rows.length, total_rows: rows.length, truncated: false,
  analytics_available: { solana: true }, fees_available: { solana: true },
  summary: { matched_tasks: rows.length, traded_tasks: rows.length, analytics_unavailable_chains: [] },
  ...extra,
});
const ok = (data: unknown, next_cursor?: string) => ({
  structuredContent: { status: 200, response: { data, meta: { next_cursor } } },
});

async function run(args: string[], respond: (name: string, args: any) => unknown) {
  const cmd = await parseCliArgs(["task", "performance-many", ...args]);
  if (cmd.kind !== "task_performance_many") throw new Error("unexpected command");
  const callTool = vi.fn(async (name: string, args: any) => respond(name, args) as ReturnType<typeof ok>);
  const output = await executePerformanceMany({ callTool, listTools: vi.fn() }, cmd);
  return { ...output, calls: callTool.mock.calls };
}

describe("task performance-many", () => {
  const ids = Array.from({ length: 2000 }, (_, i) => `t${i}`);
  it("uses one core read for 2000 IDs and limits only the displayed rows", async () => {
    const rows = [row("t0", 7), row("t1", -1)];
    const data = page(rows, { summary: { matched_tasks: 2000, traded_tasks: 2, total_pnl_usd: 6, analytics_unavailable_chains: [] } });
    const result = await run(["--ids", ids.join(","), "--window", "1d", "--sort", "pnl_desc", "--limit", "1"], () => ok(data));
    expect(result.calls).toEqual([[MCP_OPS.taskPerformanceMany, {
      body: { task_ids: ids, window: "1d", sort: "pnl_desc", limit: 2000, fields: "core" },
    }]]);
    expect(result).toMatchObject({ exitCode: 0, data: {
      ...data, batches: 1, degraded: false, rows: [rows[0]], returned: 1, truncated: true,
    } });
  });

  it("deduplicates across the boundary, keeps deleted IDs, sums all batches and preserves degradation", async () => {
    const first = page([row("t0", 5)], {
      analytics_available: { solana: true, bsc: false }, fees_available: { solana: false },
      summary: { matched_tasks: 2000, traded_tasks: 1, analytics_unavailable_chains: ["bsc"],
        total_pnl_usd: 5, window_bought_usd: 7, network_usd: null, losing_tasks: 0 },
    });
    const second = page([row("stk_deleted", -12)], {
      analytics_available: { solana: true, bsc: true },
      summary: { matched_tasks: 1, traded_tasks: 1, analytics_unavailable_chains: [],
        total_pnl_usd: -12, window_bought_usd: 2, network_usd: 1, losing_tasks: 1 },
    });
    const result = await run(["--ids", [...ids, "t1", " stk_deleted", "stk_deleted"].join(","), "--limit", "1"],
      (_, { body }) => ok(body.task_ids.length === 2000 ? first : second));
    expect(result.calls.map(([op, { body }]) => [op, body.task_ids])).toEqual([
      [MCP_OPS.taskPerformanceMany, ids], [MCP_OPS.taskPerformanceMany, ["stk_deleted"]],
    ]);
    expect(result.data).toMatchObject({
      rows: second.rows, columns, batches: 2, total_rows: 2, returned: 1, truncated: true, degraded: true,
      analytics_available: { solana: true, bsc: false }, fees_available: { solana: false },
      summary: { matched_tasks: 2001, traded_tasks: 2, analytics_unavailable_chains: ["bsc"],
        total_pnl_usd: -7, window_bought_usd: 9, network_usd: null, losing_tasks: 1 },
    });
    expect(first.summary.matched_tasks).toBe(2000);
  });

  it("follows all task cursors, filters by chain before slicing and includes all rows by default", async () => {
    const tasks = [...ids, "last"].map(task_id => ({ task_id, chain: "robinhood" }));
    tasks.splice(2, 0, { task_id: "other", chain: "bsc" });
    const result = await run(["--all", "--chain", "robinhood"], (op, { query, body }) => {
      if (op === MCP_OPS.taskList) {
        const start = Number(query.cursor ?? 0);
        const end = start + query.limit;
        return ok(tasks.slice(start, end), end < tasks.length ? String(end) : undefined);
      }
      return ok(page(body.task_ids.map((id: string) => row(id, 1))));
    });
    expect(result.calls).toHaveLength(23);
    expect(result.calls.slice(-2).map(([, { body }]) => body)).toEqual([ids, ["last"]].map(task_ids =>
      ({ task_ids, chain: "robinhood", fields: "core", limit: 2000 })));
    expect(result.data).toMatchObject({ batches: 2, returned: 2001, truncated: false, summary: { matched_tasks: 2001 } });
  });

  it("lists by label and reports unavailable fees alone", async () => {
    const result = await run(["--label", "x"], op => op === MCP_OPS.taskList
      ? ok([{ task_id: "a", chain: "solana" }]) : ok(page([row("a", 3)], { fees_available: { solana: false } })));
    expect(result.calls[0]).toEqual([MCP_OPS.taskList, { query: { limit: 100, label: "x" } }]);
    expect(result.data).toMatchObject({ degraded: true, returned: 1, fees_available: { solana: false } });
  });

  it("queries the group once so recently removed members are included", async () => {
    const rows = [row("current", 5), row("removed", -3)];
    const result = await run(["--group", "grp_a"], (op, { body }) => {
      if (op === MCP_OPS.taskList) return ok([{ task_id: "current", chain: "solana" }]);
      return ok(page(body.group_id ? rows : rows.slice(0, 1)));
    });
    expect(result.calls).toEqual([[MCP_OPS.taskPerformanceMany, {
      body: { group_id: "grp_a", fields: "core", limit: 2000 },
    }]]);
    expect(result.data).toMatchObject({ batches: 1, rows, summary: { matched_tasks: 2, traded_tasks: 2 } });
  });

  it("passes chain and window directly to group expansion even when no members match", async () => {
    const result = await run(["--group", "grp_a", "--chain", "bsc", "--window", "30d"], () =>
      ok(page([], { analytics_available: {}, fees_available: {} })));
    expect(result.calls).toEqual([[MCP_OPS.taskPerformanceMany, {
      body: { group_id: "grp_a", chain: "bsc", window: "30d", fields: "core", limit: 2000 },
    }]]);
    expect(result.data).toMatchObject({ batches: 1, returned: 0, degraded: false });
  });

  it("returns the gateway's empty summary without sending an empty ID array", async () => {
    const data = page([], { analytics_available: {}, fees_available: {} });
    const result = await run(["--label", "empty"], op => op === MCP_OPS.taskList ? ok([]) : ok(data));
    expect(result.calls[1]).toEqual([MCP_OPS.taskPerformanceMany, { body: { label: "empty", fields: "core", limit: 2000 } }]);
    expect(result.data).toMatchObject({ ...data, degraded: false, batches: 1 });
  });

  it("surfaces the failed batch instead of returning a partial ranking", async () => {
    const response = { error: { code: "unavailable" } };
    const result = await run(["--ids", [...ids, "last"].join(",")], (_, { body }) =>
      body.task_ids.length === 1 ? { isError: true, structuredContent: { status: 503, response } } : ok(page([row("t0", 5)])));
    expect(result).toMatchObject({ exitCode: 1, data: { detail: response } });
  });

  it.each([
    ["pnl_abs_desc", "a,b,c,d"], ["pnl_asc", "b,c,a,d"], ["pnl_desc", "a,c,b,d"],
    ["window_realized_asc", "d,a,b,c"], ["window_realized_desc", "c,b,a,d"], ["avg_buy_tip_desc", "c,d,a,b"],
  ])("orders merged rows by %s with ID ties and nulls last", async (sort, order) => {
    const result = await run(["--ids", ["b", "d", ...ids.slice(2), "a", "c"].join(","), "--sort", sort], (_, { body }) =>
      ok(page(body.task_ids.length === 2000 ? [row("b", -10, 2, null), row("d", null, -1, 4)] :
        [row("c", 1, 3, 4), row("a", 10, 1, 1)])));
    const actual = (result.data as { rows: string[][] }).rows.map(r => r[0]);
    expect(actual.join(",")).toBe(order);
  });
});
