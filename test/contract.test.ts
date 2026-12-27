import fs from "node:fs";
import fsp from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { MCP_OPS, parseCliArgs, type ParsedCliCommand } from "../src/args.js";
import {
  executeCall,
  executeOrderCancel,
  executeOrderPlace,
  executeTaskCreate,
  executeTaskGet,
  executeTaskPatch,
} from "../src/execution.js";
import { executePerformanceMany } from "../src/performanceMany.js";
import { executeTaskMany } from "../src/taskMany.js";
import type { McpInvoker } from "../src/mcp.js";

interface JsonSchema {
  type?: string;
  properties?: Record<string, JsonSchema>;
  required?: string[];
  additionalProperties?: boolean;
  enum?: unknown[];
  items?: JsonSchema;
  minItems?: number;
  maxItems?: number;
  pattern?: string;
  minLength?: number;
  maxLength?: number;
  minimum?: number;
  maximum?: number;
}

interface FixtureEntry {
  inputSchema: JsonSchema;
  method: string;
  path: string;
  scopes: string[];
}

const fixturePath = path.resolve(import.meta.dirname, "fixtures/server-tool-shapes.json");
const FIXTURES = JSON.parse(fs.readFileSync(fixturePath, "utf8")) as Record<string, FixtureEntry>;

const tempDirs: string[] = [];

afterEach(async () => {
  while (tempDirs.length > 0) {
    await fsp.rm(tempDirs.pop()!, { recursive: true, force: true });
  }
});

function validateAgainstSchema(value: unknown, schema: JsonSchema, loc = "$"): string[] {
  const errors: string[] = [];
  if (schema.type === "object") {
    if (!value || typeof value !== "object" || Array.isArray(value)) {
      return [`${loc}: expected object`];
    }
    const obj = value as Record<string, unknown>;
    for (const reqKey of schema.required ?? []) {
      if (!(reqKey in obj) || obj[reqKey] === undefined) {
        errors.push(`${loc}: missing required key '${reqKey}'`);
      }
    }
    const props = schema.properties ?? {};
    if (schema.additionalProperties === false) {
      for (const key of Object.keys(obj)) {
        if (!(key in props)) {
          errors.push(`${loc}: unexpected property '${key}'`);
        }
      }
    }
    for (const [key, propSchema] of Object.entries(props)) {
      if (key in obj && obj[key] !== undefined) {
        errors.push(...validateAgainstSchema(obj[key], propSchema, `${loc}.${key}`));
      }
    }
    return errors;
  }

  if (schema.type === "array") {
    if (!Array.isArray(value)) return [`${loc}: expected array`];
    if (value.length < (schema.minItems ?? 0) || value.length > (schema.maxItems ?? Infinity)) {
      errors.push(`${loc}: invalid array length ${value.length}`);
    }
    if (schema.items) value.forEach((item, i) => errors.push(...validateAgainstSchema(item, schema.items!, `${loc}[${i}]`)));
    return errors;
  }

  if (schema.type === "string") {
    if (typeof value !== "string") return [`${loc}: expected string, got ${typeof value}`];
    if (schema.pattern && !new RegExp(schema.pattern).test(value)) errors.push(`${loc}: invalid format`);
    if (schema.minLength !== undefined && value.length < schema.minLength) {
      errors.push(`${loc}: length ${value.length} < minLength ${schema.minLength}`);
    }
    if (schema.maxLength !== undefined && value.length > schema.maxLength) {
      errors.push(`${loc}: length ${value.length} > maxLength ${schema.maxLength}`);
    }
    if (schema.enum && !schema.enum.includes(value)) {
      errors.push(`${loc}: '${value}' not in enum [${schema.enum.join(", ")}]`);
    }
    return errors;
  }

  if (schema.type === "integer") {
    if (typeof value !== "number" || !Number.isInteger(value)) {
      return [`${loc}: expected integer, got ${String(value)}`];
    }
    if (schema.minimum !== undefined && value < schema.minimum) {
      errors.push(`${loc}: ${value} < minimum ${schema.minimum}`);
    }
    if (schema.maximum !== undefined && value > schema.maximum) {
      errors.push(`${loc}: ${value} > maximum ${schema.maximum}`);
    }
    return errors;
  }

  if (schema.type === "boolean") {
    if (typeof value !== "boolean") return [`${loc}: expected boolean, got ${typeof value}`];
    return errors;
  }

  return errors;
}

