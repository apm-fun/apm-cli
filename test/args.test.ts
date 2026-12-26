import { describe, expect, it } from "vitest";
import { MCP_OPS, parseCliArgs } from "../src/args.js";

describe("CLI argument-to-tool-call mapping (authoritative server contract)", () => {
  it("parses raw call with inline, @file, stdin (-), and omitted --json", async () => {
    const inline = await parseCliArgs([
      "call",
      "listWallets",
      "--json",
      '{"query":{"chain":"solana"}}',
    ]);
    expect(inline).toEqual({
      kind: "call",
      operation: "listWallets",
      args: { query: { chain: "solana" } },
    });

    const fromFile = await parseCliArgs(
      ["call", "createCopyTradeConfig", "--json", "@draft.json"],
      {
        readFile: async (p) => {
          expect(p).toBe("draft.json");
          return '{"body":{"fomo_handle":"alice"}}';
        },
      },
    );
    expect(fromFile).toEqual({
      kind: "call",
      operation: "createCopyTradeConfig",
      args: { body: { fomo_handle: "alice" } },
    });

    const fromStdin = await parseCliArgs(["call", "createAutoSellTask", "--json", "-"], {
      readStdin: async () => '{"body":{"token":"So111"}}',
    });
    expect(fromStdin).toEqual({
      kind: "call",
      operation: "createAutoSellTask",
      args: { body: { token: "So111" } },
    });

    const omitted = await parseCliArgs(["call", "listWallets"]);
    expect(omitted).toEqual({ kind: "call", operation: "listWallets", args: {} });
  });

  it("maps task create/validate/get/list/example/pause/resume/delete and result reads", async () => {
    expect(
      await parseCliArgs(["task", "create", "--json", '{"enabled":false,"name":"t1"}'], {
        generateRequestId: () => "idem-gen-1",
      }),
    ).toEqual({
      kind: "task_create",
      operation: MCP_OPS.taskCreate,
      idempotencyKey: "idem-gen-1",
      body: { enabled: false, name: "t1" },
    });

    expect(
      await parseCliArgs([
        "task",
        "create",
        "--idempotency-key",
        "idem-user-1234",
        "--json",
        '{"enabled":false}',
      ]),
    ).toEqual({
      kind: "task_create",
      operation: MCP_OPS.taskCreate,
      idempotencyKey: "idem-user-1234",
      body: { enabled: false },
    });

    expect(
      await parseCliArgs(["task", "example", "--chain", "solana", "--kind", "wallet_copy"]),
    ).toEqual({
      kind: "call",
      operation: MCP_OPS.taskExample,
      args: { query: { chain: "solana", kind: "wallet_copy" } },
    });

    expect(await parseCliArgs(["task", "validate", "--json", '{"enabled":false}'])).toEqual({
      kind: "call",
      operation: MCP_OPS.taskValidate,
      args: { body: { enabled: false } },
    });

    expect(await parseCliArgs(["task", "get", "task-123"])).toEqual({
      kind: "task_get",
      operation: MCP_OPS.taskGet,
      id: "task-123",
    });

    expect(
      await parseCliArgs(["task", "list", "--label", "whales", "--limit", "20", "--cursor", "c1"]),
    ).toEqual({
      kind: "call",
      operation: MCP_OPS.taskList,
      args: { query: { label: "whales", limit: 20, cursor: "c1" } },
      summary: true,
    });

    // Pause, resume, delete require --if-match; close_position is query string "true" only when given
    expect(await parseCliArgs(["task", "resume", "task-123", "--if-match", '"v1"'])).toEqual({
      kind: "call",
      operation: MCP_OPS.taskResume,
      args: { path: { id: "task-123" }, headers: { "If-Match": '"v1"' } },
    });
    expect(await parseCliArgs(["task", "pause", "task-123", "--if-match", '"v1"'])).toEqual({
      kind: "call",
      operation: MCP_OPS.taskPause,
      args: { path: { id: "task-123" }, headers: { "If-Match": '"v1"' } },
    });
    expect(
      await parseCliArgs(["task", "pause", "task-123", "--if-match", '"v1"', "--close-position"]),
    ).toEqual({
      kind: "call",
      operation: MCP_OPS.taskPause,
      args: {
        path: { id: "task-123" },
        headers: { "If-Match": '"v1"' },
        query: { close_position: "true" },
      },
    });
    expect(await parseCliArgs(["task", "delete", "task-123", "--if-match", '"v1"'])).toEqual({
      kind: "call",
      operation: MCP_OPS.taskDelete,
      args: { path: { id: "task-123" }, headers: { "If-Match": '"v1"' } },
    });
    expect(
      await parseCliArgs(["task", "delete", "task-123", "--if-match", '"v1"', "--close-position"]),
    ).toEqual({
      kind: "call",
      operation: MCP_OPS.taskDelete,
      args: {
        path: { id: "task-123" },
        headers: { "If-Match": '"v1"' },
        query: { close_position: "true" },
      },
    });

    // Result reads
    expect(
      await parseCliArgs([
        "task",
        "trades",
        "task-123",
        "--page",
        "2",
        "--limit",
        "10",
        "--outcome",
        "failed",
        "--since",
        "2026-12-01T00:00:00Z",
      ]),
    ).toEqual({
      kind: "call",
      operation: MCP_OPS.taskTrades,
      args: {
        path: { id: "task-123" },
        query: { page: 2, limit: 10, outcome: "failed", since: "2026-12-01T00:00:00Z" },
      },
    });
    expect(
      await parseCliArgs(["task", "orders", "task-123", "--limit", "15", "--cursor", "cur-2"]),
    ).toEqual({
      kind: "call",
      operation: MCP_OPS.taskOrders,
      args: { path: { id: "task-123" }, query: { limit: 15, cursor: "cur-2" } },
    });
    expect(await parseCliArgs(["task", "positions", "task-123"])).toEqual({
      kind: "call",
      operation: MCP_OPS.taskPositions,
      args: { path: { id: "task-123" } },
    });
    expect(await parseCliArgs(["task", "performance", "task-123"])).toEqual({
      kind: "call",
      operation: MCP_OPS.taskPerformance,
      args: { path: { id: "task-123" } },
    });
  });

  it("enforces --if-match on patch/pause/resume/delete and rejects unsupported flags", async () => {
    await expect(parseCliArgs(["task", "patch", "task-1", "--json", '{"name":"x"}'])).rejects.toThrow(
      /--if-match/,
    );
    await expect(parseCliArgs(["task", "pause", "task-1"])).rejects.toThrow(/--if-match/);
    await expect(parseCliArgs(["task", "resume", "task-1"])).rejects.toThrow(/--if-match/);
    await expect(parseCliArgs(["task", "delete", "task-1"])).rejects.toThrow(/--if-match/);
    await expect(parseCliArgs(["task", "positions", "task-1", "--limit", "10"])).rejects.toThrow(
      /Unknown flag/,
    );
    await expect(parseCliArgs(["task", "performance", "task-1", "--cursor", "c"])).rejects.toThrow(
      /Unknown flag/,
    );
    await expect(parseCliArgs(["task", "list", "--chain", "solana"])).rejects.toThrow(
      /Unknown flag/,
    );

    const parsed = await parseCliArgs([
      "task",
      "patch",
      "task-1",
      "--if-match",
      '"v3"',
      "--json",
      '{"name":"renamed","note":null}',
    ]);
    expect(parsed).toEqual({
      kind: "task_patch",
      operation: "updateStrategyTask",
      id: "task-1",
      ifMatch: '"v3"',
      patch: { name: "renamed", note: null },
    });
  });

  it("maps order buy/sell/cancel/status with nested path and gateway body", async () => {
    const buy = await parseCliArgs(
      [
        "order",
        "buy",
        "--chain",
        "solana",
        "--json",
        '{"wallet":"w1","token":"BONK","amount":"1.5","kind":"market","slippage_bps":100}',
      ],
      { generateRequestId: () => "req-generated-1" },
    );
    expect(buy).toEqual({
      kind: "order_place",
      operation: "placeCellOrder",
      chain: "solana",
      side: "buy",
      requestId: "req-generated-1",
      body: {
        wallet: "w1",
        token: "BONK",
        amount: "1.5",
        kind: "market",
        slippage_bps: 100,
        side: "buy",
        request_id: "req-generated-1",
      },
    });

    const sellRetry = await parseCliArgs(
      [
        "order",
        "sell",
        "--chain",
        "bsc",
        "--request-id",
        "req-existing-9",
        "--json",
        '{"wallet":"w2","token":"0xabc","amount":"50","kind":"market"}',
      ],
      { generateRequestId: () => "should-not-be-used" },
    );
    expect(sellRetry).toEqual({
      kind: "order_place",
      operation: "placeCellOrder",
      chain: "bsc",
      side: "sell",
      requestId: "req-existing-9",
      body: {
        wallet: "w2",
        token: "0xabc",
        amount: "50",
        kind: "market",
        side: "sell",
        request_id: "req-existing-9",
      },
    });

    expect(await parseCliArgs(["order", "cancel", "ord-42", "--chain", "robinhood"])).toEqual({
      kind: "order_cancel",
      operation: "cancelCellOrder",
      chain: "robinhood",
      orderId: "ord-42",
    });

    expect(await parseCliArgs(["order", "status", "ord-42", "--chain", "solana"])).toEqual({
      kind: "call",
      operation: "getCellOrderStatus",
      args: { path: { chain: "solana", order_id: "ord-42" } },
    });

    await expect(parseCliArgs(["order", "buy", "--json", '{"token":"X"}'])).rejects.toThrow(
      /--chain/,
    );
    await expect(
      parseCliArgs(["order", "buy", "--chain", "solana", "--json", '{"side":"sell"}']),
    ).rejects.toThrow(/Conflicting side/);
    await expect(
      parseCliArgs([
        "order",
        "buy",
        "--chain",
        "solana",
        "--request-id",
        "req-1",
        "--json",
        '{"request_id":"req-2"}',
      ]),
    ).rejects.toThrow(/Conflicting request_id/);
  });

  it("rejects non-object JSON payloads and unknown flags", async () => {
    await expect(parseCliArgs(["call", "foo", "--json", "[1,2,3]"])).rejects.toThrow(
      /must be a JSON object/,
    );
    await expect(parseCliArgs(["status", "--bogus"])).rejects.toThrow(/Unknown flag/);
  });
});

