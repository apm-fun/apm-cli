import fs from "node:fs";
import os from "node:os";
import path from "node:path";

// APM serves the MCP endpoint on apm.fun and its OAuth authorization server on apm-api.com.
const APM_DOMAINS = ["apm.fun", "apm-api.com"];

const pkg = JSON.parse(
  fs.readFileSync(new URL("../package.json", import.meta.url), "utf8"),
) as { name: string; version: string };

export const PKG_NAME = pkg.name;
export const PKG_VERSION = pkg.version;
export const DEFAULT_MCP_URL = "https://api.apm.fun/mcp";

export function isLoopbackHost(hostname: string): boolean {
  return (
    hostname === "localhost" ||
    hostname === "127.0.0.1" ||
    hostname === "::1" ||
    hostname === "[::1]"
  );
}

export function isDefaultMcpUrl(mcpUrl: string): boolean {
  return new URL(mcpUrl).origin === new URL(DEFAULT_MCP_URL).origin;
}

export function assertSecureUrl(
  value: unknown,
  label: string,
  options?: { requireApmFunDomain?: boolean },
): string {
  if (typeof value !== "string" || !value.trim()) {
    throw new Error(`Missing or invalid ${label}`);
  }
  let parsed: URL;
  try {
    parsed = new URL(value);
  } catch {
    throw new Error(`Invalid ${label}: ${value}`);
  }
  const allowedProtocol =
    parsed.protocol === "https:" ||
    (parsed.protocol === "http:" && isLoopbackHost(parsed.hostname));
  if (!allowedProtocol) {
    throw new Error(`${label} must use https (http is allowed only for loopback): ${value}`);
  }
  if (
    options?.requireApmFunDomain &&
    !APM_DOMAINS.some((domain) => parsed.hostname === domain || parsed.hostname.endsWith(`.${domain}`))
  ) {
    throw new Error(`${label} must be on ${APM_DOMAINS.join(" or ")} (or a subdomain): ${value}`);
  }
  return parsed.toString();
}

export function getDefaultConfigDir(): string {
  return path.join(os.homedir(), ".config", "apm-fun");
}

export function getMcpUrl(env: NodeJS.ProcessEnv = process.env): string {
  const raw = env.APM_MCP_URL?.trim() || DEFAULT_MCP_URL;
  return assertSecureUrl(raw, "APM_MCP_URL");
}

export function credentialsPath(configDir: string): string {
  return path.join(configDir, "credentials.json");
}

export function refreshLockPath(configDir: string): string {
  return path.join(configDir, "refresh.lock");
}

export function toolsCachePath(configDir: string): string {
  return path.join(configDir, "tools-cache.json");
}

export function orderJournalPath(configDir: string): string {
  return path.join(configDir, "order-journal.jsonl");
}
