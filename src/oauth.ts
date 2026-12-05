import { spawn } from "node:child_process";
import http from "node:http";
import readline from "node:readline/promises";
import {
  discoverOAuthServerInfo,
  exchangeAuthorization,
  extractWWWAuthenticateParams,
  refreshAuthorization,
  registerClient,
  startAuthorization,
} from "@modelcontextprotocol/sdk/client/auth.js";
import type { AuthorizationServerMetadata } from "@modelcontextprotocol/sdk/shared/auth.js";
import {
  assertSecureUrl,
  isDefaultMcpUrl,
  PKG_NAME,
  refreshLockPath,
} from "./config.js";
import {
  assertCredentialsMatchUrl,
  isTokenExpiring,
  readCredentials,
  writeCredentials,
  type StoredCredentials,
} from "./credentials.js";
import { withFileLock, type FileLockOptions } from "./lock.js";
import { generateState, parseCallbackUrl, verifyState } from "./pkce.js";

export type FetchLike = typeof fetch;

const OAUTH_FETCH_TIMEOUT_MS = 10_000;

export interface OAuthMetadata {
  authorizationServerUrl: string;
  authorizationServerMetadata: AuthorizationServerMetadata;
  resource?: string;
  authorization_endpoint: string;
  token_endpoint: string;
  registration_endpoint?: string;
  revocation_endpoint?: string;
}

function withTimeoutFetch(fetchImpl: FetchLike, timeoutMs = OAUTH_FETCH_TIMEOUT_MS): FetchLike {
  return (input, init) =>
    fetchImpl(input, {
      ...init,
      signal: init?.signal ?? AbortSignal.timeout(timeoutMs),
    });
}

export async function discoverOAuthMetadata(
  mcpUrl: string,
  fetchImpl: FetchLike = fetch,
): Promise<OAuthMetadata> {
  const requireApmFunDomain = isDefaultMcpUrl(mcpUrl);
  const mcpOrigin = new URL(mcpUrl).origin;
  const timedFetch = withTimeoutFetch(fetchImpl);

  // Probe MCP URL first to follow WWW-Authenticate: Bearer resource_metadata=...
  let resourceMetadataUrl: URL | undefined;
  let probe: Response | undefined;
  try {
    probe = await timedFetch(mcpUrl, {
      method: "GET",
      headers: { Accept: "application/json, text/event-stream" },
    });
  } catch {
    // Fall back to RFC 9728 well-known discovery in SDK.
  }

  if (probe?.status === 401) {
    const candidate = extractWWWAuthenticateParams(probe).resourceMetadataUrl;
    if (candidate) {
      resourceMetadataUrl = new URL(
        assertSecureUrl(candidate.toString(), "resource_metadata", { requireApmFunDomain }),
      );
    }
  }

  const info = await discoverOAuthServerInfo(mcpUrl, {
    resourceMetadataUrl,
    fetchFn: timedFetch,
  });
  const meta = info.authorizationServerMetadata;
  if (!meta) {
    throw new Error(`Failed to discover OAuth authorization server metadata for ${mcpUrl}`);
  }

  if (info.resourceMetadata?.resource) {
    const resourceOrigin = new URL(info.resourceMetadata.resource).origin;
    if (resourceOrigin !== mcpOrigin) {
      throw new Error(
        `Protected resource metadata 'resource' origin (${resourceOrigin}) does not match MCP origin (${mcpOrigin})`,
      );
    }
  }

  const urlOpts = { requireApmFunDomain };
  return {
    authorizationServerUrl: info.authorizationServerUrl,
    authorizationServerMetadata: meta,
    resource: info.resourceMetadata?.resource,
    authorization_endpoint: assertSecureUrl(
      meta.authorization_endpoint,
      "authorization_endpoint",
      urlOpts,
    ),
    token_endpoint: assertSecureUrl(meta.token_endpoint, "token_endpoint", urlOpts),
    registration_endpoint: meta.registration_endpoint
      ? assertSecureUrl(meta.registration_endpoint, "registration_endpoint", urlOpts)
      : undefined,
    revocation_endpoint:
      "revocation_endpoint" in meta && meta.revocation_endpoint
        ? assertSecureUrl(meta.revocation_endpoint, "revocation_endpoint", urlOpts)
        : undefined,
  };
}

export interface RefreshLockedOptions {
  configDir: string;
  expectedMcpUrl?: string;
  failedAccessToken?: string;
  fetchImpl?: FetchLike;
  now?: () => number;
  skewMs?: number;
  lockOptions?: FileLockOptions;
}

