import { describe, expect, it, vi } from "vitest";
import { MCP_OPS, parseCliArgs } from "../src/args.js";
import type { McpInvoker } from "../src/mcp.js";
import { executeTaskSwapWallet } from "../src/swapWallet.js";

const OPS = {
  walletList: MCP_OPS.walletList,
  taskList: MCP_OPS.taskList,
  taskGet: MCP_OPS.taskGet,
  taskPatch: MCP_OPS.taskPatch,
  taskPause: MCP_OPS.taskPause,
  taskResume: MCP_OPS.taskResume,
  taskPositions: MCP_OPS.taskPositions,
};
const sleep = async () => {};

const SOL_A = "So1WalletAaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa1";
const SOL_B = "So1WalletBbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb2";
const SOL_C = "So1WalletCcccccccccccccccccccccccccccccccc3";
const EVM_A = "0xAAaAaAaaAaAaAaaAaAAAAAAAAaaaAaAaAaaAaaAa";
const EVM_B = "0xBbBbBBBBbbBBbbbBbbBbbbbBBbBbbbbBbBbbBBbB";

const ref = (address: string) => ({ wallet_id: address, address });
const envelope = (status: number, response: unknown, headers?: Record<string, string>) => ({
  content: [{ type: "text", text: JSON.stringify({ status, headers, response }) }],
  ...(status >= 400 ? { isError: true } : {}),
});

const WALLETS = [
  { ...ref(SOL_A), chain: "solana", status: "available" },
  { ...ref(SOL_B), chain: "solana", status: "available" },
  { ...ref(EVM_A), chain: "bsc", status: "available" },
  { ...ref(EVM_B), chain: "bsc", status: "available" },
];

function task(id: string, chain: string, wallets: string[], enabled = false) {
  return { task_id: id, name: id, chain, status: enabled ? "active" : "paused", spec: { enabled, wallets: wallets.map(ref) } };
}

interface Options {
  onPatch?: (id: string) => unknown;
  onResume?: (id: string) => unknown;
  current?: Record<string, string[]>;
  positions?: Record<string, number>;
  /** Number of task reads answered 429 before reads succeed. */
  rateLimitedReads?: number;
  /** Number of reads that report "syncing" after each write. */
  syncingReads?: number;
}

function makeInvoker(pages: unknown[][], options: Options = {}) {
  const tasks = pages.flat() as Array<ReturnType<typeof task>>;
  const enabled = new Map(tasks.map((item) => [item.task_id, item.spec.enabled]));
  const version = new Map(tasks.map((item) => [item.task_id, 1]));
  const syncing = new Map<string, number>();
  const wrote = (id: string) => {
    version.set(id, version.get(id)! + 1);
    syncing.set(id, options.syncingReads ?? 0);
  };
  const callTool = vi.fn(async (name: string, args: Record<string, any>) => {
    if (name === OPS.walletList) return envelope(200, { data: WALLETS });
    if (name === OPS.taskList) {
      const index = args.query?.cursor ? Number(args.query.cursor) : 0;
      return envelope(200, {
        data: pages[index],
        meta: { next_cursor: index + 1 < pages.length ? String(index + 1) : null },
      });
    }
    const id = args.path.id as string;
    if (name === OPS.taskPositions) {
      return envelope(200, { data: { positions: Array.from({ length: options.positions?.[id] ?? 0 }, () => ({})) } });
    }
    if (name === OPS.taskGet) {
      if ((options.rateLimitedReads ?? 0) > 0) {
        options.rateLimitedReads! -= 1;
        return envelope(429, { error: { code: "rate_limited" } });
      }
      const found = tasks.find((item) => item.task_id === id)!;
      const wallets = options.current?.[id]?.map(ref) ?? found.spec.wallets;
      const left = syncing.get(id) ?? 0;
      if (left > 0) syncing.set(id, left - 1);
      return envelope(
        200,
        { data: { ...found, spec: { enabled: enabled.get(id), wallets }, engine: { sync_state: left > 0 ? "syncing" : "synced" } } },
        { etag: `"${id}-v${version.get(id)}"` },
      );
    }
    if (name === OPS.taskPause) {
      enabled.set(id, false);
      wrote(id);
      return envelope(200, {});
    }
    if (name === OPS.taskPatch) {
      const out = (options.onPatch ?? (() => envelope(200, {})))(id);
      wrote(id);
      return out;
    }
    if (name === OPS.taskResume) {
      const out = (options.onResume ?? (() => envelope(200, {})))(id);
      wrote(id);
      return out;
    }
    throw new Error(`unexpected ${name}`);
  });
  const invoker = { listTools: vi.fn(), callTool } as unknown as McpInvoker;
  const writes = () =>
    callTool.mock.calls
      .filter(([name]) => name === OPS.taskPause || name === OPS.taskPatch || name === OPS.taskResume)
      .map(([name, args]) => `${name}:${args.path.id}:${args.headers["If-Match"]}`);
  return { invoker, callTool, writes };
}