async function recordRealExecution(
  cmd: ParsedCliCommand,
): Promise<{ operation: string; args: Record<string, unknown> }> {
  const recorded: Array<{ operation: string; args: Record<string, unknown> }> = [];
  const invoker: McpInvoker = {
    listTools: async () => [],
    callTool: async (name, args) => {
      if (cmd.kind === "task_many" && name === MCP_OPS.taskList) {
        const data = [{ task_id: "task-1", version: 7, chain: "bsc", spec: { enabled: true } }];
        return { structuredContent: { status: 200, response: { data } } };
      }
      recorded.push({ operation: name, args });
      if (name === MCP_OPS.taskBatchPause) {
        const data = { results: [{ id: "task-1", status_code: 200, version: 8, sync_state: "syncing" }] };
        return { structuredContent: { status: 200, response: { data } } };
      }
      if (name === MCP_OPS.taskPerformanceMany) {
        const data = { fields: "core", columns: [], rows: [], summary: {}, analytics_available: {}, fees_available: {} };
        return { structuredContent: { status: 200, response: { data } } };
      }
      return {
        content: [
          {
            type: "text",
            text: JSON.stringify({
              status: 200,
              headers: { etag: '"v1"' },
              response: { data: { order_id: "ord-1", status: "accepted" }, meta: {} },
            }),
          },
        ],
      };
    },
  };

  switch (cmd.kind) {
    case "call":
      await executeCall(invoker, cmd.operation, cmd.args);
      break;
    case "task_many":
      expect((await executeTaskMany(invoker, { ...cmd, ops: MCP_OPS })).exitCode).toBe(0);
      break;
    case "task_performance_many":
      expect((await executePerformanceMany(invoker, cmd)).exitCode).toBe(0);
      break;
    case "task_create":
      await executeTaskCreate(invoker, {
        operation: cmd.operation,
        idempotencyKey: cmd.idempotencyKey,
        body: cmd.body,
      });
      break;
    case "task_get":
      await executeTaskGet(invoker, cmd.operation, cmd.id);
      break;
    case "task_patch":
      await executeTaskPatch(invoker, cmd.operation, {
        id: cmd.id,
        ifMatch: cmd.ifMatch,
        patch: cmd.patch,
      });
      break;
    case "order_place": {
      const configDir = await fsp.mkdtemp(path.join(os.tmpdir(), "apm-contract-"));
      tempDirs.push(configDir);
      await executeOrderPlace(invoker, {
        configDir,
        operation: cmd.operation,
        chain: cmd.chain,
        side: cmd.side,
        requestId: cmd.requestId,
        body: cmd.body,
      });
      break;
    }
    case "order_cancel":
      await executeOrderCancel(invoker, {
        operation: cmd.operation,
        chain: cmd.chain,
        orderId: cmd.orderId,
      });
      break;
    default:
      throw new Error(`Command kind '${cmd.kind}' does not execute a tool call`);
  }

  expect(recorded).toHaveLength(1);
  return recorded[0]!;
}

