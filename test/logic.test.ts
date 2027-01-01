import { periodEnd, periodOf, periodStart } from "../src/period.ts";
import { test } from "node:test";
import assert from "node:assert/strict";
import { parseYahooChart } from "../src/providers.ts";
import { refreshPrices, valuePortfolio, jakartaDate, validateAssetInput, ValidationError } from "../src/service.ts";
import { forecast, requiredMonthly, validateAssumptions, DEFAULT_ASSUMPTIONS } from "../src/planning.ts";

test("parseYahooChart membaca harga dan mata uang", () => {
  const q = parseYahooChart({ chart: { result: [{ meta: { regularMarketPrice: 9250, currency: "IDR" } }] } }, "BBCA.JK");
  assert.deepEqual(q, { symbol: "BBCA.JK", price: 9250, currency: "IDR", source: "yahoo" });
  assert.equal(parseYahooChart({ chart: { result: null } }, "X"), null);
  assert.equal(parseYahooChart({ chart: { result: [{ meta: { regularMarketPrice: 0 } }] } }, "X"), null);
});

const asset = (o: any) => ({ id: 1, name: null, notes: null, created_at: "", updated_at: "", avg_cost: 0, currency: "IDR", ...o });
const price = (symbol: string, price: number, currency = "IDR") => ({ symbol, price, currency, source: "t", fetched_at: new Date().toISOString() });

test("valuePortfolio: IDR, USD, emas, kas, dan aset tanpa harga", () => {
  const p = valuePortfolio(
    [
      asset({ id: 1, type: "stock", symbol: "BBCA.JK", quantity: 1000, avg_cost: 9000 }),
      asset({ id: 2, type: "stock", symbol: "AAPL", quantity: 10, avg_cost: 150, currency: "USD" }),
      asset({ id: 3, type: "gold", symbol: "ANTAM", quantity: 10, avg_cost: 2_000_000 }),
      asset({ id: 4, type: "cash", symbol: "RDN", quantity: 5_000_000 }),
      asset({ id: 5, type: "stock", symbol: "TLKM.JK", quantity: 100, avg_cost: 3000 }),
    ],
    [price("BBCA.JK", 10000), price("AAPL", 200, "USD"), price("ANTAM", 2_500_000), price("USDIDR", 16000)],
  );
  assert.equal(p.positions[0].value_idr, 10_000_000);
  assert.equal(p.positions[1].value_idr, 32_000_000);
  assert.equal(p.positions[2].value_idr, 24_625_000); // setelah PPh 22 1,5%
  assert.equal(p.positions[3].value_idr, 5_000_000);
  assert.deepEqual(p.unpriced, ["TLKM.JK"]);
  assert.equal(p.total_value_idr, 71_625_000);
  // biaya: 9jt + 24jt + 20jt = 53jt (TLKM tanpa harga tidak ikut)
  assert.equal(p.total_cost_idr, 53_000_000);
  // nilai posisi berinvestasi 10+32+24,625 = 66,625jt, biaya 53jt, kas tidak ikut P&L
  assert.equal(p.pnl_idr, 13_625_000);
});

test("jakartaDate memakai UTC+7", () => {
  assert.equal(jakartaDate(new Date("2026-12-17T18:00:00Z")), "2026-12-18");
});

test("validasi aset", () => {
  assert.throws(() => validateAssetInput({ type: "crypto", symbol: "X", quantity: 1 }, false), ValidationError);
  assert.throws(() => validateAssetInput({ type: "stock", symbol: "", quantity: 1 }, false), ValidationError);
  assert.throws(() => validateAssetInput({ type: "stock", symbol: "A", quantity: -1 }, false), ValidationError);
  assert.equal((validateAssetInput({ type: "stock", symbol: " bbca.jk ", quantity: 5 }, false) as any).symbol, "BBCA.JK");
});

test("forecast: nol return = hanya akumulasi setoran; urutan skenario", () => {
  const zero = { returns: { stock: { mean: 0, vol: 0 }, gold: { mean: 0, vol: 0 }, cash: { mean: 0, vol: 0 }, bond: { mean: 0, vol: 0 }, fund: { mean: 0, vol: 0 } }, inflation: 0 };
  const pts = forecast({ stock: 100, gold: 0, cash: 0 }, 10, 2, zero, null);
  assert.equal(pts[2].base, 100 + 10 * 24);
  assert.equal(pts[2].contributed, 240);
  const real = forecast({ stock: 1e6, gold: 1e6, cash: 1e6 }, 1e5, 10, DEFAULT_ASSUMPTIONS, null);
  const last = real[real.length - 1];
  assert.ok(last.pessimistic < last.base && last.base < last.optimistic);
  assert.ok(last.base_real < last.base);
});

test("requiredMonthly konsisten dengan forecast", () => {
  const r = 0.08;
  const need = requiredMonthly(10_000_000, 100_000_000, 60, r)!;
  const a = { returns: { stock: { mean: r, vol: 0 }, gold: { mean: r, vol: 0 }, cash: { mean: r, vol: 0 }, bond: { mean: r, vol: 0 }, fund: { mean: r, vol: 0 } }, inflation: 0 };
  const pts = forecast({ stock: 10_000_000, gold: 0, cash: 0 }, need, 5, a, null);
  assert.ok(Math.abs(pts[5].base - 100_000_000) < 1000, String(pts[5].base));
  assert.equal(requiredMonthly(1e9, 1e6, 12, 0.05), 0);
  assert.equal(requiredMonthly(0, 1e6, 0, 0.05), null);
});

