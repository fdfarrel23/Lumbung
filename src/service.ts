import type { HashHost } from "./crypto.ts";
import { TenantDB } from "./db.ts";
import { feedOverrides, listFeeds } from "./feeds.ts";
import {
  fetchGoldSpotIdr,
  fetchUsdIdr,
  fetchYahoo,
  type PriceQuote,
} from "./providers.ts";

/** Binding dan variabel instans. Semua selain DB opsional; lihat docs/SELF-HOSTING.md. */
export interface RootEnv extends HashHost {
  DB: D1Database;
  /** Workers AI (Cloudflare). Di Docker gunakan AI_BASE_URL. */
  AI?: { run(model: string, input: unknown): Promise<unknown> };
  AI_MODEL?: string;
  /** Endpoint yang kompatibel dengan OpenAI, mis. Ollama: http://ollama:11434/v1 */
  AI_BASE_URL?: string;
  AI_API_KEY?: string;
  RECEIPT_DAILY_LIMIT?: string;
  TURNSTILE_SITE_KEY?: string;
  TURNSTILE_SECRET_KEY?: string;
  GOOGLE_CLIENT_ID?: string;
  GOOGLE_CLIENT_SECRET?: string;
  /** open = siapa pun boleh daftar; first = hanya pengguna pertama. */
  REGISTRATION?: string;
  /** Alamat publik (mis. https://lumbung.rumahku.id) bila berjalan di belakang reverse proxy. */
  PUBLIC_URL?: string;
  TELEGRAM_BOT_TOKEN?: string;
  /** Token API tetap milik pengguna pertama. Hanya berlaku di server pribadi (REGISTRATION=first), minimal 16 karakter. */
  API_TOKEN?: string;
}

/** Lingkungan milik satu pengguna: DB sudah dibatasi ke datanya sendiri. */
export interface Env extends Omit<RootEnv, "DB"> {
  DB: TenantDB;
}

export const userEnv = (root: RootEnv, uid: number): Env => ({ ...root, DB: new TenantDB(root.DB, uid) });

export type AssetType = "stock" | "gold" | "cash" | "bond" | "fund";
export const ASSET_TYPES: AssetType[] = ["stock", "gold", "cash", "bond", "fund"];
/** Aset bernilai manual: jumlah = nilai saat ini dalam mata uang aset (tanpa harga pasar). */
export const MANUAL_TYPES: AssetType[] = ["cash", "bond", "fund"];
export const isManual = (t: AssetType) => MANUAL_TYPES.includes(t);
export const LIQUIDITY = ["liquid", "semi", "locked"];
export const CURRENCIES = ["IDR", "USD"];

export interface Asset {
  id: number;
  type: AssetType;
  symbol: string;
  name: string | null;
  quantity: number;
  avg_cost: number;
  currency: string;
  platform: string | null;
  liquidity: string | null;
  emergency: number;
  notes: string | null;
  created_at: string;
  updated_at: string;
}

export interface PriceRow {
  symbol: string;
  price: number;
  currency: string;
  source: string;
  fetched_at: string;
}

export class ValidationError extends Error {}

// ---------- Validasi ----------

/** Tanggal yang benar-benar ada di kalender (30 Februari ditolak) dan masuk akal tahunnya. */
export function isoDate(v: unknown, field = "date", minYear = 2000): string {
  const s = String(v ?? "");
  if (!/^\d{4}-\d{2}-\d{2}$/.test(s)) throw new ValidationError(`Tanggal wajib diisi dengan format YYYY-MM-DD (${field})`);
  const t = Date.parse(s);
  if (Number.isNaN(t) || new Date(t).toISOString().slice(0, 10) !== s) throw new ValidationError(`Tanggal ${s} tidak ada di kalender`);
  const y = Number(s.slice(0, 4));
  if (y < minYear || y > 2100) throw new ValidationError(`Tahun harus antara ${minYear} dan 2100`);
  return s;
}

/** Batas atas supaya salah ketik tidak merusak total portofolio. */
export const MAX_AMOUNT = 1e13;

