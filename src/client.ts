interface ClientUrlRecord {
  key: string;
  shortUrl: string;
  longUrl: string;
  createdAt: number;
  expiresAt: number | null;
  clicks: number;
  isCustom: boolean;
}

const STORAGE_KEY = "jmjlabs.app-url-shortener.records";
const BASE62 = "0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz";

async function deriveBrowserBase62(url: string, attempt = 0, len = 7): Promise<string> {
  const input = attempt === 0 ? url : `${url}#probe:${attempt}`;
  const buf = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(input));
  const view = new DataView(buf);
  const hi = BigInt(view.getUint32(0, false));
  const lo = BigInt(view.getUint32(4, false));
  let val = (hi << 32n) | lo;
  let space = 1n;
  for (let i = 0; i < len; i++) space *= 62n;
  val %= space;

  const chars: string[] = [];
  while (val > 0n) {
    chars.push(BASE62[Number(val % 62n)]!);
    val /= 62n;
  }
  while (chars.length < len) chars.push("0");
  return chars.reverse().join("");
}

class BrowserShortenerAdapter {
  private load(): ClientUrlRecord[] {
    try {
      const raw = localStorage.getItem(STORAGE_KEY);
      return raw ? (JSON.parse(raw) as ClientUrlRecord[]) : [];
    } catch {
      return [];
    }
  }

  private save(items: ClientUrlRecord[]): void {
    localStorage.setItem(STORAGE_KEY, JSON.stringify(items));
  }

  private buildShortUrl(key: string): string {
    const base = window.location.href.split("#")[0]!.split("?")[0]!;
    return `${base}#/r/${key}`;
  }

  public async list(): Promise<ClientUrlRecord[]> {
    return this.load().sort((a, b) => b.createdAt - a.createdAt);
  }

  public async create(payload: {
    url: string;
    customKey?: string;
    ttlSeconds?: number;
  }): Promise<ClientUrlRecord> {
    let parsed: URL;
    try {
      parsed = new URL(payload.url.trim());
    } catch {
      throw new Error("Invalid URL syntax");
    }
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
      throw new Error("Only http:// and https:// URLs are permitted");
    }

    const normalized = parsed.toString();
    const now = Date.now();
    const expiresAt = payload.ttlSeconds ? now + payload.ttlSeconds * 1000 : null;
    const records = this.load();

    if (payload.customKey) {
      if (!/^[A-Za-z0-9_-]{3,32}$/.test(payload.customKey)) {
        throw new Error("Custom key must match [A-Za-z0-9_-]{3,32}");
      }
      const idx = records.findIndex((r) => r.key === payload.customKey);
      if (idx !== -1) {
        const existing = records[idx]!;
        if (existing.expiresAt && existing.expiresAt <= now) {
          records.splice(idx, 1);
        } else {
          throw new Error(`Custom key '${payload.customKey}' is already in use`);
        }
      }
      const rec: ClientUrlRecord = {
        key: payload.customKey,
        shortUrl: this.buildShortUrl(payload.customKey),
        longUrl: normalized,
        createdAt: now,
        expiresAt,
        clicks: 0,
        isCustom: true,
      };
      records.push(rec);
      this.save(records);
      return rec;
    }

    if (expiresAt === null) {
      const existing = records.find(
        (r) => r.longUrl === normalized && !r.isCustom && r.expiresAt === null
      );
      if (existing) return existing;
    }

    const seed = expiresAt === null ? normalized : `${normalized}@${now}`;
    for (let attempt = 0; attempt < 32; attempt++) {
      const key = await deriveBrowserBase62(seed, attempt, 7);
      if (!records.some((r) => r.key === key)) {
        const rec: ClientUrlRecord = {
          key,
          shortUrl: this.buildShortUrl(key),
          longUrl: normalized,
          createdAt: now,
          expiresAt,
          clicks: 0,
          isCustom: false,
        };
        records.push(rec);
        this.save(records);
        return rec;
      }
    }
    throw new Error("Collision probe limit reached");
  }

  public resolveAndTrack(key: string): { status: "FOUND"; url: string } | { status: "EXPIRED" } | { status: "NOT_FOUND" } {
    const records = this.load();
    const rec = records.find((r) => r.key === key);
    if (!rec) return { status: "NOT_FOUND" };
    if (rec.expiresAt !== null && rec.expiresAt <= Date.now()) {
      return { status: "EXPIRED" };
    }
    rec.clicks += 1;
    this.save(records);
    return { status: "FOUND", url: rec.longUrl };
  }

  public async remove(key: string): Promise<void> {
    const next = this.load().filter((r) => r.key !== key);
    this.save(next);
  }
}

async function detectBackendServer(): Promise<boolean> {
  try {
    const res = await fetch("./health", { cache: "no-store" });
    if (!res.ok) return false;
    const ct = res.headers.get("content-type") ?? "";
    return ct.includes("application/json");
  } catch {
    return false;
  }
}

