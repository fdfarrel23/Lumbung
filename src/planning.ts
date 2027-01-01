// Perencanaan keuangan: target alokasi, goals, insight, dan forecasting skenario.
// Semua hitungan berbasis asumsi yang bisa diubah pengguna. Ini alat bantu analisis,
// bukan prediksi dan bukan saran beli/jual instrumen tertentu.
import { addMonths, currentMonth, getActuals, incomeSchedule, investSchedule, listBudget, resolveMonth, type BudgetItem } from "./budget.ts";
import { getPeriod } from "./period.ts";
import { ASSET_TYPES, ValidationError, getPortfolio, type AssetType, type Env, type Portfolio } from "./service.ts";

const TYPES: AssetType[] = ASSET_TYPES;
const LABEL: Record<AssetType, string> = { stock: "Saham", gold: "Emas", cash: "Kas", bond: "Obligasi/SBN", fund: "Reksa dana/RDPU" };
const zero = (): Record<AssetType, number> => Object.fromEntries(TYPES.map((t) => [t, 0])) as Record<AssetType, number>;

export interface Assumptions {
  /** Imbal hasil tahunan rata-rata dan volatilitas per jenis aset (desimal, 0.10 = 10%) */
  returns: Record<AssetType, { mean: number; vol: number }>;
  inflation: number;
  /** Kenaikan gaji per tahun (desimal). 0 = gaji dianggap tetap. */
  salary_growth: number;
  /** Porsi kenaikan gaji yang ikut diinvestasikan (0..1). */
  raise_invest_share: number;
}

export const DEFAULT_ASSUMPTIONS: Assumptions = {
  returns: {
    stock: { mean: 0.1, vol: 0.18 },
    gold: { mean: 0.06, vol: 0.14 },
    cash: { mean: 0.04, vol: 0.01 },
    bond: { mean: 0.065, vol: 0.03 },
    fund: { mean: 0.05, vol: 0.01 },
  },
  inflation: 0.03,
  salary_growth: 0,
  raise_invest_share: 0.5,
};

export interface Goal {
  id: number;
  name: string;
  target_amount_idr: number;
  target_date: string;
  monthly_contribution_idr: number;
  notes: string | null;
}

// ---------- Penyimpanan ----------

export async function getAssumptions(env: Env): Promise<Assumptions> {
  const row = await env.DB.prepare("SELECT value FROM settings WHERE user_id = :uid AND key = 'assumptions'").first<{ value: string }>();
  if (!row) return DEFAULT_ASSUMPTIONS;
  try {
    return validateAssumptions(JSON.parse(row.value));
  } catch {
    return DEFAULT_ASSUMPTIONS;
  }
}

export function validateAssumptions(body: any): Assumptions {
  const out: Assumptions = JSON.parse(JSON.stringify(DEFAULT_ASSUMPTIONS));
  if (typeof body !== "object" || body === null) throw new ValidationError("Body harus objek");
  if (body.inflation !== undefined) {
    const i = Number(body.inflation);
    if (!Number.isFinite(i) || i < -0.1 || i > 0.5) throw new ValidationError("inflation harus antara -0.1 dan 0.5 (desimal)");
    out.inflation = i;
  }
  if (body.salary_growth !== undefined) {
    const g = Number(body.salary_growth);
    if (!Number.isFinite(g) || g < 0 || g > 0.3) throw new ValidationError("salary_growth harus antara 0 dan 0.3 (desimal)");
    out.salary_growth = g;
  }
  if (body.raise_invest_share !== undefined) {
    const r = Number(body.raise_invest_share);
    if (!Number.isFinite(r) || r < 0 || r > 1) throw new ValidationError("raise_invest_share harus antara 0 dan 1");
    out.raise_invest_share = r;
  }
  for (const t of TYPES) {
    const r = body.returns?.[t];
    if (r === undefined) continue;
    const mean = r.mean === undefined ? out.returns[t].mean : Number(r.mean);
    const vol = r.vol === undefined ? out.returns[t].vol : Number(r.vol);
    if (!Number.isFinite(mean) || mean < -0.5 || mean > 1) throw new ValidationError(`returns.${t}.mean harus antara -0.5 dan 1 (desimal)`);
    if (!Number.isFinite(vol) || vol < 0 || vol > 1) throw new ValidationError(`returns.${t}.vol harus antara 0 dan 1 (desimal)`);
    out.returns[t] = { mean, vol };
  }
  return out;
}