export function validateAssetInput(body: any, partial: boolean) {
  if (typeof body !== "object" || body === null) throw new ValidationError("Body harus berupa objek JSON");
  const out: Record<string, unknown> = {};

  if (!partial || body.type !== undefined) {
    if (!ASSET_TYPES.includes(body.type)) throw new ValidationError(`type harus salah satu dari: ${ASSET_TYPES.join(", ")}`);
    out.type = body.type;
  }
  if (!partial || body.symbol !== undefined) {
    const s = typeof body.symbol === "string" ? body.symbol.trim().toUpperCase() : "";
    if (!s || s.length > 32) throw new ValidationError("symbol wajib diisi (maks 32 karakter)");
    out.symbol = s;
  }
  if (!partial || body.quantity !== undefined) {
    const q = Number(body.quantity);
    if (!Number.isFinite(q) || q < 0) throw new ValidationError("quantity harus angka >= 0");
    if (q > MAX_AMOUNT) throw new ValidationError("Jumlahnya terlalu besar. Periksa lagi angkanya.");
    out.quantity = q;
  }
  if (body.avg_cost !== undefined) {
    const c = Number(body.avg_cost);
    if (!Number.isFinite(c) || c < 0) throw new ValidationError("avg_cost harus angka >= 0");
    if (c > MAX_AMOUNT) throw new ValidationError("Harga belinya terlalu besar. Periksa lagi angkanya.");
    out.avg_cost = c;
  }
  if (body.currency !== undefined) {
    const cur = String(body.currency).toUpperCase();
    if (!CURRENCIES.includes(cur)) throw new ValidationError(`currency harus salah satu dari: ${CURRENCIES.join(", ")}`);
    out.currency = cur;
  }
  if (body.platform !== undefined)
    out.platform = body.platform === null || body.platform === "" ? null : String(body.platform).trim().slice(0, 40);
  if (body.liquidity !== undefined && body.liquidity !== null && body.liquidity !== "") {
    if (!LIQUIDITY.includes(body.liquidity)) throw new ValidationError(`liquidity harus salah satu dari: ${LIQUIDITY.join(", ")}`);
    out.liquidity = body.liquidity;
  } else if (body.liquidity === null || body.liquidity === "") out.liquidity = null;
  if (body.emergency !== undefined) out.emergency = body.emergency ? 1 : 0;
  if (body.name !== undefined) out.name = body.name === null ? null : String(body.name).slice(0, 120);
  if (body.notes !== undefined) out.notes = body.notes === null ? null : String(body.notes).slice(0, 1000);
  return out;
}

// ---------- CRUD ----------

export async function listAssets(env: Env, type?: string): Promise<Asset[]> {
  const stmt = type
    ? env.DB.prepare("SELECT * FROM assets WHERE user_id = :uid AND type = ?1 ORDER BY id").bind(type)
    : env.DB.prepare("SELECT * FROM assets WHERE user_id = :uid ORDER BY id");
  return (await stmt.all<Asset>()).results;
}

export async function getAsset(env: Env, id: number): Promise<Asset | null> {
  return env.DB.prepare("SELECT * FROM assets WHERE user_id = :uid AND id = ?1").bind(id).first<Asset>();
}

export async function createAsset(env: Env, body: unknown): Promise<Asset> {
  const v = validateAssetInput(body, false) as any;
  const currency = v.currency ?? (v.symbol.endsWith(".JK") || v.type !== "stock" ? "IDR" : "USD");
  const row = await env.DB.prepare(
    `INSERT INTO assets (user_id, type, symbol, name, quantity, avg_cost, currency, platform, liquidity, emergency, notes)
     VALUES (:uid, ?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10) RETURNING *`,
  )
    .bind(v.type, v.symbol, v.name ?? null, v.quantity, v.avg_cost ?? 0, currency, v.platform ?? null, v.liquidity ?? null, v.emergency ?? 0, v.notes ?? null)
    .first<Asset>();
  return row!;
}

