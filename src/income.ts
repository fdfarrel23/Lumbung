// Pendapatan pasif: kupon, dividen, bunga yang benar-benar diterima + perkiraan 12 bulan ke depan.
import { addMonths, currentMonth, listBudget } from "./budget.ts";
import { couponDates, feedHistory, listFeeds, type Feed } from "./feeds.ts";
import { averageRoutineExpense } from "./health.ts";
import { getAssumptions } from "./planning.ts";
import { ValidationError, getPortfolio, jakartaDate, type Env } from "./service.ts";

export const INCOME_KINDS = ["coupon", "dividend", "interest", "cashback", "other"] as const;
export interface IncomeEvent { id: number; date: string; asset_id: number | null; symbol: string | null; kind: (typeof INCOME_KINDS)[number]; gross_idr: number; tax_idr: number; notes: string | null }

function validate(body: any) {
  if (typeof body !== "object" || body === null) throw new ValidationError("Body harus objek");
  const date = String(body.date ?? "");
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) throw new ValidationError("date harus YYYY-MM-DD");
  if (!INCOME_KINDS.includes(body.kind)) throw new ValidationError(`kind harus salah satu dari: ${INCOME_KINDS.join(", ")}`);
  const gross = Number(body.gross_idr), tax = Number(body.tax_idr ?? 0);
  if (!Number.isFinite(gross) || gross < 0) throw new ValidationError("gross_idr harus >= 0");
  if (!Number.isFinite(tax) || tax < 0 || tax > gross) throw new ValidationError("tax_idr harus 0..gross_idr");
  const assetId = body.asset_id == null || body.asset_id === "" ? null : Number(body.asset_id);
  if (assetId !== null && !Number.isInteger(assetId)) throw new ValidationError("asset_id tidak valid");
  return { date, kind: body.kind, gross_idr: gross, tax_idr: tax, asset_id: assetId, symbol: body.symbol ? String(body.symbol).slice(0, 30) : null, notes: body.notes ? String(body.notes).slice(0, 300) : null };
}

export async function createIncome(env: Env, body: unknown) {
  const v = validate(body);
  if (v.asset_id && !v.symbol) v.symbol = (await env.DB.prepare("SELECT symbol FROM assets WHERE user_id = :uid AND id = ?1").bind(v.asset_id).first<{ symbol: string }>())?.symbol ?? null;
  return env.DB.prepare("INSERT INTO income_events (user_id, date, kind, gross_idr, tax_idr, asset_id, symbol, notes) VALUES (:uid,?1,?2,?3,?4,?5,?6,?7) RETURNING *")
    .bind(v.date, v.kind, v.gross_idr, v.tax_idr, v.asset_id, v.symbol, v.notes).first<IncomeEvent>();
}
export const deleteIncome = async (env: Env, id: number) =>
  ((await env.DB.prepare("DELETE FROM income_events WHERE user_id = :uid AND id = ?1").bind(id).run()).meta.changes ?? 0) > 0;

/** Kupon yang akan datang dari feed obligasi (sebelum jatuh tempo), bersih setelah pajak. */
export function projectCoupons(feeds: Pick<Feed, "asset_id" | "source" | "nominal_idr" | "coupon_rate" | "coupon_freq" | "maturity_date" | "coupon_tax" | "enabled">[], from: string, to: string) {
  const out: { date: string; asset_id: number; gross_idr: number; tax_idr: number; net_idr: number }[] = [];
  for (const f of feeds) {
    if (!f.enabled || f.source === "nav" || !f.nominal_idr || !f.coupon_rate || !f.coupon_freq || !f.maturity_date) continue;
    for (const d of couponDates(f.maturity_date, f.coupon_freq, from, to)) {
      const gross = (f.nominal_idr * f.coupon_rate) / f.coupon_freq, tax = gross * f.coupon_tax;
      out.push({ date: d, asset_id: f.asset_id, gross_idr: gross, tax_idr: tax, net_idr: gross - tax });
    }
  }
  return out.sort((a, b) => a.date.localeCompare(b.date));
}

/** Imbal hasil tahunan dari riwayat NAB (butuh minimal 14 hari). */
export function annualizedFromHistory(h: { date: string; price: number }[]): number | null {
  if (h.length < 2) return null;
  const a = h[0], b = h[h.length - 1];
  const days = (Date.parse(b.date) - Date.parse(a.date)) / 864e5;
  if (days < 14 || a.price <= 0) return null;
  return Math.pow(b.price / a.price, 365 / days) - 1;
}

