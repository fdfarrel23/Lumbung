import { getHealth } from "./health.ts";
import { deleteFeed, feedHistory, listFeeds, refreshAllFeeds, refreshFeeds, upsertFeed } from "./feeds.ts";
import { createIncome, deleteIncome, getPassiveIncome } from "./income.ts";
import { createTxn, deleteTxn, getFees } from "./txn.ts";
import { buildMonthlyReport, dailyJob, linkTelegram, newLinkCode, sendTelegram, telegramStatus, unlinkTelegram } from "./telegram.ts";
import {
  createEvent, createProtection, deleteEvent, deleteProtection, getActuals, getAllocationPlan, getCalendar, getGoalLadder,
  getResilience, updateEvent, updateProtection,
} from "./advisor.ts";
import { createWish, deleteWish, getWishlistPlan, updateWish } from "./wishlist.ts";
import {
  createFixedAsset, createLiability, deleteFixedAsset, deleteLiability, getNetWorth, updateFixedAsset, updateLiability,
} from "./networth.ts";
import { createBudgetItem, deleteBudgetItem, getBudget, getBudgetPlan, setBudgetLog, updateBudgetItem } from "./budget.ts";
import { Hono } from "hono";
import auth, { AuthError, RateLimitError, account, assertSameOrigin, bearer, hit, publicUser, sessionUser, tokenUser, type AppEnv, type User } from "./auth.ts";
import { captchaMode } from "./captcha.ts";
import { FAVICON, MANIFEST, NOT_FOUND_HTML, PRIVACY_HTML } from "./pages.ts";
import { exportData, importData } from "./portability.ts";
import { receiptReady, scanReceipt } from "./receipt.ts";
import { createEntry, createStarter, deleteCategory, deleteEntry, getSpending, listCategories, saveCategory, updateEntry } from "./spending.ts";
import { getPeriod, setPayday } from "./period.ts";
import { handleMcp } from "./mcp.ts";
import {
  createGoal,
  deleteGoal,
  getAssumptions,
  getForecast,
  getInsights,
  getTargets,
  listGoals,
  setAssumptions,
  setTargets,
  updateGoal,
} from "./planning.ts";
import {
  ValidationError,
  createAsset,
  deleteAsset,
  getAsset,
  getPortfolio,
  getPrices,
  getSnapshots,
  listAssets,
  recordSnapshot,
  refreshAllPrices,
  refreshPrices,
  setManualPrice,
  updateAsset,
  userEnv,
  type Env,
  type RootEnv,
} from "./service.ts";

export interface Pages { index: string; auth: string }

const MAX_JSON = 256 * 1024;