export async function setAssumptions(env: Env, body: unknown): Promise<Assumptions> {
  // Gabungkan dengan nilai tersimpan supaya update parsial tidak mereset field lain
  const current = await getAssumptions(env);
  const merged = validateAssumptions({
    inflation: (body as any)?.inflation ?? current.inflation,
    salary_growth: (body as any)?.salary_growth ?? current.salary_growth,
    raise_invest_share: (body as any)?.raise_invest_share ?? current.raise_invest_share,
    returns: Object.fromEntries(
      TYPES.map((t) => [t, { ...current.returns[t], ...((body as any)?.returns?.[t] ?? {}) }]),
    ),
  });
  await env.DB.prepare(
    "INSERT INTO settings (user_id, key, value) VALUES (:uid, 'assumptions', ?1) ON CONFLICT(user_id, key) DO UPDATE SET value = excluded.value",
  )
    .bind(JSON.stringify(merged))
    .run();
  return merged;
}

export async function getTargets(env: Env): Promise<Record<AssetType, number> | null> {
  const rows = (await env.DB.prepare("SELECT type, pct FROM targets WHERE user_id = :uid").all<{ type: AssetType; pct: number }>()).results;
  if (rows.length === 0) return null;
  const out = zero();
  for (const r of rows) out[r.type] = r.pct;
  return out;
}

export async function setTargets(env: Env, body: any): Promise<Record<AssetType, number>> {
  if (typeof body !== "object" || body === null) throw new ValidationError("Body harus objek, mis. {\"stock\":40,\"gold\":20,\"cash\":10,\"bond\":25,\"fund\":5}");
  const t = {} as Record<AssetType, number>;
  let sum = 0;
  for (const k of TYPES) {
    const v = Number(body[k] ?? 0);
    if (!Number.isFinite(v) || v < 0 || v > 100) throw new ValidationError(`${k} harus antara 0 dan 100`);
    t[k] = v;
    sum += v;
  }
  if (Math.abs(sum - 100) > 0.01) throw new ValidationError(`Total target harus 100, sekarang ${sum}`);
  await env.DB.batch(
    TYPES.map((k) =>
      env.DB.prepare("INSERT INTO targets (user_id, type, pct) VALUES (:uid, ?1, ?2) ON CONFLICT(user_id, type) DO UPDATE SET pct = excluded.pct").bind(k, t[k]),
    ),
  );
  return t;
}

// ---------- Goals ----------

function validateGoal(body: any, partial: boolean) {
  if (typeof body !== "object" || body === null) throw new ValidationError("Body harus objek");
  const out: Record<string, unknown> = {};
  if (!partial || body.name !== undefined) {
    const n = typeof body.name === "string" ? body.name.trim() : "";
    if (!n || n.length > 120) throw new ValidationError("name wajib diisi (maks 120 karakter)");
    out.name = n;
  }
  if (!partial || body.target_amount_idr !== undefined) {
    const a = Number(body.target_amount_idr);
    if (!Number.isFinite(a) || a <= 0) throw new ValidationError("target_amount_idr harus > 0");
    out.target_amount_idr = a;
  }
  if (!partial || body.target_date !== undefined) {
    const d = String(body.target_date ?? "");
    if (!/^\d{4}-\d{2}-\d{2}$/.test(d) || Number.isNaN(Date.parse(d))) throw new ValidationError("target_date harus format YYYY-MM-DD");
    out.target_date = d;
  }
  if (body.monthly_contribution_idr !== undefined) {
    const c = Number(body.monthly_contribution_idr);
    if (!Number.isFinite(c) || c < 0) throw new ValidationError("monthly_contribution_idr harus >= 0");
    out.monthly_contribution_idr = c;
  }
  if (body.notes !== undefined) out.notes = body.notes === null ? null : String(body.notes).slice(0, 1000);
  return out;
}

export async function listGoals(env: Env): Promise<Goal[]> {
  return (await env.DB.prepare("SELECT * FROM goals WHERE user_id = :uid ORDER BY target_date, id").all<Goal>()).results;
}

export async function createGoal(env: Env, body: unknown): Promise<Goal> {
  const v = validateGoal(body, false) as any;
  return (await env.DB.prepare(
    `INSERT INTO goals (user_id, name, target_amount_idr, target_date, monthly_contribution_idr, notes)
     VALUES (:uid, ?1, ?2, ?3, ?4, ?5) RETURNING *`,
  )
    .bind(v.name, v.target_amount_idr, v.target_date, v.monthly_contribution_idr ?? 0, v.notes ?? null)
    .first<Goal>())!;
}

