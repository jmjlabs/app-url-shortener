import { mkdirSync } from "node:fs";
import { dirname } from "node:path";
import { UrlShortenerApp } from "./app";

const port = Number.parseInt(process.env.PORT ?? "3000", 10) || 3000;
const dbPath = process.env.DB_PATH ?? "data/shortener.db";
const baseUrl = process.env.BASE_URL ?? `http://localhost:${port}`;

if (dbPath !== ":memory:") {
  mkdirSync(dirname(dbPath), { recursive: true });
}

const app = new UrlShortenerApp({ dbPath, baseUrl });

const server = Bun.serve({
  port,
  fetch: (req) => app.handleRequest(req),
});

console.log(`app-url-shortener listening on http://localhost:${server.port}`);