export async function updateAsset(env: Env, id: number, body: unknown): Promise<Asset | null> {
  const v = validateAssetInput(body, true);
  const keys = Object.keys(v);
  if (keys.length === 0) throw new ValidationError("Tidak ada field yang diubah");
  const sets = keys.map((k, i) => `${k} = ?${i + 2}`).join(", ");
  const row = await env.DB.prepare(
    `UPDATE assets SET ${sets}, updated_at = datetime('now') WHERE user_id = :uid AND id = ?1 RETURNING *`,
  )
    .bind(id, ...keys.map((k) => v[k]))
    .first<Asset>();
  return row;
}

export async function deleteAsset(env: Env, id: number): Promise<boolean> {
  await env.DB.prepare("DELETE FROM feed_prices WHERE user_id = :uid AND asset_id = ?1").bind(id).run();
  await env.DB.prepare("DELETE FROM asset_feeds WHERE user_id = :uid AND asset_id = ?1").bind(id).run();
  const r = await env.DB.prepare("DELETE FROM assets WHERE user_id = :uid AND id = ?1").bind(id).run();
  return (r.meta.changes ?? 0) > 0;
}

// ---------- Harga ----------

/** Harga untuk aset milik pengguna: harga pasar bersama, ditimpa harga manual miliknya bila lebih baru. */
export async function getPrices(env: Env): Promise<PriceRow[]> {
  const [market, manual] = await Promise.all([
    env.DB.prepare("SELECT * FROM prices WHERE symbol = 'USDIDR' OR symbol IN (SELECT symbol FROM assets WHERE user_id = :uid) ORDER BY symbol").all<PriceRow>(),
    env.DB.prepare("SELECT symbol, price, currency, 'manual' AS source, fetched_at FROM manual_prices WHERE user_id = :uid").all<PriceRow>(),
  ]);
  const out = new Map(market.results.map((p) => [p.symbol, p]));
  for (const m of manual.results) { const p = out.get(m.symbol); if (!p || m.fetched_at >= p.fetched_at) out.set(m.symbol, m); }
  return [...out.values()].sort((a, b) => a.symbol.localeCompare(b.symbol));
}

export interface RefreshResult {
  updated: string[];
  errors: Record<string, string>;
}

type PricedAsset = { type: AssetType; symbol: string };
type AnyDB = Pick<D1Database, "prepare" | "batch"> | TenantDB;

/** Segarkan harga aset milik satu pengguna; simbol yang baru saja diambil (<60 detik) dilewati. */
export async function refreshPrices(env: Env, f: typeof fetch = fetch): Promise<RefreshResult> {
  const fresh = new Date(Date.now() - 60_000).toISOString();
  const list = (await env.DB.prepare(
    `SELECT DISTINCT a.type, a.symbol FROM assets a LEFT JOIN prices p ON p.symbol = a.symbol
     WHERE a.user_id = :uid AND a.quantity > 0 AND a.type IN ('stock', 'gold') AND (p.fetched_at IS NULL OR p.fetched_at < ?1)`,
  ).bind(fresh).all<PricedAsset>()).results;
  return refreshSymbols(env.DB, list, f);
}

/** Cron: segarkan simbol milik semua pengguna, yang paling lama tidak diperbarui lebih dulu. */
export async function refreshAllPrices(db: D1Database, f: typeof fetch = fetch): Promise<RefreshResult> {
  const list = (await db.prepare(
    `SELECT a.type, a.symbol FROM (SELECT DISTINCT type, symbol FROM assets WHERE quantity > 0 AND type IN ('stock', 'gold') AND symbol <> 'ANTAM') a
     LEFT JOIN prices p ON p.symbol = a.symbol ORDER BY COALESCE(p.fetched_at, '') LIMIT 40`,
  ).all<PricedAsset>()).results;
  return refreshSymbols(db, list, f);
}

