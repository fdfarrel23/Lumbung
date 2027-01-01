// Fitur "penasehat": alokasi & rebalancing lewat setoran, dana darurat bertingkat, proteksi,
// stress test, buffer anggaran, tangga target, dan agenda keuangan.
// Semua hitungan hanya membaca data; penulisan hanya ke tabel protections dan fin_events lewat aksi pengguna.
import { addMonths, checkMonth, currentMonth, getActuals, incomeSchedule, listBudget, resolveMonth, type BudgetItem } from "./budget.ts";
import { HAIRCUT, averageRoutineExpense } from "./health.ts";
export { HAIRCUT };
import { getNetWorth } from "./networth.ts";
import {
  allocationByType, forecast, getAssumptions, getTargets, listGoals, monthsToReach, plannedContrib, type Assumptions,
} from "./planning.ts";
import { ASSET_TYPES, ValidationError, getPortfolio, jakartaDate, type AssetType, type Env, type Position } from "./service.ts";

const TYPES: AssetType[] = ASSET_TYPES;
const LBL: Record<AssetType, string> = { stock: "Saham/ETF", gold: "Emas", cash: "Kas", bond: "Obligasi/SBN", fund: "Reksa dana/RDPU" };
const idr = (n: number) => "Rp" + Math.round(n).toLocaleString("id-ID");
const MON = ["Jan", "Feb", "Mar", "Apr", "Mei", "Jun", "Jul", "Agu", "Sep", "Okt", "Nov", "Des"];
const ymText = (m: string | null) => (m == null ? "lebih dari 10 tahun lagi" : `${MON[Number(m.slice(5, 7)) - 1]} ${m.slice(0, 4)}`);
const r1 = (n: number) => n.toFixed(1).replace(".", ",");
type Status = "good" | "watch" | "risk";

/**
 * Titik awal target alokasi, dipilih dari jarak ke tujuan terdekat: makin dekat, makin besar porsi instrumen stabil.
 * Pedoman umum, bukan saran personal; tidak disimpan sampai pengguna menyimpannya sendiri.
 */
export function suggestTargets(goals: { target_date: string }[], today: string): { targets: Record<AssetType, number>; reason: string } {
  const next = goals.map((g) => g.target_date).filter((d) => d > today).sort()[0];
  const years = next ? (Date.parse(next) - Date.parse(today)) / (365.25 * 864e5) : null;
  const tail = " Ini pedoman umum; sesuaikan dengan kondisi dan toleransi risikomu.";
  if (years !== null && years < 2) return { targets: { stock: 10, bond: 35, fund: 30, gold: 10, cash: 15 }, reason: "Tujuan terdekatmu kurang dari 2 tahun lagi, jadi porsi terbesar di instrumen stabil (obligasi/SBN dan reksa dana pasar uang)." + tail };
  if (years !== null && years > 7) return { targets: { stock: 45, bond: 20, fund: 10, gold: 15, cash: 10 }, reason: "Tujuan terdekatmu masih lebih dari 7 tahun lagi, jadi porsi pertumbuhan (saham/ETF) bisa lebih besar." + tail };
  return { targets: { stock: 25, bond: 30, fund: 15, gold: 15, cash: 15 }, reason: (years === null ? "Belum ada tujuan dengan tanggal, jadi dipakai sebaran seimbang." : "Tujuan terdekatmu 2 sampai 7 tahun lagi, jadi dipakai sebaran seimbang.") + tail };
}

// ---------- Alokasi, rebalancing lewat setoran, kinerja ----------

/** Tebak kelas aset dari nama/platform pos investasi di Alokasi Gaji. */
export function typeOfBudgetItem(i: Pick<BudgetItem, "name" | "platform">): AssetType {
  const s = `${i.name} ${i.platform ?? ""}`.toLowerCase();
  if (/rdpu|pasar uang|reksa|money market/.test(s)) return "fund";
  if (/obligasi|sbn|sbr|\bfr\d|\bfr\b|ori|sukuk|st0|bond/.test(s)) return "bond";
  if (/emas|gold|antam/.test(s)) return "gold";
  if (/saham|etf|stock|s&p|nasdaq|qqq|spy/.test(s)) return "stock";
  return "cash";
}

/**
 * Bagi setoran ke kelas yang masih kurang dari target (sebanding dengan kekurangannya),
 * sisanya mengikuti bobot target. Tidak pernah menyarankan menjual.
 */
export function routeContribution(values: Record<AssetType, number>, targets: Record<AssetType, number>, amount: number) {
  const total = TYPES.reduce((s, t) => s + values[t], 0) + amount;
  const gap = Object.fromEntries(TYPES.map((t) => [t, Math.max(0, (targets[t] / 100) * total - values[t])])) as Record<AssetType, number>;
  const gapSum = TYPES.reduce((s, t) => s + gap[t], 0);
  const out = Object.fromEntries(TYPES.map((t) => [t, 0])) as Record<AssetType, number>;
  if (amount <= 0) return out;
  if (gapSum >= amount) for (const t of TYPES) out[t] = (gap[t] / gapSum) * amount;
  else {
    for (const t of TYPES) out[t] = gap[t];
    const rest = amount - gapSum;
    for (const t of TYPES) out[t] += (rest * targets[t]) / 100;
  }
  // Bulatkan ke Rp50 rb supaya mudah dieksekusi, selisih pembulatan ke kelas terbesar
  const rounded = Object.fromEntries(TYPES.map((t) => [t, Math.round(out[t] / 50000) * 50000])) as Record<AssetType, number>;
  const diff = amount - TYPES.reduce((s, t) => s + rounded[t], 0);
  const top = TYPES.reduce((a, b) => (out[a] >= out[b] ? a : b));
  rounded[top] = Math.max(0, rounded[top] + diff);
  return rounded;
}