export async function getPassiveIncome(env: Env) {
  const today = jakartaDate();
  const month = currentMonth();
  const from12 = addMonths(month, -11) + "-01";
  const until = addMonths(month, 12) + "-01";
  const [rows, feeds, pf, items, a] = await Promise.all([
    env.DB.prepare("SELECT * FROM income_events WHERE user_id = :uid AND date >= ?1 ORDER BY date DESC").bind(addMonths(month, -23) + "-01").all<IncomeEvent>().then((r) => r.results).catch(() => [] as IncomeEvent[]),
    listFeeds(env), getPortfolio(env), listBudget(env), getAssumptions(env),
  ]);
  const routine = averageRoutineExpense(items, month);
  const sym = new Map(pf.positions.map((p) => [p.id, p.symbol]));
  const val = new Map(pf.positions.map((p) => [p.id, p.value_idr ?? 0]));

  // Diterima 12 bulan terakhir per bulan
  const months = Array.from({ length: 12 }, (_, k) => addMonths(month, k - 11));
  const recv = months.map((m) => {
    const r = rows.filter((x) => x.date.startsWith(m));
    return { month: m, net_idr: r.reduce((s, x) => s + x.gross_idr - x.tax_idr, 0), count: r.length };
  });
  const last12 = rows.filter((x) => x.date >= from12);

  // Perkiraan 12 bulan ke depan: kupon + imbal hasil RDPU
  const coupons = projectCoupons(feeds, today, until).map((c) => ({ ...c, symbol: sym.get(c.asset_id) ?? String(c.asset_id) }));
  const navs = await Promise.all(feeds.filter((f) => f.enabled && f.source === "nav").map(async (f) => {
    const g = annualizedFromHistory(await feedHistory(env, f.asset_id, 120));
    const rate = g ?? a.returns.fund.mean;
    const v = val.get(f.asset_id) ?? 0;
    return { asset_id: f.asset_id, symbol: sym.get(f.asset_id) ?? "", value_idr: v, rate, rate_source: g == null ? "asumsi" : "riwayat NAB", yearly_idr: v * rate };
  }));
  const projMonths = Array.from({ length: 12 }, (_, k) => addMonths(month, k + 1));
  const proj = projMonths.map((m) => ({
    month: m,
    coupons_idr: coupons.filter((c) => c.date.startsWith(m)).reduce((s, c) => s + c.net_idr, 0),
    fund_idr: navs.reduce((s, n) => s + n.yearly_idr / 12, 0),
  }));
  const projYear = proj.reduce((s, p) => s + p.coupons_idr + p.fund_idr, 0);
  const recvYear = last12.reduce((s, x) => s + x.gross_idr - x.tax_idr, 0);

  // Kupon yang sudah lewat tapi belum dicatat (45 hari terakhir)
  const pastCoupons = projectCoupons(feeds, addMonths(month, -2) + "-01", today);
  // Hanya kupon sesudah fitur dinyalakan (dan sesudah tanggal beli), supaya tidak menagih riwayat lama
  const startOf = new Map(feeds.map((f) => [f.asset_id, [f.created_at.slice(0, 10), f.purchase_date ?? ""].sort().pop()!]));
  const missing = pastCoupons.filter((c) => c.date >= (startOf.get(c.asset_id) ?? today) && Date.parse(today) - Date.parse(c.date) <= 45 * 864e5 &&
    !rows.some((r) => r.asset_id === c.asset_id && r.kind === "coupon" && Math.abs(Date.parse(r.date) - Date.parse(c.date)) <= 7 * 864e5))
    .map((c) => ({ ...c, symbol: sym.get(c.asset_id) ?? "" }));

  return {
    today,
    received_months: recv,
    received_12m_idr: recvYear,
    events: rows.slice(0, 50),
    projected_months: proj,
    projected_12m_idr: projYear,
    upcoming_coupons: coupons,
    funds: navs,
    missing_coupons: missing,
    routine_expense_idr: Math.round(routine),
    coverage_pct: routine > 0 ? (projYear / 12 / routine) * 100 : null,
    note: "Kupon dihitung dari nominal × kupon ÷ frekuensi, dipotong pajak final (default 10%). Imbal hasil RDPU sudah tercermin di NAB, tidak dibayarkan tunai; dihitung dari riwayat NAB bila sudah ada, kalau belum memakai asumsi.",
  };
}