export async function refreshAccessTokenLocked(
  options: RefreshLockedOptions,
): Promise<StoredCredentials> {
  const timedFetch = withTimeoutFetch(options.fetchImpl ?? fetch);
  const now = options.now ?? (() => Date.now());
  const skewMs = options.skewMs ?? 30_000;

  return withFileLock(
    refreshLockPath(options.configDir),
    async () => {
      const current = await readCredentials(options.configDir);
      if (!current) throw new Error("Not logged in. Run 'apm-fun login' first.");
      if (options.expectedMcpUrl) {
        assertCredentialsMatchUrl(current, options.expectedMcpUrl);
      }

      const alreadyRefreshed =
        !isTokenExpiring(current, now(), skewMs) &&
        (options.failedAccessToken === undefined ||
          current.access_token !== options.failedAccessToken);
      if (alreadyRefreshed) return current;

      if (!current.refresh_token) {
        throw new Error(
          "Access token expired and no refresh token is available. Run 'apm-fun login'.",
        );
      }

      const tokenOrigin = new URL(current.token_endpoint).origin;
      const tokens = await refreshAuthorization(tokenOrigin, {
        metadata: {
          issuer: tokenOrigin,
          authorization_endpoint: current.token_endpoint,
          token_endpoint: current.token_endpoint,
          response_types_supported: ["code"],
        },
        clientInformation: {
          client_id: current.client_id,
          ...(current.client_secret ? { client_secret: current.client_secret } : {}),
        },
        refreshToken: current.refresh_token,
        fetchFn: timedFetch,
      });

      const updated: StoredCredentials = {
        ...current,
        access_token: tokens.access_token,
        token_type: tokens.token_type || current.token_type,
        refresh_token: tokens.refresh_token ?? current.refresh_token,
        scope: tokens.scope ?? current.scope,
        expires_at:
          tokens.expires_in !== undefined ? now() + tokens.expires_in * 1000 : current.expires_at,
      };
      await writeCredentials(options.configDir, updated);
      return updated;
    },
    options.lockOptions,
  );
}

export async function revokeTokenBestEffort(
  creds: StoredCredentials,
  fetchImpl: FetchLike = fetch,
): Promise<void> {
  if (!creds.revocation_endpoint) return;
  const timedFetch = withTimeoutFetch(fetchImpl);
  const form = new URLSearchParams({
    token: creds.refresh_token ?? creds.access_token,
    client_id: creds.client_id,
  });
  if (creds.client_secret) form.set("client_secret", creds.client_secret);
  await timedFetch(creds.revocation_endpoint, {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: form.toString(),
  }).catch(() => {});
}

const SUCCESS_HTML =
  "<!doctype html><html><body><h1>APM login complete</h1><p>You may close this tab.</p></body></html>";
const ERROR_HTML =
  "<!doctype html><html><body><h1>APM login failed</h1><p>Return to your terminal for details.</p></body></html>";

export async function startLoopbackServer(expectedState: string, timeoutMs = 300_000) {
  let resolveCb!: (url: string) => void;
  let rejectCb!: (err: Error) => void;
  let settled = false;
  const callbackPromise = new Promise<string>((resolve, reject) => {
    resolveCb = resolve;
    rejectCb = reject;
  });

  const server = http.createServer((req, res) => {
    const addr = server.address();
    const port = typeof addr === "object" && addr ? addr.port : 0;
    const parsed = new URL(req.url || "/", `http://127.0.0.1:${port}`);
    if (parsed.pathname !== "/callback") {
      res.writeHead(404, { "Content-Type": "text/plain" }).end("Not Found");
      return;
    }
    // Ignore requests whose state differs instead of settling the login promise.
    if (!verifyState(expectedState, parsed.searchParams.get("state"))) {
      res
        .writeHead(400, { "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-store" })
        .end(ERROR_HTML);
      return;
    }
    const hasError = parsed.searchParams.has("error");
    res
      .writeHead(hasError ? 400 : 200, {
        "Content-Type": "text/html; charset=utf-8",
        "Cache-Control": "no-store",
      })
      .end(hasError ? ERROR_HTML : SUCCESS_HTML);
    if (!settled) {
      settled = true;
      resolveCb(parsed.toString());
    }
  });

  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => resolve());
  });
  const addr = server.address();
  if (!addr || typeof addr !== "object") {
    server.close();
    throw new Error("Failed to bind loopback callback server on 127.0.0.1");
  }

  const timer = setTimeout(() => {
    if (!settled) {
      settled = true;
      rejectCb(new Error("Timed out waiting for OAuth callback."));
    }
  }, timeoutMs);
  timer.unref();

  return {
    redirectUri: `http://127.0.0.1:${addr.port}/callback`,
    waitForCallback: () => callbackPromise,
    close: () =>
      new Promise<void>((resolve) => {
        clearTimeout(timer);
        server.close(() => resolve());
      }),
  };
}