/** Berapa bulan setoran (tanpa menjual, tanpa imbal hasil) sampai semua kelas berada dalam ±tol poin dari target. */
export function monthsToBalance(values: Record<AssetType, number>, targets: Record<AssetType, number>, contrib: number[], tol = 5) {
  const v = { ...values };
  const ok = () => {
    const tot = TYPES.reduce((s, t) => s + v[t], 0);
    return tot > 0 && TYPES.every((t) => Math.abs((v[t] / tot) * 100 - targets[t]) <= tol);
  };
  if (ok()) return 0;
  for (let m = 0; m < contrib.length; m++) {
    const r = routeContribution(v, targets, contrib[m]);
    for (const t of TYPES) v[t] += r[t];
    if (ok()) return m + 1;
  }
  return null;
}

export const SMALL_POSITION_IDR = 500_000;

export async function getAllocationPlan(env: Env) {
  const [pf, saved, budget, a, goals] = await Promise.all([getPortfolio(env), getTargets(env), listBudget(env), getAssumptions(env), listGoals(env)]);
  const suggestion = suggestTargets(goals, jakartaDate());
  const values = allocationByType(pf);
  const total = TYPES.reduce((s, t) => s + values[t], 0);
  const targets = saved ?? suggestion.targets;
  const { contrib, next_month: next, next_idr: amount } = await plannedContrib(env, budget, 60, a);
  const route = routeContribution(values, targets, amount);
  const planned = Object.fromEntries(TYPES.map((t) => [t, 0])) as Record<AssetType, number>;
  const plannedItems = resolveMonth(budget, next).filter((i) => i.kind === "invest");
  for (const i of plannedItems) planned[typeOfBudgetItem(i)] += i.amount_idr;

  const classes = TYPES.map((t) => {
    const pos = pf.positions.filter((p) => p.type === t);
    const value = values[t];
    // Kas tidak punya modal yang berarti; anggap modal = nilai
    const cost = t === "cash" ? value : pos.reduce((s, p) => s + (p.cost_idr ?? 0), 0);
    const pctNow = total > 0 ? (value / total) * 100 : 0;
    return {
      type: t, label: LBL[t], value_idr: value, pct: pctNow, target_pct: targets[t],
      drift_pp: pctNow - targets[t], gap_idr: Math.round((targets[t] / 100) * total - value),
      next_planned_idr: Math.round(planned[t]), next_suggested_idr: route[t],
      cost_idr: Math.round(cost), pnl_idr: Math.round(value - cost), pnl_pct: cost > 0 ? ((value - cost) / cost) * 100 : null,
      positions: pos.length,
    };
  });
  const small = pf.positions
    .filter((p) => p.type === "stock" && p.value_idr != null && p.value_idr < SMALL_POSITION_IDR)
    .map((p) => ({ symbol: p.symbol, name: p.name, value_idr: Math.round(p.value_idr ?? 0), pnl_pct: p.pnl_pct }));
  const usd = pf.positions.filter((p) => p.currency === "USD").reduce((s, p) => s + (p.value_idr ?? 0), 0);
  const worst = classes.filter((c) => Math.abs(c.drift_pp) >= 5).sort((x, y) => Math.abs(y.drift_pp) - Math.abs(x.drift_pp))[0];
  return {
    month: next,
    total_value_idr: total,
    targets_saved: !!saved,
    targets,
    suggested_targets: suggestion.targets,
    suggested_reason: suggestion.reason,
    next_contribution_idr: amount,
    months_to_balance: monthsToBalance(values, targets, contrib),
    classes,
    small_positions: small,
    small_positions_total_idr: small.reduce((s, p) => s + p.value_idr, 0),
    usd_pct: total > 0 ? (usd / total) * 100 : 0,
    headline: worst
      ? `${worst.label} ${r1(worst.pct)}% vs target ${worst.target_pct}%. Arahkan setoran ${worst.drift_pp > 0 ? "ke kelas lain" : "ke " + worst.label} sampai seimbang; tidak perlu menjual.`
      : "Semua kelas aset dalam ±5 poin dari target.",
    note: "Rebalancing lewat setoran baru: tidak ada penjualan, jadi tidak ada biaya jual, selisih buyback emas, atau pajak. Untung/rugi = nilai sekarang dikurangi modal, belum terealisasi.",
  };
}

// ---------- Dana darurat bertingkat ----------