export async function updateGoal(env: Env, id: number, body: unknown): Promise<Goal | null> {
  const v = validateGoal(body, true);
  const keys = Object.keys(v);
  if (!keys.length) throw new ValidationError("Tidak ada field yang diubah");
  const sets = keys.map((k, i) => `${k} = ?${i + 2}`).join(", ");
  return env.DB.prepare(`UPDATE goals SET ${sets}, updated_at = datetime('now') WHERE user_id = :uid AND id = ?1 RETURNING *`)
    .bind(id, ...keys.map((k) => v[k]))
    .first<Goal>();
}

export async function deleteGoal(env: Env, id: number): Promise<boolean> {
  return ((await env.DB.prepare("DELETE FROM goals WHERE user_id = :uid AND id = ?1").bind(id).run()).meta.changes ?? 0) > 0;
}

// ---------- Hitungan murni (mudah diuji) ----------

export function allocationByType(p: Portfolio): Record<AssetType, number> {
  const out = zero();
  for (const pos of p.positions) if (pos.value_idr !== null) out[pos.type] += pos.value_idr;
  return out;
}

function weights(values: Record<AssetType, number>, targets: Record<AssetType, number> | null) {
  if (targets) return Object.fromEntries(TYPES.map((t) => [t, targets[t] / 100])) as Record<AssetType, number>;
  const total = TYPES.reduce((s, t) => s + values[t], 0);
  if (total <= 0) return ({ ...zero(), cash: 1 });
  return Object.fromEntries(TYPES.map((t) => [t, values[t] / total])) as Record<AssetType, number>;
}

const monthly = (annual: number) => Math.pow(1 + annual, 1 / 12) - 1;

export interface ForecastPoint {
  year: number;
  pessimistic: number;
  base: number;
  optimistic: number;
  base_real: number; // base disesuaikan inflasi (daya beli hari ini)
  contributed: number;
}

type Scenario = "pessimistic" | "base" | "optimistic";
const SHIFT: Record<Scenario, number> = { pessimistic: -1, base: 0, optimistic: 1 };

/**
 * Nilai setelah `months` bulan untuk satu skenario.
 * Pita skenario = rata-rata imbal hasil +/- vol/sqrt(tahun), yaitu kira-kira 1 simpangan baku
 * dari rata-rata imbal hasil tahunan selama periode itu (makin panjang horizon, makin sempit).
 * Bukan persentil statistik yang presisi.
 */
/** Setoran: angka tetap per bulan, atau daftar per bulan (indeks 0 = bulan ini). */
export type Contrib = number | number[];
const cAt = (c: Contrib, m: number) => (typeof c === "number" ? c : c[m] ?? 0);
const cSum = (c: Contrib, months: number) => {
  if (typeof c === "number") return c * months;
  let s = 0;
  for (let m = 0; m < months; m++) s += c[m] ?? 0;
  return s;
};

function simulate(
  values: Record<AssetType, number>,
  monthlyContribution: Contrib,
  months: number,
  a: Assumptions,
  w: Record<AssetType, number>,
  scenario: Scenario,
): number {
  const years = Math.max(months / 12, 1);
  const bal = { ...values };
  const r = Object.fromEntries(
    TYPES.map((t) => [t, monthly(Math.max(a.returns[t].mean + (SHIFT[scenario] * a.returns[t].vol) / Math.sqrt(years), -0.9))]),
  ) as Record<AssetType, number>;
  for (let m = 0; m < months; m++) for (const t of TYPES) bal[t] = bal[t] * (1 + r[t]) + cAt(monthlyContribution, m) * w[t];
  return Math.round(TYPES.reduce((s, t) => s + bal[t], 0));
}

/**
 * Proyeksi nilai per tahun untuk 3 skenario. Setoran bulanan dibagi sesuai target alokasi
 * (atau komposisi saat ini bila target kosong).
 */