test("validateAssumptions menolak nilai tidak masuk akal", () => {
  assert.throws(() => validateAssumptions({ returns: { stock: { mean: 5 } } }), ValidationError);
  assert.throws(() => validateAssumptions({ inflation: "x" }), ValidationError);
});

test("projectMonths cocok dengan forecast pada kelipatan 12 bulan", async () => {
  const { projectMonths } = await import("../src/planning.ts");
  const v = { stock: 5e6, gold: 3e6, cash: 2e6 };
  const f = forecast(v, 1e6, 3, DEFAULT_ASSUMPTIONS, null)[3];
  const p = projectMonths(v, 1e6, 36, DEFAULT_ASSUMPTIONS, null);
  assert.equal(p.base, f.base);
  assert.equal(p.pessimistic, f.pessimistic);
  assert.equal(p.optimistic, f.optimistic);
});

test("valuePortfolio: obligasi/reksa dana bernilai manual, tanpa P&L", () => {
  const p = valuePortfolio(
    [
      asset({ id: 1, type: "bond", symbol: "SBR015-T2", quantity: 2_916_000, avg_cost: 2_992_500 }),
      asset({ id: 2, type: "fund", symbol: "RDPU-TRIM", quantity: 901_150 }),
      asset({ id: 3, type: "cash", symbol: "KAS", quantity: 8_000_000, emergency: 1, platform: "Rekening Bank" }),
    ],
    [],
  );
  assert.equal(p.total_value_idr, 11_817_150);
  assert.equal(p.unpriced.length, 0);
  assert.equal(p.pnl_idr, -76_500); // obligasi rugi kapital; RDPU tanpa modal diabaikan; kas tidak dihitung
  assert.equal(p.total_cost_idr, 2_992_500);
  assert.equal(p.positions[2].emergency, true);
});

test("monthsToReach: sudah tercapai = 0, tidak tercapai = null, dan monoton terhadap setoran", async () => {
  const { monthsToReach, DEFAULT_ASSUMPTIONS } = await import("../src/planning.ts");
  const v: any = { stock: 0, gold: 0, cash: 50e6, bond: 0, fund: 0 };
  assert.equal(monthsToReach(v, 0, 40e6, 60, DEFAULT_ASSUMPTIONS, null).base, 0);
  assert.equal(monthsToReach(v, 0, 1e12, 60, DEFAULT_ASSUMPTIONS, null).base, null);
  const slow = monthsToReach(v, 1e6, 100e6, 240, DEFAULT_ASSUMPTIONS, null).base!;
  const fast = monthsToReach(v, 6e6, 100e6, 240, DEFAULT_ASSUMPTIONS, null).base!;
  assert.ok(fast < slow && fast > 0);
});

test("anggaran: pos berfase, ringkasan per bulan, dan jadwal setoran", async () => {
  const { summarizeBudget, investSchedule, activeIn, addMonths } = await import("../src/budget.ts");
  const it = (id: number, kind: string, amount_idr: number, from_month: string | null = null, to_month: string | null = null): any => ({
    id, name: "x" + id, kind, amount_idr, notes: null, sort: id, grp: null, platform: null, from_month, to_month,
  });
  const items = [
    it(1, "income", 10_000_000),
    it(2, "expense", 4_000_000),
    it(3, "expense", 2_652_000, null, "2026-12"), // cicilan berakhir Des 2026
    it(4, "invest", 2_000_000, null, "2026-12"),
    it(5, "invest", 5_000_000, "2027-01"),
    it(6, "invest", 4_725_000, "2027-03", "2027-03"), // THR sekali
    it(7, "saving", 300_000),
  ];
  const des = summarizeBudget(items, "2026-12");
  assert.equal(des.expense, 6_652_000);
  assert.equal(des.invest, 2_000_000);
  assert.equal(des.unallocated, 10_000_000 - 6_652_000 - 2_000_000 - 300_000);
  const jan = summarizeBudget(items, "2027-01");
  assert.equal(jan.expense, 4_000_000);
  assert.equal(Math.round(jan.savings_rate_pct!), 53);
  assert.deepEqual(investSchedule(items, "2026-12", 5), [2_000_000, 5_000_000, 5_000_000, 9_725_000, 5_000_000]);
  assert.equal(addMonths("2026-12", 1), "2027-01");
  assert.equal(addMonths("2027-01", -1), "2026-12");
  assert.ok(activeIn(it(9, "invest", 1, null, null), "2030-05"));
  assert.equal(summarizeBudget([], "2026-12").savings_rate_pct, null);
});

test("forecast dengan jadwal setoran per bulan sama dengan setoran tetap bila jadwal rata", async () => {
  const { forecast, DEFAULT_ASSUMPTIONS } = await import("../src/planning.ts");
  const v: any = { stock: 10e6, gold: 0, cash: 0, bond: 0, fund: 0 };
  const flat = forecast(v, 1e6, 2, DEFAULT_ASSUMPTIONS, null);
  const sched = forecast(v, Array(24).fill(1e6), 2, DEFAULT_ASSUMPTIONS, null);
  assert.deepEqual(sched.map((p) => p.base), flat.map((p) => p.base));
  assert.equal(sched[2].contributed, 24e6);
  const higher = forecast(v, [5e6, ...Array(23).fill(1e6)], 2, DEFAULT_ASSUMPTIONS, null);
  assert.ok(higher[1].base > flat[1].base);
});

