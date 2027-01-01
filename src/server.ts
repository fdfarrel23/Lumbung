// Titik masuk self-host: Node.js + SQLite, tanpa Cloudflare. Dipakai oleh Dockerfile.
import { mkdirSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { serve } from "@hono/node-server";
import { createApp, tick } from "./app.ts";
import { migrate, openDatabase } from "./sqlite.ts";
import type { RootEnv } from "./service.ts";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const file = process.env.DATABASE_PATH ?? join(root, "data", "lumbung.db");
mkdirSync(dirname(file), { recursive: true });
const { raw, d1 } = openDatabase(file);
const ran = migrate(raw, join(root, "migrations"));
if (ran.length) console.log("Migrasi dijalankan:", ran.join(", "));

const html = (f: string) => readFileSync(join(root, "public", f), "utf8");
const app = createApp({ index: html("index.html"), auth: html("auth.html") });

const e = process.env, pick = (k: string) => e[k]?.trim() || undefined;
const env: RootEnv = {
  DB: d1,
  AI_BASE_URL: pick("AI_BASE_URL"), AI_MODEL: pick("AI_MODEL"), AI_API_KEY: pick("AI_API_KEY"), RECEIPT_DAILY_LIMIT: pick("RECEIPT_DAILY_LIMIT"),
  TURNSTILE_SITE_KEY: pick("TURNSTILE_SITE_KEY"), TURNSTILE_SECRET_KEY: pick("TURNSTILE_SECRET_KEY"),
  GOOGLE_CLIENT_ID: pick("GOOGLE_CLIENT_ID"), GOOGLE_CLIENT_SECRET: pick("GOOGLE_CLIENT_SECRET"),
  TELEGRAM_BOT_TOKEN: pick("TELEGRAM_BOT_TOKEN"), PUBLIC_URL: pick("PUBLIC_URL"), API_TOKEN: pick("API_TOKEN"),
  // Di server pribadi, bawaannya hanya pengguna pertama yang bisa mendaftar
  REGISTRATION: pick("REGISTRATION") ?? "first",
};
const trustProxy = pick("TRUST_PROXY") === "1";

const server = serve({
  port: Number(e.PORT) || 8787, hostname: e.HOST ?? "0.0.0.0",
  fetch(req, info) {
    // IP dari klien tidak dipercaya kecuali reverse proxy memang dipasang di depan
    const h = new Headers(req.headers), fwd = req.headers.get("x-forwarded-for")?.split(",").pop()?.trim();
    h.set("cf-connecting-ip", (trustProxy && fwd) || (info as { incoming: { socket: { remoteAddress?: string } } }).incoming.socket.remoteAddress || "");
    return app.fetch(new Request(req, { headers: h }), env);
  },
}, (i) => console.log(`Lumbung berjalan di http://localhost:${i.port} · data: ${file}`));

let busy = false;
const run = async () => { if (busy) return; busy = true; try { await tick(env); } catch (err) { console.error("tick", err); } finally { busy = false; } };
setTimeout(run, 3000);
const timer = setInterval(run, 5 * 60_000);

const stop = () => { clearInterval(timer); server.close(() => { raw.close(); process.exit(0); }); setTimeout(() => process.exit(0), 5000).unref(); };
process.on("SIGTERM", stop); process.on("SIGINT", stop);
