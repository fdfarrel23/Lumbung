import { addMonths, checkMonth, currentMonth, listBudget, resolveMonth } from "./budget.ts";
import { HAIRCUT, averageRoutineExpense } from "./health.ts";
import { getNetWorth } from "./networth.ts";
import { allocationByType, getAssumptions, plannedContrib, getTargets, listGoals, monthsToReach, projectMonths, type Assumptions } from "./planning.ts";
import { ValidationError, getPortfolio, type AssetType, type Env } from "./service.ts";

export const CATEGORIES = ["kebutuhan", "produktif", "keinginan"] as const;
export type Category = (typeof CATEGORIES)[number];

export const SHOP_KINDS = ["apple_mac", "apple_audio", "elektronik", "lainnya"] as const;
export type ShopKind = (typeof SHOP_KINDS)[number];

/**
 * Kalender momen harga biasanya turun (pola tahunan, bukan jaminan):
 * - Mac: Apple umumnya merilis MacBook Air baru sekitar Maret; model masuk Indonesia ±2 bulan kemudian (Mei–Jun) dengan promo peluncuran,
 *   dan generasi lama turun harga. Retailer resmi juga rutin promo 11.11, 12.12/Nataru, dan sale awal tahun (Januari).
 * - AirPods: model baru biasanya diumumkan bersama iPhone (September), masuk Indonesia Okt–Nov; generasi lama turun, ditambah 11.11/12.12.
 */
export const PRICE_WINDOWS: Record<ShopKind, { month: number; label: string; strength: number }[]> = {
  apple_mac: [
    { month: 1, label: "Sale awal tahun retailer resmi", strength: 2 },
    { month: 5, label: "MacBook Air baru masuk Indonesia, generasi lama turun", strength: 3 },
    { month: 6, label: "Promo peluncuran & cuci gudang generasi lama", strength: 3 },
    { month: 11, label: "Promo 11.11", strength: 2 },
    { month: 12, label: "Promo 12.12 & Natal–Tahun Baru", strength: 3 },
  ],
  apple_audio: [
    { month: 1, label: "Sale awal tahun", strength: 1 },
    { month: 10, label: "AirPods baru masuk Indonesia, generasi lama turun", strength: 2 },
    { month: 11, label: "Promo 11.11", strength: 3 },
    { month: 12, label: "Promo 12.12 & Natal–Tahun Baru", strength: 3 },
  ],
  elektronik: [
    { month: 11, label: "Promo 11.11", strength: 2 },
    { month: 12, label: "Promo 12.12 / Harbolnas", strength: 3 },
    { month: 1, label: "Sale awal tahun", strength: 1 },
  ],
  lainnya: [],
};
export const AVOID: Record<ShopKind, string | null> = {
  apple_mac: "Hindari Feb–Mar: menjelang MacBook Air generasi baru, harga belum turun dan model lama akan cepat terasa usang.",
  apple_audio: "Hindari Agustus: menjelang pengumuman September, tunggu model baru atau diskon model lama.",
  elektronik: null,
  lainnya: null,
};

