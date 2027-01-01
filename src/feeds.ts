// Harga otomatis untuk aset bernilai manual (reksa dana, obligasi). Baris aset tidak pernah diubah:
// nilai otomatis dihitung saat valuasi dari unit/nominal di asset_feeds dan harga terakhir yang diambil.
import type { TenantStatement } from "./db.ts";
import { ValidationError, jakartaDate, type Env } from "./service.ts";

export const FEED_SOURCES = ["nav", "bond_price", "par"] as const;
export type FeedSource = (typeof FEED_SOURCES)[number];

export interface Feed {
  asset_id: number;
  source: FeedSource;
  code: string | null;
  units: number | null;
  nominal_idr: number | null;
  coupon_rate: number | null;
  coupon_freq: number | null;
  maturity_date: string | null;
  /** Bunga berjalan dihitung sejak tanggal ini bila lebih baru dari kupon terakhir (sama seperti tampilan Bibit). */
  purchase_date: string | null;
  coupon_tax: number;
  enabled: number;
  last_price: number | null;
  last_date: string | null;
  last_source: string | null;
  last_error: string | null;
  checked_at: string | null;
  created_at: string;
}

const MON: Record<string, number> = {
  jan: 1, januari: 1, january: 1, feb: 2, februari: 2, february: 2, mar: 3, maret: 3, march: 3, apr: 4, april: 4, mei: 5, may: 5,
  jun: 6, juni: 6, june: 6, jul: 7, juli: 7, july: 7, agu: 8, agt: 8, ags: 8, agustus: 8, aug: 8, august: 8, sep: 9, sept: 9, september: 9,
  okt: 10, oktober: 10, oct: 10, october: 10, nov: 11, november: 11, nop: 11, des: 12, desember: 12, dec: 12, december: 12,
};
const pad = (n: number) => String(n).padStart(2, "0");
export function parseIdDate(d: string, m: string, y: string): string | null {
  const mm = MON[m.toLowerCase().replace(/\.$/, "")];
  return mm ? `${y}-${pad(mm)}-${pad(Number(d))}` : null;
}
const text = (html: string) =>
  html.replace(/<script[\s\S]*?<\/script>|<style[\s\S]*?<\/style>/gi, " ").replace(/<[^>]+>/g, " ").replace(/&nbsp;/g, " ").replace(/\s+/g, " ");

/** NAB terakhir dari halaman produk reksa dana pusatdata.kontan.co.id (tabel urut lama ke baru). */
export function parseKontanNav(html: string): { date: string; price: number } {
  const t = text(html);
  const re = /(\d{1,2}) ([A-Za-z]+) (\d{4}) \|? ?(-?\d+(?:\.\d+)?) \|? ?(\d+(?:\.\d+)?) \|? ?(\d+\.\d{4,})/g;
  let last: { date: string; price: number } | null = null;
  for (const m of t.matchAll(re)) {
    const d = parseIdDate(m[1], m[2], m[3]);
    const p = Number(m[5]);
    if (d && p > 0 && (!last || d >= last.date)) last = { date: d, price: p };
  }
  if (!last) throw new Error("NAB tidak ditemukan di halaman");
  return last;
}

// ---------- Kupon ----------

const addMonthsDate = (iso: string, n: number) => {
  const [y, m, d] = iso.split("-").map(Number);
  const t = y * 12 + (m - 1) + n;
  const yy = Math.floor(t / 12), mm = (t % 12) + 1;
  const last = new Date(Date.UTC(yy, mm, 0)).getUTCDate();
  return `${yy}-${pad(mm)}-${pad(Math.min(d, last))}`;
};

/** Tanggal kupon dari jatuh tempo mundur per periode, dalam rentang [from, to]. */
export function couponDates(maturity: string, freq: number, from: string, to: string): string[] {
  const step = 12 / freq;
  const out: string[] = [];
  for (let k = 0; k < 600; k++) {
    const d = addMonthsDate(maturity, -k * step);
    if (d < from) break;
    if (d <= to) out.push(d);
  }
  return out.reverse();
}