test("penyusutan aset tetap: tahun pertama 30%, berikutnya 20%, tidak negatif sebelum dibeli", async () => {
  const { depreciatedValue, yearsBetween, fixedAssetView } = await import("../src/networth.ts");
  assert.equal(depreciatedValue(10_000_000, 0.3, 0.2, 0), 10_000_000);
  assert.equal(depreciatedValue(10_000_000, 0.3, 0.2, 1), 7_000_000);
  assert.equal(depreciatedValue(10_000_000, 0.3, 0.2, 2), 5_600_000);
  assert.equal(depreciatedValue(10_000_000, 0.3, 0.2, -1), 10_000_000);
  assert.ok(Math.abs(yearsBetween("2026-07-01", "2027-07-01") - 1) < 0.01);
  const v = fixedAssetView({ id: 1, name: "m", purchase_date: "2026-07-01", cost_idr: 13_150_000, reference_idr: 11_500_000, rate_year1: 0.3, rate_after: 0.2, notes: null }, "2027-07-01");
  assert.ok(Math.abs(v.current_value_idr - 8_050_000) < 40_000);
  assert.equal(v.schedule.length, 6);
  assert.ok(v.loss_vs_cost_idr < 0);
});

test("cek kesehatan: dana darurat, konsentrasi, saham AS", async () => {
  const { assessHealth, averageRoutineExpense } = await import("../src/health.ts");
  const c = assessHealth({
    positions: [
      { type: "gold", symbol: "ANTAM", currency: "IDR", value_idr: 28e6, emergency: false, liquidity: "semi" },
      { type: "cash", symbol: "KAS", currency: "IDR", value_idr: 8e6, emergency: true, liquidity: "liquid" },
      { type: "stock", symbol: "SPY", currency: "USD", value_idr: 4e6, emergency: false, liquidity: "liquid" },
    ],
    liquid_total: 40e6, income_month: 9.8e6, saving_invest_month: 4.5e6, routine_expense_avg: 3e6, debt_payment_month: 2.652e6,
  });
  const by = Object.fromEntries(c.map((x) => [x.code, x]));
  assert.equal(by.emergency_fund.status, "risk"); // 2,7 bulan
  assert.ok(Math.abs(by.emergency_fund.value - 8 / 3) < 1e-9);
  assert.equal(by.savings_rate.status, "good");
  assert.equal(by.debt_ratio.status, "good");
  assert.equal(by.concentration.status, "risk"); // emas 70%
  assert.equal(by.us_equity.status, "good");
  const items = [
    { id: 1, name: "a", kind: "expense", amount_idr: 1000, notes: null, sort: 0, grp: null, platform: null, from_month: null, to_month: null },
    { id: 2, name: "thr", kind: "expense", amount_idr: 5000, notes: null, sort: 0, grp: null, platform: null, from_month: "2027-03", to_month: "2027-03" },
    { id: 3, name: "c", kind: "expense", amount_idr: 1200, notes: null, sort: 0, grp: null, platform: null, from_month: null, to_month: "2026-12" },
  ];
  assert.equal(averageRoutineExpense(items as any, "2026-12", 12), 1000 + 1200 / 12);
});

test("anggaran: pos persen ikut pemasukan acuan dan pos sisa menampung selisih", async () => {
  const { resolveMonth, summarizeBudget } = await import("../src/budget.ts");
  const base = { notes: null, sort: 0, grp: null, platform: null, pct: null, base_item_id: null, remainder: 0 };
  const items: any[] = [
    { ...base, id: 1, name: "Gaji", kind: "income", amount_idr: 10_000_000, from_month: null, to_month: null },
    { ...base, id: 2, name: "THR", kind: "income", amount_idr: 8_400_000, from_month: "2027-03", to_month: "2027-03" },
    { ...base, id: 3, name: "Lebaran", kind: "expense", amount_idr: 1_575_000, from_month: "2027-03", to_month: "2027-03", pct: 25, base_item_id: 2 },
    { ...base, id: 4, name: "Inv THR", kind: "invest", amount_idr: 4_725_000, from_month: "2027-03", to_month: "2027-03", pct: 75, base_item_id: 2 },
    { ...base, id: 5, name: "Hidup", kind: "expense", amount_idr: 3_000_000, from_month: null, to_month: null },
    { ...base, id: 6, name: "RDPU", kind: "invest", amount_idr: 900_000, from_month: null, to_month: null, remainder: 1 },
  ];
  const mar = resolveMonth(items, "2027-03");
  assert.equal(mar.find((i) => i.id === 3)!.amount_idr, 2_100_000);
  assert.equal(mar.find((i) => i.id === 4)!.amount_idr, 6_300_000);
  assert.equal(mar.find((i) => i.id === 6)!.amount_idr, 7_000_000);
  assert.equal(summarizeBudget(items, "2027-03").unallocated, 0);
  assert.equal(summarizeBudget(items, "2027-04").unallocated, 0);
  items[0].amount_idr = 2_000_000; // pemasukan turun: pos sisa dipotong sampai 0, kekurangan tetap terlihat
  assert.equal(resolveMonth(items, "2027-04").find((i) => i.id === 6)!.amount_idr, 0);
  assert.equal(summarizeBudget(items, "2027-04").unallocated, -1_000_000);
});

