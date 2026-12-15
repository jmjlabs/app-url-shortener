import { describe, expect, test } from "bun:test";
import { UrlShortenerApp } from "../src/app";
import { deriveShortKey, encodeBase62, validateTargetUrl } from "../src/hash";
import { LruCache } from "../src/lru-cache";

describe("Base62 Hashing, URL Validation & LRU Cache", () => {
  test("encodes Base62 deterministically and pads leading zeros", () => {
    expect(encodeBase62(0n, 7)).toBe("0000000");
    expect(encodeBase62(61n, 7)).toBe("000000z");
    expect(encodeBase62(62n, 7)).toBe("0000010");

    const k0 = deriveShortKey("https://jmjlabs.io/docs", 0, 7);
    const k0Repeat = deriveShortKey("https://jmjlabs.io/docs", 0, 7);
    const k1 = deriveShortKey("https://jmjlabs.io/docs", 1, 7);
    expect(k0).toHaveLength(7);
    expect(k0).toBe(k0Repeat);
    expect(k1).not.toBe(k0);
  });

  test("rejects dangerous URI schemes and self-redirect loops", () => {
    expect(validateTargetUrl("https://example.com/a?b=1", "http://localhost:3000").ok).toBe(true);
    expect(validateTargetUrl("javascript:alert(1)", "http://localhost:3000").ok).toBe(false);
    expect(validateTargetUrl("data:text/html,<h1>x</h1>", "http://localhost:3000").ok).toBe(false);
    expect(validateTargetUrl("http://localhost:3000/abc1234", "http://localhost:3000").ok).toBe(false);
  });

  test("evicts least-recently-used entry when capacity is exceeded", () => {
    const lru = new LruCache<string, number>(2);
    lru.set("a", 1);
    lru.set("b", 2);
    expect(lru.get("a")).toBe(1); // 'a' promoted; 'b' is now oldest
    lru.set("c", 3);
    expect(lru.get("b")).toBeUndefined();
    expect(lru.get("a")).toBe(1);
    expect(lru.get("c")).toBe(3);
  });
});

describe("UrlShortenerApp HTTP REST & Redirect Integration Suite", () => {
  test("shortens valid URLs idempotently, redirects via 302 Location, and tracks click telemetry", async () => {
    const app = new UrlShortenerApp({ dbPath: ":memory:" });

    // 1. Create short URL -> 201 Created
    const createRes = await app.handleRequest(
      new Request("http://short.local/api/shorten", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ url: "https://example.com/systems/design" }),
      }),
      1000
    );
    expect(createRes.status).toBe(201);
    const created = (await createRes.json()) as { key: string; shortUrl: string; longUrl: string };
    expect(created.key).toHaveLength(7);
    expect(created.shortUrl).toBe(`http://short.local/${created.key}`);

    // 2. Submitting identical permanent URL returns 200 OK with same deterministic key
    const dupRes = await app.handleRequest(
      new Request("http://short.local/api/shorten", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ url: "https://example.com/systems/design" }),
      }),
      2000
    );
    expect(dupRes.status).toBe(200);
    const dup = (await dupRes.json()) as { key: string };
    expect(dup.key).toBe(created.key);

    // 3. Perform two GET /:key redirects and verify Location header + atomic click counter
    for (let i = 0; i < 2; i++) {
      const redir = await app.handleRequest(
        new Request(`http://short.local/${created.key}`, {
          headers: { Referer: "https://news.ycombinator.com", "User-Agent": "BunTest/1.0" },
        }),
        3000 + i
      );
      expect(redir.status).toBe(302);
      expect(redir.headers.get("Location")).toBe("https://example.com/systems/design");
    }

    const statsRes = await app.handleRequest(
      new Request(`http://short.local/api/urls/${created.key}`),
      4000
    );
    expect(statsRes.status).toBe(200);
    const stats = (await statsRes.json()) as { clicks: number; recentClicks: unknown[] };
    expect(stats.clicks).toBe(2);
    expect(stats.recentClicks).toHaveLength(2);

    app.close();
  });

  test("supports custom aliases, enforces 409 Conflict on collision, and handles DELETE invalidation", async () => {
    const app = new UrlShortenerApp({ dbPath: ":memory:" });

    const r1 = await app.handleRequest(
      new Request("http://short.local/api/shorten", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ url: "https://github.com/jmjlabs", customKey: "jmj-gh" }),
      })
    );
    expect(r1.status).toBe(201);

    // Different destination claiming same custom alias -> 409 Conflict
    const conflict = await app.handleRequest(
      new Request("http://short.local/api/shorten", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ url: "https://other.example.org", customKey: "jmj-gh" }),
      })
    );
    expect(conflict.status).toBe(409);

    // Populate LRU cache by resolving once, then DELETE and ensure immediate 404 (no stale cache hit)
    const hit = await app.handleRequest(new Request("http://short.local/jmj-gh"));
    expect(hit.status).toBe(302);

    const del = await app.handleRequest(
      new Request("http://short.local/api/urls/jmj-gh", { method: "DELETE" })
    );
    expect(del.status).toBe(204);

    const afterDel = await app.handleRequest(new Request("http://short.local/jmj-gh"));
    expect(afterDel.status).toBe(404);

    app.close();
  });

  test("enforces TTL link expiration with 410 Gone and rejects malformed URLs with 400", async () => {
    const app = new UrlShortenerApp({ dbPath: ":memory:" });

    const bad = await app.handleRequest(
      new Request("http://short.local/api/shorten", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ url: "not-a-valid-url" }),
      })
    );
    expect(bad.status).toBe(400);

    const ttlRes = await app.handleRequest(
      new Request("http://short.local/api/shorten", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ url: "https://ephemeral.example.com/report", ttlSeconds: 60 }),
      }),
      10_000
    );
    expect(ttlRes.status).toBe(201);
    const { key } = (await ttlRes.json()) as { key: string };

    // Valid at t = 30s
    const validHit = await app.handleRequest(new Request(`http://short.local/${key}`), 40_000);
    expect(validHit.status).toBe(302);

    // Expired at t = 61s -> 410 Gone
    const expiredHit = await app.handleRequest(new Request(`http://short.local/${key}`), 71_000);
    expect(expiredHit.status).toBe(410);

    app.close();
  });
});
