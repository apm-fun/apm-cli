import crypto from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";
import { ensureConfigDir } from "./credentials.js";

export interface FileLockOptions {
  timeoutMs?: number;
  retryDelayMs?: number;
  staleMs?: number;
}

interface LockMetadata {
  token: string;
  pid: number;
  createdAt: number;
}

function isPidAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === "EPERM";
  }
}

async function inspectLock(
  lockPath: string,
  staleMs: number,
): Promise<{ stale: boolean; raw: string } | null> {
  let raw: string;
  try {
    raw = await fs.readFile(lockPath, "utf8");
  } catch {
    return null;
  }

  try {
    const parsed = JSON.parse(raw) as Partial<LockMetadata>;
    if (typeof parsed.createdAt === "number") {
      const deadPid =
        typeof parsed.pid === "number" && parsed.pid !== process.pid && !isPidAlive(parsed.pid);
      return { stale: Date.now() - parsed.createdAt > staleMs || deadPid, raw };
    }
  } catch {
    // Corrupt/partial lock content: fall back to file mtime as the single staleness check.
  }

  try {
    const stat = await fs.stat(lockPath);
    return { stale: Date.now() - stat.mtimeMs > staleMs, raw };
  } catch {
    return null;
  }
}

export async function tryStealStaleLock(lockPath: string, expectedRaw: string): Promise<boolean> {
  // Confirm content is still unchanged right before stealing.
  const currentRaw = await fs.readFile(lockPath, "utf8").catch(() => null);
  if (currentRaw !== expectedRaw) return false;

  const stalePath = `${lockPath}.stale.${crypto.randomBytes(8).toString("hex")}`;
  try {
    // Atomic rename ensures only one stealer wins the race.
    await fs.rename(lockPath, stalePath);
  } catch {
    return false;
  }

  const stolenRaw = await fs.readFile(stalePath, "utf8").catch(() => null);
  if (stolenRaw === expectedRaw) {
    await fs.rm(stalePath, { force: true });
    return true;
  }

  // Content changed between check and rename: restore only if no new lock exists, then unlink stalePath.
  await fs.link(stalePath, lockPath).catch(() => {});
  await fs.rm(stalePath, { force: true });
  return false;
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export async function withFileLock<T>(
  lockPath: string,
  fn: () => Promise<T>,
  options: FileLockOptions = {},
): Promise<T> {
  const timeoutMs = options.timeoutMs ?? 15_000;
  const retryDelayMs = options.retryDelayMs ?? 40;
  const staleMs = options.staleMs ?? 30_000;

  await ensureConfigDir(path.dirname(lockPath));

  const myToken = crypto.randomBytes(16).toString("hex");
  const deadline = Date.now() + timeoutMs;
  let acquired = false;

  while (!acquired) {
    try {
      const handle = await fs.open(lockPath, "wx", 0o600);
      try {
        const meta: LockMetadata = { token: myToken, pid: process.pid, createdAt: Date.now() };
        await handle.writeFile(JSON.stringify(meta), "utf8");
      } finally {
        await handle.close();
      }
      acquired = true;
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== "EEXIST") throw err;

      const inspected = await inspectLock(lockPath, staleMs);
      if (inspected?.stale && (await tryStealStaleLock(lockPath, inspected.raw))) {
        continue;
      }
      if (Date.now() >= deadline) {
        throw new Error(`Timed out waiting for lock at ${lockPath}`);
      }
      const jitter = Math.floor(Math.random() * Math.max(5, Math.floor(retryDelayMs / 2)));
      await sleep(retryDelayMs + jitter);
    }
  }

  try {
    return await fn();
  } finally {
    // Release only if the lock file still belongs to our token.
    try {
      const parsed = JSON.parse(await fs.readFile(lockPath, "utf8")) as Partial<LockMetadata>;
      if (parsed.token === myToken) {
        await fs.rm(lockPath, { force: true });
      }
    } catch {
      // Lock was already removed or replaced.
    }
  }
}
