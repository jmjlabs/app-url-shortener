export function renderWebUi(baseUrl: string): string {
  return `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1.0" />
  <title>app-url-shortener | @jmjlabs Link Router</title>
  <style>
    :root {
      --paper: #FAF9F6;
      --charcoal: #111312;
      --muted: #4A4F4D;
      --border: #DCDAD3;
      --emerald: #1B634B;
      --emerald-bright: #56C29C;
      --mono: ui-monospace, "SFMono-Regular", Menlo, Consolas, monospace;
      --sans: "Inter", -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif;
    }
    * { box-sizing: border-box; margin: 0; padding: 0; }
    body {
      background: var(--paper);
      color: var(--charcoal);
      font-family: var(--sans);
      padding: 2rem 1.25rem;
      max-width: 880px;
      margin: 0 auto;
    }
    header {
      display: flex;
      justify-content: space-between;
      align-items: center;
      padding-bottom: 1rem;
      border-bottom: 2px solid var(--charcoal);
      margin-bottom: 1.5rem;
    }
    .brand { display: flex; align-items: center; gap: 0.65rem; font-family: var(--mono); }
    .badge { background: var(--charcoal); color: var(--paper); font-size: 0.75rem; padding: 0.2rem 0.5rem; }
    .card {
      border: 1px solid var(--charcoal);
      padding: 1.25rem;
      margin-bottom: 1.5rem;
      background: #FFFFFF;
    }
    .grid-row { display: grid; grid-template-columns: 2fr 1fr 1fr auto; gap: 0.6rem; margin-top: 0.65rem; }
    @media (max-width: 700px) { .grid-row { grid-template-columns: 1fr; } }
    input, select, button {
      font-family: var(--mono);
      font-size: 0.85rem;
      padding: 0.55rem 0.7rem;
      border: 1px solid var(--charcoal);
      background: var(--paper);
      color: var(--charcoal);
    }
    button {
      background: var(--emerald);
      color: var(--paper);
      border-color: var(--emerald);
      cursor: pointer;
      font-weight: 600;
    }
    button:hover { background: var(--charcoal); border-color: var(--charcoal); }
    .btn-del { background: transparent; color: var(--charcoal); border-color: var(--border); padding: 0.25rem 0.5rem; font-size: 0.75rem; }
    table { width: 100%; border-collapse: collapse; font-family: var(--mono); font-size: 0.8rem; }
    th, td { text-align: left; padding: 0.6rem 0.5rem; border-bottom: 1px solid var(--border); }
    a { color: var(--emerald); font-weight: 600; text-decoration: none; }
    a:hover { text-decoration: underline; }
    #msg { font-family: var(--mono); font-size: 0.82rem; margin-top: 0.75rem; color: var(--emerald); }
  </style>
</head>
<body>
  <header>
    <div class="brand">
      <span class="badge">jmjlabs</span>
      <h1>app-url-shortener</h1>
    </div>
    <span style="font-family:var(--mono);font-size:0.78rem;color:var(--muted)">Base62 + SQLite WAL</span>
  </header>

  <section class="card">
    <form id="shorten-form">
      <label style="font-family:var(--mono);font-size:0.75rem;color:var(--muted)">TARGET DESTINATION URL</label>
      <div class="grid-row">
        <input id="url-input" type="url" placeholder="https://example.com/architecture/spec" required />
        <input id="alias-input" type="text" placeholder="custom-key (optional)" />
        <select id="ttl-input">
          <option value="">No Expiry</option>
          <option value="600">10 Minutes</option>
          <option value="3600">1 Hour</option>
          <option value="86400">24 Hours</option>
          <option value="604800">7 Days</option>
        </select>
        <button type="submit">Shorten</button>
      </div>
      <div id="msg"></div>
    </form>
  </section>

  <section class="card">
    <h2 style="font-family:var(--mono);font-size:0.85rem;margin-bottom:0.75rem">ACTIVE ROUTES</h2>
    <table>
      <thead>
        <tr><th>Short Link</th><th>Destination</th><th>Clicks</th><th>Action</th></tr>
      </thead>
      <tbody id="routes-body"></tbody>
    </table>
  </section>

  <script>
    const BASE = ${JSON.stringify(baseUrl)};
    const form = document.getElementById("shorten-form");
    const msg = document.getElementById("msg");
    const tbody = document.getElementById("routes-body");

    async function refresh() {
      const res = await fetch("/api/urls");
      const data = await res.json();
      tbody.innerHTML = data.items.map((item) => {
        const shortHref = "/" + item.key;
        const trunc = item.longUrl.length > 52 ? item.longUrl.slice(0, 52) + "..." : item.longUrl;
        return \`<tr>
          <td><a href="\${shortHref}" target="_blank">/\${item.key}</a></td>
          <td title="\${item.longUrl}">\${trunc}</td>
          <td>\${item.clicks}</td>
          <td><button class="btn-del" data-key="\${item.key}">Delete</button></td>
        </tr>\`;
      }).join("");
    }

    tbody.addEventListener("click", async (e) => {
      const btn = e.target.closest("button[data-key]");
      if (!btn) return;
      await fetch("/api/urls/" + btn.dataset.key, { method: "DELETE" });
      await refresh();
    });

    form.addEventListener("submit", async (e) => {
      e.preventDefault();
      const url = document.getElementById("url-input").value;
      const customKey = document.getElementById("alias-input").value.trim();
      const ttlRaw = document.getElementById("ttl-input").value;
      const payload = { url };
      if (customKey) payload.customKey = customKey;
      if (ttlRaw) payload.ttlSeconds = Number(ttlRaw);

      const res = await fetch("/api/shorten", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(payload),
      });
      const data = await res.json();
      if (!res.ok) {
        msg.style.color = "#B03A2E";
        msg.textContent = data.error || "Failed to shorten URL";
        return;
      }
      msg.style.color = "#1B634B";
      msg.textContent = "Short URL ready: " + data.shortUrl;
      form.reset();
      await refresh();
    });

    refresh();
  </script>
</body>
</html>`;
}