/** Panduan memilih model (hasil riset, per Desember 2026). Diperbarui manual saat ada kabar baru. */
export const MODEL_GUIDE: Partial<Record<ShopKind, { as_of: string; facts: string[]; rule: string; pick: string }>> = {
  apple_mac: {
    as_of: "Des 2026",
    facts: [
      "Harga resmi MacBook Air M5 13\" 16GB/512GB naik dari Rp20,5 jt (Mei 2026) ke ±Rp25 jt sejak Juli 2026 karena krisis RAM global; varian 24GB/1TB ±Rp35 jt.",
      "Produsen memori memperkirakan kelangkaan berlangsung sampai 2027, jadi harga Mac kemungkinan belum turun banyak tahun depan.",
      "MacBook Air M6 diperkirakan diumumkan sekitar Maret 2027 dan biasanya masuk Indonesia ±2 bulan kemudian; desain baru OLED diperkirakan paling cepat akhir 2027–2028.",
    ],
    rule: "Saat siap beli: pilih M6 bila harganya maks ±5% di atas M5; kalau selisihnya lebih besar, M5 yang didiskon adalah pilihan paling hemat. Jangan menunggu model OLED.",
    pick: "MacBook Air 13\" 16GB/512GB (±Rp25 jt) sudah cukup untuk kerja harian & coding ringan; beban berat (banyak container/VM) lebih hemat dijalankan di server. Hindari upgrade ke 24GB/1TB (+±Rp10 jt) sebelum target berikutnya tercapai.",
  },
  apple_audio: {
    as_of: "Des 2026",
    facts: [
      "AirPods 4 resmi Rp2,499 jt (ANC Rp3,499 jt); di toko resmi marketplace sering ±Rp1,9–2,2 jt dengan garansi iBox.",
      "AirPods tidak ikut naik harga akibat krisis memori.",
    ],
    rule: "Beli di toko resmi/official store bergaransi resmi; hindari harga yang jauh di bawah ±Rp1,8 jt karena hampir pasti tiruan.",
    pick: "AirPods 4 (tanpa ANC) sesuai anggaran Rp2 jt; ANC butuh ±Rp1 jt lebih.",
  },
};

/** Jendela harga terdekat pada/sesudah bulan siap beli (maks 12 bulan menunggu). */
export function priceWindow(kind: ShopKind, readyMonth: string | null) {
  const w = PRICE_WINDOWS[kind];
  if (!readyMonth || !w.length) return null;
  for (let k = 0; k <= 12; k++) {
    const m = addMonths(readyMonth, k), mm = Number(m.slice(5));
    const hit = w.find((x) => x.month === mm);
    if (hit) return { month: m, label: hit.label, wait_months: k };
  }
  return null;
}

export interface WishItem {
  id: number;
  name: string;
  shop_kind: ShopKind;
  price_idr: number;
  category: Category;
  priority: number;
  after_goal: number;
  tenor_months: number;
  interest_pct: number;
  admin_fee_idr: number;
  fund_monthly_idr: number | null;
  target_month?: string | null;
  status: "planned" | "bought";
  notes: string | null;
}

type Status = "good" | "watch" | "risk";
export interface Gate { code: string; label: string; status: Status; detail: string }
export interface Option {
  code: "cash_after_goal" | "cash_now" | "installment_0" | "installment_interest" | "save_parallel";
  label: string;
  buy_month: string | null;
  monthly_idr: number;
  total_cost_idr: number;
  interest_cost_idr: number;
  goal_month: string | null;
  goal_delay_months: number | null;
  debt_ratio_pct: number | null;
  /** Bulan mulai menyisihkan uang dan lamanya (hanya opsi menabung/tunai dari setoran). */
  fund_start: string | null;
  fund_months: number | null;
  /** Aset likuid tepat setelah barang dibayar. */
  liquid_after_idr: number | null;
  gates: Gate[];
  score: number;
}

export interface PlanContext {
  start: string;
  values: Record<AssetType, number>;
  a: Assumptions;
  targets: Record<AssetType, number> | null;
  invest: number[];
  income: number[];
  debt: number[];
  goal: { id: number; name: string; target_idr: number } | null;
  emergency_months: number | null;
  emergency_idr: number;
  routine_expense_idr: number;
  free_liquid_idr: number;
}

const H = 72;
const LIMIT_SIZE: Record<Category, number> = { keinginan: 20, produktif: 35, kebutuhan: 50 };
const monthDiff = (a: string, b: string) => (Number(b.slice(0, 4)) - Number(a.slice(0, 4))) * 12 + Number(b.slice(5)) - Number(a.slice(5));
const at = (start: string, m: number | null) => (m == null ? null : addMonths(start, m));
const rp = (n: number) => "Rp" + Math.round(n).toLocaleString("id-ID");
const jt = (n: number) => (n >= 1e6 ? (Math.round(n / 1e5) / 10).toLocaleString("id-ID") + " jt" : Math.round(n / 1e3) + " rb");