/** Bunga berjalan sejak kupon terakhir (actual/actual per periode). */
export function accruedInterest(nominal: number, rate: number, freq: number, maturity: string, today: string, since?: string | null): number {
  if (today >= maturity) return 0;
  const step = 12 / freq;
  let next = maturity;
  for (let k = 1; k < 600; k++) {
    const p = addMonthsDate(maturity, -k * step);
    if (p <= today) {
      const start = since && since > p && since <= today ? since : p;
      const days = (Date.parse(today) - Date.parse(start)) / 864e5, per = (Date.parse(next) - Date.parse(p)) / 864e5;
      return (nominal * rate / freq) * (days / per);
    }
    next = p;
  }
  return 0;
}

/** Nilai aset dari feed. null bila belum ada harga. */
export function feedValue(f: Feed, today: string): number | null {
  if (!f.enabled) return null;
  if (f.source === "nav") return f.units != null && f.last_price ? f.units * f.last_price : null;
  if (f.source === "par") return f.nominal_idr ?? null;
  if (f.nominal_idr == null || !f.last_price) return null;
  const acc = f.coupon_rate && f.coupon_freq && f.maturity_date ? accruedInterest(f.nominal_idr, f.coupon_rate, f.coupon_freq, f.maturity_date, today, f.purchase_date) : 0;
  // Bunga berjalan dihitung bersih setelah pajak kupon (sama seperti Bibit)
  return (f.nominal_idr * f.last_price) / 100 + acc * (1 - (f.coupon_tax ?? 0));
}

export const SOURCE_LABEL: Record<FeedSource, string> = { nav: "NAB reksa dana", bond_price: "harga obligasi", par: "nilai nominal" };

export interface FeedOverride { value: number; source: string; fetched_at: string | null }
export function feedOverrides(feeds: Feed[], today = jakartaDate()): Map<number, FeedOverride> {
  const m = new Map<number, FeedOverride>();
  for (const f of feeds) {
    const v = feedValue(f, today);
    if (v == null) continue;
    m.set(f.asset_id, {
      value: v,
      source: f.source === "par" ? "nilai nominal" : `${SOURCE_LABEL[f.source]} ${f.last_date ?? ""}`.trim() + (f.source === "bond_price" ? " + bunga berjalan" : ""),
      fetched_at: f.source === "par" ? null : f.checked_at,
    });
  }
  return m;
}

// ---------- Penyimpanan ----------

export async function listFeeds(env: Env): Promise<Feed[]> {
  try { return (await env.DB.prepare("SELECT * FROM asset_feeds WHERE user_id = :uid").all<Feed>()).results; } catch { return []; }
}

export function validateFeed(body: any) {
  if (typeof body !== "object" || body === null) throw new ValidationError("Body harus objek");
  if (!FEED_SOURCES.includes(body.source)) throw new ValidationError("source harus nav, bond_price, atau par");
  const n = (k: string, min = 0, max = Infinity) => {
    if (body[k] === undefined || body[k] === null || body[k] === "") return null;
    const v = Number(body[k]);
    if (!Number.isFinite(v) || v < min || v > max) throw new ValidationError(`${k} tidak valid`);
    return v;
  };
  const out: Record<string, unknown> = {
    source: body.source,
    code: body.code ? String(body.code).trim().slice(0, 40) : null,
    units: n("units"), nominal_idr: n("nominal_idr"), coupon_rate: n("coupon_rate", 0, 0.99), coupon_freq: n("coupon_freq", 1, 12),
    maturity_date: body.maturity_date ? String(body.maturity_date) : null,
    purchase_date: body.purchase_date ? String(body.purchase_date) : null,
    coupon_tax: n("coupon_tax", 0, 0.5) ?? 0.1,
    enabled: body.enabled === false || body.enabled === 0 ? 0 : 1,
  };
  for (const k of ["maturity_date", "purchase_date"]) if (out[k] && !/^\d{4}-\d{2}-\d{2}$/.test(out[k] as string)) throw new ValidationError(`${k} harus YYYY-MM-DD`);
  if (out.coupon_freq != null && ![1, 2, 4, 12].includes(out.coupon_freq as number)) throw new ValidationError("coupon_freq harus 1, 2, 4, atau 12");
  if (out.source === "nav" && (!out.code || out.units == null)) throw new ValidationError("Reksa dana butuh kode produk dan jumlah unit");
  if (out.source === "bond_price" && (!out.code || out.nominal_idr == null)) throw new ValidationError("Obligasi butuh seri dan nominal");
  if (out.source === "par" && out.nominal_idr == null) throw new ValidationError("Nilai nominal wajib diisi");
  return out;
}

