import { addMonths, checkMonth, currentMonth } from "./budget.ts";
import { ValidationError, getPortfolio, jakartaDate, type Env } from "./service.ts";

export interface FixedAsset {
  id: number;
  name: string;
  purchase_date: string;
  cost_idr: number;
  reference_idr: number;
  rate_year1: number;
  rate_after: number;
  notes: string | null;
}

export interface Liability {
  id: number;
  name: string;
  balance_idr: number;
  monthly_payment_idr: number;
  end_month: string | null;
  notes: string | null;
}

/**
 * Nilai setelah `years` tahun sejak dibeli: susut saldo menurun.
 * Tahun pertama memakai rate_year1, tahun berikutnya rate_after (pro-rata bulanan secara geometris).
 */
export function depreciatedValue(reference: number, rate1: number, rate2: number, years: number): number {
  const t = Math.max(years, 0);
  const v = reference * Math.pow(1 - rate1, Math.min(t, 1)) * Math.pow(1 - rate2, Math.max(t - 1, 0));
  return Math.round(v);
}

export function yearsBetween(from: string, to: string): number {
  return (Date.parse(to) - Date.parse(from)) / (365.25 * 86400000);
}

const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
const num = (v: unknown, field: string, min = 0, max = Infinity) => {
  const n = Number(v);
  if (!Number.isFinite(n) || n < min || n > max) throw new ValidationError(`${field} harus berupa angka ${min}..${max === Infinity ? "" : max}`);
  return n;
};

function validateFixed(body: any, partial: boolean) {
  if (typeof body !== "object" || body === null) throw new ValidationError("Body harus objek");
  const out: Record<string, unknown> = {};
  if (!partial || body.name !== undefined) {
    const n = typeof body.name === "string" ? body.name.trim() : "";
    if (!n || n.length > 80) throw new ValidationError("name wajib diisi (maks 80 karakter)");
    out.name = n;
  }
  if (!partial || body.purchase_date !== undefined) {
    const d = String(body.purchase_date ?? "");
    if (!DATE_RE.test(d) || Number.isNaN(Date.parse(d))) throw new ValidationError("purchase_date harus format YYYY-MM-DD");
    out.purchase_date = d;
  }
  if (!partial || body.cost_idr !== undefined) out.cost_idr = num(body.cost_idr, "cost_idr");
  if (!partial || body.reference_idr !== undefined) out.reference_idr = num(body.reference_idr, "reference_idr");
  if (!partial || body.rate_year1 !== undefined) out.rate_year1 = num(body.rate_year1, "rate_year1", 0, 0.95);
  if (!partial || body.rate_after !== undefined) out.rate_after = num(body.rate_after, "rate_after", 0, 0.95);
  if (body.notes !== undefined) out.notes = body.notes === null || body.notes === "" ? null : String(body.notes).slice(0, 800);
  return out;
}

function validateLiab(body: any, partial: boolean) {
  if (typeof body !== "object" || body === null) throw new ValidationError("Body harus objek");
  const out: Record<string, unknown> = {};
  if (!partial || body.name !== undefined) {
    const n = typeof body.name === "string" ? body.name.trim() : "";
    if (!n || n.length > 80) throw new ValidationError("name wajib diisi (maks 80 karakter)");
    out.name = n;
  }
  if (!partial || body.balance_idr !== undefined) out.balance_idr = num(body.balance_idr, "balance_idr");
  if (body.monthly_payment_idr !== undefined) out.monthly_payment_idr = num(body.monthly_payment_idr, "monthly_payment_idr");
  if (body.end_month !== undefined) out.end_month = body.end_month === null || body.end_month === "" ? null : checkMonth(body.end_month, "end_month");
  if (body.notes !== undefined) out.notes = body.notes === null || body.notes === "" ? null : String(body.notes).slice(0, 800);
  return out;
}

async function insert(env: Env, table: string, v: Record<string, unknown>) {
  const keys = Object.keys(v);
  const sql = `INSERT INTO ${table} (user_id, ${keys.join(", ")}) VALUES (:uid, ${keys.map((_, i) => "?" + (i + 1)).join(", ")}) RETURNING *`;
  return env.DB.prepare(sql).bind(...keys.map((k) => v[k])).first();
}
async function update(env: Env, table: string, id: number, v: Record<string, unknown>) {
  const keys = Object.keys(v);
  if (!keys.length) throw new ValidationError("Tidak ada field yang diubah");
  const sets = keys.map((k, i) => `${k} = ?${i + 2}`).join(", ");
  return env.DB.prepare(`UPDATE ${table} SET ${sets}, updated_at = datetime('now') WHERE user_id = :uid AND id = ?1 RETURNING *`).bind(id, ...keys.map((k) => v[k])).first();
}
const remove = async (env: Env, table: string, id: number) =>
  ((await env.DB.prepare(`DELETE FROM ${table} WHERE user_id = :uid AND id = ?1`).bind(id).run()).meta.changes ?? 0) > 0;