test("wishlist: tunai setelah target tidak menunda target, cicilan sebelum target menunda", async () => {
  const { planPurchases, priceWindow } = await import("../src/wishlist.ts");
  const { DEFAULT_ASSUMPTIONS } = await import("../src/planning.ts");
  const ctx: any = {
    start: "2026-12", values: { stock: 4e6, gold: 28e6, cash: 8e6, bond: 11e6, fund: 1e6 }, a: DEFAULT_ASSUMPTIONS, targets: null,
    invest: Array(72).fill(6.3e6), income: Array(72).fill(9.8e6), debt: Array(72).fill(0),
    goal: { id: 1, name: "Rp100 jt", target_idr: 100e6 }, emergency_months: 3.8, emergency_idr: 12.9e6, routine_expense_idr: 3.4e6, free_liquid_idr: 39e6,
  };
  const base = { notes: null, status: "planned", tenor_months: 12, interest_pct: 0, admin_fee_idr: 0, fund_monthly_idr: null, after_goal: 1 };
  const r = planPurchases(ctx, [
    { ...base, id: 1, name: "MacBook", price_idr: 25e6, category: "keinginan", shop_kind: "apple_mac", priority: 1 },
    { ...base, id: 2, name: "AirPods", price_idr: 2e6, category: "keinginan", shop_kind: "apple_audio", priority: 2 },
  ] as any);
  const mac = r.items[0];
  assert.equal(mac.recommended, "cash_after_goal");
  const a = mac.options.find((o: any) => o.code === "cash_after_goal")!;
  assert.equal(a.goal_delay_months, 0);
  assert.ok(a.buy_month! > mac.base_goal_month!);
  const c = mac.options.find((o: any) => o.code === "installment_0")!;
  assert.ok(c.goal_delay_months! > 0);
  const d = mac.options.find((o: any) => o.code === "installment_interest")!;
  assert.ok(d.interest_cost_idr > 0 && d.gates.some((g: any) => g.code === "interest" && g.status === "risk"));
  // AirPods direncanakan setelah MacBook
  assert.ok(r.items[1].options.find((o: any) => o.code === "cash_after_goal")!.buy_month! >= a.buy_month!);
  assert.deepEqual(priceWindow("apple_mac", "2027-10"), { month: "2027-11", label: "Promo 11.11", wait_months: 1 });
  assert.equal(priceWindow("lainnya", "2027-10"), null);
});

test("penasehat: arah setoran tidak pernah ke kelas yang sudah kelebihan, dan totalnya utuh", async () => {
  const { routeContribution, monthsToBalance } = await import("../src/advisor.ts");
  const values = { stock: 4e6, gold: 28e6, cash: 8e6, bond: 11e6, fund: 1e6 };
  const t = { stock: 25, bond: 30, fund: 15, gold: 15, cash: 15 };
  const r = routeContribution(values, t, 6_300_000);
  assert.equal(r.gold, 0);
  assert.equal(Object.values(r).reduce((s, v) => s + v, 0), 6_300_000);
  assert.ok(r.stock > 0 && r.bond > 0 && r.fund > 0);
  const m = monthsToBalance(values, t, Array(60).fill(6_300_000));
  assert.ok(m !== null && m > 0 && m < 60);
});

test("penasehat: dana darurat bertingkat memakai potongan nilai", async () => {
  const { emergencyTiers } = await import("../src/advisor.ts");
  const pos = [
    { type: "cash", symbol: "KAS", name: null, value_idr: 8e6, emergency: true, liquidity: "liquid" },
    { type: "bond", symbol: "PBS", name: null, value_idr: 5e6, emergency: true, liquidity: "semi" },
    { type: "gold", symbol: "ANTAM", name: null, value_idr: 28e6, emergency: false, liquidity: "semi" },
    { type: "bond", symbol: "SBR", name: null, value_idr: 3e6, emergency: false, liquidity: "locked" },
  ] as any;
  const e = emergencyTiers(pos, 3e6);
  assert.equal(e.tiers[0].usable_idr, 8e6);
  assert.equal(e.tiers[1].usable_idr, 4.75e6);
  assert.equal(e.tiers[2].usable_idr, 25.2e6); // SBR terkunci tidak dihitung
  assert.equal(e.shortfall_idr, 18e6 - 12.75e6);
  assert.equal(e.status, "watch");
});