describe("task list summary", () => {
  const envelope = {
    status: 200,
    headers: {},
    response: {
      data: [
        {
          task_id: "t1", name: "Copy A", chain: "solana", status: "paused", version: 2, spec_hash: "a".repeat(64), labels: ["x"],
          engine: { sync_state: "failed", error_code: "wallet_unavailable" },
          updated_at: "2026-11-16T13:26:15.634Z", run_state: { state: "stopped", reason: "low_balance" },
          spec: { strategies: [{ id: "main" }], exec: { buy: {} } },
        },
      ],
      meta: { request_id: "r", next_cursor: "cur-2" },
    },
  };
  const invoker = {
    listTools: async () => [],
    callTool: async () => ({ content: [{ type: "text" as const, text: JSON.stringify(envelope) }] }),
  };

  it("prints one summary per task by default and drops the spec", async () => {
    const { parseCliArgs } = await import("../src/args.js");
    const { executeCall } = await import("../src/execution.js");
    const cmd = await parseCliArgs(["task", "list"]);
    if (cmd.kind !== "call") throw new Error("expected call");
    expect(cmd.summary).toBe(true);
    const out = await executeCall(invoker, cmd.operation, cmd.args, cmd.summary === true);
    expect(out.exitCode).toBe(0);
    expect(out.data).toEqual({
      tasks: [{
        task_id: "t1", name: "Copy A", chain: "solana", status: "paused", version: 2, spec_hash: "a".repeat(64),
        sync_state: "failed", sync_error: "wallet_unavailable",
        run_state: "stopped", run_reason: "low_balance", labels: ["x"], updated_at: "2026-11-16T13:26:15.634Z",
      }],
      next_cursor: "cur-2",
      hint: expect.stringContaining("task get"),
    });
  });

  it("--full returns the server envelope unchanged and is not sent to the server", async () => {
    const { parseCliArgs } = await import("../src/args.js");
    const { executeCall } = await import("../src/execution.js");
    const cmd = await parseCliArgs(["task", "list", "--full", "--limit", "5"]);
    if (cmd.kind !== "call") throw new Error("expected call");
    expect(cmd.args).toEqual({ query: { limit: 5 } });
    const out = await executeCall(invoker, cmd.operation, cmd.args, cmd.summary === true);
    expect(out.data).toEqual(envelope);
  });
});

