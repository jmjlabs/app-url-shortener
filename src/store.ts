import { Database } from "bun:sqlite";
import { deriveShortKey, validateCustomKey, validateTargetUrl } from "./hash";
import { LruCache } from "./lru-cache";
import type {
  ClickEventRecord,
  ServiceConfig,
  ShortUrlRecord,
  ShortenRequest,
  ShortenResult,
} from "./types";

interface UrlRow {
  key: string;
  long_url: string;
  created_at: number;
  expires_at: number | null;
  clicks: number;
  last_accessed_at: number | null;
  is_custom: number;
}

interface ClickRow {
  id: number;
  key: string;
  clicked_at: number;
  referrer: string | null;
  user_agent: string | null;
}

export class ShortenerError extends Error {
  public readonly statusCode: number;

  constructor(message: string, statusCode: number) {
    super(message);
    this.name = "ShortenerError";
    this.statusCode = statusCode;
  }
}

export class UrlShortenerStore {
  private readonly db: Database;
  private readonly config: ServiceConfig;
  private readonly cache: LruCache<string, { longUrl: string; expiresAt: number | null }>;

  constructor(config: ServiceConfig) {
    this.config = config;
    this.db = new Database(config.dbPath, { create: true });
    this.cache = new LruCache(config.cacheCapacity);
    this.initializeSchema();
  }

