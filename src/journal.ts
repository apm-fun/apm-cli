import fs from "node:fs/promises";
import { orderJournalPath } from "./config.js";
import { ensureConfigDir } from "./credentials.js";

export type OrderJournalStatus =
  | "pending"
  | "submitted"
  | "outcome_unknown"
  | "rejected";

export interface OrderJournalEntry {
  timestamp: string;
  chain: string;
  side: "buy" | "sell";
  request_id: string;
  params: Record<string, unknown>;
  status: OrderJournalStatus;
  order_id?: string;
  error?: string;
}

export async function appendOrderJournal(
  configDir: string,
  entry: OrderJournalEntry,
): Promise<void> {
  await ensureConfigDir(configDir);
  const filePath = orderJournalPath(configDir);
  await fs.appendFile(filePath, `${JSON.stringify(entry)}\n`, {
    encoding: "utf8",
    mode: 0o600,
  });
  try {
    await fs.chmod(filePath, 0o600);
  } catch {
    // Ignore on filesystems that do not support POSIX chmod.
  }
}

export async function readOrderJournal(configDir: string): Promise<OrderJournalEntry[]> {
  const filePath = orderJournalPath(configDir);
  let raw: string;
  try {
    raw = await fs.readFile(filePath, "utf8");
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") {
      return [];
    }
    throw err;
  }

  return raw
    .split("\n")
    .map((line) => line.trim())
    .filter((line) => line.length > 0)
    .map((line) => JSON.parse(line) as OrderJournalEntry);
}