/** Bulan tercapainya target utama (skenario dasar) untuk satu jadwal setoran. */
function goalMonth(ctx: PlanContext, contrib: number[]): number | null {
  if (!ctx.goal) return null;
  return monthsToReach(ctx.values, contrib, ctx.goal.target_idr, H, ctx.a, ctx.targets).base;
}

/**
 * Evaluasi beberapa cara membeli satu barang. `invest` = setoran yang tersisa setelah barang prioritas
 * lebih tinggi direncanakan (jadwal ini diubah bila opsi "tunai setelah target" dipilih).
 */
export function evaluateItem(ctx: PlanContext, item: WishItem, invest: number[], notBefore: number) {
  const base = goalMonth(ctx, invest);
  // Indeks bulan beli paling awal bila bulan beli dipilih sendiri
  const tIdx = item.target_month ? monthDiff(ctx.start, item.target_month) : 0;
  const earliest = Math.max(notBefore, tIdx);
  const price = item.price_idr;
  const wait = !!item.after_goal && ctx.goal != null && item.category !== "kebutuhan";
  const opts: Option[] = [];
  // Aset likuid tepat sebelum membayar. Sama untuk semua cara beli di bulan yang sama: uang yang disisihkan pun masih aset.
  const liquidAt = (m: number) => projectMonths(ctx.values, invest, m, ctx.a, ctx.targets).base;
  const locked = Math.max(Object.values(ctx.values).reduce((x, v) => x + v, 0) - ctx.free_liquid_idr, 0);

  const gates = (buyIdx: number | null, contrib: number[], o: { debtRatio?: number | null; fromAssets?: boolean; interest?: number }): Gate[] => {
    const g: Gate[] = [];
    const gm = goalMonth(ctx, contrib);
    if (ctx.goal) {
      const before = buyIdx != null && base != null && buyIdx < base;
      g.push({ code: "priority", label: "Target utama dulu", status: !wait ? "good" : before ? "risk" : "good",
        detail: !wait ? "Barang ini boleh dibeli sebelum target (kebutuhan/tidak menunggu)." : before ? `Dibeli sebelum ${ctx.goal.name} tercapai (${at(ctx.start, base) ?? "-"}).` : `Dibeli setelah ${ctx.goal.name} tercapai.` });
      const delay = gm == null || base == null ? null : gm - base;
      g.push({ code: "delay", label: "Target tidak mundur", status: delay == null ? "risk" : delay <= 0 ? "good" : delay <= 2 ? "watch" : wait ? "risk" : "watch",
        detail: delay == null ? "Target tidak tercapai dalam 6 tahun dengan cara ini." : delay <= 0 ? "Target utama tetap di jadwal." : `Target utama mundur ${delay} bulan (${at(ctx.start, gm)}).` });
    }
    const ef = ctx.emergency_months, free = buyIdx == null ? ctx.free_liquid_idr : Math.max(liquidAt(buyIdx) - locked, 0);
    g.push({ code: "emergency", label: "Dana darurat utuh", status: o.fromAssets && price > free ? "risk" : ef == null ? "watch" : ef >= 6 ? "good" : ef >= 3 ? "watch" : "risk",
      detail: o.fromAssets && price > free ? `Aset di luar dana darurat hanya ${rp(free)}; harus menyentuh dana darurat.` :
        ef == null ? "Isi pengeluaran rutin di Alokasi Gaji untuk menghitung." : ef >= 6 ? `Dana darurat ${ef.toFixed(1).replace(".", ",")} bulan.` :
        `Dana darurat baru ${ef.toFixed(1).replace(".", ",")} bulan; lengkapi ke 6 bulan (${rp(Math.max(6 * ctx.routine_expense_idr - ctx.emergency_idr, 0))} lagi) sebelum membeli.` });
    if (buyIdx != null) {
      const liquid = liquidAt(buyIdx);
      const share = liquid > 0 ? (price / liquid) * 100 : 100, lim = LIMIT_SIZE[item.category];
      g.push({ code: "size", label: "Ukuran wajar", status: Math.round(share) <= lim ? "good" : share <= lim * 1.5 ? "watch" : "risk",
        detail: share > 100 ? "Harganya lebih besar dari seluruh aset likuidmu." : `Harga = ${share.toFixed(Math.abs(share - lim) < 1 ? 1 : 0).replace(".", ",")}% aset likuid saat beli (pedoman ${item.category}: maks ${lim}%).` });
    }
    if (o.debtRatio != null) g.push({ code: "debt", label: "Cicilan aman", status: o.debtRatio <= (item.category === "keinginan" ? 15 : 30) ? "good" : o.debtRatio <= 30 ? "watch" : "risk",
      detail: `Total cicilan ${o.debtRatio.toFixed(0)}% dari gaji (maks 30%; untuk barang keinginan idealnya ≤15%).` });
    if (o.interest != null && o.interest > 0) g.push({ code: "interest", label: "Tanpa bunga", status: item.category === "keinginan" ? "risk" : "watch",
      detail: `Membayar bunga ${rp(o.interest)} untuk barang yang nilainya menyusut.` });
    return g;
  };
  const score = (g: Gate[], buyIdx: number | null, extra = 0) => g.reduce((s, x) => s + (x.status === "risk" ? 100 : x.status === "watch" ? 8 : 0), 0) + (buyIdx ?? 999) * 0.5 + extra;
  const mk = (code: Option["code"], label: string, buyIdx: number | null, contrib: number[], monthly: number, total: number, extra: Parameters<typeof gates>[2], bias = 0, fundFrom: number | null = null): Option => {
    const g = gates(buyIdx, contrib, extra), gm = goalMonth(ctx, contrib);
    return { code, label, buy_month: at(ctx.start, buyIdx), monthly_idr: Math.round(monthly), total_cost_idr: Math.round(total), interest_cost_idr: Math.round(total - price),
      goal_month: at(ctx.start, gm), goal_delay_months: gm == null || base == null ? null : gm - base, debt_ratio_pct: extra.debtRatio ?? null,
      fund_start: fundFrom == null || buyIdx == null ? null : at(ctx.start, fundFrom), fund_months: fundFrom == null || buyIdx == null ? null : buyIdx - fundFrom + 1,
      liquid_after_idr: buyIdx == null ? null : Math.round(projectMonths(ctx.values, contrib, buyIdx + 1, ctx.a, ctx.targets).base), gates: g, score: score(g, buyIdx, bias) };
  };

  // A. Tunai setelah target: setoran investasi dialihkan ke kantong khusus mulai bulan target tercapai
  const startA = Math.max(notBefore, wait && base != null ? base : notBefore);
  const cA = invest.slice(); let fund = 0, buyA: number | null = null, n = 0;
  // Sisihkan secukupnya saja; sisa setoran tetap diinvestasikan
  for (let m = startA; m < H && buyA == null; m++) { const take = Math.min(Math.max(cA[m], 0), price - fund); fund += take; cA[m] -= take; if (take > 0) n++; if (fund >= price - 1) buyA = Math.max(m, tIdx); }
  const optA = mk("cash_after_goal", wait ? "Tunai, setelah target tercapai" : "Tunai, dengan mengalihkan setoran", buyA, cA, n ? price / n : 0, price, {}, -4, startA);
  if (optA.fund_months != null) optA.fund_months = n;
  opts.push(optA);
  const plans: Partial<Record<Option["code"], number[]>> = { cash_after_goal: cA };

  // B. Tunai sekarang dari aset likuid
  const cB = invest.slice(); cB[earliest] = (cB[earliest] ?? 0) - price;
  opts.push(mk("cash_now", tIdx > notBefore ? "Tunai dari aset, di bulan pilihan" : earliest ? "Tunai dari aset, segera" : "Tunai sekarang dari aset", earliest, cB, 0, price, { fromAssets: true }));
  plans.cash_now = cB;

  // C/D. Cicilan (0% dan berbunga flat)
  const N = item.tenor_months;
  const inst = (rate: number) => {
    const total = price * (1 + (rate / 100) * N) + item.admin_fee_idr, mon = total / N;
    const c = invest.slice(); for (let m = earliest; m < earliest + N && m < H; m++) c[m] -= mon;
    const ratio = ((ctx.debt[earliest] ?? 0) + mon) / Math.max(ctx.income[earliest] || 1, 1) * 100;
    return { total, mon, c, ratio };
  };
  const z = inst(0);
  opts.push(mk("installment_0", `Cicilan 0% ${N}×`, earliest, z.c, z.mon, z.total, { debtRatio: z.ratio, interest: item.admin_fee_idr }, 2));
  plans.installment_0 = z.c;
  const rate = item.interest_pct > 0 ? item.interest_pct : 2;
  const d = inst(rate);
  opts.push(mk("installment_interest", `Cicilan berbunga ${String(rate).replace(".", ",")}%/bln ${N}×${item.interest_pct > 0 ? "" : " (contoh kartu kredit/paylater)"}`, earliest, d.c, d.mon, d.total, { debtRatio: d.ratio, interest: d.total - price }, 4));

  plans.installment_interest = d.c;

  // E. Menabung paralel: sebagian setoran disisihkan mulai sekarang, tanpa menunggu target
  const x = item.fund_monthly_idr && item.fund_monthly_idr > 0 ? item.fund_monthly_idr : Math.round(((Math.min(...invest.slice(notBefore + 1, notBefore + 7).filter((v) => v > 0), 1e12) % 1e12) * 0.3) / 50000) * 50000;
  if (x > 0) {
    const cE = invest.slice(); let f = 0, buyE: number | null = null;
    for (let m = notBefore; m < H && buyE == null; m++) { const take = Math.min(x, Math.max(cE[m], 0), price - f); f += take; cE[m] -= take; if (f >= price - 1) buyE = Math.max(m, tIdx); }
    opts.push(mk("save_parallel", `Menabung ${jt(x)}/bln mulai sekarang`, buyE, cE, x, price, {}, 1, notBefore));
    plans.save_parallel = cE;
  }

  const ranked = opts.slice().sort((p, q) => p.score - q.score);
  const best = ranked[0];
  // Seandainya dibayar hari ini dari aset: ongkosnya terhadap target utama dan dana darurat
  const c0 = invest.slice(); c0[0] = (c0[0] ?? 0) - price;
  const g0 = goalMonth(ctx, c0);
  const today = { goal_month: at(ctx.start, g0), goal_delay_months: !ctx.goal || g0 == null || base == null ? null : g0 - base, touches_emergency: price > ctx.free_liquid_idr };
  return { base_goal_month: at(ctx.start, base), options: opts, recommended: best.code, plan_contrib: plans[best.code] ?? null, best, today };
}

