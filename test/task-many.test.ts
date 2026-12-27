import { describe, expect, it, vi } from "vitest";
import { MCP_OPS, parseCliArgs } from "../src/args.js";
import { executeCall } from "../src/execution.js";
import type { McpInvoker } from "../src/mcp.js";
import { executeTaskMany, parseFieldSet, type TaskManyParams } from "../src/taskMany.js";

const OPS = {
  taskList: MCP_OPS.taskList,
  taskGet: MCP_OPS.taskGet,
  taskPatch: MCP_OPS.taskPatch,
  taskPause: MCP_OPS.taskPause,
  taskBatchPause: MCP_OPS.taskBatchPause,
  taskResume: MCP_OPS.taskResume,
  taskValidate: MCP_OPS.taskValidate,
};
const sleep = async () => {};
const envelope = (status: number, response: unknown, headers?: Record<string, string>) => ({
  content: [{ type: "text", text: JSON.stringify({ status, headers, response }) }],
  ...(status >= 400 ? { isError: true } : {}),
});

interface Seed {
  id: string;
  chain?: string;
  enabled?: boolean;
  slippage?: number;
  amount?: string;
  exits?: Record<string, unknown>;
}

function spec(seed: Seed) {
  return {
    id: seed.id,
    schema: "apm.task/2",
    chain: seed.chain ?? "solana",
    enabled: seed.enabled ?? false,
    strategies: [{
      id: "main",
      entries: [{ id: "buy", do: { buy: { sizing: { mode: "fixed", amount: seed.amount ?? "0.1" } } } }],
      ...(seed.exits ? { exits: seed.exits } : {}),
    }],
    exec: { buy: { fee: { slippage_bps: seed.slippage ?? 2000 } } },
  };
}

function makeInvoker(seeds: Seed[], options: { onPatch?: (id: string, body: any) => unknown; invalid?: (spec: any) => unknown[] | null } = {}) {
  const specs = new Map(seeds.map((seed) => [seed.id, spec(seed)]));
  const version = new Map(seeds.map((seed) => [seed.id, 1]));
  const row = (id: string) => {
    const current = specs.get(id)!;
    return { task_id: id, version: version.get(id), name: id, chain: current.chain, status: current.enabled ? "active" : "paused", spec: current, engine: { sync_state: "synced" } };
  };
  const bump = (id: string) => version.set(id, version.get(id)! + 1);
  const callTool = vi.fn(async (name: string, args: Record<string, any>) => {
    if (name === OPS.taskList) return envelope(200, { data: seeds.map((seed) => row(seed.id)), meta: { next_cursor: null } });
    if (name === OPS.taskValidate) {
      const issues = options.invalid?.(args.body.spec) ?? null;
      return envelope(200, { data: { valid: !issues, issues: issues ?? [] } });
    }
    if (name === OPS.taskBatchPause) {
      const results = args.body.items.map(({ id }: { id: string }) => ({ id, status_code: 200, version: 2, sync_state: "syncing" }));
      return envelope(200, { data: { results } });
    }
    const id = args.path.id as string;
    if (name === OPS.taskGet) return envelope(200, { data: row(id) }, { etag: `"${id}-v${version.get(id)}"` });
    if (name === OPS.taskPause || name === OPS.taskResume) {
      specs.set(id, { ...specs.get(id)!, enabled: name === OPS.taskResume });
      bump(id);
      return envelope(200, {});
    }
    if (name === OPS.taskPatch) {
      const out = (options.onPatch ?? (() => envelope(200, {})))(id, args.body) as { isError?: boolean };
      if (!out.isError) specs.set(id, { ...specs.get(id)!, ...args.body });
      bump(id);
      return out;
    }
    throw new Error(`unexpected ${name}`);
  });
  const invoker = { listTools: vi.fn(), callTool } as unknown as McpInvoker;
  const writes = () =>
    callTool.mock.calls
      .filter(([name]) => name === OPS.taskPause || name === OPS.taskPatch || name === OPS.taskResume)
      .map(([name, args]) => `${name}:${args.path.id}`);
  const patches = () => callTool.mock.calls.filter(([name]) => name === OPS.taskPatch).map(([, args]) => args);
  return { invoker, callTool, writes, patches, specs };
}

