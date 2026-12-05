import http from "node:http";
import { startAuthorization } from "@modelcontextprotocol/sdk/client/auth.js";
import { describe, expect, it, vi } from "vitest";
import { getMcpUrl } from "../src/config.js";
import {
  assertCredentialsMatchUrl,
  formatStatus,
  type StoredCredentials,
} from "../src/credentials.js";
import {
  discoverOAuthMetadata,
  startLoopbackServer,
  type FetchLike,
} from "../src/oauth.js";
import { generateState, parseCallbackUrl, verifyState } from "../src/pkce.js";

function httpGet(url: string): Promise<{ status: number; body: string }> {
  return new Promise((resolve, reject) => {
    http
      .get(url, (res) => {
        const chunks: Buffer[] = [];
        res.on("data", (c) => chunks.push(c));
        res.on("end", () =>
          resolve({ status: res.statusCode ?? 0, body: Buffer.concat(chunks).toString("utf8") }),
        );
      })
      .on("error", reject);
  });
}

describe("OAuth state, URL security, discovery, and loopback callback hardening", () => {
  it("verifies state in constant time and rejects mismatches", () => {
    const state = generateState();
    expect(verifyState(state, state)).toBe(true);
    expect(verifyState(state, `${state}x`)).toBe(false);
    expect(verifyState(state, state.slice(0, -1) + (state.endsWith("a") ? "b" : "a"))).toBe(false);
    expect(verifyState(state, null)).toBe(false);
    expect(verifyState("", "")).toBe(false);
  });

  it("parses callback redirect URLs for both loopback and headless paste", () => {
    const ok = parseCallbackUrl("  http://127.0.0.1:43210/callback?code=abc123&state=xyz  ");
    expect(ok).toEqual({
      code: "abc123",
      state: "xyz",
      error: null,
      errorDescription: null,
    });

    const err = parseCallbackUrl(
      "http://127.0.0.1:18787/callback?error=access_denied&error_description=User+cancelled",
    );
    expect(err.error).toBe("access_denied");
    expect(err.errorDescription).toBe("User cancelled");

    expect(() => parseCallbackUrl("not-a-url")).toThrow(/Invalid redirect URL/);
  });

  it("enforces HTTPS on APM_MCP_URL except for loopback hosts", () => {
    expect(getMcpUrl({ APM_MCP_URL: "https://staging.apm.fun/mcp" })).toBe(
      "https://staging.apm.fun/mcp",
    );
    expect(getMcpUrl({ APM_MCP_URL: "http://127.0.0.1:8080/mcp" })).toBe(
      "http://127.0.0.1:8080/mcp",
    );
    expect(getMcpUrl({ APM_MCP_URL: "http://localhost:8080/mcp" })).toBe(
      "http://localhost:8080/mcp",
    );
    expect(() => getMcpUrl({ APM_MCP_URL: "http://api.apm.fun/mcp" })).toThrow(/must use https/);
    expect(() => getMcpUrl({ APM_MCP_URL: "http://evil.example.com/mcp" })).toThrow(
      /must use https/,
    );
  });

  it("refuses credentials whose mcp_url origin differs from the effective MCP URL and reports mismatch in status", () => {
    const creds: StoredCredentials = {
      mcp_url: "https://api.apm.fun/mcp",
      token_endpoint: "https://auth.apm.fun/oauth/token",
      client_id: "c1",
      access_token: "tok",
      token_type: "Bearer",
      scope: "copytrade:read",
    };

    expect(() => assertCredentialsMatchUrl(creds, "https://api.apm.fun/mcp")).not.toThrow();
    expect(() => assertCredentialsMatchUrl(creds, "http://127.0.0.1:8080/mcp")).toThrow(
      /https:\/\/api\.apm\.fun.*http:\/\/127\.0\.0\.1:8080/,
    );

    const statusMismatch = formatStatus(creds, "http://127.0.0.1:8080/mcp");
    expect(statusMismatch.mcp_url).toBe("http://127.0.0.1:8080/mcp");
    expect(statusMismatch.credentials_mcp_url).toBe("https://api.apm.fun/mcp");
    expect(statusMismatch.url_matches).toBe(false);
  });

  it("builds authorization URL with PKCE S256 via SDK startAuthorization", async () => {
    const { authorizationUrl, codeVerifier } = await startAuthorization("https://auth.apm.fun", {
      metadata: {
        issuer: "https://auth.apm.fun",
        authorization_endpoint: "https://auth.apm.fun/oauth/authorize",
        token_endpoint: "https://auth.apm.fun/oauth/token",
        response_types_supported: ["code"],
        code_challenge_methods_supported: ["S256"],
      },
      clientInformation: { client_id: "client-1" },
      redirectUrl: "http://127.0.0.1:9999/callback",
      state: "state-value",
      scope: "copytrade:read orders:read",
      resource: "https://api.apm.fun/mcp",
    });

    expect(authorizationUrl.searchParams.get("response_type")).toBe("code");
    expect(authorizationUrl.searchParams.get("code_challenge_method")).toBe("S256");
    expect(authorizationUrl.searchParams.get("code_challenge")).toBeTruthy();
    expect(codeVerifier.length).toBeGreaterThanOrEqual(43);
    expect(authorizationUrl.searchParams.get("state")).toBe("state-value");
  });

  it("follows WWW-Authenticate resource_metadata first, enforces apm.fun domain for default URL, and verifies resource origin", async () => {
    const requestedUrls: string[] = [];
    const fetchMock: FetchLike = vi.fn(async (input) => {
      const url = String(input);
      requestedUrls.push(url);
      if (url === "https://api.apm.fun/mcp") {
        return new Response("", {
          status: 401,
          headers: {
            "WWW-Authenticate":
              'Bearer resource_metadata="https://api.apm.fun/meta/protected-resource"',
          },
        });
      }
      if (url === "https://api.apm.fun/meta/protected-resource") {
        return new Response(
          JSON.stringify({
            resource: "https://api.apm.fun/mcp",
            authorization_servers: ["https://auth.apm.fun"],
          }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      }
      if (url === "https://auth.apm.fun/.well-known/oauth-authorization-server") {
        return new Response(
          JSON.stringify({
            issuer: "https://auth.apm.fun",
            authorization_endpoint: "https://auth.apm.fun/oauth/authorize",
            token_endpoint: "https://auth.apm.fun/oauth/token",
            registration_endpoint: "https://auth.apm.fun/oauth/register",
            response_types_supported: ["code"],
          }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      }
      return new Response("not found", { status: 404 });
    });

    const meta = await discoverOAuthMetadata("https://api.apm.fun/mcp", fetchMock);
    expect(requestedUrls).toEqual([
      "https://api.apm.fun/mcp",
      "https://api.apm.fun/meta/protected-resource",
      "https://auth.apm.fun/.well-known/oauth-authorization-server",
    ]);
    expect(meta.authorization_endpoint).toBe("https://auth.apm.fun/oauth/authorize");

    // Rejects off-domain resource_metadata when using default MCP URL
    const evilPrmFetch: FetchLike = vi.fn(async () =>
      new Response("", {
        status: 401,
        headers: {
          "WWW-Authenticate": 'Bearer resource_metadata="https://evil.example.com/prm"',
        },
      }),
    );
    await expect(
      discoverOAuthMetadata("https://api.apm.fun/mcp", evilPrmFetch),
    ).rejects.toThrow(/apm\.fun/);

    // Rejects protected resource whose 'resource' origin mismatches MCP origin
    const badResourceFetch: FetchLike = vi.fn(async (input) => {
      const url = String(input);
      if (url === "https://api.apm.fun/mcp") {
        return new Response("", {
          status: 401,
          headers: {
            "WWW-Authenticate": 'Bearer resource_metadata="https://api.apm.fun/prm"',
          },
        });
      }
      if (url === "https://api.apm.fun/prm") {
        return new Response(
          JSON.stringify({
            resource: "https://other.apm.fun/mcp",
            authorization_servers: ["https://auth.apm.fun"],
          }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      }
      if (url === "https://auth.apm.fun/.well-known/oauth-authorization-server") {
        return new Response(
          JSON.stringify({
            issuer: "https://auth.apm.fun",
            authorization_endpoint: "https://auth.apm.fun/oauth/authorize",
            token_endpoint: "https://auth.apm.fun/oauth/token",
            response_types_supported: ["code"],
          }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      }
      return new Response("not found", { status: 404 });
    });
    await expect(
      discoverOAuthMetadata("https://api.apm.fun/mcp", badResourceFetch),
    ).rejects.toThrow(/does not match MCP origin/);
  });

  it("loopback server requires exact pathname '/callback' and ignores mismatched state without settling", async () => {
    const expectedState = generateState();
    const loopback = await startLoopbackServer(expectedState, 5_000);
    try {
      const base = new URL(loopback.redirectUri).origin;

      // Wrong path -> 404, does not settle
      const wrongPath = await httpGet(`${base}/callback-evil?code=bad&state=${expectedState}`);
      expect(wrongPath.status).toBe(404);

      // Exact path but wrong state -> 400, ignored (does NOT settle!)
      const wrongState = await httpGet(`${base}/callback?code=attacker&state=wrong-state`);
      expect(wrongState.status).toBe(400);

      // Exact path and matching state -> 200 and settles with the real callback URL
      const valid = await httpGet(`${base}/callback?code=real-code&state=${expectedState}`);
      expect(valid.status).toBe(200);

      const callbackUrl = await loopback.waitForCallback();
      expect(new URL(callbackUrl).searchParams.get("code")).toBe("real-code");
    } finally {
      await loopback.close();
    }
  });
});

describe("APM domain allow-list for discovered OAuth endpoints", () => {
  it("accepts apm.fun and apm-api.com hosts and rejects look-alikes", async () => {
    const { assertSecureUrl } = await import("../src/config.js");
    const ok = (u: string) => assertSecureUrl(u, "endpoint", { requireApmFunDomain: true });
    expect(ok("https://prod.apm-api.com/oauth/authorize")).toBe("https://prod.apm-api.com/oauth/authorize");
    expect(ok("https://api.apm.fun/mcp")).toBe("https://api.apm.fun/mcp");
    for (const bad of ["https://evilapm-api.com/x", "https://apm-api.com.evil.com/x", "https://prod.apm-api.com@evil.com/x", "https://evilapm.fun/x"]) {
      expect(() => ok(bad)).toThrow(/must be on/);
    }
  });
});

describe("loopback callback server shutdown", () => {
  it("closes even while a keep-alive client connection is still open", async () => {
    const http = await import("node:http");
    const { startLoopbackServer } = await import("../src/oauth.js");
    const loop = await startLoopbackServer("state-1");
    const agent = new http.Agent({ keepAlive: true });
    const url = `${loop.redirectUri}?code=abc&state=state-1`;
    const body = await new Promise<string>((resolve, reject) => {
      http.get(url, { agent }, (res) => {
        let data = "";
        res.on("data", (c) => (data += c));
        res.on("end", () => resolve(data));
      }).on("error", reject);
    });
    expect(body).toContain("Authorization received");
    await loop.waitForCallback();
    const closed = await Promise.race([
      loop.close().then(() => "closed"),
      new Promise((r) => setTimeout(() => r("hung"), 1500)),
    ]);
    agent.destroy();
    expect(closed).toBe("closed");
  });
});