export function forecast(
  values: Record<AssetType, number>,
  monthlyContribution: Contrib,
  years: number,
  a: Assumptions,
  targets: Record<AssetType, number> | null,
): ForecastPoint[] {
  values = { ...zero(), ...values };
  const w = weights(values, targets);
  const start = Math.round(TYPES.reduce((s, t) => s + values[t], 0));
  const out: ForecastPoint[] = [{ year: 0, pessimistic: start, base: start, optimistic: start, base_real: start, contributed: 0 }];
  for (let y = 1; y <= years; y++) {
    const m = y * 12;
    const base = simulate(values, monthlyContribution, m, a, w, "base");
    out.push({
      year: y,
      pessimistic: simulate(values, monthlyContribution, m, a, w, "pessimistic"),
      base,
      optimistic: simulate(values, monthlyContribution, m, a, w, "optimistic"),
      base_real: Math.round(base / Math.pow(1 + a.inflation, y)),
      contributed: Math.round(cSum(monthlyContribution, m)),
    });
  }
  return out;
}

/** Berapa bulan sampai nilai portofolio mencapai `target` di tiap skenario (null bila tidak tercapai dalam `maxMonths`). */
export function monthsToReach(
  values: Record<AssetType, number>,
  monthlyContribution: Contrib,
  target: number,
  maxMonths: number,
  a: Assumptions,
  targets: Record<AssetType, number> | null,
): Record<Scenario, number | null> {
  values = { ...zero(), ...values };
  const w = weights(values, targets);
  const out: Record<Scenario, number | null> = { pessimistic: null, base: null, optimistic: null };
  for (const sc of ["pessimistic", "base", "optimistic"] as Scenario[]) {
    if (TYPES.reduce((s, t) => s + values[t], 0) >= target) { out[sc] = 0; continue; }
    for (let m = 1; m <= maxMonths; m++) {
      if (simulate(values, monthlyContribution, m, a, w, sc) >= target) { out[sc] = m; break; }
    }
  }
  return out;
}

/** Nilai tepat setelah `months` bulan untuk 3 skenario (dipakai untuk goal). */
export function projectMonths(
  values: Record<AssetType, number>,
  monthlyContribution: Contrib,
  months: number,
  a: Assumptions,
  targets: Record<AssetType, number> | null,
) {
  values = { ...zero(), ...values };
  const w = weights(values, targets);
  return {
    pessimistic: simulate(values, monthlyContribution, months, a, w, "pessimistic"),
    base: simulate(values, monthlyContribution, months, a, w, "base"),
    optimistic: simulate(values, monthlyContribution, months, a, w, "optimistic"),
  };
}

/** Setoran bulanan yang dibutuhkan untuk mencapai target pada skenario dasar. */
export function requiredMonthly(current: number, target: number, months: number, annualReturn: number): number | null {
  if (months <= 0) return null;
  const r = monthly(annualReturn);
  const grown = current * Math.pow(1 + r, months);
  const gap = target - grown;
  if (gap <= 0) return 0;
  if (Math.abs(r) < 1e-9) return gap / months;
  return (gap * r) / (Math.pow(1 + r, months) - 1);
}

export function monthsBetween(from: Date, toISO: string): number {
  const to = new Date(toISO + "T00:00:00Z");
  return Math.round((to.getTime() - from.getTime()) / (30.4375 * 86400_000));
}

export interface Insight {
  level: "info" | "warning";
  code: string;
  message: string;
}