async function refreshSymbols(db: AnyDB, assets: PricedAsset[], f: typeof fetch): Promise<RefreshResult> {
  const quotes: PriceQuote[] = [];
  const errors: Record<string, string> = {};
  const collect = async (key: string, p: Promise<PriceQuote>) => {
    try {
      quotes.push(await p);
    } catch (e) {
      errors[key] = (e as Error).message;
    }
  };

  // Kurs dulu; dipakai juga untuk emas spot
  let usdIdr: number | null = null;
  try {
    const q = await fetchUsdIdr(f);
    quotes.push(q);
    usdIdr = q.price;
  } catch (e) {
    errors["USDIDR"] = (e as Error).message;
    const old = await db.prepare("SELECT price FROM prices WHERE symbol = 'USDIDR'").first<{ price: number }>();
    usdIdr = old?.price ?? null;
  }

  const jobs: Promise<void>[] = [];
  // Batas subrequest Workers gratis = 50 per invokasi
  const stocks = assets.filter((a) => a.type === "stock").slice(0, 40);
  for (const a of stocks) jobs.push(collect(a.symbol, fetchYahoo(a.symbol, a.symbol, f)));
  for (const a of assets.filter((a) => a.type === "gold")) {
    // Antam memakai harga manual: Logam Mulia menolak request dari Workers, jadi tidak diambil otomatis
    if (a.symbol === "ANTAM") continue;
    if (a.symbol === "XAU") {
      if (usdIdr) jobs.push(collect("XAU", fetchGoldSpotIdr(usdIdr, f)));
      else errors["XAU"] = "kurs USDIDR belum tersedia";
    } else errors[a.symbol] = "simbol emas tidak dikenal (gunakan ANTAM atau XAU)";
  }
  await Promise.all(jobs);

  if (quotes.length > 0) {
    const now = new Date().toISOString();
    await (db as D1Database).batch(
      quotes.map((q) =>
        (db as D1Database).prepare(
          `INSERT INTO prices (symbol, price, currency, source, fetched_at) VALUES (?1, ?2, ?3, ?4, ?5)
           ON CONFLICT(symbol) DO UPDATE SET price = excluded.price, currency = excluded.currency,
             source = excluded.source, fetched_at = excluded.fetched_at`,
        ).bind(q.symbol, q.price, q.currency, q.source, now),
      ),
    );
  }
  return { updated: quotes.map((q) => q.symbol), errors };
}

// ---------- Valuasi portofolio ----------

export interface Position {
  id: number;
  type: AssetType;
  symbol: string;
  name: string | null;
  quantity: number;
  currency: string;
  avg_cost: number;
  platform: string | null;
  liquidity: string | null;
  emergency: boolean;
  price: number | null;
  price_source: string | null;
  price_fetched_at: string | null;
  value: number | null; // mata uang aset
  cost: number; // mata uang aset
  value_idr: number | null;
  cost_idr: number | null;
  pnl_idr: number | null;
  pnl_pct: number | null;
}

export interface Portfolio {
  usd_idr: number | null;
  total_value_idr: number;
  total_cost_idr: number;
  pnl_idr: number;
  pnl_pct: number | null;
  unpriced: string[];
  positions: Position[];
  generated_at: string;
}

/** Nilai otomatis untuk aset bernilai manual (dari feed harga) dan tambahan modal dari transaksi sesudah feed dibuat. */
export interface ValueOverride { value: number; source: string; fetched_at: string | null; cost_add?: number }

/** PPh 22 buyback emas batangan (ber-NPWP), dipotong bila nilai penjualan di atas Rp10 juta. */
export const GOLD_BUYBACK_TAX = { rate: 0.015, threshold_idr: 10_000_000 };