/** Rakit aplikasi. Halaman HTML disuntikkan supaya kode yang sama jalan di Workers (bundel) dan Node/Docker (baca berkas). */
export function createApp(pages: Pages) {
const app = new Hono<AppEnv>();
// Sidik versi halaman: tab yang masih memakai versi lama jadi tahu ada pembaruan
let h = 0x811c9dc5; for (let i = 0; i < pages.index.length; i++) h = Math.imul(h ^ pages.index.charCodeAt(i), 0x01000193);
const build = (h >>> 0).toString(36), index = pages.index.replace("__BUILD__", build);

app.onError((e, c) => {
  if (e instanceof ValidationError) return c.json({ error: e.message }, 400);
  if (e instanceof AuthError) return c.json({ error: e.message }, 403);
  if (e instanceof RateLimitError) return c.json({ error: e.message }, 429);
  console.error(e);
  return c.json({ error: "Terjadi kesalahan di server. Coba lagi." }, 500);
});

app.use("*", async (c, next) => {
  const len = Number(c.req.header("content-length") ?? 0), p = c.req.path;
  const max = p === "/api/receipts/scan" ? 4.2e6 : p === "/api/account/import" ? 20e6 : MAX_JSON;
  if (len > max) return c.json({ error: "Data terlalu besar" }, 413);
  await next();
  c.header("X-Content-Type-Options", "nosniff");
  if (!c.res.headers.has("Cache-Control")) c.header("Cache-Control", "no-store");
});

app.get("/healthz", async (c) => { await c.env.DB.prepare("SELECT 1").first(); return c.json({ ok: true }); });
app.route("/auth", auth);

// ---- MCP ----
// Token pribadi lewat header Authorization: Bearer <token>, atau di path (/mcp/<token>) untuk klien yang hanya menerima URL.
const mcp = async (c: any, token: string | null) => {
  const u = await tokenUser(c.env, token);
  if (!u) return c.json({ error: "Unauthorized" }, 401);
  return handleMcp(userEnv(c.env, u.id), c.req.raw);
};
app.all("/mcp", (c) => mcp(c, bearer(c)));
app.all("/mcp/:token", (c) => mcp(c, c.req.param("token")));

// ---- REST API ----
// `env(c)` selalu menghasilkan DB yang sudah dibatasi ke pengguna yang sedang masuk.
const env = (c: { env: RootEnv; get(k: "user"): User }): Env => userEnv(c.env, c.get("user").id);
const api = new Hono<AppEnv>();
api.use("*", async (c, next) => {
  const t = bearer(c);
  const u = t ? await tokenUser(c.env, t) : await sessionUser(c);
  if (!u) return c.json({ error: "Silakan masuk dulu" }, 401);
  if (!t && c.req.method !== "GET" && c.req.method !== "HEAD") assertSameOrigin(c);
  c.set("user", u); c.set("via", t ? "token" : "session");
  await next();
  c.header("X-Build", build);
});

const idOf = (v: string) => {
  const n = Number(v);
  if (!Number.isInteger(n) || n <= 0) throw new ValidationError("id tidak valid");
  return n;
};

api.get("/assets", async (c) => c.json(await listAssets(env(c), c.req.query("type"))));
api.post("/assets", async (c) => {
  const body = await c.req.json().catch(() => {
    throw new ValidationError("Body bukan JSON valid");
  });
  return c.json(await createAsset(env(c), body), 201);
});
api.get("/assets/:id", async (c) => {
  const a = await getAsset(env(c), idOf(c.req.param("id")));
  return a ? c.json(a) : c.json({ error: "Not found" }, 404);
});
api.patch("/assets/:id", async (c) => {
  const body = await c.req.json().catch(() => {
    throw new ValidationError("Body bukan JSON valid");
  });
  const a = await updateAsset(env(c), idOf(c.req.param("id")), body);
  return a ? c.json(a) : c.json({ error: "Not found" }, 404);
});
api.delete("/assets/:id", async (c) =>
  (await deleteAsset(env(c), idOf(c.req.param("id")))) ? c.json({ ok: true }) : c.json({ error: "Not found" }, 404),
);
api.get("/portfolio", async (c) => c.json(await getPortfolio(env(c))));
api.get("/prices", async (c) => c.json(await getPrices(env(c))));
api.get("/history", async (c) => c.json(await getSnapshots(env(c), Math.min(Number(c.req.query("days")) || 90, 365))));
api.post("/refresh", async (c) => {
  await hit(c.env, "refresh:" + c.get("user").id, 30, 3600_000, "Harga baru saja disegarkan. Coba lagi beberapa menit lagi.");
  await refreshFeeds(env(c), fetch, { maxAgeH: 0.5 }).catch(() => null);
  const r = await refreshPrices(env(c));
  await recordSnapshot(env(c));
  return c.json(r);
});

const jsonBody = (c: any) =>
  c.req.json().catch(() => {
    throw new ValidationError("Body bukan JSON valid");
  });

api.get("/insights", async (c) => c.json(await getInsights(env(c))));
api.get("/forecast", async (c) =>
  c.json(
    await getForecast(env(c), {
      years: Number(c.req.query("years")),
      monthly: Number(c.req.query("monthly") ?? 0),
      source: c.req.query("source"),
      adjust: c.req.query("adjust"),
    }),
  ),
);
api.get("/targets", async (c) => c.json(await getTargets(env(c))));
api.put("/targets", async (c) => c.json(await setTargets(env(c), await jsonBody(c))));
api.get("/assumptions", async (c) => c.json(await getAssumptions(env(c))));
api.put("/assumptions", async (c) => c.json(await setAssumptions(env(c), await jsonBody(c))));
api.get("/goals", async (c) => c.json(await listGoals(env(c))));
api.post("/goals", async (c) => c.json(await createGoal(env(c), await jsonBody(c)), 201));
api.patch("/goals/:id", async (c) => {
  const g = await updateGoal(env(c), idOf(c.req.param("id")), await jsonBody(c));
  return g ? c.json(g) : c.json({ error: "Not found" }, 404);
});
api.delete("/goals/:id", async (c) =>
  (await deleteGoal(env(c), idOf(c.req.param("id")))) ? c.json({ ok: true }) : c.json({ error: "Not found" }, 404),
);

api.put("/prices/manual", async (c) => c.json(await setManualPrice(env(c), await jsonBody(c))));
api.get("/wishlist", async (c) => c.json(await getWishlistPlan(env(c))));
api.post("/wishlist", async (c) => c.json(await createWish(env(c), await jsonBody(c)), 201));
api.patch("/wishlist/:id", async (c) => {
  const r = await updateWish(env(c), idOf(c.req.param("id")), await jsonBody(c));
  return r ? c.json(r) : c.json({ error: "Not found" }, 404);
});
api.delete("/wishlist/:id", async (c) => ((await deleteWish(env(c), idOf(c.req.param("id")))) ? c.json({ ok: true }) : c.json({ error: "Not found" }, 404)));
api.get("/health", async (c) => c.json(await getHealth(env(c))));
api.get("/networth", async (c) => c.json(await getNetWorth(env(c))));
api.post("/fixed-assets", async (c) => c.json(await createFixedAsset(env(c), await jsonBody(c)), 201));
api.patch("/fixed-assets/:id", async (c) => {
  const r = await updateFixedAsset(env(c), idOf(c.req.param("id")), await jsonBody(c));
  return r ? c.json(r) : c.json({ error: "Not found" }, 404);
});
api.delete("/fixed-assets/:id", async (c) =>
  (await deleteFixedAsset(env(c), idOf(c.req.param("id")))) ? c.json({ ok: true }) : c.json({ error: "Not found" }, 404),
);
api.post("/liabilities", async (c) => c.json(await createLiability(env(c), await jsonBody(c)), 201));
api.patch("/liabilities/:id", async (c) => {
  const r = await updateLiability(env(c), idOf(c.req.param("id")), await jsonBody(c));
  return r ? c.json(r) : c.json({ error: "Not found" }, 404);
});
api.delete("/liabilities/:id", async (c) =>
  (await deleteLiability(env(c), idOf(c.req.param("id")))) ? c.json({ ok: true }) : c.json({ error: "Not found" }, 404),
);
api.get("/budget", async (c) => c.json(await getBudget(env(c), c.req.query("month"))));
api.get("/budget/plan", async (c) => c.json(await getBudgetPlan(env(c), c.req.query("start"), Number(c.req.query("months") ?? 12))));
api.put("/budget/log", async (c) => c.json(await setBudgetLog(env(c), await jsonBody(c))));
api.post("/budget", async (c) => c.json(await createBudgetItem(env(c), await jsonBody(c)), 201));
api.patch("/budget/:id", async (c) => {
  const b = await updateBudgetItem(env(c), idOf(c.req.param("id")), await jsonBody(c));
  return b ? c.json(b) : c.json({ error: "Not found" }, 404);
});
api.delete("/budget/:id", async (c) =>
  (await deleteBudgetItem(env(c), idOf(c.req.param("id")))) ? c.json({ ok: true }) : c.json({ error: "Not found" }, 404),
);

// ---- Penasehat ----
api.get("/budget/actuals", async (c) => c.json(await getActuals(env(c), Number(c.req.query("months") ?? 6), c.req.query("end"))));
api.get("/allocation-plan", async (c) => c.json(await getAllocationPlan(env(c))));
api.get("/resilience", async (c) => c.json(await getResilience(env(c))));
api.get("/goal-ladder", async (c) => c.json(await getGoalLadder(env(c))));
api.get("/calendar", async (c) => c.json(await getCalendar(env(c), Number(c.req.query("months") ?? 12))));
api.post("/protections", async (c) => c.json(await createProtection(env(c), await jsonBody(c)), 201));
api.patch("/protections/:id", async (c) => {
  const r = await updateProtection(env(c), idOf(c.req.param("id")), await jsonBody(c));
  return r ? c.json(r) : c.json({ error: "Not found" }, 404);
});
api.delete("/protections/:id", async (c) => ((await deleteProtection(env(c), idOf(c.req.param("id")))) ? c.json({ ok: true }) : c.json({ error: "Not found" }, 404)));
api.post("/events", async (c) => c.json(await createEvent(env(c), await jsonBody(c)), 201));
api.patch("/events/:id", async (c) => {
  const r = await updateEvent(env(c), idOf(c.req.param("id")), await jsonBody(c));
  return r ? c.json(r) : c.json({ error: "Not found" }, 404);
});
api.delete("/events/:id", async (c) => ((await deleteEvent(env(c), idOf(c.req.param("id")))) ? c.json({ ok: true }) : c.json({ error: "Not found" }, 404)));

// ---- Harga otomatis, pendapatan pasif, biaya, Telegram ----
api.get("/feeds", async (c) => c.json(await listFeeds(env(c))));
api.put("/feeds/:assetId", async (c) => c.json(await upsertFeed(env(c), idOf(c.req.param("assetId")), await jsonBody(c))));
api.delete("/feeds/:assetId", async (c) => ((await deleteFeed(env(c), idOf(c.req.param("assetId")))) ? c.json({ ok: true }) : c.json({ error: "Not found" }, 404)));
api.get("/feeds/:assetId/history", async (c) => c.json(await feedHistory(env(c), idOf(c.req.param("assetId")))));
api.post("/feeds/refresh", async (c) => { await hit(c.env, "feeds:" + c.get("user").id, 10, 3600_000); return c.json(await refreshFeeds(env(c), fetch, { force: true })); });
api.get("/passive-income", async (c) => c.json(await getPassiveIncome(env(c))));
api.post("/income", async (c) => c.json(await createIncome(env(c), await jsonBody(c)), 201));
api.delete("/income/:id", async (c) => ((await deleteIncome(env(c), idOf(c.req.param("id")))) ? c.json({ ok: true }) : c.json({ error: "Not found" }, 404)));
api.get("/fees", async (c) => c.json(await getFees(env(c))));
api.post("/transactions", async (c) => c.json(await createTxn(env(c), await jsonBody(c)), 201));
api.delete("/transactions/:id", async (c) => ((await deleteTxn(env(c), idOf(c.req.param("id")))) ? c.json({ ok: true }) : c.json({ error: "Not found" }, 404)));
api.get("/telegram", async (c) => c.json(await telegramStatus(env(c))));
api.post("/telegram/code", async (c) => c.json(await newLinkCode(env(c))));
api.post("/telegram/link", async (c) => c.json(await linkTelegram(c.env, env(c))));
api.delete("/telegram", async (c) => c.json(await unlinkTelegram(env(c))));
api.post("/telegram/test", async (c) => { await sendTelegram(env(c), "🔔 Tes notifikasi dari Lumbung. Kalau pesan ini masuk, pengingat sudah siap."); return c.json({ ok: true }); });
api.post("/telegram/report", async (c) => {
  const m = c.req.query("month");
  const text = await buildMonthlyReport(env(c), m && /^\d{4}-\d{2}$/.test(m) ? m : undefined);
  if (c.req.query("send") !== "0") await sendTelegram(env(c), text);
  return c.json({ ok: true, text });
});

// ---- Catatan Harian ----
api.get("/me", (c) => c.json({ ...publicUser(c.get("user")), receipt: receiptReady(c.env), telegram: !!c.env.TELEGRAM_BOT_TOKEN }));
api.get("/period", async (c) => c.json(await getPeriod(env(c))));
api.put("/period", async (c) => c.json(await setPayday(env(c), await jsonBody(c))));
api.get("/spending", async (c) => c.json(await getSpending(env(c), c.req.query("month"))));
api.post("/spending/starter", async (c) => c.json(await createStarter(env(c), await jsonBody(c)), 201));
api.post("/entries", async (c) => c.json(await createEntry(env(c), await jsonBody(c)), 201));
api.patch("/entries/:id", async (c) => {
  const r = await updateEntry(env(c), idOf(c.req.param("id")), await jsonBody(c));
  return r ? c.json(r) : c.json({ error: "Not found" }, 404);
});
api.delete("/entries/:id", async (c) => ((await deleteEntry(env(c), idOf(c.req.param("id")))) ? c.json({ ok: true }) : c.json({ error: "Not found" }, 404)));
api.get("/categories", async (c) => c.json(await listCategories(env(c))));
api.post("/categories", async (c) => c.json(await saveCategory(env(c), await jsonBody(c)), 201));
api.patch("/categories/:id", async (c) => {
  const r = await saveCategory(env(c), await jsonBody(c), idOf(c.req.param("id")));
  return r ? c.json(r) : c.json({ error: "Not found" }, 404);
});
api.delete("/categories/:id", async (c) => ((await deleteCategory(env(c), idOf(c.req.param("id")))) ? c.json({ ok: true }) : c.json({ error: "Not found" }, 404)));
api.post("/receipts/scan", async (c) => {
  const limit = Math.max(1, Number(c.env.RECEIPT_DAILY_LIMIT) || 20), day = 864e5;
  await hit(c.env, "scan:" + c.get("user").id, limit, day, `Batas ${limit} foto struk per hari sudah tercapai. Kamu tetap bisa mencatat manual.`);
  // Pengaman biaya untuk seluruh instans
  await hit(c.env, "scan:all", limit * 20, day, "Kuota pembaca struk hari ini habis. Kamu tetap bisa mencatat manual.");
  return c.json(await scanReceipt(env(c), await jsonBody(c)));
});

// ---- Akun: cadangan data ----
account.get("/export", async (c) => c.json(await exportData(env(c)), 200, { "Content-Disposition": `attachment; filename="lumbung-${new Date().toISOString().slice(0, 10)}.json"` }));
account.post("/import", async (c) => c.json(await importData(env(c), await jsonBody(c))));
api.route("/account", account);

app.route("/api", api);

// ---- Halaman ----
const page = (c: any, html: string) => {
  const ts = captchaMode(c.env) === "turnstile" ? " https://challenges.cloudflare.com" : "";
  return new Response(html, { headers: {
    "Content-Type": "text/html; charset=utf-8", "X-Content-Type-Options": "nosniff", "X-Frame-Options": "DENY", "Referrer-Policy": "same-origin", "Cache-Control": "no-store",
    "Permissions-Policy": "geolocation=(), microphone=(), payment=()",
    "Content-Security-Policy": `default-src 'self'; script-src 'self' 'unsafe-inline'${ts}; style-src 'self' 'unsafe-inline'; img-src 'self' data: blob:; font-src 'self' data:; connect-src 'self'; frame-src ${ts || "'none'"}; frame-ancestors 'none'; base-uri 'none'; form-action 'self'`,
  } });
};
app.get("/", async (c) => ((await sessionUser(c)) ? page(c, index) : c.redirect("/masuk")));
for (const p of ["/masuk", "/daftar", "/lupa"]) app.get(p, async (c) => ((await sessionUser(c)) ? c.redirect("/") : page(c, pages.auth)));
app.get("/privasi", (c) => page(c, PRIVACY_HTML));
const favicon = () => new Response(FAVICON, { headers: { "Content-Type": "image/svg+xml", "Cache-Control": "public, max-age=86400" } });
app.get("/favicon.svg", favicon);
app.get("/favicon.ico", favicon);
app.get("/manifest.webmanifest", () => new Response(MANIFEST, { headers: { "Content-Type": "application/manifest+json", "Cache-Control": "public, max-age=86400" } }));
app.notFound((c) => {
  const p = c.req.path, browser = c.req.method === "GET" && (c.req.header("accept") ?? "").includes("text/html") && !/^\/(api|auth|mcp)(\/|$)/.test(p);
  if (!browser) return c.json({ error: "Not found" }, 404);
  const r = page(c, NOT_FOUND_HTML);
  return new Response(r.body, { status: 404, headers: r.headers });
});
return app;
}