export async function getInsights(env: Env, now = new Date()) {
  const [p, targets, goals, a] = await Promise.all([getPortfolio(env), getTargets(env), listGoals(env), getAssumptions(env)]);
  const values = allocationByType(p);
  const total = TYPES.reduce((s, t) => s + values[t], 0);
  const insights: Insight[] = [];
  const fmt = (n: number) => "Rp" + Math.round(n).toLocaleString("id-ID");

  const allocation = TYPES.map((t) => ({
    type: t,
    value_idr: values[t],
    pct: total > 0 ? (values[t] / total) * 100 : 0,
    target_pct: targets ? targets[t] : null,
    drift_pp: targets && total > 0 ? (values[t] / total) * 100 - targets[t] : null,
  }));

  if (p.unpriced.length)
    insights.push({
      level: "warning",
      code: "unpriced",
      message: `Aset belum punya harga terbaru: ${p.unpriced.join(", ")}. Total nilai belum mencakup aset ini.`,
    });

  if (!targets) {
    insights.push({ level: "info", code: "no_targets", message: "Target alokasi belum diatur. Atur target agar selisih (drift) bisa dihitung." });
  } else {
    for (const r of allocation) {
      if (r.drift_pp !== null && Math.abs(r.drift_pp) >= 5)
        insights.push({
          level: "warning",
          code: "drift",
          message: `${LABEL[r.type]}: ${r.pct.toFixed(1)}% vs target ${r.target_pct}% (selisih ${r.drift_pp > 0 ? "+" : ""}${r.drift_pp.toFixed(1)} poin). Selisih setara ${fmt((Math.abs(r.drift_pp) / 100) * total)}.`,
        });
    }
  }

  for (const pos of p.positions) {
    if (pos.type !== "cash" && pos.value_idr !== null && total > 0 && pos.value_idr / total > 0.3)
      insights.push({
        level: "warning",
        code: "concentration",
        message: `${pos.symbol} sebesar ${((pos.value_idr / total) * 100).toFixed(1)}% dari total portofolio (di atas ambang 30%).`,
      });
  }

  // Harga manual memang tidak bergerak tiap jam: cukup diingatkan sebulan sekali
  const isManualPrice = (x: { price_source: string | null }) => !!x.price_source?.startsWith("manual");
  const olderThan = (x: { price_fetched_at: string | null }, h: number) => !!x.price_fetched_at && now.getTime() - Date.parse(x.price_fetched_at) > h * 3600_000;
  const oldManual = p.positions.filter((x) => isManualPrice(x) && olderThan(x, 30 * 24));
  if (oldManual.length)
    insights.push({ level: "info", code: "old_manual_price", message: `Harga manual sudah lebih dari 30 hari: ${oldManual.map((x) => x.symbol).join(", ")}. Perbarui lewat Portofolio.` });
  const stale = p.positions.filter((x) => !isManualPrice(x) && olderThan(x, 6));
  if (stale.length)
    insights.push({ level: "info", code: "stale_prices", message: `Harga lebih dari 6 jam: ${stale.map((x) => x.symbol).join(", ")} (pasar mungkin tutup atau sumber gagal).` });

  const w = weights(values, targets);
  const portfolioReturn = TYPES.reduce((s, t) => s + w[t] * a.returns[t].mean, 0);
  const goalRows = goals.map((g) => {
    const months = monthsBetween(now, g.target_date);
    const needed = requiredMonthly(total, g.target_amount_idr, months, portfolioReturn);
    const atDate = months > 0 ? projectMonths(values, g.monthly_contribution_idr, months, a, targets) : null;
    return {
      id: g.id,
      name: g.name,
      target_amount_idr: g.target_amount_idr,
      target_date: g.target_date,
      months_left: months,
      current_total_idr: total,
      progress_pct: total > 0 ? Math.min((total / g.target_amount_idr) * 100, 999) : 0,
      monthly_contribution_idr: g.monthly_contribution_idr,
      required_monthly_idr: needed === null ? null : Math.round(needed),
      projected_at_date: atDate,
      on_track_base: atDate ? atDate.base >= g.target_amount_idr : null,
      note: "Progres dihitung dengan seluruh portofolio dialokasikan ke goal ini; goal ganda berbagi dana yang sama.",
    };
  });
  for (const g of goalRows) {
    if (g.months_left <= 0) continue;
    if (g.on_track_base === false)
      insights.push({
        level: "warning",
        code: "goal_gap",
        message: `Goal "${g.name}": skenario dasar belum mencapai target pada tanggalnya. Setoran dibutuhkan sekitar ${g.required_monthly_idr !== null ? fmt(g.required_monthly_idr) : "-"}/bulan (sekarang ${fmt(g.monthly_contribution_idr)}).`,
      });
  }

  return {
    generated_at: now.toISOString(),
    total_value_idr: total,
    pnl_idr: p.pnl_idr,
    pnl_pct: p.pnl_pct,
    allocation,
    goals: goalRows,
    insights,
    assumptions: a,
    disclaimer:
      "Analisis berbasis asumsi yang bisa diubah, bukan prediksi atau saran investasi. Konsultasikan dengan perencana keuangan berlisensi untuk keputusan penting.",
  };
}

/**
 * Setoran per bulan dari Alokasi Gaji, ditambah porsi kenaikan gaji yang diinvestasikan
 * (kenaikan berlaku tiap 12 bulan), dikurangi koreksi realisasi bila diminta.
 */
export function budgetContrib(items: BudgetItem[], start: string, months: number, a: Assumptions, correction = 0): number[] {
  const inv = investSchedule(items, start, months);
  const inc = a.salary_growth > 0 ? incomeSchedule(items, start, months) : null;
  return inv.map((v, m) => {
    const raise = inc ? inc[m] * (Math.pow(1 + a.salary_growth, Math.floor(m / 12)) - 1) * a.raise_invest_share : 0;
    return Math.max(0, v + raise - correction);
  });
}

