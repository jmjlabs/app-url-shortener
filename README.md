# app-url-shortener

High-throughput URL shortening and HTTP redirect service built with strict TypeScript, `Bun.serve`, and `bun:sqlite` (WAL mode), featuring deterministic SHA-256 Base62 key derivation with linear collision probing, an $O(1)$ in-memory LRU hot-route cache, TTL link expiration, click analytics, and an editorial web dashboard.

Live Demo (Static Browser Vault Mode): `https://jmjlabs.github.io/app-url-shortener/`

---

## System Intention & Functional Specification

The engineering goal of `app-url-shortener` is to provide a self-contained, persistent link-routing service with deterministic deduplication, low-latency read redirects, and strict input security:

1. **URL Validation & Idempotent Shortening (`POST /api/shorten`):** Canonicalizes incoming `http://` and `https://` targets, rejects unsafe schemes (`javascript:`, `data:`, `file:`) and self-referential redirect loops (`400 Bad Request`), and idempotently returns `200 OK` when an identical permanent URL already exists (`201 Created` on new allocations).
2. **Deterministic Base62 Key Derivation & Custom Aliases:** Derives 7-character Base62 tokens ($62^7 pprox 3.52 	imes 10^{12}$ namespace) from 64-bit SHA-256 digests with salted linear probing on hash collisions, plus user-specified custom aliases (`[A-Za-z0-9_-]{3,32}`) guarded by `409 Conflict` uniqueness checks.
3. **Cache-Accelerated HTTP Redirects (`GET /:key`):** Serves `302 Found` (or configurable `301`) `Location` redirects backed by an $O(1)$ in-memory LRU cache over SQLite WAL storage while enforcing optional TTL expirations (`410 Gone`).
4. **Transactional Click Telemetry & Lifecycle Management:** Atomically increments per-link hit counters alongside timestamp/referrer/user-agent event logs (`GET /api/urls/:key`), lists active routes (`GET /api/urls`), and supports synchronous SQLite + LRU cache eviction (`DELETE /api/urls/:key`).
5. **Editorial Single-Page Web Console (`GET /`):** Serves a zero-dependency `#FAF9F6` / `#111312` / `#1B634B` administrative console directly from the Bun HTTP server.

---

## Architecture & Data Flow

```text
+-------------------------------------------------------------------------+
|                   HTTP Client / Browser UI (Bun.serve)                  |
|   POST /api/shorten   |   GET /:key   |   GET|DELETE /api/urls/:key     |
+-----------+-----------+-------+-------+-----------------+---------------+
            |                   |                         |
            v                   v                         v
+-----------------------+  +--------------------+  +----------------------+
| URL & Alias Validator |  | O(1) Map LRU Cache |  | Telemetry & Admin    |
| - Scheme allowlist    |  | - Hot key -> URL   |  | - Click history log  |
| - Loop prevention     |  | - TTL expiry check |  | - Cache invalidation |
+-----------+-----------+  +----+----------+----+  +-----------+----------+
            |                   | Miss     | Hit               |
            v                   v          v                   v
+-------------------------------------------------------------------------+
|                  UrlShortenerStore (bun:sqlite WAL)                     |
|  - SHA-256 -> 64-bit -> Base62 (7-char) + salted collision probing      |
|  - Tables: short_urls (PK key, partial idx long_url), click_events      |
+-------------------------------------------------------------------------+
```

---

## Module Responsibilities

| Module | Path | Responsibility |
| :--- | :--- | :--- |
| **Types & Contracts** | `src/types.ts` | Domain schemas (`ShortUrlRecord`, `ShortenRequest`, `ClickEventRecord`, `ServiceConfig`). |
| **Hashing & Validation** | `src/hash.ts` | 64-bit SHA-256 to Base62 encoder, collision probe salting, reserved-route filtering, and URL security validation. |
| **LRU Hot Cache** | `src/lru-cache.ts` | Generic $O(1)$ bounded Least-Recently-Used cache utilizing ES `Map` insertion-order promotion. |
| **SQLite WAL Store** | `src/store.ts` | Persistent `bun:sqlite` schema, idempotent lookup, collision resolution loop, transactional click logging, and TTL reaper. |
| **HTTP Router & UI** | `src/app.ts`, `src/ui.ts` | REST request handler, HTTP status mapping (`200`/`201`/`204`/`302`/`400`/`404`/`409`/`410`), and static asset server. |
| **Universal Pages Client** | `src/client.ts`, `public/*` | Dual-mode frontend connecting to `Bun.serve` locally or running standalone on GitHub Pages via Web Crypto SHA-256 Base62 + `localStorage` + `#/r/:key` routing. |
| **Server Entrypoint** | `src/index.ts` | Environment configuration (`PORT`, `DB_PATH`, `BASE_URL`) and `Bun.serve` lifecycle bootstrap. |