/** Rencanakan semua barang berurutan sesuai prioritas: barang berikutnya mulai setelah barang sebelumnya terbeli. */
export function planPurchases(ctx: PlanContext, items: WishItem[]) {
  const open = items.filter((i) => i.status !== "bought").sort((a, b) => a.priority - b.priority || a.id - b.id);
  let invest = ctx.invest.slice(), cursor = 0;
  const results = open.map((item) => {
    const r = evaluateItem(ctx, item, invest, cursor);
    const best = r.best;
    // Uang untuk barang ini sudah terpakai; barang berikutnya memakai sisanya mulai bulan yang sama
    const safe = !best.gates.some((g) => g.status === "risk");
    if (safe && r.plan_contrib && best.buy_month) { invest = r.plan_contrib; cursor = monthDiff(ctx.start, best.buy_month); }
    const win = priceWindow(item.shop_kind, best.buy_month);
    return { item, base_goal_month: r.base_goal_month, recommended: r.recommended, safe: safe && best.buy_month != null, today: r.today, options: r.options, verdict: verdict(ctx, item, best),
      model_guide: MODEL_GUIDE[item.shop_kind] ?? null,
      timing: { ready_month: best.buy_month, window: win, avoid: AVOID[item.shop_kind],
        advice: !best.buy_month ? null : win ? (win.wait_months === 0 ? `Bulan siap beli (${monthLabel(best.buy_month)}) bertepatan dengan ${lower(win.label)}.` : `Siap beli ${monthLabel(best.buy_month)}; kalau bisa sabar ${win.wait_months} bulan, incar ${monthLabel(win.month)} (${lower(win.label)}). Simpan uangnya di RDPU sambil menunggu.`) : null } };
  });
  return { start: ctx.start, goal: ctx.goal, emergency_months: ctx.emergency_months, items: results, bought: items.filter((i) => i.status === "bought") };
}

