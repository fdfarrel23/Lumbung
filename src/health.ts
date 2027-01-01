import { addMonths, currentMonth, listBudget, resolveMonth, type BudgetItem } from "./budget.ts";
import { getNetWorth } from "./networth.ts";
import { getPortfolio, type Position } from "./service.ts";

export type Status = "good" | "watch" | "risk" | "na";

export interface HealthCheck {
  code: string;
  label: string;
  value: number | null;
  display: string;
  target: string;
  status: Status;
  advice: string;
}

/** Potongan nilai saat aset harus dijual cepat (harga turun, selisih buyback, waktu cair). */
export const HAIRCUT: Record<string, number> = { cash: 1, fund: 1, bond: 0.95, gold: 0.9, stock: 0.7 };

const pctS = (n: number) => n.toFixed(0) + "%";
const idr = (n: number) => "Rp" + Math.round(n).toLocaleString("id-ID");

/** Rata-rata pengeluaran rutin per bulan (tanpa pos sekali-bayar) untuk 12 bulan ke depan. */
export function averageRoutineExpense(items: BudgetItem[], start: string, months = 12): number {
  let sum = 0;
  for (let k = 0; k < months; k++) {
    const m = addMonths(start, k);
    sum += resolveMonth(items, m)
      .filter((i) => i.kind === "expense" && !(i.from_month && i.from_month === i.to_month))
      .reduce((s, i) => s + i.amount_idr, 0);
  }
  return sum / months;
}

export interface HealthInput {
  positions: Pick<Position, "type" | "symbol" | "currency" | "value_idr" | "emergency" | "liquidity">[];
  liquid_total: number;
  income_month: number;
  saving_invest_month: number;
  routine_expense_avg: number;
  debt_payment_month: number;
}

/**
 * Enam pemeriksaan yang biasa dipakai perencana keuangan pribadi.
 * Ambang mengikuti pedoman umum (dana darurat 3-6 bulan untuk lajang, menabung >=20%,
 * cicilan <=30% penghasilan) dan aturan pribadi (saham AS maks 30%, jangan menumpuk di satu kelas).
 */