describe("strategy task review arguments", () => {
  it("passes the signal hash as the fourth positional and requires both path parameters", async () => {
    const spec_hash = "a".repeat(64);
    expect(await parseCliArgs(["task", "versions", "a"])).toEqual({
      kind: "call", operation: "listStrategyTaskVersions", args: { path: { id: "a" } },
    });
    expect(await parseCliArgs(["task", "version", "a", spec_hash])).toEqual({
      kind: "call", operation: "getStrategyTaskVersion", args: { path: { id: "a", spec_hash } },
    });
    await expect(parseCliArgs(["task", "versions"])).rejects.toThrow("task id");
    await expect(parseCliArgs(["task", "version", "a"])).rejects.toThrow("spec_hash");
  });

  it("requires exactly one selector, independent of chain and display limit", async () => {
    const parse = (...args: string[]) => parseCliArgs(["task", "performance-many", ...args]);
    const selectors = [["--ids", "a,b"], ["--all"], ["--label", "x"], ["--group", "grp_a"]];
    for (const [i, selector] of selectors.entries()) {
      for (const other of selectors.slice(i + 1)) {
        await expect(parse(...selector, ...other)).rejects.toThrow("exactly one");
      }
    }
    await expect(parse("--chain", "bsc")).rejects.toThrow("exactly one");
    await expect(parse("--ids", " , ")).rejects.toThrow("--ids");
    await expect(parse("--label", " ")).rejects.toThrow("--label");
    await expect(parse("--all", "--limit", "0")).rejects.toThrow("--limit");
    await expect(parse("--all", "--cursor", "c")).rejects.toThrow("Unknown flag");
    expect(await parse("--all", "--chain", "bsc", "--window", "1d", "--sort", "pnl_asc", "--limit", "3")).toEqual({
      kind: "task_performance_many", selector: { all: true }, chain: "bsc", window: "1d", sort: "pnl_asc", limit: 3,
    });
  });
});