async function bootstrap(): Promise<void> {
  const modeEl = document.getElementById("runtime-mode");
  const form = document.getElementById("shorten-form") as HTMLFormElement | null;
  const msg = document.getElementById("msg");
  const tbody = document.getElementById("routes-body");
  const banner = document.getElementById("redirect-banner");
  const bannerMsg = document.getElementById("redirect-msg");

  const hasServer = await detectBackendServer();
  const browserStore = new BrowserShortenerAdapter();

  if (modeEl) {
    modeEl.textContent = hasServer
      ? "Mode: Bun + SQLite WAL Server"
      : "Mode: Static Pages (Browser Vault)";
  }

  const handleHashRoute = (): void => {
    if (hasServer) return;
    const hash = window.location.hash;
    if (!hash.startsWith("#/r/")) return;
    const key = decodeURIComponent(hash.slice(4));
    const res = browserStore.resolveAndTrack(key);
    if (banner && bannerMsg) {
      banner.style.display = "block";
      if (res.status === "FOUND") {
        bannerMsg.innerHTML = `Redirecting <strong>/${key}</strong> &rarr; <a href="${res.url}">${res.url}</a>`;
        window.setTimeout(() => {
          window.location.assign(res.url);
        }, 450);
      } else if (res.status === "EXPIRED") {
        bannerMsg.textContent = `410 Gone: Short link /${key} has expired.`;
      } else {
        bannerMsg.textContent = `404 Not Found: Short link /${key} does not exist in local vault.`;
      }
    }
  };

  window.addEventListener("hashchange", () => {
    handleHashRoute();
    void refresh();
  });

  const refresh = async (): Promise<void> => {
    if (!tbody) return;
    let items: ClientUrlRecord[] = [];
    if (hasServer) {
      const res = await fetch("./api/urls");
      const data = (await res.json()) as { items: ClientUrlRecord[] };
      items = data.items;
    } else {
      items = await browserStore.list();
    }

    const now = Date.now();
    tbody.innerHTML =
      items.length === 0
        ? `<tr><td colspan="5" style="color:var(--muted)">No shortened routes yet — add one above.</td></tr>`
        : items
            .map((item) => {
              const href = hasServer ? `/${item.key}` : `#/r/${item.key}`;
              const expired = item.expiresAt !== null && item.expiresAt <= now;
              const statusLabel = expired
                ? "EXPIRED (410)"
                : item.expiresAt
                  ? `${Math.max(1, Math.round((item.expiresAt - now) / 1000))}s left`
                  : "PERMANENT";
              const shortDest =
                item.longUrl.length > 48 ? `${item.longUrl.slice(0, 48)}...` : item.longUrl;
              return `<tr>
                <td><a href="${href}" ${hasServer ? 'target="_blank"' : ""}>/${item.key}</a></td>
                <td title="${item.longUrl}">${shortDest}</td>
                <td>${item.clicks}</td>
                <td>${statusLabel}</td>
                <td><button type="button" class="btn-outline" data-del="${item.key}">Delete</button></td>
              </tr>`;
            })
            .join("");
  };

  tbody?.addEventListener("click", async (e) => {
    const btn = (e.target as HTMLElement).closest<HTMLButtonElement>("button[data-del]");
    if (!btn || !btn.dataset.del) return;
    if (hasServer) {
      await fetch(`./api/urls/${encodeURIComponent(btn.dataset.del)}`, { method: "DELETE" });
    } else {
      await browserStore.remove(btn.dataset.del);
    }
    await refresh();
  });

  form?.addEventListener("submit", async (e) => {
    e.preventDefault();
    const urlInput = (document.getElementById("url-input") as HTMLInputElement).value;
    const customKey = (document.getElementById("alias-input") as HTMLInputElement).value.trim();
    const ttlRaw = (document.getElementById("ttl-input") as HTMLSelectElement).value;

    try {
      let created: ClientUrlRecord;
      if (hasServer) {
        const body: Record<string, unknown> = { url: urlInput };
        if (customKey) body.customKey = customKey;
        if (ttlRaw) body.ttlSeconds = Number(ttlRaw);
        const res = await fetch("./api/shorten", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify(body),
        });
        const data = (await res.json()) as ClientUrlRecord & { error?: string };
        if (!res.ok) throw new Error(data.error ?? "Failed to shorten URL");
        created = data;
      } else {
        created = await browserStore.create({
          url: urlInput,
          customKey: customKey || undefined,
          ttlSeconds: ttlRaw ? Number(ttlRaw) : undefined,
        });
      }

      if (msg) {
        msg.classList.remove("notice-error");
        msg.innerHTML = `Short URL ready: <a href="${created.shortUrl}">${created.shortUrl}</a>`;
      }
      form.reset();
      await refresh();
    } catch (err) {
      if (msg) {
        msg.classList.add("notice-error");
        msg.textContent = err instanceof Error ? err.message : "Error creating short link";
      }
    }
  });

  handleHashRoute();
  await refresh();
}

if (typeof window !== "undefined") {
  void bootstrap();
}
