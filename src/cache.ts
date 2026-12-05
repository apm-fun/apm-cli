import fs from "node:fs/promises";
import { toolsCachePath } from "./config.js";
import { writeJsonAtomic0600 } from "./credentials.js";

export interface CachedTool {
  name: string;
  description?: string;
  inputSchema?: Record<string, unknown>;
  annotations?: Record<string, unknown>;
}

interface ToolsCacheFile {
  mcp_url: string;
  scope: string;
  updated_at: number;
  tools: CachedTool[];
}

export const DEFAULT_CACHE_TTL_MS = 15 * 60 * 1000;

export async function readToolsCache(
  configDir: string,
  mcpUrl: string,
  scope: string,
  ttlMs: number = DEFAULT_CACHE_TTL_MS,
  nowMs: number = Date.now(),
): Promise<CachedTool[] | null> {
  let raw: string;
  try {
    raw = await fs.readFile(toolsCachePath(configDir), "utf8");
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw err;
  }

  try {
    const parsed = JSON.parse(raw) as Partial<ToolsCacheFile>;
    if (
      parsed.mcp_url !== mcpUrl ||
      parsed.scope !== scope ||
      typeof parsed.updated_at !== "number" ||
      !Array.isArray(parsed.tools) ||
      nowMs - parsed.updated_at > ttlMs
    ) {
      return null;
    }
    return parsed.tools;
  } catch {
    return null;
  }
}

export async function writeToolsCache(
  configDir: string,
  mcpUrl: string,
  scope: string,
  tools: CachedTool[],
  nowMs: number = Date.now(),
): Promise<void> {
  const payload: ToolsCacheFile = { mcp_url: mcpUrl, scope, updated_at: nowMs, tools };
  await writeJsonAtomic0600(toolsCachePath(configDir), payload);
}

export async function clearToolsCache(configDir: string): Promise<void> {
  await fs.rm(toolsCachePath(configDir), { force: true });
}