type Pos = Pick<Position, "type" | "symbol" | "name" | "value_idr" | "emergency" | "liquidity">;
export function emergencyTiers(positions: Pos[], routine: number) {
  const mk = (key: string, label: string, desc: string, f: (p: Pos) => boolean) => {
    const items = positions.filter((p) => p.value_idr != null && p.value_idr > 0 && f(p)).map((p) => ({
      symbol: p.symbol, name: p.name, type: p.type, value_idr: Math.round(p.value_idr ?? 0),
      haircut: HAIRCUT[p.type], usable_idr: Math.round((p.value_idr ?? 0) * HAIRCUT[p.type]),
    }));
    const usable = items.reduce((s, i) => s + i.usable_idr, 0);
    return { key, label, desc, items, value_idr: items.reduce((s, i) => s + i.value_idr, 0), usable_idr: usable, months: routine > 0 ? usable / routine : null };
  };
  const instant = (p: Pos) => p.type === "cash" || p.type === "fund";
  const tiers = [
    mk("t1", "Lapis 1 · Siap pakai", "Kas dan RDPU bertanda dana darurat. Cair hari ini atau besok, nilainya tidak turun.", (p) => p.emergency && instant(p)),
    mk("t2", "Lapis 2 · Cadangan", "Aset bertanda dana darurat yang harganya bisa turun saat dijual (obligasi, emas). Dihitung setelah potongan.", (p) => p.emergency && !instant(p)),
    mk("t3", "Lapis 3 · Pilihan terakhir", "Investasi lain yang masih bisa dicairkan. Bukan dana darurat; menjualnya mengorbankan target.", (p) => !p.emergency && p.liquidity !== "locked"),
  ];
  const t1 = tiers[0].usable_idr, t12 = t1 + tiers[1].usable_idr;
  const m1 = routine > 0 ? t1 / routine : null, m12 = routine > 0 ? t12 / routine : null;
  const status: Status = m12 == null ? "watch" : m12 >= 6 && (m1 ?? 0) >= 3 ? "good" : m12 >= 3 ? "watch" : "risk";
  return {
    routine_expense_idr: Math.round(routine),
    tiers,
    dedicated_idr: t12,
    dedicated_months: m12,
    instant_months: m1,
    target_months: 6,
    target_idr: Math.round(routine * 6),
    shortfall_idr: Math.max(0, Math.round(routine * 6 - t12)),
    instant_shortfall_idr: Math.max(0, Math.round(routine * 3 - t1)),
    status,
    advice:
      routine <= 0
        ? "Isi pos pengeluaran di Alokasi Gaji supaya kebutuhan dana darurat bisa dihitung."
        : status === "good"
          ? `Dana darurat ${r1(m12!)} bulan, ${r1(m1!)} bulan di antaranya siap pakai. Aman.`
          : `Dana darurat ${r1(m12 ?? 0)} bulan (siap pakai ${r1(m1 ?? 0)} bulan). ` +
            (t1 < routine * 3 ? `Prioritas: tambah ${idr(routine * 3 - t1)} ke kas/RDPU supaya lapis 1 mencapai 3 bulan. ` : "") +
            (t12 < routine * 6 ? `Untuk 6 bulan penuh kurang ${idr(routine * 6 - t12)}.` : ""),
  };
}

// ---------- Buffer anggaran ----------

/** Bantalan per bulan untuk hal tak terduga: pos tabungan/sinking fund, pos "sisa otomatis", dan pemasukan yang belum dialokasikan. */
export function bufferByMonth(items: BudgetItem[], start: string, months = 12) {
  return Array.from({ length: months }, (_, k) => {
    const m = addMonths(start, k);
    const act = resolveMonth(items, m);
    const income = act.filter((i) => i.kind === "income").reduce((s, i) => s + i.amount_idr, 0);
    const used = act.filter((i) => i.kind !== "income").reduce((s, i) => s + i.amount_idr, 0);
    // Pos "sisa otomatis" berjenis investasi (mis. RDPU) adalah setoran, bukan ruang longgar
    const rem = act.filter((i) => i.kind === "saving" || (i.remainder && i.kind === "expense")).reduce((s, i) => s + i.amount_idr, 0);
    const buffer = rem + Math.max(0, income - used);
    const invest = act.filter((i) => i.kind === "invest").reduce((s, i) => s + i.amount_idr, 0);
    return { month: m, income_idr: income, invest_idr: invest, buffer_idr: buffer, pct: income > 0 ? (buffer / income) * 100 : null };
  });
}

export function bufferCheck(rows: ReturnType<typeof bufferByMonth>) {
  const valid = rows.filter((r) => r.pct != null);
  const min = valid.reduce<(typeof valid)[number] | null>((a, r) => (!a || r.pct! < a.pct! ? r : a), null);
  const tight = valid.filter((r) => r.pct! < 5);
  // Kalau setoran investasi besar, kejutan kecil masih bisa ditutup dengan menunda setoran: perhatian, bukan bahaya
  const status: Status = !min ? "watch" : min.pct! >= 5 ? "good" : min.pct! >= 2 || min.invest_idr >= min.income_idr * 0.1 ? "watch" : "risk";
  return {
    months: rows,
    min_month: min?.month ?? null,
    min_buffer_idr: min?.buffer_idr ?? 0,
    min_pct: min?.pct ?? null,
    tight_months: tight.map((r) => r.month),
    status,
    advice:
      status === "good"
        ? "Setiap bulan ada bantalan minimal 5% gaji untuk hal tak terduga."
        : `Bantalan bulanan terendah ${idr(min?.buffer_idr ?? 0)} (${(min?.pct ?? 0).toFixed(0)}% gaji). Pengeluaran tak terduga di atas itu akan memotong setoran investasi. Patokan nyaman ±5% gaji (±${idr((min?.income_idr ?? 0) * 0.05)}).`,
  };
}

// ---------- Proteksi ----------

export const PROTECTION_KINDS = ["bpjs_kes", "health", "jht", "jp", "life", "disability", "accident", "vehicle", "other"] as const;
export type ProtectionKind = (typeof PROTECTION_KINDS)[number];
export const PROTECTION_LABEL: Record<ProtectionKind, string> = {
  bpjs_kes: "BPJS Kesehatan", health: "Asuransi kesehatan (kantor/swasta)", jht: "BPJS TK · Jaminan Hari Tua", jp: "BPJS TK · Jaminan Pensiun",
  life: "Asuransi jiwa berjangka", disability: "Asuransi cacat/penghasilan", accident: "Asuransi kecelakaan", vehicle: "Asuransi kendaraan", other: "Lainnya",
};

export interface Protection {
  id: number; kind: ProtectionKind; name: string; provider: string | null; source: "employer" | "personal" | "government";
  coverage_idr: number | null; premium_idr: number | null; premium_period: "monthly" | "yearly"; balance_idr: number | null;
  renewal_date: string | null; notes: string | null;
}

