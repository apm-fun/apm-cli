import crypto from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";
import { credentialsPath } from "./config.js";

export interface StoredCredentials {
  mcp_url: string;
  token_endpoint: string;
  revocation_endpoint?: string;
  client_id: string;
  client_secret?: string;
  access_token: string;
  refresh_token?: string;
  token_type: string;
  scope?: string;
  expires_at?: number;
}

export interface AuthStatus {
  logged_in: boolean;
  mcp_url: string;
  credentials_mcp_url?: string;
  url_matches: boolean;
  scopes: string[];
  expires_at?: string | null;
  expired?: boolean;
  has_refresh_token?: boolean;
  account_note?: string;
}

export async function ensureConfigDir(configDir: string): Promise<void> {
  await fs.mkdir(configDir, { recursive: true, mode: 0o700 });
  await fs.chmod(configDir, 0o700).catch(() => {});
}

export async function writeJsonAtomic0600(filePath: string, data: unknown): Promise<void> {
  const dir = path.dirname(filePath);
  await ensureConfigDir(dir);
  const tmpPath = path.join(
    dir,
    `.${path.basename(filePath)}.${process.pid}.${crypto.randomBytes(6).toString("hex")}.tmp`,
  );
  await fs.writeFile(tmpPath, `${JSON.stringify(data, null, 2)}\n`, {
    encoding: "utf8",
    mode: 0o600,
  });
  await fs.chmod(tmpPath, 0o600).catch(() => {});
  await fs.rename(tmpPath, filePath);
}

export async function readCredentials(configDir: string): Promise<StoredCredentials | null> {
  const filePath = credentialsPath(configDir);
  let raw: string;
  try {
    raw = await fs.readFile(filePath, "utf8");
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw err;
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw new Error(`Corrupted credentials file at ${filePath}. Run 'apm-fun login'.`);
  }

  const rec =
    parsed && typeof parsed === "object" && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : null;
  if (
    !rec ||
    typeof rec.access_token !== "string" ||
    typeof rec.mcp_url !== "string" ||
    typeof rec.token_endpoint !== "string" ||
    typeof rec.client_id !== "string"
  ) {
    throw new Error(`Invalid credentials file at ${filePath}. Run 'apm-fun login'.`);
  }
  return rec as unknown as StoredCredentials;
}

export async function writeCredentials(
  configDir: string,
  creds: StoredCredentials,
): Promise<void> {
  await writeJsonAtomic0600(credentialsPath(configDir), creds);
}

export async function deleteCredentials(configDir: string): Promise<void> {
  await fs.rm(credentialsPath(configDir), { force: true });
}

export function parseScopes(scope?: string): string[] {
  return scope ? scope.split(/\s+/).filter(Boolean) : [];
}

export function isTokenExpiring(
  creds: StoredCredentials,
  nowMs: number = Date.now(),
  skewMs = 30_000,
): boolean {
  return creds.expires_at !== undefined && creds.expires_at <= nowMs + skewMs;
}

export function credentialsMatchMcpUrl(creds: StoredCredentials, mcpUrl: string): boolean {
  try {
    return new URL(creds.mcp_url).origin === new URL(mcpUrl).origin;
  } catch {
    return false;
  }
}

export function assertCredentialsMatchUrl(creds: StoredCredentials, mcpUrl: string): void {
  const effectiveOrigin = new URL(mcpUrl).origin;
  let storedOrigin: string;
  try {
    storedOrigin = new URL(creds.mcp_url).origin;
  } catch {
    throw new Error(
      `Stored credentials have invalid mcp_url '${creds.mcp_url}' (expected origin ${effectiveOrigin}). Run 'apm-fun login'.`,
    );
  }
  if (storedOrigin !== effectiveOrigin) {
    throw new Error(
      `Stored credentials are for ${storedOrigin}, not ${effectiveOrigin}. Run 'apm-fun login' for ${effectiveOrigin}.`,
    );
  }
}

export function formatStatus(
  creds: StoredCredentials | null,
  mcpUrl: string,
  nowMs: number = Date.now(),
): AuthStatus {
  if (!creds) {
    return { logged_in: false, mcp_url: mcpUrl, url_matches: false, scopes: [] };
  }
  return {
    logged_in: true,
    mcp_url: mcpUrl,
    credentials_mcp_url: creds.mcp_url,
    url_matches: credentialsMatchMcpUrl(creds, mcpUrl),
    scopes: parseScopes(creds.scope),
    expires_at: creds.expires_at !== undefined ? new Date(creds.expires_at).toISOString() : null,
    expired: creds.expires_at !== undefined ? creds.expires_at <= nowMs : false,
    has_refresh_token: Boolean(creds.refresh_token),
    account_note:
      "OAuth responses do not include an account identifier; call listWallets to view account wallets.",
  };
}
