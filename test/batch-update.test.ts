import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { ErrorCode, McpError } from "@modelcontextprotocol/sdk/types.js";
import { describe, expect, it, vi } from "vitest";
import { MCP_OPS, parseCliArgs, type ReviewedTask } from "../src/args.js";
import { executeBatchUpdate } from "../src/batchUpdate.js";
import * as credentials from "../src/credentials.js";
import { executeCall } from "../src/execution.js";
import { createMcpClient, PreSendError } from "../src/mcp.js";
import { executeTaskMany } from "../src/taskMany.js";
import batch from "./fixtures/recorded-batch-update.json" with { type: "json" };
import invalid from "./fixtures/recorded-feedback-invalid-args.json" with { type: "json" };
import list from "./fixtures/recorded-list.json" with { type: "json" };

const update = MCP_OPS.taskBatchUpdate;
const read = MCP_OPS.taskList;
const [unchanged, conflict] = batch.response.data.results;
const row = list.response.data[0]!;
const timeout = new McpError(ErrorCode.RequestTimeout, "Request timed out");
const tasks = (n: number, after = "new"): ReviewedTask[] => Array.from({ length: n }, (_, i) => ({
  task_id: `task-${i + 1}`, name: row.name, chain: row.chain, if_match: '"33"', changes: [{ path: "name", after }],
}));
const results = (...items: unknown[]) => ({
  isError: false, structuredContent: { ...batch, response: { ...batch.response, data: { results: items } } },
});
const listed = (...rows: unknown[]) => ({
  isError: false, structuredContent: { ...list, response: { ...list.response, data: rows } },
});
const saved = (id: number, name = "new", version = 34) => ({
  ...row, task_id: `task-${id}`, version, name, spec: { ...row.spec, name },
});
const pending = (id: number) => saved(id, row.name, row.version);
// Changed and partial label results follow strategyTasks/batchUpdate.ts.
const changed = (id: string) => ({
  id, status_code: 200, version: 34, sync_state: "syncing", changes: [{ path: "name", before: row.name, after: "new" }],
});
const run = (callTool: ReturnType<typeof vi.fn>, input = tasks(1)) =>
  executeBatchUpdate({ callTool, listTools: vi.fn() }, input);
const ops = (callTool: ReturnType<typeof vi.fn>) => callTool.mock.calls.map(([op]) => op);