test("penasehat: tanggal dari catatan aset dan agenda berulang", async () => {
  const { detectFromNotes, expand } = await import("../src/advisor.ts");
  const d = detectFromNotes(
    [{ symbol: "SBR015", name: null, notes: "Kupon 6,75%/thn dibayar tgl 10 tiap bulan. Jatuh tempo 10 Okt 2028. Early redemption mulai 27 Okt 2027 09:00 WIB." },
     { symbol: "FR0095", name: null, notes: "yield 6,52%, jatuh tempo 15 Agt 2028." }],
    [{ name: "Gaji", notes: "Tanpa lembur. Cair tiap tanggal 26.", amount_idr: 9.8e6, from_month: null, to_month: null }],
  );
  const by = Object.fromEntries(d.map((x) => [x.title, x]));
  assert.equal(by["SBR015 jatuh tempo"].date, "2028-10-10");
  assert.equal(by["SBR015 bisa dicairkan lebih awal (early redemption)"].date, "2027-10-27");
  assert.equal(by["FR0095 jatuh tempo"].date, "2028-08-15");
  assert.equal(by["Kupon SBR015 masuk"].repeat, "monthly");
  assert.equal(by["Gaji cair"].date.slice(8), "26");
  assert.deepEqual(expand({ date: "2000-01-31", repeat: "monthly" }, "2027-01-15", "2027-03-31"), ["2027-01-31", "2027-02-28", "2027-03-31"]);
  assert.deepEqual(expand({ date: "2000-03-31", repeat: "yearly" }, "2026-12-20", "2028-12-01"), ["2027-03-31", "2028-03-31"]);
  assert.deepEqual(expand({ date: "2027-05-01", repeat: "none" }, "2026-12-20", "2027-12-01"), ["2027-05-01"]);
});

test("penasehat: realisasi dan koreksi setoran", async () => {
  const { monthActuals, summarizeActuals } = await import("../src/budget.ts");
  const items = [
    { id: 1, name: "Gaji", kind: "income", amount_idr: 10e6, notes: null, sort: 0, grp: null, platform: null, from_month: null, to_month: null },
    { id: 2, name: "Makan", kind: "expense", amount_idr: 1e6, notes: null, sort: 0, grp: null, platform: null, from_month: null, to_month: null },
    { id: 3, name: "Kos", kind: "expense", amount_idr: 2e6, notes: null, sort: 0, grp: null, platform: null, from_month: null, to_month: null },
    { id: 4, name: "RDPU", kind: "invest", amount_idr: 5e6, notes: null, sort: 0, grp: null, platform: null, from_month: null, to_month: null },
  ] as any;
  const m1 = monthActuals(items, [{ item_id: 2, actual_idr: 1.4e6, done: 1, note: null }, { item_id: 3, actual_idr: null, done: 1, note: null }, { item_id: 4, actual_idr: 4.6e6, done: 1, note: null }], "2026-11");
  assert.equal(m1.recorded, true);
  assert.equal(m1.expense.diff, 400000);
  const m2 = monthActuals(items, [], "2026-12");
  assert.equal(m2.recorded, false);
  const s = summarizeActuals([m1, m2]);
  assert.equal(s.avg_overspend_idr, 400000);
  assert.equal(s.avg_invest_gap_idr, 400000);
  assert.equal(s.contribution_correction_idr, 800000);
});

test("penasehat: kenaikan gaji menambah setoran mulai tahun kedua", async () => {
  const { budgetContrib, DEFAULT_ASSUMPTIONS } = await import("../src/planning.ts");
  const items = [
    { id: 1, name: "Gaji", kind: "income", amount_idr: 10e6, notes: null, sort: 0, grp: null, platform: null, from_month: null, to_month: null },
    { id: 2, name: "RDPU", kind: "invest", amount_idr: 5e6, notes: null, sort: 0, grp: null, platform: null, from_month: null, to_month: null },
  ] as any;
  const flat = budgetContrib(items, "2027-01", 24, DEFAULT_ASSUMPTIONS);
  assert.equal(flat[0], 5e6); assert.equal(flat[23], 5e6);
  const up = budgetContrib(items, "2027-01", 24, { ...DEFAULT_ASSUMPTIONS, salary_growth: 0.1, raise_invest_share: 0.5 });
  assert.equal(up[11], 5e6);
  assert.equal(up[12], 5e6 + 10e6 * 0.1 * 0.5);
  assert.equal(budgetContrib(items, "2027-01", 2, DEFAULT_ASSUMPTIONS, 6e6)[0], 0);
});

test("feed: parser NAB kontan", async () => {
  const { parseKontanNav } = await import("../src/feeds.ts");
  const html = `<table><tr><th>No</th><th>Tanggal</th><th>Daily</th><th>NAB</th><th>HPR</th></tr>
    <tr><td>64</td><td>17 Desember 2026</td><td>0.01</td><td>2083.36</td><td>1.00014551</td></tr>
    <tr><td>65</td><td>18 Desember 2026</td><td>0.01</td><td>2083.67</td><td>1.00014741</td></tr></table>`;
  assert.deepEqual(parseKontanNav(html), { date: "2026-12-18", price: 2083.67 });
  assert.throws(() => parseKontanNav("<p>kosong</p>"));
});