describe("batch edit arguments", () => {
  it.each(["patch-many", "swap-wallet"])("requires a saved preview alone for %s --apply", async command => {
    const parse = (...args: string[]) => parseCliArgs(["task", command, ...args]);
    for (const flag of ["--all", "--ids", "--label", "--chain", "--set", "--from", "--to", "--group"]) {
      await expect(parse("--apply", "--json", "@x", flag, "x")).rejects.toThrow("--apply --json");
    }
    await expect(parse("--apply")).rejects.toThrow("--apply --json");
    await expect(parse("--json", "@x")).rejects.toThrow("--apply --json");
    await expect(parse("--apply", "--json", '{"tasks":[]}')).rejects.toThrow("--apply --json");
  });

  it("checks the entire preview before sending anything and allows null after", async () => {
    const parse = (input: unknown) => parseCliArgs(["task", "patch-many", "--apply", "--json", "-"], {
      readStdin: async () => JSON.stringify(input),
    });
    const valid = { task_id: "a", if_match: '"1"', changes: [{ path: "name", after: null }] };
    expect(await parse({ tasks: [valid] })).toEqual({ kind: "task_batch_update", tasks: [valid] });
    await expect(parse({})).rejects.toThrow("preview");
    for (const bad of [null, { task_id: 1 }, { if_match: 1 }, { changes: [] }, { changes: [{}] },
      { changes: [{ path: "name" }] }, { changes: [{ path: 2, after: 1 }] }]) {
      await expect(parse({ tasks: [valid, bad && { ...valid, ...bad }] })).rejects.toThrow("preview");
    }
  });
});
