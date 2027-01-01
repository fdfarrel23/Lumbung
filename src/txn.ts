// Transaksi investasi & biayanya: biaya platform, pajak, dan selisih kurs saat membeli saham AS.
import { adjustFeedUnits } from "./feeds.ts";
import { ValidationError, getPortfolio, type Env } from "./service.ts";

export const SIDES = ["buy", "sell", "topup", "withdraw"] as const;
export interface Txn {
  id: number; date: string; asset_id: number | null; symbol: string | null; platform: string | null; side: (typeof SIDES)[number];
  amount_idr: number; units: number | null; usd_amount: number | null; fx_mid: number | null; fee_idr: number; tax_idr: number; notes: string | null;
}

/** Perkiraan biaya tahunan produk (expense ratio) yang sudah terpotong di harga. */
export const EXPENSE_RATIO: Record<string, number> = { SPY: 0.000945, QQQ: 0.002, VOO: 0.0003, IVV: 0.0003, VTI: 0.0003 };

/**
 * Biaya satu transaksi. Untuk pembelian berdolar: semua rupiah yang keluar dikurangi nilai dolar yang
 * diterima (pada kurs tengah) = biaya total; sisanya setelah biaya eksplisit = selisih kurs.
 */
export function txnCost(t: Pick<Txn, "amount_idr" | "usd_amount" | "fx_mid" | "fee_idr" | "tax_idr" | "side">) {
  if (t.usd_amount != null && t.fx_mid && (t.side === "buy" || t.side === "topup")) {
    const total = Math.max(0, t.amount_idr - t.usd_amount * t.fx_mid);
    const spread = Math.max(0, total - t.fee_idr - t.tax_idr);
    return { fee_idr: t.fee_idr, tax_idr: t.tax_idr, fx_spread_idr: spread, total_idr: t.fee_idr + t.tax_idr + spread };
  }
  if (t.usd_amount != null && t.fx_mid && (t.side === "sell" || t.side === "withdraw")) {
    const total = Math.max(0, t.usd_amount * t.fx_mid - t.amount_idr);
    const spread = Math.max(0, total - t.fee_idr - t.tax_idr);
    return { fee_idr: t.fee_idr, tax_idr: t.tax_idr, fx_spread_idr: spread, total_idr: t.fee_idr + t.tax_idr + spread };
  }
  return { fee_idr: t.fee_idr, tax_idr: t.tax_idr, fx_spread_idr: 0, total_idr: t.fee_idr + t.tax_idr };
}

function validate(body: any) {
  if (typeof body !== "object" || body === null) throw new ValidationError("Body harus objek");
  const date = String(body.date ?? "");
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) throw new ValidationError("date harus YYYY-MM-DD");
  if (!SIDES.includes(body.side)) throw new ValidationError("side harus buy, sell, topup, atau withdraw");
  const num = (k: string, opt = true) => {
    if (body[k] === undefined || body[k] === null || body[k] === "") { if (opt) return null; throw new ValidationError(`${k} wajib`); }
    const v = Number(body[k]);
    if (!Number.isFinite(v) || v < 0) throw new ValidationError(`${k} harus >= 0`);
    return v;
  };
  const assetId = body.asset_id == null || body.asset_id === "" ? null : Number(body.asset_id);
  if (assetId !== null && !Number.isInteger(assetId)) throw new ValidationError("asset_id tidak valid");
  const fx = num("fx_mid");
  if (fx !== null && fx <= 0) throw new ValidationError("fx_mid harus > 0");
  return {
    date, side: body.side, asset_id: assetId, symbol: body.symbol ? String(body.symbol).slice(0, 30) : null,
    platform: body.platform ? String(body.platform).slice(0, 40) : null, amount_idr: num("amount_idr", false)!,
    units: num("units"), usd_amount: num("usd_amount"), fx_mid: fx, fee_idr: num("fee_idr") ?? 0, tax_idr: num("tax_idr") ?? 0,
    notes: body.notes ? String(body.notes).slice(0, 300) : null,
  };
}