test("feed: bunga berjalan dan nilai obligasi", async () => {
  const { accruedInterest, couponDates, feedValue } = await import("../src/feeds.ts");
  // FR0095 kupon 6,375% tiap 15 Feb/15 Agt; 15 Nov = separuh periode
  const half = accruedInterest(3e6, 0.06375, 2, "2028-08-15", "2026-11-15");
  assert.ok(Math.abs(half - 95625 * (92 / 184)) < 1);
  // Bila dibeli 26 Nov, bunga berjalan baru dihitung sejak tanggal beli
  assert.ok(accruedInterest(3e6, 0.06375, 2, "2028-08-15", "2026-12-17", "2026-11-26") < 12000);
  assert.deepEqual(couponDates("2028-08-15", 2, "2026-12-01", "2027-12-31"), ["2027-02-15", "2027-08-15"]);
  const base = { asset_id: 1, code: "FR0095", units: null, coupon_rate: 0.06375, coupon_freq: 2, maturity_date: "2028-08-15", purchase_date: null, coupon_tax: 0.1, enabled: 1, last_date: null, last_source: null, last_error: null, checked_at: null, created_at: "" };
  assert.equal(feedValue({ ...base, source: "bond_price", nominal_idr: 3e6, last_price: 100 } as any, "2027-02-15"), 3e6);
  // Bunga berjalan dipotong pajak kupon 10%
  const mid = feedValue({ ...base, source: "bond_price", nominal_idr: 3e6, last_price: 100 } as any, "2026-11-15")!;
  assert.ok(Math.abs(mid - (3e6 + 95625 * (92 / 184) * 0.9)) < 1);
  assert.equal(feedValue({ ...base, source: "nav", units: 10, nominal_idr: null, last_price: 2000 } as any, "2027-01-01"), 20000);
  assert.equal(feedValue({ ...base, source: "par", nominal_idr: 3e6, last_price: null } as any, "2027-01-01"), 3e6);
  assert.equal(feedValue({ ...base, source: "nav", units: 10, nominal_idr: null, last_price: null } as any, "2027-01-01"), null);
});

test("biaya: selisih kurs dihitung dari kurs tengah", async () => {
  const { txnCost } = await import("../src/txn.ts");
  const c = txnCost({ side: "topup", amount_idr: 3_000_000, usd_amount: 161.5, fx_mid: 18405, fee_idr: 0, tax_idr: 0 });
  assert.equal(Math.round(c.fx_spread_idr), 27593);
  const d = txnCost({ side: "buy", amount_idr: 1_010_000, usd_amount: null, fx_mid: null, fee_idr: 10_000, tax_idr: 0 });
  assert.equal(d.total_idr, 10_000); assert.equal(d.fx_spread_idr, 0);
});

test("pendapatan pasif: kupon bersih pajak sebelum jatuh tempo", async () => {
  const { projectCoupons, annualizedFromHistory } = await import("../src/income.ts");
  const c = projectCoupons([{ asset_id: 1, source: "par", nominal_idr: 3e6, coupon_rate: 0.0675, coupon_freq: 12, maturity_date: "2027-03-10", coupon_tax: 0.1, enabled: 1 }], "2027-01-01", "2027-12-31");
  assert.deepEqual(c.map((x) => x.date), ["2027-01-10", "2027-02-10", "2027-03-10"]);
  assert.equal(c[0].net_idr, 16875 * 0.9);
  const g = annualizedFromHistory([{ date: "2026-01-01", price: 1000 }, { date: "2027-01-01", price: 1050 }])!;
  assert.ok(Math.abs(g - 0.05) < 0.001);
  assert.equal(annualizedFromHistory([{ date: "2026-01-01", price: 1000 }, { date: "2026-01-05", price: 1001 }]), null);
});

test("emas Antam di atas Rp10 jt dinilai setelah PPh 22; di bawahnya utuh", async () => {
  const { valuePortfolio } = await import("../src/service.ts");
  const price = [{ symbol: "ANTAM", price: 2_000_000, currency: "IDR", source: "manual", fetched_at: "2026-12-26" }];
  const gold = (quantity: number) => [{ id: 1, type: "gold", symbol: "ANTAM", name: null, quantity, avg_cost: 1_500_000, currency: "IDR", emergency: 0 }];
  assert.equal(valuePortfolio(gold(13) as any, price as any).total_value_idr, 26_000_000 * 0.985);
  assert.equal(valuePortfolio(gold(5) as any, price as any).total_value_idr, 10_000_000);
});

test("bulan tanpa catatan tidak menampilkan realisasi", async () => {
  const { monthActuals } = await import("../src/budget.ts");
  const items = [{ id: 1, name: "Kos", kind: "expense", amount_idr: 500_000, from_month: null, to_month: null }];
  const m = monthActuals(items as any, [], "2026-07");
  assert.equal(m.expense.actual, null);
  assert.equal(m.expense.diff, null);
});

test("bulan beli pilihan sendiri dipatuhi", async () => {
  const { planPurchases } = await import("../src/wishlist.ts");
  const { DEFAULT_ASSUMPTIONS } = await import("../src/planning.ts");
  const ctx = { start: "2026-12", values: { stock: 0, gold: 0, cash: 60e6, bond: 0, fund: 0 }, a: DEFAULT_ASSUMPTIONS, targets: null,
    invest: Array(72).fill(6e6), income: Array(72).fill(10e6), debt: Array(72).fill(0), goal: { id: 1, name: "Rp100 jt", target_idr: 100e6 },
    emergency_months: 6, emergency_idr: 20e6, routine_expense_idr: 3e6, free_liquid_idr: 40e6 };
  const item = { id: 1, name: "Mac", price_idr: 25e6, category: "keinginan", shop_kind: "apple_mac", priority: 1, after_goal: 1, tenor_months: 12,
    interest_pct: 0, admin_fee_idr: 0, fund_monthly_idr: null, status: "planned", notes: null, target_month: "2027-10" };
  const r = planPurchases(ctx as any, [item as any]).items[0];
  for (const o of r.options) assert.ok(o.buy_month === null || o.buy_month >= "2027-10", o.code + " " + o.buy_month);
});