export const createFixedAsset = (env: Env, body: unknown) => insert(env, "fixed_assets", validateFixed(body, false));
export const updateFixedAsset = (env: Env, id: number, body: unknown) => update(env, "fixed_assets", id, validateFixed(body, true));
export const deleteFixedAsset = (env: Env, id: number) => remove(env, "fixed_assets", id);
export const createLiability = (env: Env, body: unknown) => insert(env, "liabilities", validateLiab(body, false));
export const updateLiability = (env: Env, id: number, body: unknown) => update(env, "liabilities", id, validateLiab(body, true));
export const deleteLiability = (env: Env, id: number) => remove(env, "liabilities", id);

/** Nilai aset tetap sekarang dan jadwal tahunan ke depan (tanggal ulang tahun pembelian). */
export function fixedAssetView(a: FixedAsset, today: string, horizonYears = 5) {
  const age = yearsBetween(a.purchase_date, today);
  const current = depreciatedValue(a.reference_idr, a.rate_year1, a.rate_after, age);
  const schedule = Array.from({ length: horizonYears + 1 }, (_, k) => {
    const d = new Date(Date.parse(a.purchase_date) + k * 365.25 * 86400000);
    return { year: k, date: d.toISOString().slice(0, 10), value_idr: depreciatedValue(a.reference_idr, a.rate_year1, a.rate_after, k) };
  });
  return {
    ...a,
    age_years: Math.max(age, 0),
    current_value_idr: current,
    loss_vs_cost_idr: current - a.cost_idr,
    schedule,
  };
}

/** Kekayaan bersih: aset likuid (portofolio) + aset tetap - liabilitas. Target memakai nilai likuid saja. */
export async function getNetWorth(env: Env) {
  const [pf, fixed, liabs, retire] = await Promise.all([
    getPortfolio(env),
    env.DB.prepare("SELECT * FROM fixed_assets WHERE user_id = :uid ORDER BY purchase_date, id").all<FixedAsset>(),
    env.DB.prepare("SELECT * FROM liabilities WHERE user_id = :uid ORDER BY id").all<Liability>(),
    // Saldo JHT/JP (aset terkunci) dari tabel proteksi; kosong bila belum dicatat
    env.DB.prepare("SELECT name, kind, balance_idr FROM protections WHERE user_id = :uid AND kind IN ('jht','jp') AND balance_idr > 0")
      .all<{ name: string; kind: string; balance_idr: number }>()
      .then((r) => r.results)
      .catch(() => [] as { name: string; kind: string; balance_idr: number }[]),
  ]);
  const retireTotal = retire.reduce((s, r) => s + r.balance_idr, 0);
  const today = jakartaDate();
  const fixedViews = fixed.results.map((a) => fixedAssetView(a, today));
  const fixedTotal = fixedViews.reduce((s, a) => s + a.current_value_idr, 0);
  const liabTotal = liabs.results.reduce((s, l) => s + l.balance_idr, 0);
  return {
    as_of: today,
    liquid_idr: pf.total_value_idr,
    fixed_assets_idr: fixedTotal,
    liabilities_idr: liabTotal,
    retirement_idr: retireTotal,
    retirement: retire,
    net_worth_idr: pf.total_value_idr + fixedTotal + retireTotal - liabTotal,
    fixed_assets: fixedViews,
    liabilities: liabs.results.map((l) => ({
      ...l,
      months_left: l.end_month ? Math.max(0, (Number(l.end_month.slice(0, 4)) * 12 + Number(l.end_month.slice(5)) - (Number(currentMonth().slice(0, 4)) * 12 + Number(currentMonth().slice(5)))) + 1) : null,
    })),
    note: "Nilai aset tetap adalah perkiraan susut saldo menurun, bukan harga pasar. Target keuangan dihitung dari aset likuid saja, tidak termasuk aset tetap, saldo BPJS (JHT/JP), dan liabilitas.",
  };
}
export { addMonths };
