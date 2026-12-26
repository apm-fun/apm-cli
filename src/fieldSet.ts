import { isDeepStrictEqual } from "node:util";

export interface FieldSet {
  path: string[];
  value: unknown;
}

// The task's own state and identity are changed by pause/resume or not at all.
const RESERVED_ROOTS = new Set(["id", "schema", "enabled"]);

/** Parse `a.b.0.c=<json or text>`; the value is JSON when it parses, plain text otherwise. */
export function parseFieldSet(raw: string): FieldSet {
  const eq = raw.indexOf("=");
  if (eq <= 0) throw new Error(`Invalid --set '${raw}': expected <path>=<value>, e.g. exec.buy.fee.slippage_bps=1500`);
  const path = raw.slice(0, eq).trim().replace(/^spec\./, "").split(".");
  if (path.some((part) => part === "")) throw new Error(`Invalid --set path '${raw.slice(0, eq)}'`);
  if (RESERVED_ROOTS.has(path[0]!)) {
    throw new Error(`--set cannot change '${path[0]}'. Use 'task pause-many' or 'task resume-many' to stop or start tasks.`);
  }
  const text = raw.slice(eq + 1);
  let value: unknown = text;
  try {
    value = JSON.parse(text);
  } catch {
    // keep as text
  }
  if (path[0] === "labels") {
    if (path.length !== 1) throw new Error("Task labels are replaced as a whole. Use --set 'labels=[...]'.");
    if (!Array.isArray(value)) throw new Error("--set labels requires a JSON array.");
  }
  return { path, value };
}

export interface Change {
  path: string;
  before: unknown;
  after: unknown;
}

/** Replay in order. Keep each submitted value intact even when a later set edits its children. */
export function editSpec(spec: Record<string, any>, sets: FieldSet[], labels: string[] = []) {
  const next = structuredClone(spec);
  const changes: Change[] = [];
  let nextLabels: unknown = labels;
  for (const { path, value } of sets) {
    const dotted = path.join(".");
    if (dotted === "labels") {
      changes.push({ path: dotted, before: nextLabels, after: value });
      nextLabels = value;
      continue;
    }

    const missing = { skip: `path not found in this task: ${dotted}` };
    let node: any = next;
    for (const [i, key] of path.entries()) {
      if (Array.isArray(node) && (!/^(0|[1-9]\d*)$/.test(key) || !Object.hasOwn(node, key))) return missing;
      const before = Object.hasOwn(node, key) ? node[key] : undefined;
      if (i < path.length - 1) {
        if (before === null || typeof before !== "object") return missing;
        node = before;
        continue;
      }
      // Decimal amounts are strings in the stored spec.
      const after = typeof before === "string" && typeof value === "number" ? String(value) : value;
      changes.push({ path: dotted, before: before ?? null, after });
      if (after === null && !Array.isArray(node)) delete node[key];
      else Object.defineProperty(node, key, { value: structuredClone(after), writable: true, enumerable: true, configurable: true });
    }
  }
  const unchanged = isDeepStrictEqual(next, spec) && isDeepStrictEqual(nextLabels, labels);
  return { changes, ...(unchanged ? { unchanged: true } : {}) };
}
