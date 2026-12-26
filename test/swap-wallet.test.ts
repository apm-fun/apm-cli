import { describe, expect, it, vi } from "vitest";
import { MCP_OPS, parseCliArgs } from "../src/args.js";
import { executeTaskSwapWallet } from "../src/swapWallet.js";
import { executeBatchUpdate } from "../src/batchUpdate.js";
import batch from "./fixtures/recorded-batch-update.json" with { type: "json" };

const OPS = MCP_OPS;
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
  return { task_id: id, version: 4, name: id, chain, status: enabled ? "active" : "paused", spec: { enabled, wallets: wallets.map(ref) } };
}

function makeInvoker(pages: unknown[][], options: { positions?: Record<string, number> } = {}) {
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
    throw new Error(`unexpected ${name}`);
  });
  return { invoker: { listTools: vi.fn(), callTool }, callTool };
}

describe("task swap-wallet", () => {
  it("parses flags and defaults to preview", async () => {
    expect(await parseCliArgs(["task", "swap-wallet", "--from", SOL_A, "--to", SOL_B])).toEqual({
      kind: "task_swap_wallet", from: SOL_A, to: SOL_B, chain: undefined, label: undefined,
    });
    await expect(parseCliArgs(["task", "swap-wallet", "--from", SOL_A])).rejects.toThrow("--to");
  });

  it("previews across pages without changing anything", async () => {
    const { invoker, callTool } = makeInvoker([
      [task("t1", "solana", [SOL_A]), task("t2", "solana", [SOL_C])],
      [task("t3", "solana", [SOL_C, SOL_A])],
    ]);
    const out = await executeTaskSwapWallet(invoker, { ops: OPS, from: SOL_A, to: SOL_B, sleep });
    expect(out.exitCode).toBe(0);
    expect(out.data).toMatchObject({
      preview: true,
      tasks: [
        { task_id: "t1", running: false, open_positions: 0, changes: [{ path: "wallets", before: [ref(SOL_A)], after: [ref(SOL_B)] }] },
        { task_id: "t3", running: false, open_positions: 0, changes: [{ path: "wallets", before: [ref(SOL_C), ref(SOL_A)], after: [ref(SOL_C), ref(SOL_B)] }] },
      ],
    });
    expect((out.data as { notes: string[] }).notes).toHaveLength(1);
    expect(callTool.mock.calls.some(([name]) => name === OPS.taskPatch || name === OPS.taskPause)).toBe(false);
  });

  it("submits the reviewed wallet refs once, preserving other wallets and removing duplicates", async () => {
    const { invoker, callTool } = makeInvoker([[
      task("task-1", "solana", [SOL_A, SOL_C], true), task("task-2", "solana", [SOL_B, SOL_A]),
    ]], { positions: { "task-1": 2 } });
    const preview = await executeTaskSwapWallet(invoker, { ops: OPS, from: SOL_A, to: SOL_B, sleep });
    expect(preview.data).toMatchObject({
      action: "swap-wallet", from: SOL_A, to: SOL_B,
      tasks: [{ running: true, run_reason: null, open_positions: 2 }, { running: false }],
    });
    expect(JSON.stringify(preview.data)).toMatch(/keep trading/);
    expect(callTool.mock.calls.map(([op]) => op)).toEqual([OPS.walletList, OPS.taskList, OPS.taskPositions, OPS.taskPositions]);
    const cmd = await parseCliArgs(["task", "swap-wallet", "--apply", "--json", "-"], { readStdin: async () => JSON.stringify(preview.data) });
    if (cmd.kind !== "task_batch_update") throw new Error("expected batch update");
    const results = [
      { id: "task-1", status_code: 200, version: 5, sync_state: "syncing", changes: [
        { path: "wallets", before: [ref(SOL_A), ref(SOL_C)], after: [ref(SOL_B), ref(SOL_C)] },
      ] },
      batch.response.data.results[1],
    ];
    const send = vi.fn().mockResolvedValue({ isError: false, structuredContent: {
      ...batch, response: { ...batch.response, data: { results } },
    } });
    const result = await executeBatchUpdate({ listTools: vi.fn(), callTool: send }, cmd.tasks);
    expect(send.mock.calls).toEqual([[OPS.taskBatchUpdate, { body: { items: [
      { id: "task-1", if_match: '"4"', set: [{ path: "wallets", value: [ref(SOL_B), ref(SOL_C)] }] },
      { id: "task-2", if_match: '"4"', set: [{ path: "wallets", value: [ref(SOL_B)] }] },
    ] } }]]);
    expect(result).toMatchObject({ exitCode: 1, data: { failed: 1, results: [{}, { code: "version_conflict" }] } });
  });

  it("matches EVM addresses regardless of checksum casing and skips chains where the new wallet is missing", async () => {
    const { invoker, callTool } = makeInvoker([[task("bsc1", "bsc", [EVM_A.toLowerCase()]), task("rh1", "robinhood", [EVM_A.toLowerCase()])]]);
    const out = await executeTaskSwapWallet(invoker, { ops: OPS, from: EVM_A, to: EVM_B.toLowerCase(), sleep });
    expect(out.data).toMatchObject({
      tasks: [{ task_id: "bsc1", changes: [{ after: [ref(EVM_B)] }] }],
      skipped: [{ task_id: "rh1", reason: "--to wallet does not exist on robinhood" }],
    });
    expect(callTool.mock.calls.map(([op]) => op)).toEqual([OPS.walletList, OPS.taskList, OPS.taskPositions]);
  });

  it("rejects a --to wallet the user does not own, before touching tasks", async () => {
    const { invoker } = makeInvoker([[task("t1", "solana", [SOL_A])]]);
    const out = await executeTaskSwapWallet(invoker, { ops: OPS, from: SOL_A, to: SOL_C, sleep });
    expect(out).toMatchObject({ exitCode: 1, data: { error: "TO_WALLET_NOT_FOUND" } });
  });
});