describe("reviewed updates", () => {
  it("sends only the reviewed rows, versions and ordered values even if another task appears", async () => {
    const amount = "strategies.0.entries.0.do.buy.sizing.amount";
    const cmd = await parseCliArgs(["task", "patch-many", "--all", "--set", "amount_unit=usd",
      "--set", `${amount}=0.1`, "--set", 'labels=["alpha"]']);
    if (cmd.kind !== "task_many") throw new Error("expected preview");
    const sizing = { mode: "fixed", amount: "0.1" };
    const spec = { ...row.spec, amount_unit: "native", strategies: [{ entries: [{ do: { buy: { sizing } } }] }] };
    const snapshot = { ...row, task_id: "task-1", spec, labels: ["old"] };
    const answer = { ...changed("task-1"), labels: { status_code: 200 },
      changes: [{ path: "amount_unit", before: "native", after: "usd" }] };
    const callTool = vi.fn().mockResolvedValueOnce(listed(snapshot))
      .mockImplementation(async op => op === read ? listed(snapshot, pending(2)) : results(answer));
    const preview = await executeTaskMany({ callTool, listTools: vi.fn() }, { ...cmd, ops: MCP_OPS });
    expect(preview.data).toMatchObject({ preview: true, action: "patch", tasks: [{
      task_id: "task-1", if_match: '"33"', running: true, run_reason: null,
      changes: [...answer.changes, { path: amount, before: "0.1", after: "0.1" }, { path: "labels", before: ["old"], after: ["alpha"] }],
    }] });
    expect(JSON.stringify(preview.data)).toContain("leader.buy_usd");
    const apply = await parseCliArgs(["task", "patch-many", "--apply", "--json", "@preview.json"],
      { readFile: async () => JSON.stringify(preview.data) });
    if (apply.kind !== "task_batch_update") throw new Error("expected apply");
    expect(await run(callTool, apply.tasks)).toMatchObject({ exitCode: 0, data: { changed: 1, results: [answer] } });
    expect(callTool.mock.calls).toEqual([[read, { query: { limit: 100 } }], [update, { body: { items: [
      { id: "task-1", if_match: '"33"', labels: ["alpha"], set: [
        { path: "amount_unit", value: "usd" }, { path: amount, value: "0.1" },
      ] },
    ] } }]]);
  });

  it("warns about restarting only when the wallet edit includes a wallet_removed task", async () => {
    const cmd = await parseCliArgs(["task", "patch-many", "--all", "--set", "wallets=[]"]);
    if (cmd.kind !== "task_many") throw new Error("expected preview");
    const callTool = vi.fn().mockResolvedValueOnce(listed(row))
      .mockResolvedValueOnce(listed({ ...row, run_state: { state: "stopped", reason: "wallet_removed" } }));
    const preview = async () => (await executeTaskMany({ callTool, listTools: vi.fn() }, { ...cmd, ops: MCP_OPS })).data;
    const first = await preview();
    expect(JSON.stringify(first)).toMatch(/Unfilled limit buys/);
    expect(JSON.stringify(first)).not.toMatch(/restarts live trading/);
    expect(JSON.stringify(await preview())).toMatch(/restarts live trading/);
  });

  it("returns the recorded results in order and never re-reads a first-send 412", async () => {
    const callTool = vi.fn().mockResolvedValue({ structuredContent: batch, isError: false });
    const out = await run(callTool, tasks(4));
    expect(out).toMatchObject({ exitCode: 1, data: {
      changed: 0, failed: 3, unchanged: 1, unknown: 0, labels_failed: 0, labels_unknown: 0,
      results: batch.response.data.results.map(item => ({
        ...item, task_id: item.id, chain: row.chain, name: row.name, result: item.status_code === 200 ? "unchanged" : "failed",
      })),
    } });
    expect(ops(callTool)).toEqual([update]);
  });

  it("does nothing for an empty preview", async () => {
    const callTool = vi.fn();
    expect(await run(callTool, [])).toMatchObject({ exitCode: 0, data: { results: [], next_step: expect.stringMatching(/nothing to submit/i) } });
    expect(callTool).not.toHaveBeenCalled();
  });

  it.each([1, 50, 51])("submits %i tasks in order in groups of at most 50", async n => {
    const callTool = vi.fn(async (_, { body }) => results(...body.items.map(({ id }: { id: string }) => changed(id))));
    expect(await run(callTool, tasks(n))).toMatchObject({ exitCode: 0, data: { changed: n } });
    const groups = callTool.mock.calls.map(([, args]) => args.body.items);
    expect(groups.map(group => group.length)).toEqual(n > 50 ? [50, 1] : [n]);
    expect(groups.flat().map(item => item.id)).toEqual(tasks(n).map(task => task.task_id));
  });

  it("counts UTF-8 bytes including the wrapper and comma, sending an oversized item alone", async () => {
    const input = tasks(4, "中".repeat(85310));
    input[2] = { ...input[2]!, changes: [{ path: "name", after: "中".repeat(180000) }] };
    const callTool = vi.fn().mockRejectedValue(new PreSendError("Not logged in"));
    expect(await run(callTool, input)).toMatchObject({ exitCode: 1, data: { failed: 4 } });
    const groups = callTool.mock.calls.map(([, args]) => args.body.items);
    expect(groups.map(group => group.length)).toEqual([1, 1, 1, 1]);
    expect(Buffer.byteLength(JSON.stringify({ body: { items: groups.slice(0, 2).flat() } }))).toBeGreaterThan(500 * 1024);
  });

  it.each([
    [{ status_code: 200 }, "changed", 0],
    [{ status_code: 400, code: "validation_error" }, "labels_failed", 1],
    [{ status_code: 500, code: "unknown" }, "labels_unknown", 2],
  ] as const)("classifies label result %o for both paths", async (labels, result, exitCode) => {
    const callTool = vi.fn().mockResolvedValue(results({ ...unchanged, labels }));
    const args = { body: { items: [{ id: "task-1", if_match: '"4"', labels: [] }] } };
    const out = await run(callTool, [{ task_id: "task-1", if_match: '"4"', changes: [{ path: "labels", after: [] }] }]);
    expect(callTool.mock.calls).toEqual([[update, args]]);
    expect(out).toMatchObject({ exitCode, data: { [result]: 1, results: [{ result, labels }] } });
    expect((await executeCall({ listTools: vi.fn(), callTool }, update, args)).exitCode).toBe(exitCode);
  });

  it("keeps definite validation errors and continues to later batches", async () => {
    const text = invalid.replace("submitFeedback", update);
    const callTool = vi.fn().mockResolvedValueOnce({ isError: true, content: [{ type: "text", text }] })
      .mockResolvedValueOnce(results(changed("task-51")));
    const out = await run(callTool, tasks(51));
    expect(out).toMatchObject({ exitCode: 1, data: { failed: 50, changed: 1, results: expect.arrayContaining([expect.objectContaining({ detail: text })]) } });
    expect(ops(callTool)).toEqual([update, update]);
  });

  it("stops on a missing operation, keeping previous results with no fallback", async () => {
    const callTool = vi.fn().mockImplementationOnce(async (_, { body }) => results(...body.items.map(({ id }: { id: string }) => changed(id))))
      .mockRejectedValue(new Error("Unknown tool batchUpdateStrategyTasks"));
    const out = await run(callTool, tasks(101));
    expect(out).toMatchObject({ exitCode: 1, data: {
      operation: update, error: "MISSING_PERMISSION", message: expect.stringMatching(/Nothing more.*no fallback/),
      results: expect.arrayContaining([expect.objectContaining({ task_id: "task-50", result: "changed" })]),
    } });
    expect(ops(callTool)).toEqual([update, update]);
  });
});