const run = (invoker: McpInvoker, over: Partial<TaskManyParams>) =>
  executeTaskMany(invoker, { ops: OPS, action: "patch", select: { all: true }, sets: [], apply: false, sleep, ...over });

describe("task patch-many / pause-many / resume-many arguments", () => {
  it("parses --set values as JSON, falling back to text, and strips a leading spec.", () => {
    expect(parseFieldSet("exec.buy.fee.slippage_bps=1500")).toEqual({ path: ["exec", "buy", "fee", "slippage_bps"], value: 1500 });
    expect(parseFieldSet('spec.strategies.0.exits.tpsl_configs=[{"a":1}]')).toEqual({ path: ["strategies", "0", "exits", "tpsl_configs"], value: [{ a: 1 }] });
    expect(parseFieldSet("name=My task = v2")).toEqual({ path: ["name"], value: "My task = v2" });
    expect(() => parseFieldSet("enabled=true")).toThrow("resume-many");
    expect(() => parseFieldSet("novalue")).toThrow("<path>=<value>");
  });

  it("requires a way to choose tasks and at least one --set for patch-many", async () => {
    await expect(parseCliArgs(["task", "patch-many", "--set", "a.b=1"])).rejects.toThrow("--all");
    await expect(parseCliArgs(["task", "patch-many", "--label", "x"])).rejects.toThrow("--set");
    await expect(parseCliArgs(["task", "pause-many", "--all", "--chain", "bsc"])).rejects.toThrow("cannot be combined");
    await expect(parseCliArgs(["task", "pause-many", "--set", "a=1", "--all"])).rejects.toThrow("Unknown flag");
    expect(await parseCliArgs(["task", "patch-many", "--set", "a.b=1", "--set", "c=2", "--ids", "t1, t2", "--apply"])).toEqual({
      kind: "task_many", action: "patch", apply: true,
      select: { label: undefined, chain: undefined, ids: ["t1", "t2"], all: false },
      sets: [{ path: ["a", "b"], value: 1 }, { path: ["c"], value: 2 }],
    });
  });
});

