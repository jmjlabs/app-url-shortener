import { createHash } from "node:crypto";

const BASE62_ALPHABET =
  "0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz";

const CUSTOM_KEY_REGEX = /^[A-Za-z0-9_-]{3,32}$/;
const RESERVED_KEYS = new Set(["api", "health", "favicon.ico", "assets", "static"]);

/**
 * Encodes a non-negative BigInt into a fixed-length Base62 token.
 */
export function encodeBase62(value: bigint, minLength = 7): string {
  if (value < 0n) {
    throw new RangeError("Base62 input must be non-negative");
  }
  if (value === 0n) {
    return "0".repeat(minLength);
  }

  let rem = value;
  const chars: string[] = [];
  while (rem > 0n) {
    const idx = Number(rem % 62n);
    chars.push(BASE62_ALPHABET[idx]!);
    rem /= 62n;
  }
  while (chars.length < minLength) {
    chars.push("0");
  }
  return chars.reverse().join("");
}

/**
 * Derives a deterministic `length`-character Base62 key from `longUrl` and an integer
 * collision probe counter (`attempt = 0, 1, 2, ...`).
 * Reading 8 bytes (64 bits) of SHA-256 yields >3.5e12 states for 7-char Base62 keys.
 */
export function deriveShortKey(longUrl: string, attempt = 0, length = 7): string {
  const payload = attempt === 0 ? longUrl : `${longUrl}#probe:${attempt}`;
  const digest = createHash("sha256").update(payload).digest();
  const hi = BigInt(digest.readUInt32BE(0));
  const lo = BigInt(digest.readUInt32BE(4));
  const combined = (hi << 32n) | lo;

  let space = 1n;
  for (let i = 0; i < length; i++) {
    space *= 62n;
  }

  const candidate = encodeBase62(combined % space, length);
  if (RESERVED_KEYS.has(candidate.toLowerCase())) {
    return deriveShortKey(longUrl, attempt + 1, length);
  }
  return candidate;
}

export function validateCustomKey(key: string): { ok: true } | { ok: false; error: string } {
  if (!CUSTOM_KEY_REGEX.test(key)) {
    return {
      ok: false,
      error: "Custom key must be 3-32 characters matching [A-Za-z0-9_-]",
    };
  }
  if (RESERVED_KEYS.has(key.toLowerCase())) {
    return {
      ok: false,
      error: `Custom key '${key}' is reserved by system routes`,
    };
  }
  return { ok: true };
}

/**
 * Validates and canonicalizes an incoming target URL, blocking non-HTTP(S) schemes
 * (`javascript:`, `data:`, `file:`) and self-referential redirect loops.
 */
export function validateTargetUrl(
  rawUrl: string,
  baseUrl: string,
  maxLength = 2048
): { ok: true; normalized: string } | { ok: false; error: string } {
  const trimmed = rawUrl.trim();
  if (!trimmed) {
    return { ok: false, error: "URL must not be empty" };
  }
  if (trimmed.length > maxLength) {
    return { ok: false, error: `URL exceeds maximum length of ${maxLength} characters` };
  }

  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return { ok: false, error: "Invalid URL syntax" };
  }

  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    return { ok: false, error: "Only http:// and https:// URLs are permitted" };
  }

  if (!parsed.hostname || parsed.hostname.includes(" ")) {
    return { ok: false, error: "URL must specify a valid hostname" };
  }

  try {
    const serviceOrigin = new URL(baseUrl);
    if (
      parsed.protocol === serviceOrigin.protocol &&
      parsed.host.toLowerCase() === serviceOrigin.host.toLowerCase()
    ) {
      return { ok: false, error: "Self-referential URLs pointing to this shortener are forbidden" };
    }
  } catch {
    // Ignore baseUrl parse fallback
  }

  return { ok: true, normalized: parsed.toString() };
}