function verdict(ctx: PlanContext, item: WishItem, o: Option): string {
  const when = o.buy_month ? monthLabel(o.buy_month) : "belum terjangkau dalam 6 tahun";
  const danger = o.gates.filter((g) => g.status === "risk");
  if (danger.length) return `Jangan beli ${item.name} dulu. ${danger[0].detail}`;
  const risks = o.gates.filter((g) => g.status !== "good").map((g) => g.label.toLowerCase());
  const how = o.code === "cash_after_goal" ? `bayar tunai dari kantong khusus yang diisi setoran investasi${item.after_goal && ctx.goal ? " setelah " + ctx.goal.name + " tercapai" : ""}`
    : o.code === "save_parallel" ? `sisihkan ${jt(o.monthly_idr)} per bulan ke kantong khusus mulai sekarang`
    : o.code === "installment_0" ? `cicilan 0% ${rp(o.monthly_idr)}/bln, pastikan benar-benar tanpa bunga & biaya`
    : o.code === "cash_now" ? "bayar tunai dari aset yang bukan dana darurat" : `cicilan ${rp(o.monthly_idr)}/bln`;
  return `Beli ${item.name} sekitar ${when}: ${how}.${risks.length ? " Perhatikan: " + risks.join(", ") + "." : " Semua aturan beli sehat terpenuhi."}`;
}
const MON = ["Jan", "Feb", "Mar", "Apr", "Mei", "Jun", "Jul", "Agu", "Sep", "Okt", "Nov", "Des"];
const lower = (t: string) => (/^(AirPods|MacBook)/.test(t) ? t : t[0].toLowerCase() + t.slice(1));
export const monthLabel = (m: string) => MON[Number(m.slice(5)) - 1] + " " + m.slice(0, 4);