export function valuePortfolio(assets: Asset[], prices: PriceRow[], now = new Date(), overrides?: Map<number, ValueOverride>): Portfolio {
  const pm = new Map(prices.map((p) => [p.symbol, p]));
  const usdIdr = pm.get("USDIDR")?.price ?? null;
  const toIdr = (amount: number, cur: string): number | null =>
    cur === "IDR" ? amount : cur === "USD" && usdIdr ? amount * usdIdr : null;

  let totalValue = 0;
  const unpriced: string[] = [];

  const positions = assets.map((a): Position => {
    const manual = isManual(a.type);
    const ov = manual ? overrides?.get(a.id) : undefined;
    const p = manual ? null : pm.get(a.symbol) ?? null;
    const price = manual ? 1 : p?.price ?? null;
    // Obligasi/reksa dana: quantity = nilai kini, avg_cost = total modal. Kas: tanpa modal
    const cost = a.type === "cash" ? 0 : manual ? a.avg_cost + (ov?.cost_add ?? 0) : a.quantity * a.avg_cost;
    let value = ov ? ov.value : price === null ? null : a.quantity * price;
    // Mata uang nilai mengikuti sumber harga; kalau tidak ada, mata uang aset
    const valueCur = manual ? a.currency : p?.currency ?? a.currency;
    let valueIdr = value === null ? null : toIdr(value, valueCur);
    // Emas Antam dinilai sebesar uang yang diterima bila dijual: setelah pajak buyback
    const taxed = a.symbol === "ANTAM" && value !== null && valueIdr !== null && valueIdr > GOLD_BUYBACK_TAX.threshold_idr;
    if (taxed) {
      value = value! * (1 - GOLD_BUYBACK_TAX.rate);
      valueIdr = valueIdr! * (1 - GOLD_BUYBACK_TAX.rate);
    }
    const costIdr = toIdr(cost, a.currency);
    if (value === null || valueIdr === null) unpriced.push(a.symbol);
    else totalValue += valueIdr;
    // P&L hanya untuk aset berharga pasar yang punya harga beli
    const pnl = valueIdr !== null && costIdr !== null && cost > 0 ? valueIdr - costIdr : null;
    return {
      id: a.id,
      type: a.type,
      symbol: a.symbol,
      name: a.name,
      quantity: a.quantity,
      currency: a.currency,
      avg_cost: a.avg_cost,
      platform: a.platform ?? null,
      liquidity: a.liquidity ?? null,
      emergency: a.emergency === 1,
      price,
      price_source: ov ? ov.source : taxed ? `${p?.source} · nilai setelah PPh 22 1,5%` : p?.source ?? null,
      price_fetched_at: ov ? ov.fetched_at : p?.fetched_at ?? null,
      value,
      cost,
      value_idr: valueIdr,
      cost_idr: costIdr,
      pnl_idr: pnl,
      pnl_pct: pnl !== null && costIdr ? (pnl / costIdr) * 100 : null,
    };
  });

  // Total modal dan P&L hanya dari posisi non-kas yang punya modal
  const invested = positions.filter((p) => p.type !== "cash" && p.cost > 0 && p.value_idr !== null);
  const investedValue = invested.reduce((s, p) => s + (p.value_idr ?? 0), 0);
  const investedCost = invested.reduce((s, p) => s + (p.cost_idr ?? 0), 0);
  const pnl = investedValue - investedCost;

  return {
    usd_idr: usdIdr,
    total_value_idr: totalValue,
    total_cost_idr: investedCost,
    pnl_idr: pnl,
    pnl_pct: investedCost > 0 ? (pnl / investedCost) * 100 : null,
    unpriced,
    positions,
    generated_at: now.toISOString(),
  };
}

export async function getPortfolio(env: Env): Promise<Portfolio> {
  const [assets, prices, feeds, adds] = await Promise.all([
    listAssets(env), getPrices(env), listFeeds(env),
    // Modal tambahan dari transaksi yang dicatat sesudah feed dibuat (unit feed ikut bertambah)
    env.DB.prepare(
      `SELECT t.asset_id, SUM(CASE WHEN t.side = 'buy' THEN t.amount_idr WHEN t.side = 'sell' THEN -t.amount_idr ELSE 0 END) AS add_idr
       FROM inv_transactions t JOIN asset_feeds f ON f.asset_id = t.asset_id AND f.user_id = t.user_id WHERE t.user_id = :uid AND t.date >= substr(f.created_at, 1, 10) GROUP BY t.asset_id`,
    ).all<{ asset_id: number; add_idr: number }>().then((r) => r.results).catch(() => [] as { asset_id: number; add_idr: number }[]),
  ]);
  const ov: Map<number, ValueOverride> = feedOverrides(feeds);
  for (const r of adds) { const o = ov.get(r.asset_id); if (o) o.cost_add = r.add_idr; }
  return valuePortfolio(assets, prices, new Date(), ov);
}