test("wishlist: ukuran dinilai dari aset sebelum bayar, dan barang kedua memakai sisa uang barang pertama", async () => {
  const { planPurchases } = await import("../src/wishlist.ts");
  const { DEFAULT_ASSUMPTIONS } = await import("../src/planning.ts");
  const zero = JSON.parse(JSON.stringify(DEFAULT_ASSUMPTIONS)); for (const k of Object.keys(zero.returns)) zero.returns[k].mean = 0;
  const ctx = { start: "2027-01", values: { stock: 0, gold: 0, cash: 60e6, bond: 0, fund: 0 }, a: zero, targets: null,
    invest: Array(72).fill(10e6), income: Array(72).fill(20e6), debt: Array(72).fill(0), goal: { id: 1, name: "Rp100 jt", target_idr: 100e6 },
    emergency_months: 6, emergency_idr: 20e6, routine_expense_idr: 3e6, free_liquid_idr: 40e6 };
  const b = { shop_kind: "lainnya", category: "keinginan", after_goal: 1, tenor_months: 12, interest_pct: 0, admin_fee_idr: 0, fund_monthly_idr: null, status: "planned", notes: null, target_month: null };
  const r = planPurchases(ctx as any, [{ ...b, id: 1, name: "A", price_idr: 25e6, priority: 1 }, { ...b, id: 2, name: "B", price_idr: 10e6, priority: 2 }] as any);
  const A = r.items[0], a = A.options.find((o) => o.code === "cash_after_goal")!;
  // Target tercapai Mei (60 + 4x10), menabung Mei-Jul: 10 + 10 + 5
  assert.equal(A.base_goal_month, "2027-05"); assert.equal(a.buy_month, "2027-07"); assert.equal(a.fund_months, 3);
  // Juli: aset 120 jt sebelum bayar -> 25/120 = 20,8% (sedikit di atas 20%), setelah bayar 105 jt
  const size = a.gates.find((g) => g.code === "size")!; assert.equal(size.status, "watch"); assert.match(size.detail, /20,8%/);
  assert.equal(a.liquid_after_idr, 105e6);
  // B memakai sisa 5 jt di Juli lalu 5 jt di Agustus
  assert.equal(r.items[1].options.find((o) => o.code === "cash_after_goal")!.buy_month, "2027-08");
  // Dibayar hari ini: target mundur 3 bulan, belum menyentuh dana darurat
  assert.equal(A.today.goal_delay_months, 3); assert.equal(A.today.touches_emergency, false);
});

test("wishlist: barang yang melanggar aturan tidak dianggap aman dan tidak memakan jatah barang lain", async () => {
  const { planPurchases } = await import("../src/wishlist.ts");
  const { DEFAULT_ASSUMPTIONS } = await import("../src/planning.ts");
  const ctx = { start: "2027-01", values: { stock: 0, gold: 0, cash: 8e6, bond: 0, fund: 0 }, a: DEFAULT_ASSUMPTIONS, targets: null,
    invest: Array(72).fill(0), income: Array(72).fill(0), debt: Array(72).fill(0), goal: null, emergency_months: null, emergency_idr: 0, routine_expense_idr: 0, free_liquid_idr: 8e6 };
  const b = { shop_kind: "lainnya", category: "keinginan", after_goal: 1, tenor_months: 12, interest_pct: 0, admin_fee_idr: 0, fund_monthly_idr: null, status: "planned", notes: null, target_month: null };
  const r = planPurchases(ctx as any, [{ ...b, id: 1, name: "Mobil", price_idr: 300e6, priority: 1 }, { ...b, id: 2, name: "Buku", price_idr: 2e5, priority: 2 }] as any);
  assert.equal(r.items[0].safe, false); assert.match(r.items[0].verdict, /^Jangan beli/);
  assert.equal(r.items[1].safe, true); assert.equal(r.items[1].options.find((o) => o.code === "cash_now")!.liquid_after_idr! > 7e6, true);
});

test("pindahan kas ke investasi bukan setoran baru; snapshot tanpa kas dilewati", async () => {
  const { splitChange } = await import("../src/service.ts");
  const old = { date: "2026-12-17", total_value_idr: 52e6, total_cost_idr: 40e6, cash_idr: null };
  const a = { date: "2026-12-26", total_value_idr: 57e6, total_cost_idr: 42e6, cash_idr: 13e6 };
  const b = { date: "2026-12-27", total_value_idr: 57.1e6, total_cost_idr: 50e6, cash_idr: 5e6 };
  assert.equal(splitChange([old, a]), null);
  const s = splitChange([old, a, b])!;
  assert.equal(s.from, "2026-12-26");
  assert.equal(s.deposit, 0);
  assert.ok(Math.abs(s.market - 0.1e6) < 1e-6);
});