describe("task patch-many", () => {
  const slippage = [parseFieldSet("exec.buy.fee.slippage_bps=1500")];

  it("previews before and after per task, skips tasks already at the value, and writes nothing", async () => {
    const { invoker, writes } = makeInvoker([{ id: "a" }, { id: "b", slippage: 1500 }, { id: "c", chain: "bsc" }]);
    const out = await run(invoker, { sets: slippage, select: { chain: "solana", all: false } });
    expect(out.exitCode).toBe(0);
    expect(out.data).toMatchObject({
      preview: true,
      tasks: [{ task_id: "a", running: false, changes: [{ path: "exec.buy.fee.slippage_bps", before: 2000, after: 1500 }] }],
      skipped: [{ task_id: "b", reason: "already has these values" }],
    });
    expect(writes()).toEqual([]);
  });

  it("changes a value nested inside an array by sending that task's own complete top-level field", async () => {
    const { invoker, patches } = makeInvoker([{ id: "a", amount: "0.1" }, { id: "b", amount: "0.3", exits: { follow_sell: {} } }]);
    const out = await run(invoker, { sets: [parseFieldSet("strategies.0.entries.0.do.buy.sizing.amount=0.5")], apply: true });
    expect(out.data).toMatchObject({ changed: 2, failed: 0 });
    const bodies = patches().map((args) => args.body);
    expect(Object.keys(bodies[0])).toEqual(["strategies"]);
    // A number is accepted where the spec holds a decimal string, and the rest of each task's strategies is kept.
    expect(bodies[0].strategies[0].entries[0].do.buy.sizing.amount).toBe("0.5");
    expect(bodies[1].strategies[0].exits).toEqual({ follow_sell: {} });
  });

  it("skips tasks that do not have the path instead of inventing structure", async () => {
    const { invoker } = makeInvoker([{ id: "a" }, { id: "b", exits: { tpsl_configs: [] } }]);
    const out = await run(invoker, { sets: [parseFieldSet('strategies.0.exits.tpsl_configs=[{"price_percentage":-3000}]')] });
    expect(out.data).toMatchObject({
      tasks: [{ task_id: "b" }],
      skipped: [{ task_id: "a", reason: "path not found in this task: strategies.0.exits.tpsl_configs" }],
    });
  });

  it("pauses, changes and resumes a running task; paused tasks stay paused", async () => {
    const { invoker, writes, specs } = makeInvoker([{ id: "live", enabled: true }, { id: "idle" }]);
    const out = await run(invoker, { sets: slippage, apply: true });
    expect(out.data).toMatchObject({ changed: 2, results: [{ task_id: "live", resumed: true }, { task_id: "idle" }] });
    expect(writes()).toEqual(["pauseStrategyTask:live", "updateStrategyTask:live", "resumeStrategyTask:live", "updateStrategyTask:idle"]);
    expect(specs.get("live")!.enabled).toBe(true);
    expect(specs.get("idle")!.enabled).toBe(false);
  });

  // Stopping a Hyperliquid task with positions kept hands them to manual, and a resume does not take them back.
  it("changes a running Hyperliquid task in place and never pauses it", async () => {
    const seeds = [{ id: "hl", chain: "hyperliquid", enabled: true }, { id: "sol", enabled: true }];
    const preview = await run(makeInvoker(seeds).invoker, { sets: slippage });
    expect((preview.data as { notes: string[] }).notes).toEqual([
      expect.stringContaining("must be paused"), expect.stringContaining("Hyperliquid tasks are changed without a pause"),
    ]);

    const { invoker, writes, specs } = makeInvoker(seeds);
    const out = await run(invoker, { sets: slippage, apply: true });
    expect(out.data).toMatchObject({ changed: 2, results: [{ task_id: "hl", result: "changed" }, { task_id: "sol", resumed: true }] });
    expect(writes()).toEqual(["updateStrategyTask:hl", "pauseStrategyTask:sol", "updateStrategyTask:sol", "resumeStrategyTask:sol"]);
    expect(specs.get("hl")!.enabled).toBe(true);

    const rejected = makeInvoker(seeds.slice(0, 1), { onPatch: () => envelope(400, { error: { code: "validation_error" } }) });
    expect((await run(rejected.invoker, { sets: slippage, apply: true })).data).toMatchObject({
      results: [{ task_id: "hl", result: "failed", task_state: "not changed" }],
    });
    expect(rejected.writes()).toEqual(["updateStrategyTask:hl"]);
  });

  it("says in the pause-many preview that Hyperliquid positions become manual holdings", async () => {
    const notes = async (chain: string) =>
      ((await run(makeInvoker([{ id: "t", chain, enabled: true }]).invoker, { action: "pause" })).data as { notes: string[] }).notes.join(" ");
    expect(await notes("hyperliquid")).toContain("manual holdings");
    expect(await notes("solana")).not.toContain("manual holdings");
  });

  it("reports values the server would reject before touching the task, in preview and on apply", async () => {
    const invalid = () => [{ field: "spec.exec.buy.fee.slippage_bps", reason: "too large" }];
    const preview = await run(makeInvoker([{ id: "live", enabled: true }], { invalid }).invoker, { sets: slippage });
    expect(preview.exitCode).toBe(1);
    expect(preview.data).toMatchObject({ tasks: [], invalid: [{ task_id: "live", detail: [{ reason: "too large" }] }] });

    const { invoker, writes } = makeInvoker([{ id: "live", enabled: true }], { invalid });
    const applied = await run(invoker, { sets: slippage, apply: true });
    expect(applied.exitCode).toBe(1);
    expect(applied.data).toMatchObject({ results: [{ task_id: "live", result: "failed", task_state: "not changed" }] });
    expect(writes()).toEqual([]);
  });

  it("resumes a running task unchanged when its change is rejected after the pause", async () => {
    const { invoker, writes, specs } = makeInvoker([{ id: "live", enabled: true }], {
      onPatch: () => envelope(400, { error: { code: "validation_error" } }),
    });
    const out = await run(invoker, { sets: slippage, apply: true });
    expect(out.exitCode).toBe(1);
    expect(out.data).toMatchObject({ results: [{ task_id: "live", result: "failed", task_state: "not changed, resumed" }] });
    expect(writes()).toEqual(["pauseStrategyTask:live", "updateStrategyTask:live", "resumeStrategyTask:live"]);
    expect(specs.get("live")!.enabled).toBe(true);
  });

  it("lists requested ids that match no task", async () => {
    const { invoker } = makeInvoker([{ id: "a" }]);
    const out = await run(invoker, { sets: slippage, select: { ids: ["a", "ghost"], all: false } });
    expect(out.data).toMatchObject({ tasks: [{ task_id: "a" }], skipped: [{ task_id: "ghost" }] });
  });
});