// ---------- Snapshot harian ----------

export function jakartaDate(now = new Date()): string {
  return new Date(now.getTime() + 7 * 3600_000).toISOString().slice(0, 10);
}

/**
 * Pecah perubahan nilai aset likuid menjadi setoran bersih dan pergerakan harga.
 * Setoran = perubahan (modal investasi + kas), jadi pindahan kas ke investasi saling meniadakan.
 * Hanya memakai snapshot yang menyimpan porsi kas; null bila datanya belum cukup.
 */
export function splitChange(rows: { date: string; total_value_idr: number; total_cost_idr: number; cash_idr?: number | null }[]) {
  const known = rows.filter((r) => r.cash_idr != null);
  if (known.length < 2) return null;
  const a = known[0], b = known[known.length - 1];
  const change = b.total_value_idr - a.total_value_idr;
  const deposit = b.total_cost_idr + b.cash_idr! - (a.total_cost_idr + a.cash_idr!);
  return { from: a.date, change, deposit, market: change - deposit };
}

export async function recordSnapshot(env: Env): Promise<void> {
  const p = await getPortfolio(env);
  // Jangan tulis snapshot kalau ada aset belum berharga (nilai jadi tidak akurat)
  if (p.positions.length === 0 || p.unpriced.length > 0) return;
  await env.DB.prepare(
    `INSERT INTO snapshots (user_id, date, total_value_idr, total_cost_idr, usd_idr, cash_idr) VALUES (:uid, ?1, ?2, ?3, ?4, ?5)
     ON CONFLICT(user_id, date) DO UPDATE SET total_value_idr = excluded.total_value_idr,
       total_cost_idr = excluded.total_cost_idr, usd_idr = excluded.usd_idr, cash_idr = excluded.cash_idr`,
  )
    .bind(jakartaDate(), p.total_value_idr, p.total_cost_idr, p.usd_idr,
      p.positions.filter((x) => x.type === "cash").reduce((s, x) => s + (x.value_idr ?? 0), 0))
    .run();
}

export async function getSnapshots(env: Env, limit = 365) {
  const rows = (
    await env.DB.prepare("SELECT * FROM snapshots WHERE user_id = :uid ORDER BY date DESC LIMIT ?1").bind(limit).all()
  ).results;
  return rows.reverse();
}

/** Harga yang diisi manual (mis. buyback Logam Mulia). Untuk ANTAM ini satu-satunya sumber harga. */
export async function setManualPrice(env: Env, body: any) {
  if (typeof body !== "object" || body === null) throw new ValidationError("Body harus objek");
  const symbol = String(body.symbol ?? "").trim().toUpperCase();
  const price = Number(body.price);
  if (!symbol || symbol.length > 20) throw new ValidationError("symbol wajib diisi");
  if (!Number.isFinite(price) || price <= 0) throw new ValidationError("price harus > 0");
  const a = await env.DB.prepare("SELECT currency FROM assets WHERE user_id = :uid AND UPPER(symbol) = ?1 AND type IN ('gold','stock') LIMIT 1")
    .bind(symbol)
    .first<{ currency: string }>();
  if (!a) throw new ValidationError("Tidak ada aset saham/emas dengan simbol itu");
  const now = new Date().toISOString();
  await env.DB.prepare(
    `INSERT INTO manual_prices (user_id, symbol, price, currency, fetched_at) VALUES (:uid, ?1, ?2, ?3, ?4)
     ON CONFLICT(user_id, symbol) DO UPDATE SET price = excluded.price, currency = excluded.currency, fetched_at = excluded.fetched_at`,
  )
    .bind(symbol, price, a.currency, now)
    .run();
  return { symbol, price, currency: a.currency, source: "manual", fetched_at: now };
}