/**
 * Setoran yang BELUM terjadi, disusun per bulan kalender mulai bulan ini.
 * Setoran yang sudah dicentang dipindahkan tidak dihitung lagi, karena uangnya sudah ada di nilai aset.
 * Gajian tanggal 16 ke atas: budget Februari dibayar di akhir Januari, jadi masuk ke bulan kalender Januari.
 */
export function upcomingContrib(items: BudgetItem[], calMonth: string, period: { month: string; payday: number }, done: Set<number>, months: number, a: Assumptions, correction = 0) {
  const first = period.payday > 15 ? addMonths(calMonth, 1) : calMonth; // periode yang gajiannya jatuh di bulan kalender ini
  const contrib = budgetContrib(items, first, months, a, correction);
  const undone = resolveMonth(items, period.month).filter((i) => i.kind === "invest" && !done.has(i.id)).reduce((s, i) => s + i.amount_idr, 0);
  const rest = undone > 0 ? Math.max(0, undone - correction) : 0;
  contrib[0] = first > period.month ? contrib[0] + rest : rest;
  const next = undone > 0 ? period.month : addMonths(period.month, 1);
  return { contrib, next_month: next, next_idr: undone > 0 ? rest : budgetContrib(items, next, 1, a, correction)[0] };
}
export async function plannedContrib(env: Env, items: BudgetItem[], months: number, a: Assumptions, correction = 0) {
  const period = await getPeriod(env);
  const logs = (await env.DB.prepare("SELECT item_id, actual_idr, done, note FROM budget_log WHERE user_id = :uid AND month = ?1").bind(period.month).all<{ item_id: number; done: number }>()).results;
  return upcomingContrib(items, currentMonth(), period, new Set(logs.filter((l) => l.done === 1).map((l) => l.item_id)), months, a, correction);
}

export async function getForecast(env: Env, opts: { years?: number; monthly?: number; source?: string; adjust?: string }) {
  const years = Math.min(Math.max(Math.floor(Number(opts.years) || 10), 1), 40);
  const fromBudget = opts.source === "budget";
  const monthlyC = Number(opts.monthly ?? 0);
  if (!Number.isFinite(monthlyC) || monthlyC < 0) throw new ValidationError("monthly harus >= 0");
  const [p, targets, a, goals, budget] = await Promise.all([getPortfolio(env), getTargets(env), getAssumptions(env), listGoals(env), listBudget(env)]);
  const values = allocationByType(p);
  const startMonth = currentMonth();
  // Dari anggaran: setoran berubah per bulan sesuai pos Investasi yang berlaku (fase, THR, sampingan)
  const useActual = fromBudget && opts.adjust === "actual";
  const correction = useActual ? (await getActuals(env, 6)).contribution_correction_idr : 0;
  const plan = fromBudget ? await plannedContrib(env, budget, years * 12, a, correction) : null;
  const contrib: Contrib = plan ? plan.contrib : monthlyC;
  const at = (m: number | null) => (m === null ? null : addMonths(startMonth, m));
  const goal_hits = goals.map((g) => {
    const m = monthsToReach(values, contrib, g.target_amount_idr, years * 12, a, targets);
    return {
      goal_id: g.id,
      name: g.name,
      target_idr: g.target_amount_idr,
      target_date: g.target_date,
      pessimistic: at(m.pessimistic),
      base: at(m.base),
      optimistic: at(m.optimistic),
    };
  });
  return {
    years,
    start_year: Number(startMonth.slice(0, 4)),
    start_month: startMonth,
    source: fromBudget ? "budget" : "manual",
    adjust: useActual ? "actual" : "plan",
    correction_idr: correction,
    salary_growth: a.salary_growth,
    goal_hits,
    monthly_contribution_idr: plan ? plan.next_idr : monthlyC,
    next_contribution_month: plan?.next_month ?? null,
    starting_value_idr: TYPES.reduce((s, t) => s + values[t], 0),
    contribution_split: weights(values, targets),
    assumptions: a,
    points: forecast(values, contrib, years, a, targets),
    note: "Pesimis/optimis = rata-rata imbal hasil -/+ vol/akar(tahun) tiap jenis aset (pita kasar ~1 simpangan baku, menyempit seiring horizon). Bukan persentil statistik dan bukan jaminan.",
  };
}