describe("task swap-wallet", () => {
  it("parses flags and defaults to preview", async () => {
    expect(await parseCliArgs(["task", "swap-wallet", "--from", SOL_A, "--to", SOL_B])).toEqual({
      kind: "task_swap_wallet", from: SOL_A, to: SOL_B, chain: undefined, label: undefined, apply: false,
    });
    await expect(parseCliArgs(["task", "swap-wallet", "--from", SOL_A])).rejects.toThrow("--to");
  });

  it("previews across pages without changing anything", async () => {
    const { invoker, callTool } = makeInvoker([
      [task("t1", "solana", [SOL_A]), task("t2", "solana", [SOL_C])],
      [task("t3", "solana", [SOL_C, SOL_A])],
    ]);
    const out = await executeTaskSwapWallet(invoker, { ops: OPS, from: SOL_A, to: SOL_B, apply: false, sleep });
    expect(out.exitCode).toBe(0);
    expect(out.data).toMatchObject({
      preview: true,
      tasks: [
        { task_id: "t1", running: false, open_positions: 0, wallets_before: [SOL_A], wallets_after: [SOL_B] },
        { task_id: "t3", running: false, open_positions: 0, wallets_before: [SOL_C, SOL_A], wallets_after: [SOL_C, SOL_B] },
      ],
    });
    expect((out.data as { notes: string[] }).notes).toHaveLength(1);
    expect(callTool.mock.calls.some(([name]) => name === OPS.taskPatch || name === OPS.taskPause)).toBe(false);
  });

  it("applies with each task's own ETag, keeps other wallets and never duplicates the new one", async () => {
    const { invoker, callTool } = makeInvoker([[task("t1", "solana", [SOL_A, SOL_C]), task("t2", "solana", [SOL_B, SOL_A])]]);
    const out = await executeTaskSwapWallet(invoker, { ops: OPS, from: SOL_A, to: SOL_B, apply: true, sleep });
    expect(out.exitCode).toBe(0);
    expect(out.data).toMatchObject({ changed: 2, failed: 0, unknown: 0 });
    const patches = callTool.mock.calls.filter(([name]) => name === OPS.taskPatch).map(([, args]) => args);
    expect(patches).toEqual([
      { path: { id: "t1" }, headers: { "If-Match": '"t1-v1"' }, body: { wallets: [ref(SOL_B), ref(SOL_C)] } },
      { path: { id: "t2" }, headers: { "If-Match": '"t2-v1"' }, body: { wallets: [ref(SOL_B)] } },
    ]);
    expect(callTool.mock.calls.some(([name]) => name === OPS.taskPause || name === OPS.taskResume)).toBe(false);
  });

  it("preview marks running tasks and open positions and explains the pause", async () => {
    const { invoker } = makeInvoker([[task("live", "solana", [SOL_A], true)]], { positions: { live: 2 } });
    const out = await executeTaskSwapWallet(invoker, { ops: OPS, from: SOL_A, to: SOL_B, apply: false, sleep });
    expect(out.data).toMatchObject({ tasks: [{ task_id: "live", running: true, open_positions: 2 }] });
    expect((out.data as { notes: string[] }).notes.join(" ")).toContain("paused");
  });

  it("pauses a running task, waits for the engine, changes the wallet and resumes with fresh ETags", async () => {
    const { invoker, callTool, writes } = makeInvoker([[task("live", "solana", [SOL_A], true)]], { syncingReads: 2 });
    const out = await executeTaskSwapWallet(invoker, { ops: OPS, from: SOL_A, to: SOL_B, apply: true, sleep });
    expect(out.exitCode).toBe(0);
    expect(out.data).toMatchObject({ changed: 1, results: [{ task_id: "live", result: "changed", resumed: true }] });
    expect(writes()).toEqual([
      'pauseStrategyTask:live:"live-v1"',
      'updateStrategyTask:live:"live-v2"',
      'resumeStrategyTask:live:"live-v3"',
    ]);
    expect(callTool).toHaveBeenCalledWith(OPS.taskPause, {
      path: { id: "live" }, headers: { "If-Match": '"live-v1"' }, query: { close_position: "false" },
    });
  });

  it("leaves a task paused and says so when resume is rejected; a rejected change is not resumed", async () => {
    const { invoker, writes } = makeInvoker(
      [[task("r1", "solana", [SOL_A], true), task("r2", "solana", [SOL_A], true)]],
      {
        onResume: () => envelope(409, { error: { code: "wallet_unavailable" } }),
        onPatch: (id) => (id === "r2" ? envelope(400, { error: { code: "validation_error" } }) : envelope(200, {})),
      },
    );
    const out = await executeTaskSwapWallet(invoker, { ops: OPS, from: SOL_A, to: SOL_B, apply: true, sleep });
    expect(out.exitCode).toBe(1);
    expect(out.data).toMatchObject({
      results: [
        { task_id: "r1", result: "changed_left_paused", task_state: "changed, left paused" },
        { task_id: "r2", result: "failed", task_state: "paused, not changed" },
      ],
    });
    // r1 resumes after its change; r2 is resumed to undo the pause. Both are rejected here.
    expect(writes().filter((line) => line.startsWith("resumeStrategyTask"))).toHaveLength(2);
  });

  it("waits and retries when rate limited instead of leaving a task half done", async () => {
    const { invoker, writes } = makeInvoker([[task("live", "solana", [SOL_A], true)]], { rateLimitedReads: 3 });
    const waits: number[] = [];
    const out = await executeTaskSwapWallet(invoker, {
      ops: OPS, from: SOL_A, to: SOL_B, apply: true, sleep: async (ms) => { waits.push(ms); },
    });
    expect(out.data).toMatchObject({ changed: 1, failed: 0 });
    expect(waits).toEqual([5000, 10000, 15000]);
    expect(writes()).toHaveLength(3);
  });

  it("gives up on a task whose engine never finishes synchronizing, without changing it", async () => {
    const { invoker, writes } = makeInvoker([[task("stuck", "solana", [SOL_A], true)]], { syncingReads: 1000 });
    const out = await executeTaskSwapWallet(invoker, { ops: OPS, from: SOL_A, to: SOL_B, apply: true, sleep });
    expect(out.data).toMatchObject({ results: [{ task_id: "stuck", result: "failed", task_state: "paused, not changed" }] });
    expect(writes()).toEqual(['pauseStrategyTask:stuck:"stuck-v1"']);
  });

  it("matches EVM addresses regardless of checksum casing and skips chains where the new wallet is missing", async () => {
    const { invoker, callTool } = makeInvoker([[task("bsc1", "bsc", [EVM_A.toLowerCase()]), task("rh1", "robinhood", [EVM_A.toLowerCase()])]]);
    const out = await executeTaskSwapWallet(invoker, { ops: OPS, from: EVM_A, to: EVM_B.toLowerCase(), apply: true, sleep });
    expect(out.data).toMatchObject({
      changed: 1,
      skipped: [{ task_id: "rh1", reason: "--to wallet does not exist on robinhood" }],
    });
    const patches = callTool.mock.calls.filter(([name]) => name === OPS.taskPatch);
    expect(patches).toHaveLength(1);
    expect(patches[0]![1].body).toEqual({ wallets: [ref(EVM_B)] });
  });

  it("keeps going after a rejected task and reports each result; 5xx is outcome unknown", async () => {
    const { invoker } = makeInvoker(
      [[task("t1", "solana", [SOL_A]), task("t2", "solana", [SOL_A]), task("t3", "solana", [SOL_A])]],
      { onPatch: (id) => (id === "t1" ? envelope(409, { error: { code: "invalid_state" } }) : id === "t2" ? envelope(502, { error: { code: "bad_gateway" } }) : envelope(200, {})) },
    );
    const out = await executeTaskSwapWallet(invoker, { ops: OPS, from: SOL_A, to: SOL_B, apply: true, sleep });
    expect(out.exitCode).toBe(2);
    expect(out.data).toMatchObject({
      changed: 1, failed: 1, unknown: 1,
      results: [
        { task_id: "t1", result: "failed", detail: { error: { code: "invalid_state" } } },
        { task_id: "t2", result: "unknown" },
        { task_id: "t3", result: "changed" },
      ],
    });
  });

  it("does not patch a task that stopped using the old wallet since it was listed", async () => {
    const { invoker, callTool } = makeInvoker([[task("t1", "solana", [SOL_A])]], { current: { t1: [SOL_C] } });
    const out = await executeTaskSwapWallet(invoker, { ops: OPS, from: SOL_A, to: SOL_B, apply: true, sleep });
    expect(out.data).toMatchObject({ changed: 0, results: [{ task_id: "t1", result: "skipped" }] });
    expect(callTool.mock.calls.some(([name]) => name === OPS.taskPatch)).toBe(false);
  });

  it("rejects a --to wallet the user does not own, before touching tasks", async () => {
    const { invoker } = makeInvoker([[task("t1", "solana", [SOL_A])]]);
    const out = await executeTaskSwapWallet(invoker, { ops: OPS, from: SOL_A, to: SOL_C, apply: true, sleep });
    expect(out).toMatchObject({ exitCode: 1, data: { error: "TO_WALLET_NOT_FOUND" } });
  });
});