const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
const optNum = (v: unknown, f: string) => {
  if (v === null || v === "" || v === undefined) return null;
  const n = Number(v);
  if (!Number.isFinite(n) || n < 0) throw new ValidationError(`${f} harus angka >= 0`);
  return n;
};
const optDate = (v: unknown, f: string) => {
  if (v === null || v === "" || v === undefined) return null;
  const s = String(v);
  if (!DATE_RE.test(s) || Number.isNaN(Date.parse(s))) throw new ValidationError(`${f} harus format YYYY-MM-DD`);
  return s;
};

function validateProtection(body: any, partial: boolean) {
  if (typeof body !== "object" || body === null) throw new ValidationError("Body harus objek");
  const out: Record<string, unknown> = {};
  if (!partial || body.kind !== undefined) {
    if (!PROTECTION_KINDS.includes(body.kind)) throw new ValidationError(`kind harus salah satu dari: ${PROTECTION_KINDS.join(", ")}`);
    out.kind = body.kind;
  }
  if (!partial || body.name !== undefined) {
    const n = typeof body.name === "string" && body.name.trim() ? body.name.trim() : out.kind ? PROTECTION_LABEL[out.kind as ProtectionKind] : "";
    if (!n || n.length > 80) throw new ValidationError("name wajib diisi (maks 80 karakter)");
    out.name = n;
  }
  if (body.provider !== undefined) out.provider = body.provider ? String(body.provider).trim().slice(0, 60) : null;
  if (body.source !== undefined) {
    if (!["employer", "personal", "government"].includes(body.source)) throw new ValidationError("source harus employer, personal, atau government");
    out.source = body.source;
  }
  for (const k of ["coverage_idr", "premium_idr", "balance_idr"]) if (body[k] !== undefined) out[k] = optNum(body[k], k);
  if (body.premium_period !== undefined) {
    if (!["monthly", "yearly"].includes(body.premium_period)) throw new ValidationError("premium_period harus monthly atau yearly");
    out.premium_period = body.premium_period;
  }
  if (body.renewal_date !== undefined) out.renewal_date = optDate(body.renewal_date, "renewal_date");
  if (body.notes !== undefined) out.notes = body.notes ? String(body.notes).slice(0, 500) : null;
  return out;
}

async function insertRow(env: Env, table: string, v: Record<string, unknown>) {
  const keys = Object.keys(v);
  return env.DB.prepare(`INSERT INTO ${table} (user_id, ${keys.join(", ")}) VALUES (:uid, ${keys.map((_, i) => "?" + (i + 1)).join(", ")}) RETURNING *`)
    .bind(...keys.map((k) => v[k])).first();
}
async function updateRow(env: Env, table: string, id: number, v: Record<string, unknown>) {
  const keys = Object.keys(v);
  if (!keys.length) throw new ValidationError("Tidak ada field yang diubah");
  return env.DB.prepare(`UPDATE ${table} SET ${keys.map((k, i) => `${k} = ?${i + 2}`).join(", ")}, updated_at = datetime('now') WHERE user_id = :uid AND id = ?1 RETURNING *`)
    .bind(id, ...keys.map((k) => v[k])).first();
}
const deleteRow = async (env: Env, table: string, id: number) =>
  ((await env.DB.prepare(`DELETE FROM ${table} WHERE user_id = :uid AND id = ?1`).bind(id).run()).meta.changes ?? 0) > 0;

export const listProtections = async (env: Env) =>
  (await env.DB.prepare("SELECT * FROM protections WHERE user_id = :uid ORDER BY kind, id").all<Protection>()).results;
export const createProtection = (env: Env, body: unknown) => insertRow(env, "protections", validateProtection(body, false));
export const updateProtection = (env: Env, id: number, body: unknown) => updateRow(env, "protections", id, validateProtection(body, true));
export const deleteProtection = (env: Env, id: number) => deleteRow(env, "protections", id);

/** Tanggungan rutin per bulan: pos untuk orang lain (ortu, keluarga) yang berlaku berulang dalam 12 bulan ke depan. Yang sekali saja tidak dihitung. */
export function dependentsMonthly(items: BudgetItem[], month: string) {
  const at = (m: string) => resolveMonth(items, m)
    .filter((i) => i.kind === "expense" && !(i.from_month && i.from_month === i.to_month) && /\b(ortu|orang ?tua|keluarga|adik|anak|istri|suami|mama|papa|ayah|ibu|bapak)\b/i.test(i.name))
    .reduce((s, i) => s + i.amount_idr, 0);
  return Math.max(...Array.from({ length: 12 }, (_, k) => at(addMonths(month, k))));
}

