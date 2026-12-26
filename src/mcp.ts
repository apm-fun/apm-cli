import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { UnauthorizedError } from "@modelcontextprotocol/sdk/client/auth.js";
import {
  StreamableHTTPClientTransport,
  StreamableHTTPError,
} from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { readToolsCache, writeToolsCache, type CachedTool } from "./cache.js";
import { PKG_NAME, PKG_VERSION } from "./config.js";
import {
  assertCredentialsMatchUrl,
  isTokenExpiring,
  readCredentials,
  type StoredCredentials,
} from "./credentials.js";
import { refreshAccessTokenLocked, type FetchLike } from "./oauth.js";

export interface McpToolResult {
  content?: Array<{ type: string; text?: string; [key: string]: unknown }>;
  structuredContent?: unknown;
  isError?: boolean;
}

export interface McpInvoker {
  listTools(options?: { refresh?: boolean }): Promise<CachedTool[]>;
  callTool(name: string, args: Record<string, unknown>): Promise<McpToolResult>;
}

/** Raised when authentication or MCP session initialization fails before tools/call is sent. */
export class PreSendError extends Error {
  constructor(message: string, options?: { cause?: unknown }) {
    super(message, options);
    this.name = "PreSendError";
  }
}

function toPreSendError(err: unknown): PreSendError {
  if (err instanceof PreSendError) return err;
  return new PreSendError(err instanceof Error ? err.message : String(err), { cause: err });
}

function isAuthError(err: unknown): boolean {
  return err instanceof UnauthorizedError || (err instanceof StreamableHTTPError && err.code === 401);
}

export function createMcpClient(options: {
  mcpUrl: string;
  configDir: string;
  fetchImpl?: FetchLike;
}): McpInvoker {
  const { mcpUrl, configDir, fetchImpl } = options;

  async function resolveCredentials(): Promise<StoredCredentials> {
    try {
      const creds = await readCredentials(configDir);
      if (!creds) throw new Error("Not logged in. Run 'apm-fun login' first.");
      assertCredentialsMatchUrl(creds, mcpUrl);
      if (isTokenExpiring(creds)) {
        return await refreshAccessTokenLocked({
          configDir,
          expectedMcpUrl: mcpUrl,
          failedAccessToken: creds.access_token,
          fetchImpl,
        });
      }
      return creds;
    } catch (err) {
      throw toPreSendError(err);
    }
  }

  async function refreshPreSend(failedAccessToken: string): Promise<StoredCredentials> {
    try {
      return await refreshAccessTokenLocked({
        configDir,
        expectedMcpUrl: mcpUrl,
        failedAccessToken,
        fetchImpl,
      });
    } catch (err) {
      throw toPreSendError(err);
    }
  }

  async function withClient<T>(run: (client: Client) => Promise<T>): Promise<T> {
    let creds = await resolveCredentials();
    for (let attempt = 0; attempt < 2; attempt += 1) {
      const transport = new StreamableHTTPClientTransport(new URL(mcpUrl), {
        requestInit: {
          headers: { Authorization: `${creds.token_type || "Bearer"} ${creds.access_token}` },
        },
        fetch: fetchImpl,
      });
      const client = new Client({ name: PKG_NAME, version: PKG_VERSION });
      let connected = false;
      try {
        await client.connect(transport);
        connected = true;
        return await run(client);
      } catch (err) {
        if (attempt === 0 && isAuthError(err)) {
          creds = await refreshPreSend(creds.access_token);
          continue;
        }
        if (!connected) {
          throw toPreSendError(err);
        }
        throw err;
      } finally {
        await client.close().catch(() => {});
      }
    }
    throw new PreSendError("Failed to authenticate with MCP server.");
  }

  return {
    async listTools(listOpts = {}): Promise<CachedTool[]> {
      const creds = await resolveCredentials();
      const scopeKey = creds.scope ?? "";
      if (!listOpts.refresh) {
        const cached = await readToolsCache(configDir, mcpUrl, scopeKey);
        if (cached) return cached;
      }
      const tools = await withClient(async (client) => {
        const collected: CachedTool[] = [];
        let cursor: string | undefined;
        do {
          const res = await client.listTools(cursor ? { cursor } : undefined);
          for (const t of res.tools) {
            collected.push({
              name: t.name,
              description: t.description,
              inputSchema: t.inputSchema as Record<string, unknown> | undefined,
              annotations: t.annotations as Record<string, unknown> | undefined,
            });
          }
          cursor = res.nextCursor;
        } while (cursor);
        return collected;
      });
      await writeToolsCache(configDir, mcpUrl, scopeKey, tools);
      return tools;
    },

    async callTool(name: string, args: Record<string, unknown>): Promise<McpToolResult> {
      const options = name === "batchUpdateStrategyTasks" ? { timeout: 120_000 } : undefined;
      return withClient(async (client) => await client.callTool({ name, arguments: args }, undefined, options) as McpToolResult);
    },
  };
}