test("refreshPrices: ANTAM dilewati tanpa request, error, atau menimpa harga manual", async () => {
  const written: string[] = [];
  const env = { DB: {
    prepare: () => { const st: any = { all: async () => ({ results: [{ type: "gold", symbol: "ANTAM" }] }), first: async () => null, bind: (sym: string) => { written.push(sym); return st; } }; return st; },
    batch: async () => [],
  } } as any;
  const urls: string[] = [];
  const f = (async (u: any) => { urls.push(String(u)); return new Response("x", { status: 500 }); }) as typeof fetch;
  const r = await refreshPrices(env, f);
  assert.deepEqual(Object.keys(r.errors), ["USDIDR"]);
  assert.ok(!written.includes("ANTAM"));
  assert.ok(!urls.some((u) => /logammulia|GC(=|%3D)F/.test(u)));
});

test("periode: tiap tanggal masuk tepat satu periode, untuk semua tanggal gajian", () => {
  assert.deepEqual([periodStart("2027-01", 26), periodEnd("2027-01", 26), periodOf("2027-01-01", 26), periodOf("2027-01-26", 26)], ["2026-12-26", "2027-01-25", "2027-01", "2027-02"]);
  assert.deepEqual([periodStart("2027-01", 5), periodEnd("2027-01", 5), periodOf("2027-01-04", 5)], ["2027-01-05", "2027-02-04", "2026-12"]);
  assert.deepEqual([periodStart("2027-02", 1), periodEnd("2027-02", 1)], ["2027-02-01", "2027-02-28"]);
  assert.equal(periodStart("2027-03", 31), "2027-02-28");
  for (let d = 1; d <= 31; d++) for (let t = Date.parse("2026-12-01"); t < Date.parse("2028-04-01"); t += 864e5) {
    const x = new Date(t).toISOString().slice(0, 10), m = periodOf(x, d);
    assert.ok(periodStart(m, d) <= x && x <= periodEnd(m, d), `${x} gajian ${d}`);
  }
});

test("setoran yang sudah dicentang tidak dihitung dua kali di proyeksi", async () => {
  const { upcomingContrib, DEFAULT_ASSUMPTIONS: A } = await import("../src/planning.ts");
  const inv = (id: number, amount_idr: number, from_month: string, to_month: string | null) => ({ id, name: "i" + id, kind: "invest", amount_idr, notes: null, sort: 0, grp: null, platform: null, from_month, to_month }) as any;
  const items = [inv(1, 4_000_000, "2027-01", "2027-01"), inv(2, 5_000_000, "2027-02", null)];
  const P26 = { month: "2027-01", payday: 26 }, P1 = { month: "2027-01", payday: 1 };
  // Gajian 26 Des sudah dipindahkan: setoran berikutnya = budget Februari, dibayar 26 Jan
  assert.deepEqual(upcomingContrib(items, "2027-01", P26, new Set([1]), 3, A), { contrib: [5e6, 5e6, 5e6], next_month: "2027-02", next_idr: 5e6 });
  assert.deepEqual(upcomingContrib(items, "2027-01", P26, new Set(), 2, A).contrib, [9e6, 5e6]);
  // Bulan kalender biasa
  assert.deepEqual(upcomingContrib(items, "2027-01", P1, new Set([1]), 3, A).contrib, [0, 5e6, 5e6]);
  assert.deepEqual(upcomingContrib(items, "2027-01", P1, new Set(), 2, A), { contrib: [4e6, 5e6], next_month: "2027-01", next_idr: 4e6 });
});

test("bantalan menghitung sinking fund, dan tanggungan rutin dibaca walau baru mulai bulan depan", async () => {
  const { bufferByMonth, bufferCheck, dependentsMonthly } = await import("../src/advisor.ts");
  const it = (id: number, name: string, kind: string, amount_idr: number, from_month: string | null = null, to_month: string | null = null) => ({ id, name, kind, amount_idr, notes: null, sort: 0, grp: null, platform: null, from_month, to_month }) as any;
  const items = [it(1, "Gaji", "income", 10e6), it(2, "Kos", "expense", 4e6), it(3, "Sinking fund", "saving", 300_000), it(4, "Reksa dana", "invest", 5_700_000), it(5, "Kiriman ortu", "expense", 600_000, "2027-02"), it(6, "Bantu ayah", "expense", 500_000, "2027-02", "2027-02")];
  const b = bufferCheck(bufferByMonth(items, "2027-01", 3));
  assert.equal(b.min_buffer_idr, 300_000); assert.equal(b.status, "watch");
  assert.equal(dependentsMonthly(items, "2027-01"), 600_000);
});

test("tanggal harus ada di kalender dan jumlah aset dibatasi", async () => {
  const { isoDate, validateAssetInput } = await import("../src/service.ts");
  assert.equal(isoDate("2028-02-29"), "2028-02-29");
  for (const d of ["2027-02-29", "2027-02-30", "2027-13-01", "01/01/2027", "", null, "0001-01-01", "1999-12-31", "2999-12-31"]) assert.throws(() => isoDate(d), undefined, String(d));
  assert.equal(isoDate("1985-06-01", "purchase_date", 1950), "1985-06-01");
  const a = { type: "cash", symbol: "BCA", quantity: 5e6, avg_cost: 1 };
  assert.ok(validateAssetInput(a, false));
  assert.throws(() => validateAssetInput({ ...a, quantity: 1e30 }, false), /terlalu besar/);
  assert.throws(() => validateAssetInput({ ...a, avg_cost: 1e14 }, false), /terlalu besar/);
});