describe("task pause-many and resume-many", () => {
  it("pauses only running tasks and resumes only paused ones, after a preview that changes nothing", async () => {
    const seeds: Seed[] = [{ id: "live", enabled: true }, { id: "idle" }];
    const first = makeInvoker(seeds);
    const preview = await run(first.invoker, { action: "pause" });
    expect(preview.data).toMatchObject({ tasks: [{ task_id: "live" }], skipped: [{ task_id: "idle", reason: "already paused" }] });
    expect(first.callTool.mock.calls.map(([name]) => name)).toEqual([OPS.taskList]);

    const paused = makeInvoker(seeds);
    expect((await run(paused.invoker, { action: "pause", apply: true })).data).toMatchObject({ changed: 1 });
    expect(paused.callTool.mock.calls.map(([name]) => name)).toEqual([OPS.taskList, OPS.taskBatchPause]);
    expect(paused.callTool.mock.calls[1]![1]).toEqual({ body: { items: [{ id: "live", if_match: '"1"' }] } });

    const resumed = makeInvoker(seeds);
    const out = await run(resumed.invoker, { action: "resume", apply: true });
    expect(out.data).toMatchObject({ changed: 1, results: [{ task_id: "live", result: "skipped" }, { task_id: "idle", result: "changed" }] });
    expect(resumed.writes()).toEqual(["resumeStrategyTask:idle"]);
  });

  it("warns that resuming starts real-money trading", async () => {
    const { invoker } = makeInvoker([{ id: "idle" }]);
    const out = await run(invoker, { action: "resume" });
    expect((out.data as { notes: string[] }).notes.join(" ")).toContain("real-money");
  });
});

describe("rate limiting during a batch", () => {
  it("waits and retries when the gateway refuses a call outright, so a task is not left paused", async () => {
    const { invoker, callTool, specs } = makeInvoker([{ id: "live", enabled: true }]);
    const inner = callTool.getMockImplementation()!;
    let refusals = 2;
    callTool.mockImplementation(async (name: string, args: Record<string, any>) => {
      if (name === OPS.taskResume && refusals > 0) {
        refusals -= 1;
        throw new Error('Streamable HTTP error: Error POSTing to endpoint: {"error":{"code":"rate_limited","message":"Too many requests."}}');
      }
      return inner(name, args);
    });
    const waits: number[] = [];
    const out = await run(invoker, { sets: [parseFieldSet("exec.buy.fee.slippage_bps=1500")], apply: true, sleep: async (ms) => { waits.push(ms); } });
    expect(out.data).toMatchObject({ changed: 1, failed: 0, results: [{ task_id: "live", result: "changed", resumed: true }] });
    expect(waits).toEqual([5000, 10000]);
    expect(specs.get("live")!.enabled).toBe(true);
  });
});

