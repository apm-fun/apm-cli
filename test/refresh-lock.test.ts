import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { credentialsPath, refreshLockPath } from "../src/config.js";
import {
  readCredentials,
  writeCredentials,
  type StoredCredentials,
} from "../src/credentials.js";
import { tryStealStaleLock, withFileLock } from "../src/lock.js";
import { failedBeforeSend, refreshAccessTokenLocked, type FetchLike } from "../src/oauth.js";

const tempDirs: string[] = [];

async function makeTempDir(): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "apm-cli-lock-"));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  while (tempDirs.length > 0) {
    await fs.rm(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe("concurrent token refresh and owner-token file locking", () => {
  it("refreshes only once across concurrent callers and writes credentials with mode 0600", async () => {
    const dir = await makeTempDir();
    const nowMs = 1_700_000_000_000;
    const initial: StoredCredentials = {
      mcp_url: "https://api.apm.fun/mcp",
      token_endpoint: "https://api.apm.fun/oauth/token",
      client_id: "client-1",
      access_token: "expired-access-1",
      refresh_token: "single-use-refresh-1",
      token_type: "Bearer",
      scope: "copytrade:read orders:read",
      expires_at: nowMs - 10_000,
    };
    await writeCredentials(dir, initial);

    let tokenCalls = 0;
    const fetchMock: FetchLike = vi.fn(async (_url, init) => {
      tokenCalls += 1;
      const body = String(init?.body ?? "");
      expect(body).toContain("grant_type=refresh_token");
      expect(body).toContain("refresh_token=single-use-refresh-1");
      await new Promise((r) => setTimeout(r, 60));
      return new Response(
        JSON.stringify({
          access_token: `fresh-access-${tokenCalls}`,
          refresh_token: `rotated-refresh-${tokenCalls}`,
          token_type: "Bearer",
          expires_in: 3600,
          scope: "copytrade:read orders:read",
        }),
        { status: 200, headers: { "Content-Type": "application/json" } },
      );
    });

    const results = await Promise.all(
      Array.from({ length: 5 }, () =>
        refreshAccessTokenLocked({
          configDir: dir,
          expectedMcpUrl: "https://api.apm.fun/mcp",
          failedAccessToken: "expired-access-1",
          fetchImpl: fetchMock,
          now: () => nowMs,
          lockOptions: { retryDelayMs: 10, timeoutMs: 5_000 },
        }),
      ),
    );

    expect(tokenCalls).toBe(1);
    for (const creds of results) {
      expect(creds.access_token).toBe("fresh-access-1");
      expect(creds.refresh_token).toBe("rotated-refresh-1");
    }

    const saved = await readCredentials(dir);
    expect(saved?.access_token).toBe("fresh-access-1");
    expect(saved?.refresh_token).toBe("rotated-refresh-1");

    if (process.platform !== "win32") {
      const stat = await fs.stat(credentialsPath(dir));
      expect(stat.mode & 0o777).toBe(0o600);
    }

    await expect(fs.stat(refreshLockPath(dir))).rejects.toThrow();
  });

  it("refuses refresh when stored credentials origin mismatches expectedMcpUrl", async () => {
    const dir = await makeTempDir();
    await writeCredentials(dir, {
      mcp_url: "https://api.apm.fun/mcp",
      token_endpoint: "https://api.apm.fun/oauth/token",
      client_id: "client-1",
      access_token: "old",
      refresh_token: "ref",
      token_type: "Bearer",
      expires_at: 0,
    });

    const fetchMock = vi.fn();
    await expect(
      refreshAccessTokenLocked({
        configDir: dir,
        expectedMcpUrl: "http://127.0.0.1:8080/mcp",
        fetchImpl: fetchMock,
      }),
    ).rejects.toThrow(/https:\/\/api\.apm\.fun.*http:\/\/127\.0\.0\.1:8080/);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("handles concurrent stale-lock steal race without overlapping critical sections and preserves new owner's lock on slow release", async () => {
    const dir = await makeTempDir();
    const lockFile = refreshLockPath(dir);

    // Seed a stale lock from a dead process.
    await fs.writeFile(
      lockFile,
      JSON.stringify({ token: "dead-owner", pid: 999_999_999, createdAt: Date.now() - 120_000 }),
      { mode: 0o600 },
    );

    let active = 0;
    let maxActive = 0;
    const workers = Array.from({ length: 4 }, () =>
      withFileLock(
        lockFile,
        async () => {
          active += 1;
          maxActive = Math.max(maxActive, active);
          await new Promise((r) => setTimeout(r, 30));
          active -= 1;
        },
        { staleMs: 5_000, retryDelayMs: 5, timeoutMs: 5_000 },
      ),
    );
    await Promise.all(workers);
    expect(maxActive).toBe(1);

    // Slow holder whose lock gets stolen must NOT unlink the new owner's lock file.
    let releaseSlow!: () => void;
    const slowHeld = new Promise<void>((r) => {
      releaseSlow = r;
    });
    let slowEntered!: () => void;
    const slowReady = new Promise<void>((r) => {
      slowEntered = r;
    });

    const slowTask = withFileLock(
      lockFile,
      async () => {
        slowEntered();
        await slowHeld;
      },
      { staleMs: 50, retryDelayMs: 5, timeoutMs: 5_000 },
    );

    await slowReady;
    // Wait until slowTask's lock ages past staleMs, then steal it with a new holder.
    await new Promise((r) => setTimeout(r, 80));

    let stealerLockContent = "";
    const stealerTask = withFileLock(
      lockFile,
      async () => {
        stealerLockContent = await fs.readFile(lockFile, "utf8");
        // Release slowTask while stealer holds the lock; slowTask's finally must NOT delete stealer's lock!
        releaseSlow();
        await slowTask;
        const stillThere = await fs.readFile(lockFile, "utf8");
        expect(stillThere).toBe(stealerLockContent);
      },
      { staleMs: 50, retryDelayMs: 5, timeoutMs: 5_000 },
    );

    await stealerTask;
    await expect(fs.stat(lockFile)).rejects.toThrow();
  });

  it("restores changed lock via link (never clobbering a newly created lock) and unlinks stalePath", async () => {
    const dir = await makeTempDir();
    const lockFile = refreshLockPath(dir);
    const expectedOld = JSON.stringify({ token: "old", pid: 999_999_999, createdAt: 0 });
    const concurrentOwner = JSON.stringify({ token: "fresh-1", pid: process.pid, createdAt: Date.now() });
    const brandNewOwner = JSON.stringify({ token: "fresh-2", pid: process.pid, createdAt: Date.now() });

    await fs.writeFile(lockFile, concurrentOwner, { mode: 0o600 });

    // Simulate race: pre-rename check saw expectedOld, rename moved concurrentOwner to stalePath,
    // and brandNewOwner already created a new lock at lockFile before restore runs.
    const origReadFile = fs.readFile.bind(fs);
    const origRename = fs.rename.bind(fs);
    let readCount = 0;
    const readSpy = vi.spyOn(fs, "readFile").mockImplementation(((p: unknown, enc?: unknown) => {
      if (p === lockFile && readCount === 0) {
        readCount += 1;
        return Promise.resolve(expectedOld);
      }
      return origReadFile(p as Parameters<typeof fs.readFile>[0], enc as BufferEncoding);
    }) as typeof fs.readFile);

    const renameSpy = vi.spyOn(fs, "rename").mockImplementation(async (from, to) => {
      await origRename(from, to);
      await fs.writeFile(lockFile, brandNewOwner, { mode: 0o600 });
    });

    try {
      const stolen = await tryStealStaleLock(lockFile, expectedOld);
      expect(stolen).toBe(false);
    } finally {
      readSpy.mockRestore();
      renameSpy.mockRestore();
    }

    // brandNewOwner at lockFile was NOT clobbered by link(), and no .stale.* temp file remains.
    expect(await fs.readFile(lockFile, "utf8")).toBe(brandNewOwner);
    const remaining = await fs.readdir(dir);
    expect(remaining.filter((f) => f.includes(".stale."))).toEqual([]);
  });
});

describe("connection failures before a request is sent", () => {
  const wrap = (cause: unknown) => new TypeError("fetch failed", { cause });
  it("treats pre-handshake resets and DNS/connect failures as not sent", () => {
    const reset = Object.assign(new Error("Client network socket disconnected before secure TLS connection was established"), { code: "ECONNRESET" });
    expect(failedBeforeSend(wrap(reset))).toBe(true);
    expect(failedBeforeSend(wrap(Object.assign(new Error("getaddrinfo"), { code: "ENOTFOUND" })))).toBe(true);
  });
  it("does not treat a reset after the handshake, or a timeout, as not sent", () => {
    expect(failedBeforeSend(wrap(Object.assign(new Error("read ECONNRESET"), { code: "ECONNRESET" })))).toBe(false);
    expect(failedBeforeSend(new DOMException("The operation was aborted due to timeout", "TimeoutError"))).toBe(false);
  });
});