// ---------- CRUD ----------
function validate(body: any, partial: boolean) {
  if (typeof body !== "object" || body === null) throw new ValidationError("Body harus objek");
  const out: Record<string, unknown> = {};
  const num = (k: string, min: number, max: number, int = false) => {
    const v = Number(body[k]);
    if (!Number.isFinite(v) || v < min || v > max || (int && !Number.isInteger(v))) throw new ValidationError(`${k} harus ${int ? "bilangan bulat " : ""}${min}..${max}`);
    out[k] = v;
  };
  if (!partial || body.name !== undefined) { const n = String(body.name ?? "").trim(); if (!n || n.length > 80) throw new ValidationError("name wajib (maks 80)"); out.name = n; }
  if (!partial || body.price_idr !== undefined) num("price_idr", 1, 1e12);
  if (body.shop_kind !== undefined) { if (!SHOP_KINDS.includes(body.shop_kind)) throw new ValidationError("shop_kind: apple_mac, apple_audio, elektronik, lainnya"); out.shop_kind = body.shop_kind; }
  if (body.category !== undefined) { if (!CATEGORIES.includes(body.category)) throw new ValidationError("category: kebutuhan, produktif, atau keinginan"); out.category = body.category; }
  if (body.priority !== undefined) num("priority", 1, 3, true);
  if (body.after_goal !== undefined) out.after_goal = body.after_goal ? 1 : 0;
  if (body.tenor_months !== undefined) num("tenor_months", 1, 48, true);
  if (body.interest_pct !== undefined) num("interest_pct", 0, 10);
  if (body.admin_fee_idr !== undefined) num("admin_fee_idr", 0, 1e10);
  if (body.fund_monthly_idr !== undefined) { if (body.fund_monthly_idr === null || body.fund_monthly_idr === "") out.fund_monthly_idr = null; else num("fund_monthly_idr", 0, 1e11); }
  if (body.target_month !== undefined) out.target_month = body.target_month ? checkMonth(body.target_month, "target_month") : null;
  if (body.status !== undefined) { if (!["planned", "bought"].includes(body.status)) throw new ValidationError("status: planned atau bought"); out.status = body.status; }
  if (body.notes !== undefined) out.notes = body.notes ? String(body.notes).slice(0, 500) : null;
  return out;
}
export async function listWishlist(env: Env): Promise<WishItem[]> {
  return (await env.DB.prepare("SELECT * FROM wishlist WHERE user_id = :uid ORDER BY priority, id").all<WishItem>()).results;
}
export async function createWish(env: Env, body: unknown) {
  const v = validate(body, false), k = Object.keys(v);
  return env.DB.prepare(`INSERT INTO wishlist (user_id,${k.join(",")}) VALUES (:uid,${k.map((_, i) => "?" + (i + 1)).join(",")}) RETURNING *`).bind(...k.map((x) => v[x])).first();
}
export async function updateWish(env: Env, id: number, body: unknown) {
  const v = validate(body, true), k = Object.keys(v);
  if (!k.length) throw new ValidationError("Tidak ada field yang diubah");
  return env.DB.prepare(`UPDATE wishlist SET ${k.map((x, i) => `${x} = ?${i + 2}`).join(", ")}, updated_at = datetime('now') WHERE user_id = :uid AND id = ?1 RETURNING *`).bind(id, ...k.map((x) => v[x])).first();
}
export async function deleteWish(env: Env, id: number) {
  return ((await env.DB.prepare("DELETE FROM wishlist WHERE user_id = :uid AND id = ?1").bind(id).run()).meta.changes ?? 0) > 0;
}