function tryOpenBrowser(url: string): boolean {
  if (/[\r\n\0]/.test(url)) return false;
  if (process.platform === "linux" && !process.env.DISPLAY && !process.env.WAYLAND_DISPLAY) {
    return false;
  }
  const [cmd, args] =
    process.platform === "darwin"
      ? ["open", [url]]
      : process.platform === "win32"
        ? ["rundll32.exe", ["url.dll,FileProtocolHandler", url]]
        : ["xdg-open", [url]];
  try {
    const child = spawn(cmd, args, { detached: true, stdio: "ignore", shell: false });
    child.on("error", () => {});
    child.unref();
    return true;
  } catch {
    return false;
  }
}

async function promptForRedirectUrl(): Promise<string> {
  const rl = readline.createInterface({ input: process.stdin, output: process.stderr });
  try {
    return (await rl.question("Paste the full redirect URL after authorizing: ")).trim();
  } finally {
    rl.close();
  }
}

export async function loginWithOAuth(options: {
  mcpUrl: string;
  configDir: string;
  headless?: boolean;
  scope?: string;
  fetchImpl?: FetchLike;
  readRedirectUrl?: () => Promise<string>;
}): Promise<StoredCredentials> {
  const fetchImpl = options.fetchImpl ?? fetch;
  const timedFetch = withTimeoutFetch(fetchImpl);
  const meta = await discoverOAuthMetadata(options.mcpUrl, fetchImpl);
  if (!meta.registration_endpoint) {
    throw new Error(`OAuth server for ${options.mcpUrl} lacks dynamic registration_endpoint.`);
  }

  const state = generateState();
  let headless = Boolean(options.headless);
  let loopback: Awaited<ReturnType<typeof startLoopbackServer>> | null = null;
  let redirectUri = "http://127.0.0.1:18787/callback";

  if (!headless) {
    try {
      loopback = await startLoopbackServer(state);
      redirectUri = loopback.redirectUri;
    } catch {
      headless = true;
    }
  }

  try {
    const clientInfo = await registerClient(meta.authorizationServerUrl, {
      metadata: meta.authorizationServerMetadata,
      clientMetadata: {
        client_name: PKG_NAME,
        redirect_uris: [redirectUri],
        grant_types: ["authorization_code", "refresh_token"],
        response_types: ["code"],
        token_endpoint_auth_method: "none",
      },
      fetchFn: timedFetch,
    });

    const { authorizationUrl, codeVerifier } = await startAuthorization(
      meta.authorizationServerUrl,
      {
        metadata: meta.authorizationServerMetadata,
        clientInformation: clientInfo,
        redirectUrl: redirectUri,
        scope: options.scope,
        state,
        resource: meta.resource,
      },
    );
    const authUrl = assertSecureUrl(authorizationUrl.toString(), "authorization_endpoint", {
      requireApmFunDomain: isDefaultMcpUrl(options.mcpUrl),
    });

    let callbackUrl: string;
    if (headless || !tryOpenBrowser(authUrl)) {
      if (loopback) {
        await loopback.close();
        loopback = null;
      }
      process.stderr.write(`Open this URL in a browser to authorize APM:\n${authUrl}\n\n`);
      callbackUrl = await (options.readRedirectUrl ?? promptForRedirectUrl)();
    } else {
      process.stderr.write(
        `Opening browser for APM login...\nIf it did not open, visit:\n${authUrl}\n`,
      );
      callbackUrl = await loopback!.waitForCallback();
    }

    const parsed = parseCallbackUrl(callbackUrl);
    if (parsed.error) {
      throw new Error(
        `Authorization failed: ${parsed.error}${parsed.errorDescription ? ` (${parsed.errorDescription})` : ""}`,
      );
    }
    if (!verifyState(state, parsed.state)) throw new Error("OAuth state mismatch. Aborting login.");
    if (!parsed.code) throw new Error("Redirect URL is missing the authorization code.");

    const tokens = await exchangeAuthorization(meta.authorizationServerUrl, {
      metadata: meta.authorizationServerMetadata,
      clientInformation: clientInfo,
      authorizationCode: parsed.code,
      codeVerifier,
      redirectUri,
      resource: meta.resource,
      fetchFn: timedFetch,
    });

    const creds: StoredCredentials = {
      mcp_url: options.mcpUrl,
      token_endpoint: meta.token_endpoint,
      revocation_endpoint: meta.revocation_endpoint,
      client_id: clientInfo.client_id,
      client_secret: clientInfo.client_secret,
      access_token: tokens.access_token,
      refresh_token: tokens.refresh_token,
      token_type: tokens.token_type || "Bearer",
      scope: tokens.scope ?? options.scope,
      expires_at:
        tokens.expires_in !== undefined ? Date.now() + tokens.expires_in * 1000 : undefined,
    };
    await writeCredentials(options.configDir, creds);
    return creds;
  } finally {
    if (loopback) await loopback.close();
  }
}