---

## Design Decisions & Trade-offs

1. **Salted SHA-256 Base62 Probing vs. Sequential Auto-Increment IDs**
   - *Decision:* Derive keys from `SHA-256(url)` modulo $62^7$ and re-hash with `#probe:k` only on rare collisions rather than Base62-encoding sequential SQLite row IDs (`1, 2, 3...`).
   - *Trade-off:* Sequential IDs are trivially enumerable by scrapers (`/:id + 1` leaks total link volume and private unlisted links); 64-bit SHA-256 Base62 slices are non-enumerable while remaining deterministic for idempotent deduplication.
2. **Write-Through / Invalidate-On-Delete LRU Cache Ahead of SQLite WAL**
   - *Decision:* Cache resolved `{ longUrl, expiresAt }` pairs in an in-process `LruCache` (default 4,096 hot keys) and synchronously delete entries on `DELETE` or observed TTL expiry.
   - *Trade-off:* Eliminates `SELECT` read queries on viral links while synchronous invalidation prevents stale redirects after link deletion.
3. **`302 Found` Default Redirect vs. `301 Moved Permanently`**
   - *Decision:* Default `redirectStatus` to `302` (`Cache-Control: private, no-cache`) while making `301` opt-in via `ServiceConfig`.
   - *Trade-off:* Browsers permanently cache `301` responses locally, which blinds server-side click analytics and prevents deleted or expired TTL links from being revoked in returning browsers.

---

## Time & Space Complexity

| Operation | Time Complexity | Space Complexity | Notes |
| :--- | :---: | :---: | :--- |
| Redirect Cache Hit (`GET /:key`) | $O(1)$ lookup + $O(\log N)$ WAL write | $O(1)$ | Map hash lookup + indexed transactional click insert. |
| Shorten URL (`POST /api/shorten`) | $O(L + \log N)$ expected | $O(L)$ | $L =$ URL byte length; B-tree index lookup on `long_url` and `key`. |
| LRU Get / Set / Evict | $O(1)$ | $O(C)$ | Bounded to $C = 4096$ entries in heap memory. |
| Expired Link Purge | $O(E \log N)$ | $O(E)$ | $E =$ number of expired rows deleted. |

---

## Edge Cases Handled

- **XSS & Open-Redirect Protocol Abuse:** Rejects `javascript:`, `vbscript:`, `data:`, and `file:` URIs at parse time so short links can never execute script payloads in victim browsers.
- **Infinite Self-Redirect Loops:** Compares target URL host and protocol against the shortener's own origin and rejects self-pointing URLs with `400 Bad Request`.
- **Reserved System Path Collisions:** Blocks both custom aliases and generated Base62 hashes from colliding with `/api`, `/health`, `/favicon.ico`, or `/static`.
- **Stale Cache After Deletion or Expiry:** `LruCache` entries carry `expiresAt` timestamps checked on every `resolveForRedirect` call and are purged immediately upon `DELETE /api/urls/:key`.
- **Reclaiming Expired Custom Aliases:** If a previously created custom alias has passed its `expiresAt` deadline, a new `POST /api/shorten` request can cleanly reclaim that alias instead of remaining permanently locked behind `409 Conflict`.

---

## Usage & Verification Commands

```bash
# Install dependencies
bun install

# Typecheck & lint strict TypeScript
make lint

# Run unit & HTTP integration test suite
make test

# Build production Bun bundle into ./dist
make build

# Start server locally on http://localhost:3000
make dev
```

---

## Key Engineering Learnings

- **Partial SQLite Indexes Keep Deduplication Selective:** Indexing `ON short_urls(long_url) WHERE is_custom = 0 AND expires_at IS NULL` accelerates idempotent canonical lookups without bloating index storage with ephemeral TTL links or custom vanity aliases.
- **Separating Request Routing (`handleRequest`) from TCP Binding (`Bun.serve`):** Designing the application core as a pure `(Request, nowMs) => Promise<Response>` state machine enables deterministic millisecond-level TTL expiration testing without `sleep()` timers or flaky port bindings.

---

## License

MIT License © 2026 Jinto Josan / jmjlabs