describe("lost batch answers", () => {
  it("confirms saved and unchanged values in one listing without resending", async () => {
    const callTool = vi.fn().mockRejectedValueOnce(timeout).mockResolvedValueOnce(listed(saved(1), saved(2, "new", 33)));
    expect(await run(callTool, tasks(2))).toMatchObject({ exitCode: 0, data: { results: [
      { result: "changed", confirmed_by: "reread" }, { result: "unchanged", confirmed_by: "reread" },
    ] } });
    expect(ops(callTool)).toEqual([update, read]);
  });

  it("resends just the untouched half once with the same reviewed version and resolves a late 412", async () => {
    const callTool = vi.fn().mockRejectedValueOnce(timeout).mockResolvedValueOnce(listed(saved(1), pending(2)))
      .mockResolvedValueOnce(results(conflict)).mockResolvedValueOnce(listed(saved(1), saved(2)));
    expect(await run(callTool, tasks(2))).toMatchObject({ exitCode: 0, data: { changed: 2 } });
    expect(ops(callTool)).toEqual([update, read, update, read]);
    expect(callTool.mock.calls[2]![1]).toEqual({ body: { items: [callTool.mock.calls[0]![1].body.items[1]] } });
  });

  it("never retries a different version, missing task or partially saved labels", async () => {
    const input = tasks(3);
    const callTool = vi.fn().mockRejectedValueOnce(timeout).mockResolvedValueOnce(listed(saved(1, "other"), saved(3)));
    const out = await run(callTool, [...input.slice(0, 2), { ...input[2]!, changes: [...input[2]!.changes, { path: "labels", after: ["x"] }] }]);
    expect(out).toMatchObject({ exitCode: 2, data: { failed: 2, labels_unknown: 1, results: [
      { result: "failed", code: "version_conflict" }, { result: "failed", code: "not_found" }, { result: "labels_unknown" },
    ] } });
    expect(ops(callTool)).toEqual([update, read]);
  });

  it("reconciles missing and unknown items without touching a definite success", async () => {
    const callTool = vi.fn().mockResolvedValueOnce(results(changed("task-1"), { id: "task-2", status_code: 500, code: "unknown" }))
      .mockResolvedValueOnce(listed(pending(2), saved(3))).mockResolvedValueOnce(results(changed("task-2")));
    expect(await run(callTool, tasks(3))).toMatchObject({ exitCode: 0, data: { changed: 3, results: [
      changed("task-1"), changed("task-2"), { task_id: "task-3", confirmed_by: "reread" },
    ] } });
    expect(ops(callTool)).toEqual([update, read, update]);
  });

  it("does not re-read or resend a first-send conflict after a missing middle result", async () => {
    const callTool = vi.fn().mockResolvedValueOnce(results(changed("task-1"), { ...conflict, id: "task-3" }))
      .mockResolvedValueOnce(listed(saved(2), pending(3)));
    expect(await run(callTool, tasks(3))).toMatchObject({ exitCode: 1, data: { results: [
      changed("task-1"), { task_id: "task-2", confirmed_by: "reread" }, { task_id: "task-3", code: "version_conflict", result: "failed" },
    ] } });
    expect(ops(callTool)).toEqual([update, read]);
  });

  it("stops after two timeouts even if the version is unchanged", async () => {
    const callTool = vi.fn(async op => {
      if (op === read) return listed(pending(1));
      throw timeout;
    });
    expect(await run(callTool)).toMatchObject({ exitCode: 2, data: { unknown: 1 } });
    expect(ops(callTool)).toEqual([update, read, update, read]);
  });

  it("confirms requested labels on the same version and retries a different order once", async () => {
    const labels = ["one", "two"];
    const input = tasks(2).map(task => ({ ...task, changes: [{ path: "labels", after: labels }] }));
    const callTool = vi.fn().mockRejectedValueOnce(timeout)
      .mockResolvedValueOnce(listed({ ...pending(1), labels }, { ...pending(2), labels: ["two", "one"] }))
      .mockResolvedValueOnce(results({ ...unchanged, id: "task-2", version: 33, labels: { status_code: 200 } }));
    expect(await run(callTool, input)).toMatchObject({ exitCode: 0, data: { changed: 2, results: [
      { confirmed_by: "reread", result: "changed" }, { result: "changed" },
    ] } });
    expect(ops(callTool)).toEqual([update, read, update]);
    expect(callTool.mock.calls[2]![1]).toEqual({ body: { items: [{ id: "task-2", if_match: '"33"', labels }] } });
  });

  it("leaves the outcome unknown when the listing fails", async () => {
    const callTool = vi.fn().mockRejectedValue(timeout);
    expect(await run(callTool)).toMatchObject({ exitCode: 2, data: { unknown: 1 } });
    expect(ops(callTool)).toEqual([update, read]);
  });

  it("keeps raw call strict without retrying", async () => {
    const args = { body: { items: [{ id: "task-1", set: [{ path: "name", value: "new" }], if_match: '"33"' }] } };
    for (const callTool of [vi.fn().mockResolvedValue(results()), vi.fn().mockRejectedValue(timeout)]) {
      expect((await executeCall({ listTools: vi.fn(), callTool }, update, args)).exitCode).toBe(2);
      expect(callTool).toHaveBeenCalledOnce();
    }
  });
});

it("sets the SDK timeout only on batchUpdateStrategyTasks, including generic calls", async () => {
  const mcpUrl = "http://localhost/mcp";
  vi.spyOn(credentials, "readCredentials").mockResolvedValue({
    mcp_url: mcpUrl, client_id: "test", access_token: "test", token_type: "Bearer", token_endpoint: mcpUrl,
  });
  vi.spyOn(Client.prototype, "connect").mockResolvedValue();
  const send = vi.spyOn(Client.prototype, "callTool").mockRejectedValue(timeout);
  try {
    const invoker = createMcpClient({ mcpUrl, configDir: "." });
    await executeCall(invoker, update, {});
    await expect(invoker.callTool(read, {})).rejects.toThrow("Request timed out");
    expect(send.mock.calls.map(([args, , options]) => [args.name, options])).toEqual([[update, { timeout: 120_000 }], [read, undefined]]);
  } finally {
    vi.restoreAllMocks();
  }
});
