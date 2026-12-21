import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { MCP_OPS } from "../src/args.js";
import { readToolsCache, writeToolsCache } from "../src/cache.js";
import { formatStatus, type StoredCredentials } from "../src/credentials.js";
import {
  executeCall,
  executeOps,
  executeSchema,
  executeTaskCreate,
  executeTaskGet,
  executeTaskPatch,
} from "../src/execution.js";
import type { McpInvoker } from "../src/mcp.js";

const tempDirs: string[] = [];

async function makeTempDir(): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "apm-cli-test-"));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  while (tempDirs.length > 0) {
    await fs.rm(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe("task create/get/patch envelope handling, missing-scope guidance, and discovery", () => {
  it("task create sends Idempotency-Key header and prints it for retries", async () => {
    const callTool = vi.fn(async () => ({
      content: [
        {
          type: "text",
          text: JSON.stringify({
            status: 201,
            headers: { etag: '"v1"' },
            response: { id: "task-new", enabled: false },
          }),
        },
      ],
    }));
    const invoker: McpInvoker = { listTools: vi.fn(), callTool };

    const out = await executeTaskCreate(invoker, {
      operation: MCP_OPS.taskCreate,
      idempotencyKey: "idem-key-1234",
      body: { enabled: false, name: "Copy" },
    });

    expect(callTool).toHaveBeenCalledWith("createStrategyTask", {
      headers: { "Idempotency-Key": "idem-key-1234" },
      body: { enabled: false, name: "Copy" },
    });
    expect(out.exitCode).toBe(0);
    expect(out.data).toMatchObject({ idempotency_key: "idem-key-1234" });

    // 5xx after sending preserves idempotency_key with exit 2 and retry instruction
    const out5xx = await executeTaskCreate(
      {
        listTools: vi.fn(),
        callTool: vi.fn(async () => ({
          isError: true,
          content: [
            { type: "text", text: JSON.stringify({ status: 503, headers: {}, response: { error: "down" } }) },
          ],
        })),
      },
      { operation: MCP_OPS.taskCreate, idempotencyKey: "idem-5xx-key", body: { enabled: false } },
    );
    expect(out5xx.exitCode).toBe(2);
    expect(out5xx.data).toMatchObject({
      idempotency_key: "idem-5xx-key",
      next_step: expect.stringContaining("--idempotency-key idem-5xx-key"),
    });

    // Thrown error after sending also preserves idempotency_key with exit 2
    const outThrown = await executeTaskCreate(
      {
        listTools: vi.fn(),
        callTool: vi.fn(async () => {
          throw new Error("socket closed");
        }),
      },
      { operation: MCP_OPS.taskCreate, idempotencyKey: "idem-throw-key", body: { enabled: false } },
    );
    expect(outThrown.exitCode).toBe(2);
    expect(outThrown.data).toMatchObject({
      idempotency_key: "idem-throw-key",
      error: "socket closed",
      next_step: expect.stringContaining("--idempotency-key idem-throw-key"),
    });
  });

  it("task get reads ETag strictly from envelope headers.etag and prints {etag, task}", async () => {
    const callTool = vi.fn(async () => ({
      content: [
        {
          type: "text",
          text: JSON.stringify({
            status: 200,
            headers: { etag: '"v7"', "x-request-id": "rid-1" },
            response: { id: "task-1", name: "Copy Whale" },
          }),
        },
      ],
    }));
    const invoker: McpInvoker = { listTools: vi.fn(), callTool };

    const out = await executeTaskGet(invoker, MCP_OPS.taskGet, "task-1");
    expect(callTool).toHaveBeenCalledWith("getStrategyTask", { path: { id: "task-1" } });
    expect(out.exitCode).toBe(0);
    expect(out.data).toEqual({
      etag: '"v7"',
      task: { id: "task-1", name: "Copy Whale" },
    });
  });

  it("task patch calls updateStrategyTask with {path, headers['If-Match'], body}, never re-reads, preserves null", async () => {
    const calls: Array<{ name: string; args: Record<string, unknown> }> = [];
    const invoker: McpInvoker = {
      listTools: vi.fn(),
      callTool: vi.fn(async (name, args) => {
        calls.push({ name, args });
        return {
          content: [
            {
              type: "text",
              text: JSON.stringify({
                status: 200,
                headers: { etag: '"v8"' },
                response: { id: "task-1", name: "New Name" },
              }),
            },
          ],
        };
      }),
    };

    const callerPatch = { name: "New Name", optional_limit: null };
    const snapshot = { ...callerPatch };

    const out = await executeTaskPatch(invoker, MCP_OPS.taskPatch, {
      id: "task-1",
      ifMatch: '"v7"',
      patch: callerPatch,
    });

    expect(out.exitCode).toBe(0);
    expect(calls).toHaveLength(1);
    expect(calls[0]).toEqual({
      name: "updateStrategyTask",
      args: {
        path: { id: "task-1" },
        headers: { "If-Match": '"v7"' },
        body: { name: "New Name", optional_limit: null },
      },
    });
    expect(callerPatch).toEqual(snapshot);
  });

  it("reports 412 Precondition Failed clearly on patch and If-Match transitions without re-reading", async () => {
    const callTool = vi.fn(async () => ({
      isError: true,
      content: [
        {
          type: "text",
          text: JSON.stringify({
            status: 412,
            headers: {},
            response: { error: "etag mismatch" },
          }),
        },
      ],
    }));
    const invoker: McpInvoker = { listTools: vi.fn(), callTool };

    const patchOut = await executeTaskPatch(invoker, MCP_OPS.taskPatch, {
      id: "task-1",
      ifMatch: '"stale-etag"',
      patch: { name: "Updated" },
    });
    expect(patchOut.exitCode).toBe(1);
    expect(patchOut.data).toMatchObject({ error: "PRECONDITION_FAILED", status: 412 });

    const pauseOut = await executeCall(invoker, MCP_OPS.taskPause, {
      path: { id: "task-1" },
      headers: { "If-Match": '"stale-etag"' },
    });
    expect(pauseOut.exitCode).toBe(1);
    expect(pauseOut.data).toMatchObject({ error: "PRECONDITION_FAILED", status: 412 });
    expect(callTool).toHaveBeenCalledTimes(2);
  });

  it("refuses Cell and Hyperliquid order writes via generic call, pointing to order buy|sell|cancel", async () => {
    const callTool = vi.fn();
    const invoker: McpInvoker = { listTools: vi.fn(), callTool };

    for (const op of ["placeCellOrder", "cancelCellOrder", "placeHLOrder", "cancelHLOrder"]) {
      const out = await executeCall(invoker, op, { path: { chain: "solana" }, body: {} });
      expect(out.exitCode).toBe(1);
      expect(out.data).toMatchObject({
        error: "USE_ORDER_COMMAND",
        operation: op,
        message: expect.stringContaining("order buy|sell|cancel"),
      });
    }
    expect(callTool).not.toHaveBeenCalled();
  });

  it("turns tool-not-found into the generic missing-permission message noting opt-in trading permissions", async () => {
    const invoker: McpInvoker = {
      listTools: vi.fn(async () => []),
      callTool: vi.fn(async () => {
        throw new Error("MCP error -32602: Tool createStrategyTask not found");
      }),
    };

    const callOut = await executeCall(invoker, "createStrategyTask", { body: {} });
    expect(callOut.exitCode).toBe(1);
    expect(callOut.data).toMatchObject({
      error: "MISSING_PERMISSION",
      operation: "createStrategyTask",
      message: expect.stringContaining("opt-in on the consent page"),
    });

    const schemaOut = await executeSchema(invoker, "cancelCellOrder");
    expect(schemaOut.exitCode).toBe(1);
    expect(schemaOut.data).toMatchObject({
      error: "MISSING_PERMISSION",
      operation: "cancelCellOrder",
      message: expect.stringContaining("opt-in on the consent page"),
    });
  });

  it("ops filters tools without dumping schemas; schema prints exactly one operation", async () => {
    const tools = [
      {
        name: "createStrategyTask",
        description: "Create a paused strategy task",
        inputSchema: { type: "object", properties: { body: { type: "object" } } },
      },
      {
        name: "placeCellOrder",
        description: "Place a buy or sell spot order",
        inputSchema: { type: "object", properties: { path: { type: "object" } } },
      },
    ];
    const invoker: McpInvoker = { listTools: vi.fn(async () => tools), callTool: vi.fn() };

    const opsRes = await executeOps(invoker, "order");
    expect(opsRes.exitCode).toBe(0);
    expect(opsRes.data).toEqual([
      { name: "placeCellOrder", description: "Place a buy or sell spot order" },
    ]);

    const schemaRes = await executeSchema(invoker, "createStrategyTask");
    expect(schemaRes.exitCode).toBe(0);
    expect(schemaRes.data).toEqual({
      name: "createStrategyTask",
      description: "Create a paused strategy task",
      inputSchema: { type: "object", properties: { body: { type: "object" } } },
    });
  });

  it("caches tool lists locally by URL + scope and expires after TTL", async () => {
    const dir = await makeTempDir();
    const tools = [{ name: "listWallets", description: "List wallets" }];

    await writeToolsCache(dir, "https://api.apm.fun/mcp", "copytrade:read", tools, 1_000);
    expect(
      await readToolsCache(dir, "https://api.apm.fun/mcp", "copytrade:read", 60_000, 10_000),
    ).toEqual(tools);
    expect(
      await readToolsCache(
        dir,
        "https://api.apm.fun/mcp",
        "copytrade:read orders:buy",
        60_000,
        10_000,
      ),
    ).toBeNull();
    expect(
      await readToolsCache(dir, "https://api.apm.fun/mcp", "copytrade:read", 60_000, 70_000),
    ).toBeNull();
  });

  it("status formatting never leaks tokens or secrets and reports url_matches", () => {
    const creds: StoredCredentials = {
      mcp_url: "https://api.apm.fun/mcp",
      token_endpoint: "https://api.apm.fun/oauth/token",
      client_id: "cid-1",
      client_secret: "super-secret-client",
      access_token: "super-secret-access",
      refresh_token: "super-secret-refresh",
      token_type: "Bearer",
      scope: "copytrade:read orders:read orders:buy",
      expires_at: 2_000_000_000_000,
    };

    const status = formatStatus(creds, "https://api.apm.fun/mcp", 1_700_000_000_000);
    const serialized = JSON.stringify(status);
    expect(serialized).not.toContain("super-secret-access");
    expect(serialized).not.toContain("super-secret-refresh");
    expect(serialized).not.toContain("super-secret-client");
    expect(status.logged_in).toBe(true);
    expect(status.url_matches).toBe(true);
    expect(status.scopes).toEqual(["copytrade:read", "orders:read", "orders:buy"]);
  });
});