export async function upsertFeed(env: Env, assetId: number, body: unknown) {
  const a = await env.DB.prepare("SELECT id FROM assets WHERE user_id = :uid AND id = ?1").bind(assetId).first();
  if (!a) throw new ValidationError("Aset tidak ditemukan");
  const v = validateFeed(body);
  // Harga obligasi (%) yang diisi manual
  if (body && (body as any).price != null && (body as any).price !== "") {
    const pr = Number((body as any).price);
    if (!Number.isFinite(pr) || pr < 50 || pr > 150) throw new ValidationError("Harga obligasi harus dalam persen, mis. 97.2");
    const d = (body as any).price_date && /^\d{4}-\d{2}-\d{2}$/.test((body as any).price_date) ? (body as any).price_date : jakartaDate();
    Object.assign(v, { last_price: pr, last_date: d, last_source: "diisi manual", last_error: null });
  }
  const keys = Object.keys(v);
  await env.DB.prepare(
    `INSERT INTO asset_feeds (user_id, asset_id, ${keys.join(", ")}) VALUES (:uid, ?1, ${keys.map((_, i) => "?" + (i + 2)).join(", ")})
     ON CONFLICT(asset_id) DO UPDATE SET ${keys.map((k) => `${k} = excluded.${k}`).join(", ")}, checked_at = NULL, updated_at = datetime('now')`,
  ).bind(assetId, ...keys.map((k) => v[k])).run();
  if (v.last_price != null) await env.DB.prepare("INSERT INTO feed_prices (user_id, asset_id, date, price) VALUES (:uid, ?1, ?2, ?3) ON CONFLICT(asset_id, date) DO UPDATE SET price = excluded.price").bind(assetId, v.last_date, v.last_price).run();
  if (v.source === "nav") await refreshFeeds(env, fetch, { force: true, only: assetId });
  return env.DB.prepare("SELECT * FROM asset_feeds WHERE user_id = :uid AND asset_id = ?1").bind(assetId).first<Feed>();
}

export async function deleteFeed(env: Env, assetId: number) {
  await env.DB.prepare("DELETE FROM feed_prices WHERE user_id = :uid AND asset_id = ?1").bind(assetId).run();
  return ((await env.DB.prepare("DELETE FROM asset_feeds WHERE user_id = :uid AND asset_id = ?1").bind(assetId).run()).meta.changes ?? 0) > 0;
}

/** Tambah/kurangi unit atau nominal feed (dipanggil saat transaksi beli/jual dicatat). */
export async function adjustFeedUnits(env: Env, assetId: number, delta: number) {
  const f = await env.DB.prepare("SELECT source FROM asset_feeds WHERE user_id = :uid AND asset_id = ?1").bind(assetId).first<{ source: FeedSource }>();
  if (!f || !delta) return false;
  const col = f.source === "nav" ? "units" : "nominal_idr";
  await env.DB.prepare(`UPDATE asset_feeds SET ${col} = MAX(COALESCE(${col}, 0) + ?2, 0), updated_at = datetime('now') WHERE user_id = :uid AND asset_id = ?1`).bind(assetId, delta).run();
  return true;
}

// ---------- Ambil harga ----------

const UA = { "User-Agent": "Mozilla/5.0 (compatible; personal-finance-app/1.0)", Accept: "text/html,application/xhtml+xml" };

async function getHtml(url: string, f: typeof fetch) {
  const r = await f(url, { headers: UA, cf: { cacheTtl: 1800 } } as RequestInit);
  if (!r.ok) throw new Error(`HTTP ${r.status}`);
  return r.text();
}

type DueFeed = { asset_id: number; user_id?: number; code: string | null };

async function fetchNav(code: string | null, f: typeof fetch) {
  return parseKontanNav(await getHtml(`https://pusatdata.kontan.co.id/amp/reksadana/produk/${encodeURIComponent(code ?? "")}/x`, f));
}
const NAV_SRC = "pusatdata.kontan.co.id";