describe("alias contract against test/fixtures/server-tool-shapes.json (via real execute*)", () => {
  const cases: Array<{ label: string; argv: string[]; expectedOp: string }> = [
    {
      label: "task create (generated idempotency key)",
      argv: ["task", "create", "--json", '{"enabled":false}'],
      expectedOp: "createStrategyTask",
    },
    {
      label: "task create (explicit --idempotency-key)",
      argv: ["task", "create", "--idempotency-key", "idem-key-1234", "--json", '{"enabled":false}'],
      expectedOp: "createStrategyTask",
    },
    {
      label: "task validate",
      argv: ["task", "validate", "--json", '{"enabled":false}'],
      expectedOp: "validateStrategyTask",
    },
    {
      label: "task get",
      argv: ["task", "get", "task-1"],
      expectedOp: "getStrategyTask",
    },
    {
      label: "task list (no flags)",
      argv: ["task", "list"],
      expectedOp: "listStrategyTasks",
    },
    {
      label: "task list (--label --limit --cursor)",
      argv: ["task", "list", "--label", "whales", "--limit", "25", "--cursor", "cur-1"],
      expectedOp: "listStrategyTasks",
    },
    {
      label: "task patch",
      argv: ["task", "patch", "task-1", "--if-match", '"v1"', "--json", '{"name":"renamed"}'],
      expectedOp: "updateStrategyTask",
    },
    {
      label: "task pause (default, no close_position)",
      argv: ["task", "pause", "task-1", "--if-match", '"v1"'],
      expectedOp: "pauseStrategyTask",
    },
    {
      label: "task pause (--close-position)",
      argv: ["task", "pause", "task-1", "--if-match", '"v1"', "--close-position"],
      expectedOp: "pauseStrategyTask",
    },
    {
      label: "task pause (--keep-position)",
      argv: ["task", "pause", "task-1", "--if-match", '"v1"', "--keep-position"],
      expectedOp: "pauseStrategyTask",
    },
    {
      label: "task resume",
      argv: ["task", "resume", "task-1", "--if-match", '"v1"'],
      expectedOp: "resumeStrategyTask",
    },
    {
      label: "task delete (default, no close_position)",
      argv: ["task", "delete", "task-1", "--if-match", '"v1"'],
      expectedOp: "deleteStrategyTask",
    },
    {
      label: "task delete (--close-position)",
      argv: ["task", "delete", "task-1", "--if-match", '"v1"', "--close-position"],
      expectedOp: "deleteStrategyTask",
    },
    {
      label: "task example (no flags)",
      argv: ["task", "example"],
      expectedOp: "listStrategyTaskExamples",
    },
    {
      label: "task example (--chain --kind)",
      argv: ["task", "example", "--chain", "solana", "--kind", "wallet_copy"],
      expectedOp: "listStrategyTaskExamples",
    },
    {
      label: "task example (--kind fomo_callout)",
      argv: ["task", "example", "--chain", "bsc", "--kind", "fomo_callout"],
      expectedOp: "listStrategyTaskExamples",
    },
    {
      label: "task trades (no flags)",
      argv: ["task", "trades", "task-1"],
      expectedOp: "listStrategyTaskTrades",
    },
    {
      label: "task trades (--page --limit --outcome --since)",
      argv: [
        "task",
        "trades",
        "task-1",
        "--page",
        "2",
        "--limit",
        "50",
        "--outcome",
        "success",
        "--since",
        "2026-12-01T00:00:00Z",
      ],
      expectedOp: "listStrategyTaskTrades",
    },
    {
      label: "task orders (no flags)",
      argv: ["task", "orders", "task-1"],
      expectedOp: "listStrategyTaskOrders",
    },
    {
      label: "task orders (--limit --cursor)",
      argv: ["task", "orders", "task-1", "--limit", "20", "--cursor", "ord-cur-1"],
      expectedOp: "listStrategyTaskOrders",
    },
    {
      label: "task positions",
      argv: ["task", "positions", "task-1"],
      expectedOp: "listStrategyTaskPositions",
    },
    {
      label: "task performance",
      argv: ["task", "performance", "task-1"],
      expectedOp: "getStrategyTaskPerformance",
    },
    {
      label: "task performance-many",
      argv: ["task", "performance-many", "--ids", "a,b", "--window", "30d", "--chain", "bsc", "--sort", "avg_buy_tip_desc"],
      expectedOp: "queryStrategyTaskPerformance",
    },
    {
      label: "task pause-many",
      argv: ["task", "pause-many", "--all", "--apply"],
      expectedOp: "batchPauseStrategyTasks",
    },
    {
      label: "task versions",
      argv: ["task", "versions", "task-1"],
      expectedOp: "listStrategyTaskVersions",
    },
    {
      label: "task version",
      argv: ["task", "version", "task-1", "a".repeat(64)],
      expectedOp: "getStrategyTaskVersion",
    },
    {
      label: "order buy",
      argv: [
        "order",
        "buy",
        "--chain",
        "solana",
        "--json",
        '{"wallet":"w1","token":"So111","amount":"0.1","kind":"market"}',
      ],
      expectedOp: "placeCellOrder",
    },
    {
      label: "order sell (with --request-id)",
      argv: [
        "order",
        "sell",
        "--chain",
        "bsc",
        "--request-id",
        "req-fixed-1",
        "--json",
        '{"wallet":"w1","token":"0x1","amount":"10","kind":"market"}',
      ],
      expectedOp: "placeCellOrder",
    },
    {
      label: "order cancel",
      argv: ["order", "cancel", "ord-1", "--chain", "robinhood"],
      expectedOp: "cancelCellOrder",
    },
    {
      label: "order status",
      argv: ["order", "status", "ord-1", "--chain", "solana"],
      expectedOp: "getCellOrderStatus",
    },
    {
      label: "Hyperliquid perp market long",
      argv: [
        "order", "buy", "--chain", "hyperliquid", "--json",
        '{"wallet":"0x1111111111111111111111111111111111111111","market":"perp","coin":"BTC","kind":"market","notional_usd":"100","leverage":2,"margin_mode":"isolated"}',
      ],
      expectedOp: "placeHLOrder",
    },
    {
      label: "Hyperliquid spot sell with --request-id",
      argv: [
        "order", "sell", "--chain", "hyperliquid", "--request-id", "req-hl-sell", "--json",
        '{"wallet":"0x1111111111111111111111111111111111111111","market":"spot","coin":"PURR/USDC","size":"20"}',
      ],
      expectedOp: "placeHLOrder",
    },
    {
      label: "Hyperliquid cancel",
      argv: ["order", "cancel", "ord-hl", "--chain", "hyperliquid"],
      expectedOp: "cancelHLOrder",
    },
    {
      label: "Hyperliquid status",
      argv: ["order", "status", "ord-hl", "--chain", "hyperliquid"],
      expectedOp: "getHLOrderStatus",
    },
  ];

  it("passes unknown chains to the Cell gateway for validation", async () => {
    const cmd = await parseCliArgs(["order", "status", "ord-1", "--chain", "other"]);
    expect(await recordRealExecution(cmd)).toEqual({
      operation: "getCellOrderStatus",
      args: { path: { chain: "other", order_id: "ord-1" } },
    });
  });

  it("covers every operation in server-tool-shapes.json", () => {
    const testedOps = new Set(cases.map((c) => c.expectedOp));
    expect([...testedOps].sort()).toEqual(Object.keys(FIXTURES).sort());
  });

  for (const tc of cases) {
    it(`matches fixture inputSchema: ${tc.label}`, async () => {
      const cmd = await parseCliArgs(tc.argv, {
        generateRequestId: () => "11111111-1111-4111-8111-111111111111",
      });
      const { operation, args } = await recordRealExecution(cmd);
      expect(operation).toBe(tc.expectedOp);
      const fixture = FIXTURES[operation];
      expect(fixture).toBeDefined();
      const errors = validateAgainstSchema(args, fixture!.inputSchema);
      expect(errors).toEqual([]);
    });
  }
});