  private initializeSchema(): void {
    this.db.exec("PRAGMA journal_mode = WAL;");
    this.db.exec("PRAGMA foreign_keys = ON;");
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS short_urls (
        key TEXT PRIMARY KEY,
        long_url TEXT NOT NULL,
        created_at INTEGER NOT NULL,
        expires_at INTEGER,
        clicks INTEGER NOT NULL DEFAULT 0,
        last_accessed_at INTEGER,
        is_custom INTEGER NOT NULL DEFAULT 0
      );

      CREATE INDEX IF NOT EXISTS idx_short_urls_long_url
        ON short_urls(long_url) WHERE is_custom = 0 AND expires_at IS NULL;

      CREATE TABLE IF NOT EXISTS click_events (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        key TEXT NOT NULL REFERENCES short_urls(key) ON DELETE CASCADE,
        clicked_at INTEGER NOT NULL,
        referrer TEXT,
        user_agent TEXT
      );

      CREATE INDEX IF NOT EXISTS idx_click_events_key
        ON click_events(key, clicked_at DESC);
    `);
  }

  public shorten(req: ShortenRequest, nowMs = Date.now()): ShortenResult {
    const urlCheck = validateTargetUrl(req.url, this.config.baseUrl, this.config.maxUrlLength);
    if (!urlCheck.ok) {
      throw new ShortenerError(urlCheck.error, 400);
    }
    const normalizedUrl = urlCheck.normalized;

    let expiresAt: number | null = null;
    if (req.ttlSeconds !== undefined) {
      if (!Number.isFinite(req.ttlSeconds) || req.ttlSeconds <= 0) {
        throw new ShortenerError("ttlSeconds must be a positive number", 400);
      }
      expiresAt = nowMs + Math.round(req.ttlSeconds * 1000);
    }

    // 1. Custom alias flow
    if (req.customKey !== undefined && req.customKey.trim() !== "") {
      const customKey = req.customKey.trim();
      const keyCheck = validateCustomKey(customKey);
      if (!keyCheck.ok) {
        throw new ShortenerError(keyCheck.error, 400);
      }

      const existing = this.getRecordRaw(customKey);
      if (existing) {
        if (existing.expiresAt !== null && existing.expiresAt <= nowMs) {
          this.deleteKey(customKey);
        } else if (existing.longUrl === normalizedUrl && req.reuseExisting !== false) {
          return { record: existing, created: false };
        } else {
          throw new ShortenerError(`Custom key '${customKey}' is already in use`, 409);
        }
      }

      const created = this.insertRecord(customKey, normalizedUrl, nowMs, expiresAt, true);
      return { record: created, created: true };
    }

    // 2. Idempotent reuse check for standard permanent links
    const reuse = req.reuseExisting ?? true;
    if (reuse && expiresAt === null) {
      const existingRow = this.db
        .query(
          "SELECT * FROM short_urls WHERE long_url = ? AND is_custom = 0 AND expires_at IS NULL LIMIT 1"
        )
        .get(normalizedUrl) as UrlRow | null;

      if (existingRow) {
        const rec = this.mapRow(existingRow);
        this.cache.set(rec.key, { longUrl: rec.longUrl, expiresAt: rec.expiresAt });
        return { record: rec, created: false };
      }
    }

    // 3. Deterministic SHA-256 Base62 derivation with linear probe salt on collision
    const seedInput = reuse && expiresAt === null ? normalizedUrl : `${normalizedUrl}@${nowMs}:${Math.random()}`;
    for (let attempt = 0; attempt < 64; attempt++) {
      const candidateKey = deriveShortKey(seedInput, attempt, this.config.keyLength);
      const occupant = this.getRecordRaw(candidateKey);

      if (!occupant) {
        const created = this.insertRecord(candidateKey, normalizedUrl, nowMs, expiresAt, false);
        return { record: created, created: true };
      }

      if (occupant.expiresAt !== null && occupant.expiresAt <= nowMs) {
        this.deleteKey(candidateKey);
        const created = this.insertRecord(candidateKey, normalizedUrl, nowMs, expiresAt, false);
        return { record: created, created: true };
      }

      if (reuse && expiresAt === null && occupant.longUrl === normalizedUrl && !occupant.isCustom) {
        return { record: occupant, created: false };
      }
    }

    throw new ShortenerError("Unable to allocate collision-free short key", 500);
  }

  /**
   * Resolves a short key for HTTP redirect, checking LRU cache first, enforcing TTL
   * expiration (`410 Gone`), and recording atomic click telemetry.
   */
  public resolveForRedirect(
    key: string,
    meta: { referrer?: string | null; userAgent?: string | null } = {},
    nowMs = Date.now()
  ): { status: "FOUND"; longUrl: string } | { status: "EXPIRED" } | { status: "NOT_FOUND" } {
    const cached = this.cache.get(key);
    if (cached) {
      if (cached.expiresAt !== null && cached.expiresAt <= nowMs) {
        this.cache.delete(key);
        return { status: "EXPIRED" };
      }
      this.recordClick(key, nowMs, meta.referrer ?? null, meta.userAgent ?? null);
      return { status: "FOUND", longUrl: cached.longUrl };
    }

    const rec = this.getRecordRaw(key);
    if (!rec) {
      return { status: "NOT_FOUND" };
    }

    if (rec.expiresAt !== null && rec.expiresAt <= nowMs) {
      return { status: "EXPIRED" };
    }

    this.cache.set(key, { longUrl: rec.longUrl, expiresAt: rec.expiresAt });
    this.recordClick(key, nowMs, meta.referrer ?? null, meta.userAgent ?? null);
    return { status: "FOUND", longUrl: rec.longUrl };
  }

  public getStats(
    key: string,
    nowMs = Date.now()
  ): { record: ShortUrlRecord; expired: boolean; recentClicks: ClickEventRecord[] } | null {
    const rec = this.getRecordRaw(key);
    if (!rec) return null;

    const expired = rec.expiresAt !== null && rec.expiresAt <= nowMs;
    const clickRows = this.db
      .query("SELECT * FROM click_events WHERE key = ? ORDER BY clicked_at DESC LIMIT 20")
      .all(key) as ClickRow[];

    const recentClicks: ClickEventRecord[] = clickRows.map((c) => ({
      id: c.id,
      key: c.key,
      clickedAt: c.clicked_at,
      referrer: c.referrer,
      userAgent: c.user_agent,
    }));

    return { record: rec, expired, recentClicks };
  }

  public listRecent(limit = 25, offset = 0): ShortUrlRecord[] {
    const clampedLimit = Math.max(1, Math.min(100, Math.floor(limit)));
    const clampedOffset = Math.max(0, Math.floor(offset));
    const rows = this.db
      .query("SELECT * FROM short_urls ORDER BY created_at DESC LIMIT ? OFFSET ?")
      .all(clampedLimit, clampedOffset) as UrlRow[];
    return rows.map((r) => this.mapRow(r));
  }

  public deleteKey(key: string): boolean {
    this.cache.delete(key);
    const res = this.db.query("DELETE FROM short_urls WHERE key = ?").run(key);
    return res.changes > 0;
  }

  public purgeExpired(nowMs = Date.now()): number {
    const expiredRows = this.db
      .query("SELECT key FROM short_urls WHERE expires_at IS NOT NULL AND expires_at <= ?")
      .all(nowMs) as Array<{ key: string }>;

    for (const row of expiredRows) {
      this.cache.delete(row.key);
    }

    const res = this.db
      .query("DELETE FROM short_urls WHERE expires_at IS NOT NULL AND expires_at <= ?")
      .run(nowMs);
    return res.changes;
  }

  public close(): void {
    this.cache.clear();
    this.db.close();
  }

  private insertRecord(
    key: string,
    longUrl: string,
    createdAt: number,
    expiresAt: number | null,
    isCustom: boolean
  ): ShortUrlRecord {
    this.db
      .query(
        `INSERT INTO short_urls (key, long_url, created_at, expires_at, clicks, last_accessed_at, is_custom)
         VALUES (?, ?, ?, ?, 0, NULL, ?)`
      )
      .run(key, longUrl, createdAt, expiresAt, isCustom ? 1 : 0);

    this.cache.set(key, { longUrl, expiresAt });
    return {
      key,
      longUrl,
      createdAt,
      expiresAt,
      clicks: 0,
      lastAccessedAt: null,
      isCustom,
    };
  }

  private recordClick(
    key: string,
    clickedAt: number,
    referrer: string | null,
    userAgent: string | null
  ): void {
    const tx = this.db.transaction(() => {
      this.db
        .query(
          "UPDATE short_urls SET clicks = clicks + 1, last_accessed_at = ? WHERE key = ?"
        )
        .run(clickedAt, key);
      this.db
        .query(
          "INSERT INTO click_events (key, clicked_at, referrer, user_agent) VALUES (?, ?, ?, ?)"
        )
        .run(key, clickedAt, referrer, userAgent);
    });
    tx();
  }

  private getRecordRaw(key: string): ShortUrlRecord | null {
    const row = this.db
      .query("SELECT * FROM short_urls WHERE key = ?")
      .get(key) as UrlRow | null;
    return row ? this.mapRow(row) : null;
  }

  private mapRow(row: UrlRow): ShortUrlRecord {
    return {
      key: row.key,
      longUrl: row.long_url,
      createdAt: row.created_at,
      expiresAt: row.expires_at,
      clicks: row.clicks,
      lastAccessedAt: row.last_accessed_at,
      isCustom: row.is_custom === 1,
    };
  }
}
