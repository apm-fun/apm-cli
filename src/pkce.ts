import crypto from "node:crypto";

export function generateState(byteLength = 24): string {
  return crypto.randomBytes(byteLength).toString("base64url");
}

export function verifyState(expected: string, actual: string | null): boolean {
  if (!expected || !actual) {
    return false;
  }
  const a = Buffer.from(expected, "utf8");
  const b = Buffer.from(actual, "utf8");
  if (a.length !== b.length) {
    return false;
  }
  return crypto.timingSafeEqual(a, b);
}

export interface ParsedCallback {
  code: string | null;
  state: string | null;
  error: string | null;
  errorDescription: string | null;
}

export function parseCallbackUrl(rawUrl: string): ParsedCallback {
  const trimmed = rawUrl.trim();
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw new Error("Invalid redirect URL. Paste the full URL from your browser address bar.");
  }
  return {
    code: parsed.searchParams.get("code"),
    state: parsed.searchParams.get("state"),
    error: parsed.searchParams.get("error"),
    errorDescription: parsed.searchParams.get("error_description"),
  };
}