export function protectionChecklist(list: Protection[], income: number, dependents: number) {
  const has = (...k: ProtectionKind[]) => list.filter((p) => k.includes(p.kind));
  const row = (key: string, label: string, need: "wajib" | "disarankan" | "opsional", found: Protection[], why: string, suggest?: string) => ({
    key, label, need, have: found.length > 0, items: found.map((p) => p.name),
    status: (found.length || need === "opsional" ? "good" : "watch") as Status, // belum dicatat = belum diketahui, bukan pasti tidak punya
    why, suggest: suggest ?? null,
  });
  const lifeNeed = dependents * 12 * 10;
  return [
    row("health", "Kesehatan dasar", "wajib", has("bpjs_kes", "health"),
      "Biaya rawat inap bisa menghabiskan dana darurat dan target dalam satu kejadian.",
      "Pastikan BPJS Kesehatan aktif (biasanya lewat kantor) dan catat juga asuransi kesehatan kantor bila ada."),
    row("jht", "BPJS Ketenagakerjaan (JHT)", "wajib", has("jht"),
      "Tabungan hari tua dari potongan gaji. Saldonya aset kamu, dan bisa jadi cadangan bila berhenti kerja (sesuai ketentuan BPJS).",
      "Cek saldo di aplikasi JMO lalu catat di sini; saldonya ikut kekayaan bersih sebagai aset terkunci."),
    row("jp", "BPJS TK · Jaminan Pensiun", "disarankan", has("jp"), "Penghasilan bulanan saat pensiun; biasanya otomatis bila kantor mendaftarkan."),
    row("life", "Asuransi jiwa berjangka", dependents > 0 ? "disarankan" : "opsional", has("life"),
      dependents > 0
        ? `Ada tanggungan ±${idr(dependents)}/bulan. Bila penghasilan berhenti mendadak, tanggungan itu ikut berhenti.`
        : "Tidak ada tanggungan tercatat, jadi belum mendesak.",
      dependents > 0 ? `Patokan kasar uang pertanggungan: ${idr(lifeNeed)} (tanggungan 10 tahun). Pilih berjangka (term), bukan unit link.` : undefined),
    row("accident", "Kecelakaan / cacat", "opsional", has("accident", "disability"),
      "Berguna untuk pengendara motor harian; sebagian sudah ditanggung BPJS TK (JKK) selama bekerja."),
  ].map((r) => ({ ...r, income_ref_idr: income }));
}

// ---------- Stress test ----------

function shockValues(positions: Position[], f: (p: Position) => number) {
  const v = Object.fromEntries(TYPES.map((t) => [t, 0])) as Record<AssetType, number>;
  for (const p of positions) v[p.type] += (p.value_idr ?? 0) * f(p);
  return v;
}

export async function getResilience(env: Env) {
  const month = currentMonth();
  const [pf, items, a, targets, goals, prot, nw] = await Promise.all([
    getPortfolio(env), listBudget(env), getAssumptions(env), getTargets(env), listGoals(env), listProtections(env), getNetWorth(env),
  ]);
  const routine = averageRoutineExpense(items, month);
  const ef = emergencyTiers(pf.positions, routine);
  const buffer = bufferCheck(bufferByMonth(items, month));
  const income = incomeSchedule(items, month, 1)[0] ?? 0;
  const regularIncome = resolveMonth(items, month).filter((i) => i.kind === "income" && !i.from_month && !i.to_month).reduce((s, i) => s + i.amount_idr, 0) || income;
  const deps = dependentsMonthly(items, month);
  const jht = prot.filter((p) => p.kind === "jht").reduce((s, p) => s + (p.balance_idr ?? 0), 0);

  const H = 120;
  const { contrib } = await plannedContrib(env, items, H, a);
  const values = allocationByType(pf);
  const goal = goals[0];
  const reach = (v: Record<AssetType, number>, c: number[]) => (goal ? monthsToReach(v, c, goal.target_amount_idr, H, a, targets).base : null);
  const base = reach(values, contrib);
  const ym = (m: number | null) => (m == null ? null : addMonths(month, m));
  const delay = (m: number | null) => (m == null || base == null ? null : m - base);
  const total = pf.total_value_idr;

  const crash = shockValues(pf.positions, (p) => ({ stock: 0.7, gold: 0.85, bond: 0.95, fund: 1, cash: 1 })[p.type]);
  const crashTotal = TYPES.reduce((s, t) => s + crash[t], 0);
  const crashReach = reach(crash, contrib);

  const fxRate = 16000;
  const fx = shockValues(pf.positions, (p) => (p.currency === "USD" && pf.usd_idr ? fxRate / pf.usd_idr : 1));
  const fxTotal = TYPES.reduce((s, t) => s + fx[t], 0);
  const fxReach = reach(fx, contrib);

  const cut = contrib.map((c, m) => (m < 6 ? Math.max(0, c - regularIncome * 0.2) : c));
  const cutReach = reach(values, cut);

  const runway = routine > 0 ? (ef.tiers[0].usable_idr + ef.tiers[1].usable_idr + ef.tiers[2].usable_idr) / routine : null;
  const runwayDedicated = ef.dedicated_months;
  const st = (d: number | null): Status => (d == null ? "watch" : d <= 1 ? "good" : d <= 3 ? "watch" : "risk");

  const scenarios = [
    {
      key: "job_loss", title: "Kehilangan pekerjaan", assumption: "Gaji berhenti, pengeluaran rutin tetap jalan.",
      metric: runwayDedicated == null ? "-" : `${r1(runwayDedicated)} bln`,
      detail: runway == null ? "Isi Alokasi Gaji dulu."
        : `Dana darurat menutup ${r1(runwayDedicated ?? 0)} bulan. Kalau semua investasi yang bisa cair ikut dijual (setelah potongan), ${r1(runway)} bulan` +
          (jht > 0 ? `; ditambah saldo JHT ${idr(jht)} menjadi ${r1(runway + jht / routine)} bulan.` : ". Saldo JHT belum dicatat di Proteksi."),
      status: (runwayDedicated ?? 0) >= 6 ? "good" : (runwayDedicated ?? 0) >= 3 ? "watch" : "risk",
    },
    {
      key: "market_crash", title: "Pasar jatuh", assumption: "Saham −30%, emas −15%, obligasi −5% dalam sebulan, lalu pulih normal.",
      metric: `−${idr(total - crashTotal)}`,
      detail: `Aset likuid turun dari ${idr(total)} ke ${idr(crashTotal)}.` +
        (goal ? ` Target "${goal.name}" bergeser dari ${ymText(ym(base))} ke ${ymText(ym(crashReach))}${delay(crashReach) ? ` (mundur ${delay(crashReach)} bln)` : ""}.` : ""),
      status: st(delay(crashReach)),
    },
    {
      key: "rupiah", title: "Rupiah menguat", assumption: `Kurs USD/IDR turun dari ${pf.usd_idr ? Math.round(pf.usd_idr).toLocaleString("id-ID") : "-"} ke ${fxRate.toLocaleString("id-ID")}.`,
      metric: `${fxTotal - total >= 0 ? "+" : "−"}${idr(Math.abs(fxTotal - total))}`,
      detail: `Saham AS dihitung dalam rupiah, jadi nilainya ikut turun walau harga sahamnya tetap.` +
        (goal && delay(fxReach) ? ` Target mundur ${delay(fxReach)} bln.` : " Dampak ke target kecil karena porsi USD masih kecil."),
      status: st(delay(fxReach)),
    },
    {
      key: "income_cut", title: "Penghasilan turun 20%", assumption: "Selama 6 bulan gaji turun 20% (mis. potong gaji), pengeluaran tetap; yang dikorbankan setoran investasi.",
      metric: `−${idr(regularIncome * 0.2)}/bln`,
      detail: goal ? `Target "${goal.name}" bergeser ke ${ymText(ym(cutReach))}${delay(cutReach) ? ` (mundur ${delay(cutReach)} bln)` : " (tidak mundur)"}.` : "Belum ada goal.",
      status: st(delay(cutReach)),
    },
  ];

  const checklist = protectionChecklist(prot, regularIncome, deps);
  return {
    month,
    goal: goal ? { name: goal.name, target_idr: goal.target_amount_idr, base_month: ym(base) } : null,
    emergency: ef,
    buffer,
    scenarios,
    protections: prot.map((p) => ({ ...p, label: PROTECTION_LABEL[p.kind] })),
    protection_checklist: checklist,
    dependents_monthly_idr: deps,
    retirement_balance_idr: jht,
    net_worth_idr: nw.net_worth_idr,
    note: "Skenario adalah uji kepekaan sederhana dengan asumsi di atas, bukan prediksi. Potongan nilai darurat: obligasi 5%, emas 10%, saham 30%.",
  };
}