/**
 * Ambil NAB untuk feed milik satu pengguna yang sudah lebih dari `maxAgeH` jam sejak dicek.
 * Obligasi pasar: harga % diisi manual (sumber publik hanya memuat lewat JavaScript).
 */
export async function refreshFeeds(env: Env, f: typeof fetch = fetch, opts: { force?: boolean; only?: number; maxAgeH?: number } = {}) {
  const cutoff = new Date(Date.now() - (opts.maxAgeH ?? 4) * 3600_000).toISOString();
  const due = (await listFeeds(env)).filter((x) => x.enabled && x.source === "nav" && (!opts.only || x.asset_id === opts.only) && (opts.force || !x.checked_at || x.checked_at < cutoff)).slice(0, 20);
  const errors: Record<string, string> = {}, now = new Date().toISOString();
  const stmts: TenantStatement[] = [];
  for (const x of due) {
    try {
      const q = await fetchNav(x.code, f);
      stmts.push(env.DB.prepare("UPDATE asset_feeds SET last_price = ?2, last_date = ?3, last_source = ?4, last_error = NULL, checked_at = ?5 WHERE user_id = :uid AND asset_id = ?1").bind(x.asset_id, q.price, q.date, NAV_SRC, now));
      stmts.push(env.DB.prepare("INSERT INTO feed_prices (user_id, asset_id, date, price) VALUES (:uid, ?1, ?2, ?3) ON CONFLICT(asset_id, date) DO UPDATE SET price = excluded.price").bind(x.asset_id, q.date, q.price));
    } catch (e) {
      errors[String(x.code ?? x.asset_id)] = (e as Error).message;
      stmts.push(env.DB.prepare("UPDATE asset_feeds SET last_error = ?2, checked_at = ?3 WHERE user_id = :uid AND asset_id = ?1").bind(x.asset_id, (e as Error).message.slice(0, 200), now));
    }
  }
  if (stmts.length) await env.DB.batch(stmts);
  return { checked: due.length, errors };
}

/** Cron: NAB untuk semua pengguna. Satu kode produk diambil sekali lalu dipakai oleh semua pemiliknya. */
export async function refreshAllFeeds(db: D1Database, f: typeof fetch = fetch) {
  const cutoff = new Date(Date.now() - 4 * 3600_000).toISOString();
  const codes = (await db.prepare("SELECT code, MIN(COALESCE(checked_at, '')) AS c FROM asset_feeds WHERE enabled = 1 AND source = 'nav' GROUP BY code HAVING c < ?1 ORDER BY c LIMIT 5").bind(cutoff).all<DueFeed>()).results;
  const errors: Record<string, string> = {}, now = new Date().toISOString();
  for (const { code } of codes) {
    try {
      const q = await fetchNav(code, f);
      await db.batch([
        db.prepare("UPDATE asset_feeds SET last_price = ?2, last_date = ?3, last_source = ?4, last_error = NULL, checked_at = ?5 WHERE source = 'nav' AND enabled = 1 AND code = ?1").bind(code, q.price, q.date, NAV_SRC, now),
        db.prepare("INSERT INTO feed_prices (user_id, asset_id, date, price) SELECT user_id, asset_id, ?2, ?3 FROM asset_feeds WHERE source = 'nav' AND enabled = 1 AND code = ?1 ON CONFLICT(asset_id, date) DO UPDATE SET price = excluded.price").bind(code, q.date, q.price),
      ]);
    } catch (e) {
      errors[String(code)] = (e as Error).message;
      await db.prepare("UPDATE asset_feeds SET last_error = ?2, checked_at = ?3 WHERE source = 'nav' AND code = ?1").bind(code, (e as Error).message.slice(0, 200), now).run();
    }
  }
  return { checked: codes.length, errors };
}

export async function feedHistory(env: Env, assetId: number, days = 400) {
  return (await env.DB.prepare("SELECT date, price FROM feed_prices WHERE user_id = :uid AND asset_id = ?1 AND date >= date('now', ?2) ORDER BY date").bind(assetId, `-${days} days`).all<{ date: string; price: number }>()).results;
}