export function assessHealth(h: HealthInput): HealthCheck[] {
  const sumWhere = (f: (p: HealthInput["positions"][number]) => boolean) =>
    h.positions.filter(f).reduce((s, p) => s + (p.value_idr ?? 0), 0);
  const total = h.liquid_total;
  const checks: HealthCheck[] = [];

  // Dana darurat setelah potongan (obligasi/emas bisa turun saat dijual cepat), sama dengan halaman Ketahanan
  const ef = h.positions.filter((p) => p.emergency).reduce((s, p) => s + (p.value_idr ?? 0) * (HAIRCUT[p.type] ?? 1), 0);
  const efMonths = h.routine_expense_avg > 0 ? ef / h.routine_expense_avg : null;
  checks.push({
    code: "emergency_fund",
    label: "Dana darurat",
    value: efMonths,
    display: efMonths == null ? "-" : efMonths.toFixed(1).replace(".", ",") + " bln",
    target: "6 bulan biaya rutin",
    status: efMonths == null ? "na" : efMonths >= 6 ? "good" : efMonths >= 3 ? "watch" : "risk",
    advice:
      efMonths == null
        ? "Isi pos pengeluaran di Alokasi Gaji agar cakupan bisa dihitung."
        : efMonths >= 6
          ? `Cukup. ${idr(ef)} menutup ${efMonths.toFixed(1).replace(".", ",")} bulan biaya rutin.`
          : `${idr(ef)} menutup ${efMonths.toFixed(1).replace(".", ",")} bulan. Kurang ${idr(6 * h.routine_expense_avg - ef)} untuk 6 bulan (biaya rutin ±${idr(h.routine_expense_avg)}/bln).`,
  });

  const sr = h.income_month > 0 ? (h.saving_invest_month / h.income_month) * 100 : null;
  checks.push({
    code: "savings_rate",
    label: "Rasio menabung",
    value: sr,
    display: sr == null ? "-" : pctS(sr),
    target: "minimal 20% penghasilan",
    status: sr == null ? "na" : sr >= 20 ? "good" : sr >= 10 ? "watch" : "risk",
    advice: sr == null ? "Belum ada pemasukan di bulan ini." : sr >= 20 ? "Di atas pedoman 20%. Pertahankan." : "Naikkan porsi tabungan/investasi sebelum belanja.",
  });

  const dsr = h.income_month > 0 ? (h.debt_payment_month / h.income_month) * 100 : null;
  checks.push({
    code: "debt_ratio",
    label: "Rasio cicilan",
    value: dsr,
    display: dsr == null ? "-" : pctS(dsr),
    target: "maksimal 30% penghasilan",
    status: dsr == null ? "na" : dsr <= 30 ? "good" : dsr <= 40 ? "watch" : "risk",
    advice: dsr === 0 ? "Bebas cicilan bulan ini." : dsr != null && dsr <= 30 ? "Masih aman. Hindari cicilan baru sebelum target tercapai." : "Cicilan terlalu besar; tunda utang baru.",
  });

  const byType = new Map<string, number>();
  for (const p of h.positions) byType.set(p.type, (byType.get(p.type) ?? 0) + (p.value_idr ?? 0));
  const LBL: Record<string, string> = { stock: "Saham", gold: "Emas", cash: "Kas", bond: "Obligasi", fund: "Reksa dana" };
  let topT = "", topV = 0;
  for (const [t, v] of byType) if (v > topV) { topT = t; topV = v; }
  const conc = total > 0 ? (topV / total) * 100 : null;
  checks.push({
    code: "concentration",
    label: "Konsentrasi terbesar",
    value: conc,
    display: conc == null ? "-" : `${LBL[topT] ?? topT} ${pctS(conc)}`,
    target: "satu kelas aset maks 40%",
    status: conc == null ? "na" : conc <= 40 ? "good" : conc <= 55 ? "watch" : "risk",
    advice:
      conc != null && conc > 40
        ? `${LBL[topT] ?? topT} terlalu dominan. Arahkan setoran baru ke kelas lain sampai porsinya turun, tanpa perlu menjual.`
        : "Sebaran antar kelas aset cukup seimbang.",
  });

  const usd = sumWhere((p) => p.currency === "USD");
  const usdPct = total > 0 ? (usd / total) * 100 : null;
  checks.push({
    code: "us_equity",
    label: "Saham/ETF AS",
    value: usdPct,
    display: usdPct == null ? "-" : pctS(usdPct),
    target: "maksimal 30% aset likuid",
    status: usdPct == null ? "na" : usdPct <= 30 ? "good" : usdPct <= 35 ? "watch" : "risk",
    advice: usdPct != null && usdPct <= 30 ? `Ruang tersisa sekitar ${idr(0.3 * total - usd)} sebelum batas 30%.` : "Di atas pedoman 30%; pertimbangkan menahan pembelian saham AS.",
  });

  const quick = sumWhere((p) => p.liquidity === "liquid");
  const qPct = total > 0 ? (quick / total) * 100 : null;
  checks.push({
    code: "liquidity",
    label: "Bisa cair cepat",
    value: qPct,
    display: qPct == null ? "-" : pctS(qPct),
    target: "minimal 25% aset likuid",
    status: qPct == null ? "na" : qPct >= 25 ? "good" : qPct >= 15 ? "watch" : "risk",
    advice: "Aset bertanda Likuid (kas, RDPU, saham) bisa dicairkan dalam hitungan hari; emas dan SBN butuh waktu atau potongan.",
  });

  return checks;
}

export async function getHealth(env: Parameters<typeof getPortfolio>[0]) {
  const month = currentMonth();
  const [pf, items, nw] = await Promise.all([getPortfolio(env), listBudget(env), getNetWorth(env)]);
  const act = resolveMonth(items, month);
  const sum = (k: string) => act.filter((i) => i.kind === k).reduce((s, i) => s + i.amount_idr, 0);
  const debt = nw.liabilities
    .filter((l) => l.balance_idr > 0 && (!l.end_month || l.end_month >= month))
    .reduce((s, l) => s + l.monthly_payment_idr, 0);
  const input: HealthInput = {
    positions: pf.positions,
    liquid_total: pf.total_value_idr,
    income_month: sum("income"),
    saving_invest_month: sum("saving") + sum("invest"),
    routine_expense_avg: averageRoutineExpense(items, month),
    debt_payment_month: debt,
  };
  const checks = assessHealth(input);
  const score = Math.round(
    (checks.filter((c) => c.status !== "na").reduce((s, c) => s + (c.status === "good" ? 1 : c.status === "watch" ? 0.5 : 0), 0) /
      Math.max(checks.filter((c) => c.status !== "na").length, 1)) * 100,
  );
  return {
    month,
    score,
    routine_expense_avg_idr: Math.round(input.routine_expense_avg),
    checks,
    note: "Pedoman umum perencanaan keuangan, bukan saran investasi personal. Biaya rutin = rata-rata pengeluaran 12 bulan ke depan tanpa pos sekali-bayar.",
  };
}