export async function createTxn(env: Env, body: unknown, opts: { adjustUnits?: boolean } = {}) {
  const v = validate(body);
  if (v.asset_id) {
    const a = await env.DB.prepare("SELECT symbol, platform FROM assets WHERE user_id = :uid AND id = ?1").bind(v.asset_id).first<{ symbol: string; platform: string | null }>();
    if (!a) throw new ValidationError("Aset tidak ditemukan");
    v.symbol ??= a.symbol; v.platform ??= a.platform;
  }
  if (v.usd_amount != null && v.fx_mid == null) v.fx_mid = (await env.DB.prepare("SELECT price FROM prices WHERE symbol = 'USDIDR'").first<{ price: number }>())?.price ?? null;
  const keys = Object.keys(v) as (keyof typeof v)[];
  const row = await env.DB.prepare(`INSERT INTO inv_transactions (user_id, ${keys.join(", ")}) VALUES (:uid, ${keys.map((_, i) => "?" + (i + 1)).join(", ")}) RETURNING *`)
    .bind(...keys.map((k) => v[k])).first<Txn>();
  // Unit reksa dana / nominal obligasi di feed harga otomatis ikut berubah
  let adjusted = false;
  if (opts.adjustUnits !== false && v.asset_id && v.units) adjusted = await adjustFeedUnits(env, v.asset_id, v.side === "sell" ? -v.units : v.side === "buy" ? v.units : 0);
  return { ...row, feed_adjusted: adjusted };
}

export async function deleteTxn(env: Env, id: number) {
  const t = await env.DB.prepare("SELECT * FROM inv_transactions WHERE user_id = :uid AND id = ?1").bind(id).first<Txn>();
  if (!t) return false;
  if (t.asset_id && t.units) await adjustFeedUnits(env, t.asset_id, t.side === "sell" ? t.units : t.side === "buy" ? -t.units : 0);
  await env.DB.prepare("DELETE FROM inv_transactions WHERE user_id = :uid AND id = ?1").bind(id).run();
  return true;
}

export async function getFees(env: Env) {
  const [rows, pf] = await Promise.all([
    env.DB.prepare("SELECT * FROM inv_transactions WHERE user_id = :uid ORDER BY date DESC, id DESC").all<Txn>().then((r) => r.results).catch(() => [] as Txn[]),
    getPortfolio(env),
  ]);
  const withCost = rows.map((t) => ({ ...t, cost: txnCost(t) }));
  const agg = (list: typeof withCost) => {
    const flow = list.filter((t) => t.side === "buy" || t.side === "topup").reduce((s, t) => s + t.amount_idr, 0);
    const c = list.reduce((s, t) => ({ fee: s.fee + t.cost.fee_idr, tax: s.tax + t.cost.tax_idr, fx: s.fx + t.cost.fx_spread_idr }), { fee: 0, tax: 0, fx: 0 });
    const total = c.fee + c.tax + c.fx;
    return { count: list.length, invested_idr: flow, fee_idr: c.fee, tax_idr: c.tax, fx_spread_idr: c.fx, total_idr: total, pct_of_invested: flow > 0 ? (total / flow) * 100 : null };
  };
  const years = [...new Set(withCost.map((t) => t.date.slice(0, 4)))].sort().reverse();
  const platforms = [...new Set(withCost.map((t) => t.platform ?? "Lainnya"))];
  const etf = pf.positions.filter((p) => EXPENSE_RATIO[p.symbol] && p.value_idr).map((p) => ({ symbol: p.symbol, ratio: EXPENSE_RATIO[p.symbol], value_idr: p.value_idr!, yearly_idr: p.value_idr! * EXPENSE_RATIO[p.symbol] }));
  const fxTx = withCost.filter((t) => t.usd_amount && t.fx_mid && (t.side === "buy" || t.side === "topup") && t.amount_idr > 0);
  const avgSpreadPct = fxTx.length ? (fxTx.reduce((s, t) => s + t.cost.fx_spread_idr / t.amount_idr, 0) / fxTx.length) * 100 : null;
  return {
    total: agg(withCost),
    by_year: years.map((y) => ({ year: y, ...agg(withCost.filter((t) => t.date.startsWith(y))) })),
    by_platform: platforms.map((p) => ({ platform: p, ...agg(withCost.filter((t) => (t.platform ?? "Lainnya") === p)) })).sort((a, b) => b.total_idr - a.total_idr),
    transactions: withCost.slice(0, 100),
    etf_expense: etf,
    etf_expense_yearly_idr: etf.reduce((s, e) => s + e.yearly_idr, 0),
    avg_fx_spread_pct: avgSpreadPct,
    usd_idr: pf.usd_idr,
    note: "Selisih kurs = rupiah yang keluar dikurangi nilai dolar yang diterima pada kurs tengah, dikurangi biaya yang tertulis. Kurs tengah otomatis memakai kurs terakhir di aplikasi bila tidak diisi. Biaya ETF tahunan sudah terpotong dari harga, tidak ditagih terpisah.",
  };
}