// ---------- Tangga target ----------

export async function getGoalLadder(env: Env) {
  const month = currentMonth();
  const [pf, items, a, targets, goals] = await Promise.all([getPortfolio(env), listBudget(env), getAssumptions(env), getTargets(env), listGoals(env)]);
  const routine = averageRoutineExpense(items, month);
  const ef = emergencyTiers(pf.positions, routine);
  const values = allocationByType(pf);
  const years = 40;
  const { contrib } = await plannedContrib(env, items, years * 12, a);
  const pts = forecast(values, contrib, years, a, targets);
  const fiTarget = Math.round(routine * 12 * 25);
  const fiPoint = pts.find((p) => p.base_real >= fiTarget)?.year ?? null;
  const fiYear = fiPoint == null ? null : Number(addMonths(month, Math.max(fiPoint * 12 - 1, 0)).slice(0, 4)); // akhir bulan ke-12n
  const total = pf.total_value_idr;

  const steps: any[] = [];
  steps.push({
    key: "emergency", kind: "suggested", name: "Dana darurat 6 bulan", target_idr: ef.target_idr, current_idr: ef.dedicated_idr,
    progress_pct: ef.target_idr > 0 ? Math.min((ef.dedicated_idr / ef.target_idr) * 100, 100) : 0,
    status: ef.dedicated_idr >= ef.target_idr ? "done" : "active",
    why: "Fondasi: semua target lain aman hanya kalau keadaan darurat tidak memaksa menjual investasi.",
    action: ef.shortfall_idr > 0 ? `Kurang ${idr(ef.shortfall_idr)}. Isi lewat pos RDPU/kas sebelum menambah aset berisiko.` : "Sudah terpenuhi; cukup jaga nilainya.",
    exists: goals.some((g) => /darurat/i.test(g.name)),
  });
  for (const g of goals) {
    const hit = monthsToReach(values, contrib, g.target_amount_idr, years * 12, a, targets).base;
    steps.push({
      key: "goal-" + g.id, kind: "goal", id: g.id, name: g.name, target_idr: g.target_amount_idr, current_idr: total,
      progress_pct: Math.min((total / g.target_amount_idr) * 100, 100), target_date: g.target_date,
      projected_month: hit == null ? null : addMonths(month, hit), status: total >= g.target_amount_idr ? "done" : "active",
      on_time: hit == null ? false : addMonths(month, hit) <= g.target_date.slice(0, 7),
    });
  }
  steps.push({
    key: "fi", kind: "suggested", name: "Kebebasan finansial", target_idr: fiTarget, current_idr: total,
    progress_pct: fiTarget > 0 ? Math.min((total / fiTarget) * 100, 100) : 0, status: "later",
    why: `25 × pengeluaran setahun (±${idr(routine * 12)}) dalam rupiah hari ini. Dengan aturan tarik 4%/tahun, aset sebesar ini bisa membiayai hidup tanpa gaji.`,
    action: fiYear != null
      ? `Dengan rencana Alokasi Gaji sekarang${a.salary_growth > 0 ? ` dan kenaikan gaji ${(a.salary_growth * 100).toFixed(0)}%/thn` : ""}, tercapai sekitar ${fiYear} (skenario dasar, nilai riil).`
      : "Belum tercapai dalam 40 tahun dengan setoran sekarang. Kenaikan setoran seiring kenaikan gaji yang paling berpengaruh.",
    projected_year: fiYear,
    exists: goals.some((g) => /bebas|pensiun|fi\b/i.test(g.name)),
  });
  return {
    month,
    routine_expense_idr: Math.round(routine),
    steps,
    templates: [
      { name: "DP rumah", hint: "Biasanya 10–20% harga rumah + biaya KPR ±5%." },
      { name: "Dana menikah", hint: "Kumpulkan di instrumen stabil (RDPU/SBN) bila kurang dari 3 tahun lagi." },
      { name: "Pendidikan / sertifikasi", hint: "Mis. ujian sertifikasi atau S2; target pendek, jangan di saham." },
      { name: "Dana pensiun", hint: "Jangka panjang; boleh porsi saham/ETF lebih besar." },
    ],
    note: "Tangga dibaca dari atas: selesaikan fondasi dulu, baru target berikutnya. Semua goal berbagi aset likuid yang sama, jadi progresnya dihitung dari total aset.",
  };
}