export async function getWishlistPlan(env: Env) {
  const start = currentMonth();
  const [items, pf, budget, a, targets, goals, nw] = await Promise.all([listWishlist(env), getPortfolio(env), listBudget(env), getAssumptions(env), getTargets(env), listGoals(env), getNetWorth(env)]);
  const income: number[] = [], debt: number[] = [];
  for (let k = 0; k < H; k++) {
    const m = addMonths(start, k);
    income.push(resolveMonth(budget, m).filter((i) => i.kind === "income").reduce((s, i) => s + i.amount_idr, 0));
    debt.push(nw.liabilities.filter((l) => l.balance_idr > 0 && (!l.end_month || l.end_month >= m)).reduce((s, l) => s + l.monthly_payment_idr, 0));
  }
  const routine = averageRoutineExpense(budget, start);
  const efPos = pf.positions.filter((p) => p.emergency);
  const efValue = efPos.reduce((s, p) => s + (p.value_idr ?? 0), 0);
  // Cakupan dihitung setelah potongan, sama dengan Kesehatan dan Ketahanan
  const ef = efPos.reduce((s, p) => s + (p.value_idr ?? 0) * (HAIRCUT[p.type] ?? 1), 0);
  const g = goals[0];
  const ctx: PlanContext = {
    start, values: allocationByType(pf), a, targets, invest: (await plannedContrib(env, budget, H, a)).contrib, income, debt,
    goal: g ? { id: g.id, name: g.name, target_idr: g.target_amount_idr } : null,
    emergency_months: routine > 0 ? ef / routine : null, emergency_idr: ef, routine_expense_idr: routine,
    free_liquid_idr: Math.max(pf.total_value_idr - efValue, 0),
  };
  return {
    ...planPurchases(ctx, items),
    rules: [
      "Prioritas: barang keinginan dibeli setelah target utama tercapai.",
      "Dana darurat utuh: jangan dipakai untuk belanja; idealnya sudah 6 bulan biaya rutin.",
      "Ukuran wajar: harga barang konsumtif maks 20% aset likuid (alat kerja 35%).",
      "Cicilan aman: total cicilan maks 30% gaji, tanpa bunga untuk barang keinginan.",
      "Target tidak mundur: pembelian tidak menunda target utama lebih dari 2 bulan.",
    ],
    note: "Simulasi memakai skenario dasar forecast dan rencana Alokasi Gaji. Bukan saran investasi personal.",
  };
}