// ---- Pekerjaan berkala (tiap 5 menit) ----
const SNAP_PER_TICK = 4, NOTIFY_PER_TICK = 1;

/**
 * Satu putaran mengerjakan notifikasi Telegram satu pengguna, ATAU harga bersama + NAB + snapshot beberapa pengguna.
 * Dicicil supaya tetap di bawah 50 query per eksekusi pada paket gratis Cloudflare (dijaga oleh tes).
 */
export async function tick(root: RootEnv, now = new Date(), f: typeof fetch = fetch) {
  // Mulai 07.30 WIB, sekali sehari per pengguna yang menyambungkan Telegram
  const wib = new Date(now.getTime() + 7 * 3600_000), day = wib.toISOString().slice(0, 10);
  if (root.TELEGRAM_BOT_TOKEN && wib.toISOString().slice(11, 16) >= "07:30") {
    const list = (await root.DB.prepare(
      "SELECT u.id FROM users u JOIN settings s ON s.user_id = u.id AND s.key = 'telegram_chat_id' WHERE u.notified_on IS NULL OR u.notified_on < ?1 ORDER BY u.id LIMIT ?2",
    ).bind(day, NOTIFY_PER_TICK).all<{ id: number }>()).results;
    for (const { id } of list) {
      await root.DB.prepare("UPDATE users SET notified_on = ?2 WHERE id = ?1").bind(id, day).run();
      await dailyJob(userEnv(root, id)).catch((e) => console.error("daily", id, e));
    }
    if (list.length) return;
  }
  const fr = await refreshAllFeeds(root.DB, f).catch((e) => ({ checked: 0, errors: { feeds: String(e) } }));
  if (Object.keys(fr.errors).length) console.warn("feed errors", JSON.stringify(fr.errors));
  const r = await refreshAllPrices(root.DB, f).catch((e) => ({ updated: [], errors: { prices: String(e) } }));
  if (Object.keys(r.errors).length) console.warn("price errors", JSON.stringify(r.errors));

  const due = (await root.DB.prepare(
    "SELECT id FROM users u WHERE (snap_at IS NULL OR snap_at < ?1) AND EXISTS (SELECT 1 FROM assets a WHERE a.user_id = u.id) ORDER BY COALESCE(snap_at, '') LIMIT ?2",
  ).bind(new Date(now.getTime() - 2 * 3600_000).toISOString(), SNAP_PER_TICK).all<{ id: number }>()).results;
  for (const { id } of due) {
    await root.DB.prepare("UPDATE users SET snap_at = ?2 WHERE id = ?1").bind(id, now.toISOString()).run();
    await recordSnapshot(userEnv(root, id)).catch((e) => console.error("snapshot", id, e));
  }

  // Bersih-bersih
  await root.DB.batch([
    root.DB.prepare("DELETE FROM sessions WHERE expires_at < ?1").bind(now.getTime()),
    root.DB.prepare("DELETE FROM rate_limits WHERE reset_at < ?1").bind(now.getTime()),
  ]);
}
