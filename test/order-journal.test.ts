import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { StreamableHTTPError } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { afterEach, describe, expect, it, vi } from "vitest";
import { MCP_OPS, parseCliArgs } from "../src/args.js";
import { orderJournalPath } from "../src/config.js";
import { executeOrderCancel, executeOrderPlace } from "../src/execution.js";
import { appendOrderJournal, readOrderJournal } from "../src/journal.js";
import { createMcpClient, PreSendError, type McpInvoker } from "../src/mcp.js";

const tempDirs: string[] = [];

async function makeTempDir(): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "apm-cli-journal-"));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  while (tempDirs.length > 0) {
    await fs.rm(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe("order journal and inverted unknown-outcome classification", () => {
  it("writes journal BEFORE sending and extracts response.data.order_id from the real envelope", async () => {
    const dir = await makeTempDir();
    let entriesSeenDuringSend: Awaited<ReturnType<typeof readOrderJournal>> = [];
    const callTool = vi.fn(async () => {
      entriesSeenDuringSend = await readOrderJournal(dir);
      return {
        content: [
          {
            type: "text",
            text: JSON.stringify({
              status: 200,
              headers: { "x-request-id": "r1" },
              response: {
                data: { order_id: "ord-101", status: "accepted" },
                meta: { chain: "solana" },
              },
            }),
          },
        ],
      };
    });
    const invoker: McpInvoker = { listTools: vi.fn(), callTool };

    const body = {
      wallet: "w1",
      token: "So111",
      amount: "0.25",
      kind: "market",
      side: "buy",
      request_id: "req-uuid-1",
    };

    const out = await executeOrderPlace(invoker, {
      configDir: dir,
      operation: MCP_OPS.orderPlace,
      chain: "solana",
      side: "buy",
      requestId: "req-uuid-1",
      body,
    });

    expect(callTool).toHaveBeenCalledWith("placeCellOrder", {
      path: { chain: "solana" },
      body,
    });
    expect(out.exitCode).toBe(0);
    expect(out.data).toMatchObject({ request_id: "req-uuid-1", order_id: "ord-101" });
    expect(entriesSeenDuringSend).toHaveLength(1);
    expect(entriesSeenDuringSend[0]).toMatchObject({
      chain: "solana",
      side: "buy",
      request_id: "req-uuid-1",
      status: "pending",
      params: body,
    });

    const allEntries = await readOrderJournal(dir);
    expect(allEntries).toHaveLength(2);
    expect(allEntries[1]).toMatchObject({
      request_id: "req-uuid-1",
      status: "submitted",
      order_id: "ord-101",
    });

    if (process.platform !== "win32") {
      const stat = await fs.stat(orderJournalPath(dir));
      expect(stat.mode & 0o777).toBe(0o600);
    }
  });

  it("keeps the HL order id and original request for recovery after a 502", async () => {
    const configDir = await makeTempDir();
    const body = {
      wallet: "0x1111111111111111111111111111111111111111", market: "perp", coin: "BTC", close_percent: 100,
    };
    const cmd = await parseCliArgs([
      "order", "sell", "--chain", "hyperliquid", "--request-id", "req-hl", "--json", JSON.stringify(body),
    ]);
    if (cmd.kind !== "order_place") throw new Error("Expected an order");
    const callTool = vi.fn(async () => ({
      isError: true,
      structuredContent: {
        status: 502,
        response: { error: { code: "DELIVERY_OUTCOME_UNKNOWN", order_id: "ord-hl" } },
      },
    }));
    const out = await executeOrderPlace({ listTools: vi.fn(), callTool }, { ...cmd, configDir });
    const params = { ...body, side: "sell", request_id: "req-hl" };
    expect(callTool).toHaveBeenCalledWith("placeHLOrder", { body: params });
    expect(out.exitCode).toBe(2);
    expect(out.data).toMatchObject({
      status: "outcome_unknown",
      order_id: "ord-hl",
      next_step: expect.stringContaining("order status ord-hl --chain hyperliquid"),
      retry_command: expect.stringContaining(`order sell --chain hyperliquid --request-id req-hl --json '${JSON.stringify(params)}'`),
    });
    expect(await readOrderJournal(configDir)).toMatchObject([
      { chain: "hyperliquid", status: "pending", request_id: "req-hl", params },
      { chain: "hyperliquid", status: "outcome_unknown", request_id: "req-hl", order_id: "ord-hl" },
    ]);
  });

  it("treats a 2xx answer with order status failed as a refusal on every chain (exit 1, journal rejected)", async () => {
    for (const chain of ["solana", "bsc", "robinhood", "hyperliquid"]) {
      const configDir = await makeTempDir();
      const cmd = await parseCliArgs([
        "order", "buy", "--chain", chain, "--request-id", `req-${chain}`, "--json", '{"wallet":"w","token":"t","amount":"0.1"}',
      ]);
      if (cmd.kind !== "order_place") throw new Error("Expected an order");
      const callTool = vi.fn(async () => ({
        structuredContent: {
          status: 200,
          response: { data: { order_id: `ord-${chain}`, status: "failed", error_code: "INSUFFICIENT_BALANCE" }, meta: {} },
        },
      }));
      const out = await executeOrderPlace({ listTools: vi.fn(), callTool }, { ...cmd, configDir });
      expect(out.exitCode).toBe(1);
      expect(out.data).toMatchObject({ chain, order_id: `ord-${chain}`, error: "INSUFFICIENT_BALANCE" });
      expect(await readOrderJournal(configDir)).toMatchObject([
        { chain, status: "pending" },
        { chain, status: "rejected", order_id: `ord-${chain}`, error: "INSUFFICIENT_BALANCE" },
      ]);
    }
  });

  it("classifies 500, 502 cell_gateway_unavailable, 502 DELIVERY_OUTCOME_UNKNOWN, and any thrown error as outcome_unknown (exit 2) with exact retry command", async () => {
    const cases: Array<{
      name: string;
      callTool: McpInvoker["callTool"];
      expectedOrderId?: string;
    }> = [
      {
        name: "500 internal error envelope",
        callTool: vi.fn(async () => ({
          isError: true,
          content: [
            {
              type: "text",
              text: JSON.stringify({ status: 500, headers: {}, response: { error: "internal" } }),
            },
          ],
        })),
      },
      {
        name: "502 cell_gateway_unavailable envelope",
        callTool: vi.fn(async () => ({
          isError: true,
          content: [
            {
              type: "text",
              text: JSON.stringify({
                status: 502,
                headers: {},
                response: { code: "cell_gateway_unavailable" },
              }),
            },
          ],
        })),
      },
      {
        name: "502 DELIVERY_OUTCOME_UNKNOWN with order_id",
        callTool: vi.fn(async () => ({
          isError: true,
          content: [
            {
              type: "text",
              text: JSON.stringify({
                status: 502,
                headers: {},
                response: { code: "DELIVERY_OUTCOME_UNKNOWN", order_id: "ord-555" },
              }),
            },
          ],
        })),
        expectedOrderId: "ord-555",
      },
      {
        name: "thrown transport / HTTP error",
        callTool: vi.fn(async () => {
          throw new StreamableHTTPError(503, "Service Unavailable");
        }),
      },
      {
        name: "arbitrary thrown error after sending",
        callTool: vi.fn(async () => {
          throw new Error("unexpected stream termination");
        }),
      },
    ];

    for (const tc of cases) {
      const dir = await makeTempDir();
      const invoker: McpInvoker = { listTools: vi.fn(), callTool: tc.callTool };
      const out = await executeOrderPlace(invoker, {
        configDir: dir,
        operation: MCP_OPS.orderPlace,
        chain: "bsc",
        side: "sell",
        requestId: "req-same-77",
        body: { side: "sell", request_id: "req-same-77", wallet: "w1", token: "0x1", amount: "10" },
      });

      expect(out.exitCode, tc.name).toBe(2);
      expect(out.data, tc.name).toMatchObject({
        status: "outcome_unknown",
        chain: "bsc",
        side: "sell",
        request_id: "req-same-77",
        retry_command: expect.stringContaining(
          "order sell --chain bsc --request-id req-same-77 --json",
        ),
      });
      if (tc.expectedOrderId) {
        expect((out.data as Record<string, unknown>).order_id).toBe(tc.expectedOrderId);
      }

      const entries = await readOrderJournal(dir);
      expect(entries.map((e) => e.status)).toEqual(["pending", "outcome_unknown"]);
    }
  });

  it("classifies 4xx envelope and tool-not-found as definite rejected (exit 1)", async () => {
    const dir4xx = await makeTempDir();
    const invoker4xx: McpInvoker = {
      listTools: vi.fn(),
      callTool: vi.fn(async () => ({
        isError: true,
        content: [
          {
            type: "text",
            text: JSON.stringify({
              status: 403,
              headers: {},
              response: { error: "missing orders:buy scope" },
            }),
          },
        ],
      })),
    };

    const out4xx = await executeOrderPlace(invoker4xx, {
      configDir: dir4xx,
      operation: MCP_OPS.orderPlace,
      chain: "solana",
      side: "buy",
      requestId: "req-403",
      body: { side: "buy", request_id: "req-403" },
    });
    expect(out4xx.exitCode).toBe(1);
    expect((await readOrderJournal(dir4xx)).map((e) => e.status)).toEqual(["pending", "rejected"]);

    const dirNotFound = await makeTempDir();
    const invokerNotFound: McpInvoker = {
      listTools: vi.fn(),
      callTool: vi.fn(async () => ({
        isError: true,
        content: [{ type: "text", text: "Tool placeCellOrder not found" }],
      })),
    };
    const outNotFound = await executeOrderPlace(invokerNotFound, {
      configDir: dirNotFound,
      operation: MCP_OPS.orderPlace,
      chain: "solana",
      side: "buy",
      requestId: "req-ungranted",
      body: { side: "buy", request_id: "req-ungranted" },
    });
    expect(outNotFound.exitCode).toBe(1);
    expect(outNotFound.data).toMatchObject({ error: "MISSING_PERMISSION" });
    expect((await readOrderJournal(dirNotFound)).map((e) => e.status)).toEqual([
      "pending",
      "rejected",
    ]);
  });

  it("warns on stderr and still returns result on post-send journal failure, while pre-send journal failure stays fatal", async () => {
    const dir = await makeTempDir();
    const warnings: string[] = [];
    let writes = 0;
    const flakyAppend: typeof appendOrderJournal = async (cfg, entry) => {
      writes += 1;
      if (writes === 2) throw new Error("ENOSPC: disk full");
      return appendOrderJournal(cfg, entry);
    };

    const invoker: McpInvoker = {
      listTools: vi.fn(),
      callTool: vi.fn(async () => ({
        content: [
          {
            type: "text",
            text: JSON.stringify({
              status: 200,
              headers: {},
              response: { data: { order_id: "ord-999", status: "accepted" }, meta: {} },
            }),
          },
        ],
      })),
    };

    const out = await executeOrderPlace(invoker, {
      configDir: dir,
      operation: MCP_OPS.orderPlace,
      chain: "solana",
      side: "buy",
      requestId: "req-disk-full",
      body: { side: "buy", request_id: "req-disk-full" },
      journalAppend: flakyAppend,
      warn: (msg) => warnings.push(msg),
    });

    expect(out.exitCode).toBe(0);
    expect(out.data).toMatchObject({ request_id: "req-disk-full", order_id: "ord-999" });
    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toContain("ENOSPC: disk full");

    // Pre-send failure is fatal and must NOT invoke callTool.
    const neverCalled = vi.fn();
    await expect(
      executeOrderPlace(
        { listTools: vi.fn(), callTool: neverCalled },
        {
          configDir: dir,
          operation: MCP_OPS.orderPlace,
          chain: "solana",
          side: "buy",
          requestId: "req-presend-fail",
          body: { side: "buy", request_id: "req-presend-fail" },
          journalAppend: async () => {
            throw new Error("EACCES: cannot write journal");
          },
        },
      ),
    ).rejects.toThrow(/EACCES/);
    expect(neverCalled).not.toHaveBeenCalled();
  });

  it("classifies cancel 5xx and thrown errors as outcome_unknown (exit 2) and 4xx as exit 1", async () => {
    const cancel500: McpInvoker = {
      listTools: vi.fn(),
      callTool: vi.fn(async () => ({
        isError: true,
        content: [
          {
            type: "text",
            text: JSON.stringify({
              status: 502,
              headers: {},
              response: { code: "EXECUTOR_UNAVAILABLE" },
            }),
          },
        ],
      })),
    };

    const out502 = await executeOrderCancel(cancel500, {
      operation: MCP_OPS.orderCancel,
      chain: "robinhood",
      orderId: "ord-888",
    });
    expect(out502.exitCode).toBe(2);
    expect(out502.data).toMatchObject({
      status: "outcome_unknown",
      http_status: 502,
      chain: "robinhood",
      order_id: "ord-888",
    });

    const cancel404: McpInvoker = {
      listTools: vi.fn(),
      callTool: vi.fn(async () => ({
        isError: true,
        content: [
          {
            type: "text",
            text: JSON.stringify({ status: 404, headers: {}, response: { error: "not found" } }),
          },
        ],
      })),
    };
    const out404 = await executeOrderCancel(cancel404, {
      operation: MCP_OPS.orderCancel,
      chain: "solana",
      orderId: "ord-404",
    });
    expect(out404.exitCode).toBe(1);
  });

  it("maps PreSendError (not logged in, connect failure) and -32602 validation errors to rejected (exit 1)", async () => {
    // Real createMcpClient with empty configDir throws PreSendError before tools/call is sent.
    const emptyDir = await makeTempDir();
    const unauthClient = createMcpClient({
      mcpUrl: "https://api.apm.fun/mcp",
      configDir: emptyDir,
      fetchImpl: vi.fn(),
    });

    const outNotLoggedIn = await executeOrderPlace(unauthClient, {
      configDir: emptyDir,
      operation: MCP_OPS.orderPlace,
      chain: "solana",
      side: "buy",
      requestId: "req-presend-unauth",
      body: { side: "buy", request_id: "req-presend-unauth" },
    });
    expect(outNotLoggedIn.exitCode).toBe(1);
    expect(outNotLoggedIn.data).toMatchObject({
      request_id: "req-presend-unauth",
      error: expect.stringContaining("Not logged in"),
    });
    expect((await readOrderJournal(emptyDir)).map((e) => e.status)).toEqual([
      "pending",
      "rejected",
    ]);

    // PreSendError on order cancel also exits 1 (not outcome_unknown).
    const cancelPreSend = await executeOrderCancel(
      {
        listTools: vi.fn(),
        callTool: vi.fn(async () => {
          throw new PreSendError("connect failed before tools/call");
        }),
      },
      { operation: MCP_OPS.orderCancel, chain: "solana", orderId: "ord-1" },
    );
    expect(cancelPreSend.exitCode).toBe(1);

    // Server input-validation rejection (isError text starting with 'MCP error -32602') -> rejected (exit 1).
    const dirValidation = await makeTempDir();
    const outValidation = await executeOrderPlace(
      {
        listTools: vi.fn(),
        callTool: vi.fn(async () => ({
          isError: true,
          content: [{ type: "text", text: "MCP error -32602: Invalid arguments for placeCellOrder" }],
        })),
      },
      {
        configDir: dirValidation,
        operation: MCP_OPS.orderPlace,
        chain: "solana",
        side: "buy",
        requestId: "req-32602",
        body: { side: "buy", request_id: "req-32602" },
      },
    );
    expect(outValidation.exitCode).toBe(1);
    expect((await readOrderJournal(dirValidation)).map((e) => e.status)).toEqual([
      "pending",
      "rejected",
    ]);
  });

  it("requires 2xx envelope proof for order success: unparseable, non-envelope, empty, and 1xx/3xx become outcome_unknown (exit 2)", async () => {
    const unprovenResults = [
      { label: "unparseable text", result: { content: [{ type: "text", text: "OK" }] } },
      {
        label: "non-envelope JSON",
        result: { content: [{ type: "text", text: JSON.stringify({ ok: true }) }] },
      },
      { label: "empty content", result: { content: [] } },
      {
        label: "1xx envelope",
        result: {
          content: [{ type: "text", text: JSON.stringify({ status: 100, headers: {}, response: {} }) }],
        },
      },
      {
        label: "3xx envelope",
        result: {
          content: [{ type: "text", text: JSON.stringify({ status: 302, headers: {}, response: {} }) }],
        },
      },
    ];

    for (const tc of unprovenResults) {
      const dir = await makeTempDir();
      const invoker: McpInvoker = {
        listTools: vi.fn(),
        callTool: vi.fn(async () => tc.result),
      };

      const placeOut = await executeOrderPlace(invoker, {
        configDir: dir,
        operation: MCP_OPS.orderPlace,
        chain: "solana",
        side: "buy",
        requestId: "req-unproven",
        body: { side: "buy", request_id: "req-unproven" },
      });
      expect(placeOut.exitCode, `place ${tc.label}`).toBe(2);
      expect(placeOut.data, `place ${tc.label}`).toMatchObject({ status: "outcome_unknown" });
      expect((await readOrderJournal(dir)).map((e) => e.status)).toEqual([
        "pending",
        "outcome_unknown",
      ]);

      const cancelOut = await executeOrderCancel(invoker, {
        operation: MCP_OPS.orderCancel,
        chain: "solana",
        orderId: "ord-unproven",
      });
      expect(cancelOut.exitCode, `cancel ${tc.label}`).toBe(2);
      expect(cancelOut.data, `cancel ${tc.label}`).toMatchObject({ status: "outcome_unknown" });
    }
  });
});