describe("batch task transitions", () => {
  const ok = (data: unknown, next_cursor?: string) => ({ structuredContent: { status: 200, response: { data, meta: { next_cursor } } } });
  const rows = (count: number) => Array.from({ length: count }, (_, i) =>
    ({ task_id: String(i), chain: "solana", version: i + 7, spec: { enabled: true } }));
  const apply = (callTool: McpInvoker["callTool"]) =>
    run({ listTools: vi.fn(), callTool }, { action: "pause", apply: true });

  it.each([1, 100, 101])("pauses %i running tasks with each listed version as a quoted ETag", async count => {
    const data = rows(count);
    const writes: unknown[] = [];
    const result = await apply(async (name, args: any) => {
      if (name === OPS.taskList) {
        if (args.query.cursor) return ok(data.slice(100));
        return ok(data.slice(0, 100), count > 100 ? "next" : undefined);
      }
      writes.push([name, args]);
      return ok({ results: args.body.items.map(({ id }: { id: string }) => ({ id, status_code: 200, sync_state: "syncing" })) });
    });
    const items = data.map(task => ({ id: task.task_id, if_match: `"${task.version}"` }));
    expect(writes).toEqual([items.slice(0, 100), items.slice(100)].filter(batch => batch.length)
      .map(batch => ["batchPauseStrategyTasks", { body: { items: batch } }]));
    expect(result).toMatchObject({ exitCode: 0, data: { changed: count, unknown: 0, failed: 0 } });
  });

  const success = { id: "0", status_code: 200, version: 8, sync_state: "synced" };
  const conflict = { id: "1", status_code: 412, code: "version_conflict" };
  const unknown = { id: "2", status_code: 500, code: "unknown" };
  const cases = [
    { results: [success], exit: 0 },
    { results: [success, conflict], exit: 1 },
    { results: [success, { id: "1", status_code: 409, code: "invalid_state" }], exit: 1 },
    { results: [success, conflict, unknown], exit: 2 },
  ];
  for (const { results, exit } of cases) {
    it(`judges ${results.map(r => r.status_code)} per item for pause-many and both raw calls`, async () => {
      const response = ok({ results });
      const out = await apply(async name => name === OPS.taskList ? ok(rows(results.length)) : response);
      expect(out.exitCode).toBe(exit);
      expect(out.data).toMatchObject({
        changed: 1, failed: exit ? 1 : 0, unknown: exit === 2 ? 1 : 0,
        results: results.map(item => ({ ...item, task_id: item.id,
          result: item.status_code === 200 ? "changed" : item.status_code === 500 ? "unknown" : "failed" })),
      });
      expect(JSON.stringify(out.data)).not.toMatch(/resume/i);
      for (const op of ["batchPauseStrategyTasks", "batchResumeStrategyTasks"]) {
        const args = { body: { items: results.map(({ id }) => ({ id, if_match: '"7"' })) } };
        const raw = await executeCall({ listTools: vi.fn(), callTool: async () => response }, op, args);
        expect(raw).toEqual({ exitCode: exit, data: response.structuredContent });
      }
    });
  }

  it("reports an older gateway without falling back to single writes", async () => {
    const calls: string[] = [];
    const out = await apply(async name => {
      calls.push(name);
      if (name === OPS.taskList) return ok(rows(1));
      throw new Error("Unknown tool batchPauseStrategyTasks");
    });
    expect(calls).toEqual([OPS.taskList, OPS.taskBatchPause]);
    expect(out).toMatchObject({ exitCode: 1, data: {
      results: [{ task_id: "0", result: "failed", detail: { error: "MISSING_PERMISSION", operation: OPS.taskBatchPause } }],
    } });
  });

  it("keeps committed results and marks unanswered items unknown without replaying them", async () => {
    const out = await apply(async name => {
      if (name === OPS.taskList) return ok(rows(2));
      return ok({ results: [success] });
    });
    expect(out).toMatchObject({ exitCode: 2, data: { changed: 1, unknown: 1 } });
    const lost = await apply(async name => {
      if (name === OPS.taskList) return ok(rows(2));
      throw new Error("connection reset");
    });
    expect(lost).toMatchObject({ exitCode: 2, data: { unknown: 2 } });
  });
});

