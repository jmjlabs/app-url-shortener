import { ShortenerError, UrlShortenerStore } from "./store";
import type { ServiceConfig, ShortUrlRecord, ShortenRequest } from "./types";
import { renderWebUi } from "./ui";

export const DEFAULT_CONFIG: ServiceConfig = {
  dbPath: ":memory:",
  baseUrl: "http://localhost:3000",
  keyLength: 7,
  maxUrlLength: 2048,
  cacheCapacity: 4096,
  redirectStatus: 302,
};

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: {
      "Content-Type": "application/json; charset=utf-8",
      "Cache-Control": "no-store",
    },
  });
}

function serializeRecord(rec: ShortUrlRecord, baseUrl: string): Record<string, unknown> {
  const cleanBase = baseUrl.replace(/\/+$/, "");
  return {
    key: rec.key,
    shortUrl: `${cleanBase}/${rec.key}`,
    longUrl: rec.longUrl,
    createdAt: rec.createdAt,
    expiresAt: rec.expiresAt,
    clicks: rec.clicks,
    lastAccessedAt: rec.lastAccessedAt,
    isCustom: rec.isCustom,
  };
}

export class UrlShortenerApp {
  public readonly store: UrlShortenerStore;
  public readonly config: ServiceConfig;

  constructor(overrides: Partial<ServiceConfig> = {}) {
    this.config = { ...DEFAULT_CONFIG, ...overrides };
    this.store = new UrlShortenerStore(this.config);
  }

  public async handleRequest(req: Request, nowMs = Date.now()): Promise<Response> {
    const url = new URL(req.url);
    const pathname = url.pathname;
    const method = req.method.toUpperCase();
    const effectiveBase = `${url.protocol}//${url.host}`;

    try {
      // 1. Health endpoint
      if (pathname === "/health" && method === "GET") {
        return jsonResponse({ status: "ok", timestamp: nowMs });
      }

      // 2. Static Pages bundle or embedded Web UI root
      if ((pathname === "/" || pathname === "/styles.css" || pathname === "/client.js") && method === "GET") {
        const assetName = pathname === "/" ? "index.html" : pathname.slice(1);
        const assetFile = Bun.file(`dist/site/${assetName}`);
        if (await assetFile.exists()) {
          const mime = assetName.endsWith(".css")
            ? "text/css; charset=utf-8"
            : assetName.endsWith(".js")
              ? "application/javascript; charset=utf-8"
              : "text/html; charset=utf-8";
          return new Response(assetFile, { status: 200, headers: { "Content-Type": mime } });
        }
        if (pathname === "/") {
          return new Response(renderWebUi(effectiveBase), {
            status: 200,
            headers: { "Content-Type": "text/html; charset=utf-8" },
          });
        }
      }

      // 3. Create short URL (POST /api/shorten or POST /)
      if ((pathname === "/api/shorten" || pathname === "/") && method === "POST") {
        let payload: unknown;
        try {
          payload = await req.json();
        } catch {
          return jsonResponse({ error: "Malformed JSON request body" }, 400);
        }

        if (!payload || typeof payload !== "object" || typeof (payload as { url?: unknown }).url !== "string") {
          return jsonResponse({ error: "Field 'url' (string) is required" }, 400);
        }

        const body = payload as ShortenRequest;
        const result = this.store.shorten(body, nowMs);
        return jsonResponse(
          serializeRecord(result.record, effectiveBase),
          result.created ? 201 : 200
        );
      }

      // 4. List recent URLs
      if (pathname === "/api/urls" && method === "GET") {
        const limit = Number.parseInt(url.searchParams.get("limit") ?? "25", 10) || 25;
        const offset = Number.parseInt(url.searchParams.get("offset") ?? "0", 10) || 0;
        const items = this.store
          .listRecent(limit, offset)
          .map((r) => serializeRecord(r, effectiveBase));
        return jsonResponse({ items });
      }

      // 5. Inspect or Delete URL metadata (/api/urls/:key)
      if (pathname.startsWith("/api/urls/")) {
        const key = decodeURIComponent(pathname.slice("/api/urls/".length));
        if (!key || key.includes("/")) {
          return jsonResponse({ error: "Invalid key path" }, 400);
        }

        if (method === "GET") {
          const stats = this.store.getStats(key, nowMs);
          if (!stats) {
            return jsonResponse({ error: "Short URL not found" }, 404);
          }
          return jsonResponse({
            ...serializeRecord(stats.record, effectiveBase),
            expired: stats.expired,
            recentClicks: stats.recentClicks,
          });
        }

        if (method === "DELETE") {
          const deleted = this.store.deleteKey(key);
          if (!deleted) {
            return jsonResponse({ error: "Short URL not found" }, 404);
          }
          return new Response(null, { status: 204 });
        }
      }

      // 6. Short key HTTP redirect (GET /:key)
      if (method === "GET" || method === "HEAD") {
        const rawSegment = pathname.slice(1);
        if (rawSegment && !rawSegment.includes("/")) {
          const key = decodeURIComponent(rawSegment);
          const outcome = this.store.resolveForRedirect(
            key,
            {
              referrer: req.headers.get("referer"),
              userAgent: req.headers.get("user-agent"),
            },
            nowMs
          );

          if (outcome.status === "FOUND") {
            return new Response(null, {
              status: this.config.redirectStatus,
              headers: {
                Location: outcome.longUrl,
                "Cache-Control": "private, no-cache",
              },
            });
          }

          if (outcome.status === "EXPIRED") {
            return jsonResponse({ error: "Short URL has expired" }, 410);
          }
        }
      }

      return jsonResponse({ error: "Route not found" }, 404);
    } catch (err) {
      if (err instanceof ShortenerError) {
        return jsonResponse({ error: err.message }, err.statusCode);
      }
      return jsonResponse({ error: "Internal server error" }, 500);
    }
  }

  public close(): void {
    this.store.close();
  }
}