// ---------- Agenda keuangan ----------

export const EVENT_KINDS = ["income", "bill", "coupon", "maturity", "tax", "insurance", "goal", "other"] as const;
export const EVENT_REPEATS = ["none", "monthly", "yearly"] as const;
export interface FinEvent { id: number; title: string; date: string; kind: (typeof EVENT_KINDS)[number]; amount_idr: number | null; repeat: (typeof EVENT_REPEATS)[number]; notes: string | null }

function validateEvent(body: any, partial: boolean) {
  if (typeof body !== "object" || body === null) throw new ValidationError("Body harus objek");
  const out: Record<string, unknown> = {};
  if (!partial || body.title !== undefined) {
    const t = typeof body.title === "string" ? body.title.trim() : "";
    if (!t || t.length > 100) throw new ValidationError("title wajib diisi (maks 100 karakter)");
    out.title = t;
  }
  if (!partial || body.date !== undefined) out.date = optDate(body.date, "date") ?? (() => { throw new ValidationError("date wajib (YYYY-MM-DD)"); })();
  if (body.kind !== undefined) {
    if (!EVENT_KINDS.includes(body.kind)) throw new ValidationError(`kind harus salah satu dari: ${EVENT_KINDS.join(", ")}`);
    out.kind = body.kind;
  }
  if (body.repeat !== undefined) {
    if (!EVENT_REPEATS.includes(body.repeat)) throw new ValidationError("repeat harus none, monthly, atau yearly");
    out.repeat = body.repeat;
  }
  if (body.amount_idr !== undefined) out.amount_idr = optNum(body.amount_idr, "amount_idr");
  if (body.notes !== undefined) out.notes = body.notes ? String(body.notes).slice(0, 300) : null;
  return out;
}
export const listEvents = async (env: Env) => (await env.DB.prepare("SELECT * FROM fin_events WHERE user_id = :uid ORDER BY date, id").all<FinEvent>()).results;
export const createEvent = (env: Env, body: unknown) => insertRow(env, "fin_events", validateEvent(body, false));
export const updateEvent = (env: Env, id: number, body: unknown) => updateRow(env, "fin_events", id, validateEvent(body, true));
export const deleteEvent = (env: Env, id: number) => deleteRow(env, "fin_events", id);

const MONTH_ID: Record<string, number> = {
  jan: 1, januari: 1, feb: 2, februari: 2, mar: 3, maret: 3, apr: 4, april: 4, mei: 5, jun: 6, juni: 6, jul: 7, juli: 7,
  agu: 8, agt: 8, ags: 8, agustus: 8, aug: 8, sep: 9, sept: 9, september: 9, okt: 10, oktober: 10, oct: 10, nov: 11, november: 11, des: 12, desember: 12, dec: 12,
};
const pad = (n: number) => String(n).padStart(2, "0");
function idDate(d: string, mon: string, y: string): string | null {
  const m = MONTH_ID[mon.toLowerCase().replace(/\.$/, "")];
  if (!m) return null;
  return `${y}-${pad(m)}-${pad(Number(d))}`;
}

/** Baca tanggal penting dari catatan aset/anggaran (jatuh tempo, early redemption, kupon, tanggal gajian). Tidak menyimpan apa pun. */
export function detectFromNotes(
  assets: { symbol: string; name: string | null; notes: string | null }[],
  incomes: { name: string; notes: string | null; amount_idr: number; from_month: string | null; to_month: string | null }[],
) {
  const out: { title: string; date: string; kind: FinEvent["kind"]; repeat: FinEvent["repeat"]; amount_idr: number | null; source: string }[] = [];
  const D = String.raw`(\d{1,2})\s+([A-Za-z]{3,9})\.?\s+(\d{4})`;
  for (const a of assets) {
    const n = a.notes ?? "";
    const label = a.symbol;
    const mt = n.match(new RegExp("jatuh tempo\\s+(?:tgl\\.?\\s*)?" + D, "i"));
    if (mt) { const d = idDate(mt[1], mt[2], mt[3]); if (d) out.push({ title: `${label} jatuh tempo`, date: d, kind: "maturity", repeat: "none", amount_idr: null, source: `catatan ${label}` }); }
    const er = n.match(new RegExp("early redemption\\s+(?:mulai\\s+)?" + D, "i"));
    if (er) { const d = idDate(er[1], er[2], er[3]); if (d) out.push({ title: `${label} bisa dicairkan lebih awal (early redemption)`, date: d, kind: "maturity", repeat: "none", amount_idr: null, source: `catatan ${label}` }); }
    const cp = n.match(/kupon[^.]*?(?:dibayar\s+)?tgl\.?\s*(\d{1,2})\s+tiap bulan/i);
    if (cp) out.push({ title: `Kupon ${label} masuk`, date: `2000-01-${pad(Number(cp[1]))}`, kind: "coupon", repeat: "monthly", amount_idr: null, source: `catatan ${label}` });
  }
  for (const i of incomes) {
    const t = (i.notes ?? "").match(/(?:cair|gajian|masuk)[^.]*?tanggal\s+(\d{1,2})/i);
    if (t && !i.from_month && !i.to_month)
      out.push({ title: `${i.name} cair`, date: `2000-01-${pad(Number(t[1]))}`, kind: "income", repeat: "monthly", amount_idr: i.amount_idr, source: "catatan Alokasi Gaji" });
  }
  return out;
}