describe("generic call per-item exit codes", () => {
  const items = [{ id: "a", if_match: '"7"' }, { id: "b", if_match: '"8"' }];
  const calls = [
    { op: "batchPauseCopyTradeConfigs", args: { body: { items } } },
    { op: "batchResumeCopyTradeConfigs", args: { body: { items } } },
    { op: "batchPauseSniperConfigs", args: { body: { items } } },
    { op: "batchResumeSniperConfigs", args: { body: { items } } },
    { op: "setStrategyTaskBuyPause", args: { path: { id: "b" }, body: { paused: true } } },
    { op: "setStrategyTasksBuyPause", args: { body: { task_ids: ["a", "b"], paused: true } } },
    { op: "setStrategyTasksBuyPause", args: { body: { label: "alpha", paused: false } } },
  ];
  for (const { op, args } of calls) {
    it(`judges ${op} with ${Object.keys(args.body).join(", ")} and preserves the payload`, async () => {
      for (const [item, exitCode] of [
        [{ status_code: 202 }, 0],
        [{ status_code: 409, code: "invalid_state" }, 1],
        [{ status_code: 500 }, 2],
        [{ status_code: 409, code: "unknown" }, 2],
      ] as const) {
        const results = [...("path" in args ? [] : [{ id: "a", status_code: 200 }]), { id: "b", ...item }];
        const payload = { status: 200, response: { data: { results } } };
        const invoker = { listTools: vi.fn(), callTool: async () => ({ structuredContent: payload }) };
        const out = await executeCall(invoker, op, args);
        expect(out.exitCode).toBe(exitCode);
        expect(out.data).toBe(payload);
      }
    });
  }

  it("uses the response shape for new operations and prioritizes unknown over failure", async () => {
    const response = { data: { results: [{ status_code: 400 }, { status_code: 503 }] } };
    const invoker = { listTools: vi.fn(), callTool: async () => envelope(200, response) };
    expect(await executeCall(invoker, "newOperation", {})).toMatchObject({ exitCode: 2, data: { response } });
  });

  it("leaves empty, unrelated and mixed results unchanged", async () => {
    for (const results of [null, [], { status_code: 500 }, [{ status: "failed" }], [{ status_code: "409" }],
      [{ status_code: 500 }, null], [{ status_code: 409 }, { key: "search" }]]) {
      const payload = { status: 200, response: { data: { results } } };
      const invoker = { listTools: vi.fn(), callTool: async () => ({ structuredContent: payload }) };
      expect(await executeCall(invoker, "search", {})).toEqual({ exitCode: 0, data: payload });
    }
  });

  it("only interprets items on HTTP 200 without a tool error", async () => {
    const response = { data: { results: [{ status_code: 500 }] } };
    for (const [status, isError, exitCode] of [[200, true, 1], [202, false, 0]] as const) {
      const payload = { status, response };
      const invoker = { listTools: vi.fn(), callTool: async () => ({ structuredContent: payload, isError }) };
      expect(await executeCall(invoker, "newOperation", {})).toEqual({ exitCode, data: payload });
    }
  });

  it.each(["batchPauseStrategyTasks", "batchResumeStrategyTasks"])("keeps stricter outcome checks for %s", async op => {
    const args = { body: { items } };
    const call = (callTool: McpInvoker["callTool"]) => executeCall({ listTools: vi.fn(), callTool }, op, args);
    const first = { id: "a", status_code: 202 };
    const second = { id: "b", status_code: 200 };
    const response = (results: unknown[]) => envelope(200, { data: { results } });
    expect((await call(async () => response([first, second]))).exitCode).toBe(0);
    expect((await call(async () => response([first, { ...second, status_code: 500 }]))).exitCode).toBe(2);
    expect((await call(async () => response([first]))).exitCode).toBe(2);
    expect((await call(async () => envelope(503, {}))).exitCode).toBe(2);
    expect((await call(async () => { throw new Error("connection reset"); })).exitCode).toBe(2);
  });
});