/** Wujudkan kejadian (berulang atau tidak) ke tanggal-tanggal dalam rentang [from, to]. */
export function expand(e: { date: string; repeat: FinEvent["repeat"] }, from: string, to: string): string[] {
  if (e.repeat === "none") return e.date >= from && e.date <= to ? [e.date] : [];
  const day = Number(e.date.slice(8, 10));
  const out: string[] = [];
  const startM = e.date.slice(0, 7) > from.slice(0, 7) ? e.date.slice(0, 7) : from.slice(0, 7);
  for (let m = startM; m <= to.slice(0, 7); m = addMonths(m, 1)) {
    if (e.repeat === "yearly" && m.slice(5) !== e.date.slice(5, 7)) continue;
    const last = new Date(Date.UTC(Number(m.slice(0, 4)), Number(m.slice(5)), 0)).getUTCDate();
    const d = `${m}-${pad(Math.min(day, last))}`;
    if (d >= from && d <= to && d >= e.date) out.push(d);
  }
  return out;
}

export async function getCalendar(env: Env, monthsArg?: number) {
  const months = Math.min(Math.max(Math.floor(Number(monthsArg) || 12), 1), 24);
  const today = jakartaDate();
  const until = addMonths(today.slice(0, 7), months) + "-01";
  const [saved, assets, items, nw, goals, prot] = await Promise.all([
    listEvents(env),
    env.DB.prepare("SELECT symbol, name, notes FROM assets WHERE user_id = :uid").all<{ symbol: string; name: string | null; notes: string | null }>(),
    listBudget(env), getNetWorth(env), listGoals(env), listProtections(env),
  ]);
  type Ev = { date: string; title: string; kind: string; amount_idr: number | null; source: string; id?: number; repeat?: string };
  const evs: Ev[] = [];
  for (const e of saved) for (const d of expand(e, today, until)) evs.push({ date: d, title: e.title, kind: e.kind, amount_idr: e.amount_idr, source: "agenda", id: e.id, repeat: e.repeat });
  const detected = detectFromNotes(assets.results, items.filter((i) => i.kind === "income"));
  for (const e of detected) for (const d of expand(e, today, until)) evs.push({ date: d, title: e.title, kind: e.kind, amount_idr: e.amount_idr, source: e.source });
  // SPT Tahunan orang pribadi: batas 31 Maret
  for (const d of expand({ date: "2000-03-31", repeat: "yearly" }, today, until))
    evs.push({ date: d, title: `Batas lapor SPT Tahunan ${Number(d.slice(0, 4)) - 1}`, kind: "tax", amount_idr: null, source: "otomatis" });
  // Pemasukan yang hanya berlaku di bulan tertentu (mis. THR)
  for (let m = today.slice(0, 7); m < until.slice(0, 7); m = addMonths(m, 1))
    for (const i of resolveMonth(items, m).filter((x) => x.kind === "income" && (x.from_month || x.to_month) && x.from_month === x.to_month))
      evs.push({ date: `${m}-01`, title: `${i.name} (bulan ini)`, kind: "income", amount_idr: i.amount_idr, source: "Alokasi Gaji" });
  for (const l of nw.liabilities) if (l.balance_idr > 0 && l.end_month && l.end_month >= today.slice(0, 7) && `${l.end_month}-01` < until)
    evs.push({ date: `${l.end_month}-28`, title: `${l.name}: cicilan terakhir`, kind: "bill", amount_idr: l.monthly_payment_idr, source: "Utang" });
  for (const g of goals) if (g.target_date >= today && g.target_date < until) evs.push({ date: g.target_date, title: `Tanggal target: ${g.name}`, kind: "goal", amount_idr: g.target_amount_idr, source: "Goal" });
  for (const p of prot) if (p.renewal_date) for (const d of expand({ date: p.renewal_date, repeat: "yearly" }, today, until))
    evs.push({ date: d, title: `Perpanjang ${p.name}`, kind: "insurance", amount_idr: p.premium_period === "yearly" ? p.premium_idr : null, source: "Proteksi" });

  const seen = new Set<string>();
  const list = evs
    .filter((e) => { const k = e.date + "|" + e.title; if (seen.has(k)) return false; seen.add(k); return true; })
    .sort((x, y) => x.date.localeCompare(y.date) || x.title.localeCompare(y.title))
    .map((e) => ({ ...e, days: Math.round((Date.parse(e.date) - Date.parse(today)) / 86400000) }));
  return {
    today,
    until,
    events: list,
    upcoming: list.filter((e) => e.days <= 14 && e.kind !== "income"),
    saved,
    detected: detected.map((d) => ({ ...d, date: d.date.startsWith("2000-") ? `tiap tanggal ${Number(d.date.slice(8))}` : d.date })),
    note: "Tanggal bertanda 'catatan …' dibaca otomatis dari catatan aset/anggaran dan tidak disimpan; ubah catatannya kalau tanggalnya berubah.",
  };
}

// ---------- Realisasi (pembungkus untuk API) ----------
export { getActuals, checkMonth };
export type { Assumptions };
