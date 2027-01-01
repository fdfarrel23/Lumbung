import { getPayday, getPeriod, periodEnd, periodOf, periodStart } from "./period.ts";
import { ValidationError, jakartaDate, type Env } from "./service.ts";

export const BUDGET_KINDS = ["income", "expense", "saving", "invest"] as const;
export type BudgetKind = (typeof BUDGET_KINDS)[number];

export interface BudgetItem {
  id: number;
  name: string;
  kind: BudgetKind;
  amount_idr: number;
  notes: string | null;
  sort: number;
  grp: string | null;
  platform: string | null;
  from_month: string | null;
  to_month: string | null;
  /** Bila diisi: nominal = pct% dari pos pemasukan base_item_id (atau total pemasukan bila base kosong). */
  pct?: number | null;
  base_item_id?: number | null;
  /** 1 = pos ini menampung sisa yang belum dialokasikan (nominal dasar + sisa, minimal 0). */
  remainder?: number;
  /** 1 = belanja harian: aplikasi menghitung jatah aman per hari. */
  daily?: number;
  /** 1 = tagihan dibayar sekali, 0 = belanja bertahap, null = ditebak (lihat isBill). */
  bill?: number | null;
  /** Nominal yang tersimpan sebelum dihitung ulang. */
  planned_idr?: number;
}

const COLS = "id, name, kind, amount_idr, notes, sort, grp, platform, from_month, to_month, pct, base_item_id, remainder, daily, bill";

const BILL_RE = /\b(kos|kost|kontrakan|sewa|cicilan|angsuran|pelunasan|tagihan|kredit|kpr|langganan|subscribe|subscription|internet|wifi|listrik|pdam|asuransi|premi|bpjs|iuran|spp|pajak|kiriman)\b/i;
/** Tagihan (dibayar sekali, nominalnya tetap) dibedakan dari belanja yang dipakai sedikit demi sedikit. */
export const isBill = (i: BudgetItem) => i.kind === "expense" && i.daily !== 1 && (i.bill != null ? i.bill === 1 : i.grp?.trim().toLowerCase() === "kewajiban" || BILL_RE.test(i.name));
const MONTH_RE = /^\d{4}-(0[1-9]|1[0-2])$/;

export function currentMonth(now = new Date()): string {
  return jakartaDate(now).slice(0, 7);
}

export function addMonths(month: string, n: number): string {
  const [y, m] = month.split("-").map(Number);
  const t = y * 12 + (m - 1) + n;
  return `${Math.floor(t / 12)}-${String((t % 12) + 1).padStart(2, "0")}`;
}

export function checkMonth(v: unknown, field = "month"): string {
  const s = String(v ?? "");
  if (!MONTH_RE.test(s)) throw new ValidationError(`${field} harus format YYYY-MM`);
  return s;
}

/**
 * Pos yang berlaku di satu bulan dengan nominal final:
 * 1) pos persen dihitung dari pemasukan acuannya, 2) sisa pemasukan dimasukkan ke pos "sisa otomatis" pertama.
 */
export function resolveMonth(all: BudgetItem[], month: string): BudgetItem[] {
  const act = all.filter((i) => activeIn(i, month)).map((i) => ({ ...i, planned_idr: i.amount_idr }));
  const incomeTotal = act.filter((i) => i.kind === "income" && i.pct == null).reduce((s, i) => s + i.amount_idr, 0);
  for (const i of act) {
    if (i.pct == null || i.kind === "income") continue;
    const base = i.base_item_id ? act.find((b) => b.id === i.base_item_id && b.kind === "income")?.amount_idr ?? 0 : incomeTotal;
    i.amount_idr = Math.round((base * i.pct) / 100);
  }
  const rem = act.find((i) => i.remainder && i.kind !== "income");
  if (rem) {
    const income = act.filter((i) => i.kind === "income").reduce((s, i) => s + i.amount_idr, 0);
    const used = act.filter((i) => i.kind !== "income").reduce((s, i) => s + i.amount_idr, 0);
    rem.amount_idr = Math.max(0, rem.amount_idr + income - used);
  }
  return act;
}

/** Pos berlaku di bulan tertentu bila berada di dalam rentang from_month..to_month (kosong = tanpa batas). */
export function activeIn(i: Pick<BudgetItem, "from_month" | "to_month">, month: string): boolean {
  return (!i.from_month || i.from_month <= month) && (!i.to_month || month <= i.to_month);
}

function validate(body: any, partial: boolean) {
  if (typeof body !== "object" || body === null) throw new ValidationError("Body harus objek");
  const out: Record<string, unknown> = {};
  if (!partial || body.name !== undefined) {
    const n = typeof body.name === "string" ? body.name.trim() : "";
    if (!n || n.length > 80) throw new ValidationError("name wajib diisi (maks 80 karakter)");
    out.name = n;
  }
  if (!partial || body.kind !== undefined) {
    if (!BUDGET_KINDS.includes(body.kind)) throw new ValidationError(`kind harus salah satu dari: ${BUDGET_KINDS.join(", ")}`);
    out.kind = body.kind;
  }
  if (!partial || body.amount_idr !== undefined) {
    const a = Number(body.amount_idr);
    if (!Number.isFinite(a) || a < 0) throw new ValidationError("amount_idr harus >= 0");
    out.amount_idr = a;
  }
  if (body.sort !== undefined) {
    const s = Number(body.sort);
    if (!Number.isInteger(s)) throw new ValidationError("sort harus bilangan bulat");
    out.sort = s;
  }
  for (const k of ["grp", "platform"] as const) {
    if (body[k] !== undefined) out[k] = body[k] === null || body[k] === "" ? null : String(body[k]).trim().slice(0, 40);
  }
  for (const k of ["from_month", "to_month"] as const) {
    if (body[k] !== undefined) out[k] = body[k] === null || body[k] === "" ? null : checkMonth(body[k], k);
  }
  if (out.from_month && out.to_month && (out.from_month as string) > (out.to_month as string)) {
    throw new ValidationError("from_month tidak boleh setelah to_month");
  }
  if (body.notes !== undefined) out.notes = body.notes === null || body.notes === "" ? null : String(body.notes).slice(0, 500);
  if (body.pct !== undefined) {
    if (body.pct === null || body.pct === "") out.pct = null;
    else {
      const p = Number(body.pct);
      if (!Number.isFinite(p) || p < 0 || p > 100) throw new ValidationError("pct harus 0..100");
      out.pct = p;
    }
  }
  if (body.base_item_id !== undefined) {
    if (body.base_item_id === null || body.base_item_id === "") out.base_item_id = null;
    else {
      const b = Number(body.base_item_id);
      if (!Number.isInteger(b)) throw new ValidationError("base_item_id harus id pos pemasukan");
      out.base_item_id = b;
    }
  }
  if (body.daily !== undefined) out.daily = body.daily ? 1 : 0;
  if (body.bill !== undefined) out.bill = body.bill === null ? null : body.bill ? 1 : 0;
  if (body.remainder !== undefined) out.remainder = body.remainder ? 1 : 0;
  if (out.remainder === 1 && out.pct != null) throw new ValidationError("Pilih salah satu: persen atau sisa otomatis");
  return out;
}

export async function listBudget(env: Env): Promise<BudgetItem[]> {
  return (await env.DB.prepare(`SELECT ${COLS} FROM budget_items WHERE user_id = :uid ORDER BY sort, id`).all<BudgetItem>()).results;
}

export async function createBudgetItem(env: Env, body: unknown): Promise<BudgetItem> {
  const v = validate(body, false) as any;
  return (await env.DB.prepare(
    `INSERT INTO budget_items (user_id, name, kind, amount_idr, notes, sort, grp, platform, from_month, to_month, pct, base_item_id, remainder, daily, bill)
     VALUES (:uid, ?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?13, ?14) RETURNING ${COLS}`,
  )
    .bind(v.name, v.kind, v.amount_idr, v.notes ?? null, v.sort ?? 0, v.grp ?? null, v.platform ?? null, v.from_month ?? null, v.to_month ?? null, v.pct ?? null, v.base_item_id ?? null, v.remainder ?? 0, v.daily ?? 0, v.bill ?? null)
    .first<BudgetItem>())!;
}

export async function updateBudgetItem(env: Env, id: number, body: unknown): Promise<BudgetItem | null> {
  const v = validate(body, true);
  const keys = Object.keys(v);
  if (!keys.length) throw new ValidationError("Tidak ada field yang diubah");
  const sets = keys.map((k, i) => `${k} = ?${i + 2}`).join(", ");
  return env.DB.prepare(`UPDATE budget_items SET ${sets}, updated_at = datetime('now') WHERE user_id = :uid AND id = ?1 RETURNING ${COLS}`)
    .bind(id, ...keys.map((k) => v[k]))
    .first<BudgetItem>();
}

export async function deleteBudgetItem(env: Env, id: number): Promise<boolean> {
  await env.DB.batch([
    env.DB.prepare("DELETE FROM budget_log WHERE user_id = :uid AND item_id = ?1").bind(id),
    // Catatan uang tetap ada, hanya kembali menjadi "di luar budget"
    env.DB.prepare("UPDATE entries SET budget_item_id = NULL WHERE user_id = :uid AND budget_item_id = ?1").bind(id),
    env.DB.prepare("UPDATE categories SET budget_item_id = NULL WHERE user_id = :uid AND budget_item_id = ?1").bind(id),
  ]);
  return ((await env.DB.prepare("DELETE FROM budget_items WHERE user_id = :uid AND id = ?1").bind(id).run()).meta.changes ?? 0) > 0;
}

export interface BudgetLog {
  item_id: number;
  actual_idr: number | null;
  done: number;
  note: string | null;
}

/** Jumlah catatan harian (menu Catatan Harian) per periode budget dan pos. */
export async function entrySums(env: Env, from: string, to: string) {
  const payday = await getPayday(env);
  const rows = (await env.DB.prepare(
    `SELECT date, budget_item_id AS item_id, SUM(amount_idr) AS sum_idr FROM entries
     WHERE user_id = :uid AND budget_item_id IS NOT NULL AND date >= ?1 AND date <= ?2 GROUP BY 1, 2`,
  ).bind(periodStart(from, payday), periodEnd(to, payday)).all<{ date: string; item_id: number; sum_idr: number }>()).results;
  const out = new Map<string, { month: string; item_id: number; sum_idr: number }>();
  for (const r of rows) {
    const month = periodOf(r.date, payday), k = month + ":" + r.item_id, o = out.get(k);
    if (o) o.sum_idr += r.sum_idr; else out.set(k, { month, item_id: r.item_id, sum_idr: r.sum_idr });
  }
  return [...out.values()];
}

/** Nominal aktual yang diisi manual menang; kalau kosong, pakai jumlah catatan harian pos itu. */
export function mergeLogs<T extends BudgetLog>(logs: T[], sums: { item_id: number; sum_idr: number }[]): BudgetLog[] {
  const out = new Map<number, BudgetLog>(logs.map((l) => [l.item_id, { ...l }]));
  for (const s of sums) {
    const l = out.get(s.item_id);
    if (!l) out.set(s.item_id, { item_id: s.item_id, actual_idr: s.sum_idr, done: 0, note: null });
    else if (l.actual_idr == null) l.actual_idr = s.sum_idr;
  }
  return [...out.values()];
}

/** Realisasi satu bulan dari checklist dan catatan harian. */
export async function monthLogs(env: Env, month: string): Promise<BudgetLog[]> {
  const [logs, sums] = await Promise.all([
    env.DB.prepare("SELECT item_id, actual_idr, done, note FROM budget_log WHERE user_id = :uid AND month = ?1").bind(month).all<BudgetLog>(),
    entrySums(env, month, month),
  ]);
  return mergeLogs(logs.results, sums);
}

/** Catat realisasi satu pos di satu bulan: sudah dieksekusi (done) dan/atau nominal sebenarnya. */
export async function setBudgetLog(env: Env, body: any) {
  if (typeof body !== "object" || body === null) throw new ValidationError("Body harus objek");
  const month = checkMonth(body.month);
  const itemId = Number(body.item_id);
  if (!Number.isInteger(itemId)) throw new ValidationError("item_id harus bilangan bulat");
  const item = await env.DB.prepare("SELECT id FROM budget_items WHERE user_id = :uid AND id = ?1").bind(itemId).first();
  if (!item) throw new ValidationError("item_id tidak ditemukan");
  const old = await env.DB.prepare("SELECT actual_idr, done, note FROM budget_log WHERE user_id = :uid AND month = ?1 AND item_id = ?2")
    .bind(month, itemId)
    .first<{ actual_idr: number | null; done: number; note: string | null }>();
  let actual = old?.actual_idr ?? null;
  if (body.actual_idr !== undefined) {
    if (body.actual_idr === null || body.actual_idr === "") actual = null;
    else {
      const a = Number(body.actual_idr);
      if (!Number.isFinite(a) || a < 0) throw new ValidationError("actual_idr harus >= 0");
      actual = a;
    }
  }
  const done = body.done !== undefined ? (body.done ? 1 : 0) : old?.done ?? 0;
  const note = body.note !== undefined ? (body.note ? String(body.note).slice(0, 300) : null) : old?.note ?? null;
  await env.DB.prepare(
    `INSERT INTO budget_log (user_id, month, item_id, actual_idr, done, note) VALUES (:uid, ?1, ?2, ?3, ?4, ?5)
     ON CONFLICT(user_id, month, item_id) DO UPDATE SET actual_idr = excluded.actual_idr, done = excluded.done,
       note = excluded.note, updated_at = datetime('now')`,
  )
    .bind(month, itemId, actual, done, note)
    .run();
  return { month, item_id: itemId, actual_idr: actual, done: done === 1, note };
}

type Totals = ReturnType<typeof totalsFor>;
function totalsFor(items: Pick<BudgetItem, "kind" | "amount_idr">[]) {
  const sum = (k: BudgetKind) => items.filter((i) => i.kind === k).reduce((s, i) => s + i.amount_idr, 0);
  const income = sum("income"), expense = sum("expense"), saving = sum("saving"), invest = sum("invest");
  return {
    income,
    expense,
    saving,
    invest,
    unallocated: income - expense - saving - invest,
    savings_rate_pct: income > 0 ? ((saving + invest) / income) * 100 : null,
  };
}

/** Ringkasan murni dari pos yang berlaku di satu bulan. */
export function summarizeBudget(items: BudgetItem[], month?: string): Totals & { items: BudgetItem[] } {
  const act = month ? resolveMonth(items, month) : items;
  return { ...totalsFor(act), items: act };
}

/** Setoran investasi (kind=invest) per bulan untuk `count` bulan mulai `start`: dipakai forecast. */
export function investSchedule(items: BudgetItem[], start: string, count: number): number[] {
  return Array.from({ length: count }, (_, k) => {
    const m = addMonths(start, k);
    return resolveMonth(items, m).filter((i) => i.kind === "invest").reduce((s, i) => s + i.amount_idr, 0);
  });
}

export async function getBudget(env: Env, monthArg?: string) {
  const period = await getPeriod(env, monthArg ? checkMonth(monthArg) : undefined), month = period.month;
  const [all, sums, logs] = await Promise.all([
    listBudget(env),
    entrySums(env, month, month),
    env.DB.prepare("SELECT item_id, actual_idr, done, note FROM budget_log WHERE user_id = :uid AND month = ?1").bind(month).all<BudgetLog>(),
  ]);
  const byItem = new Map(logs.results.map((l) => [l.item_id, l]));
  const spent = new Map(sums.map((s) => [s.item_id, s.sum_idr]));
  const base = summarizeBudget(all, month);
  const items = base.items.map((i) => {
    const l = byItem.get(i.id);
    const done = l?.done === 1;
    return { ...i, is_bill: isBill(i), done, actual_idr: l?.actual_idr ?? null, log_note: l?.note ?? null, recorded_idr: spent.get(i.id) ?? null, realized_idr: l?.actual_idr ?? spent.get(i.id) ?? (done ? i.amount_idr : null) };
  });
  const steps = items.filter((i) => i.kind !== "income");
  const doneSteps = steps.filter((i) => i.done);
  return {
    month, period,
    ...totalsFor(items),
    items,
    income_sources: all.filter((i) => i.kind === "income").map((i) => ({ id: i.id, name: i.name })),
    progress: {
      steps_total: steps.length,
      steps_done: doneSteps.length,
      planned_done_idr: doneSteps.reduce((s, i) => s + i.amount_idr, 0),
      realized_idr: doneSteps.reduce((s, i) => s + (i.realized_idr ?? 0), 0),
      remaining_idr: steps.filter((i) => !i.done).reduce((s, i) => s + i.amount_idr, 0),
    },
  };
}

/** Rencana beberapa bulan ke depan: pemasukan, pengeluaran, investasi, dan rasio menabung per bulan. */
export async function getBudgetPlan(env: Env, startArg?: string, count = 12) {
  const start = startArg ? checkMonth(startArg, "start") : (await getPeriod(env)).month;
  const n = Math.min(Math.max(Math.floor(count) || 12, 1), 36);
  const all = await listBudget(env);
  return {
    start,
    months: Array.from({ length: n }, (_, k) => {
      const month = addMonths(start, k);
      const { items: _items, ...t } = summarizeBudget(all, month);
      return { month, ...t };
    }),
  };
}

/** Total pemasukan per bulan untuk `count` bulan mulai `start` (dipakai asumsi kenaikan gaji). */
export function incomeSchedule(items: BudgetItem[], start: string, count: number): number[] {
  return Array.from({ length: count }, (_, k) =>
    resolveMonth(items, addMonths(start, k)).filter((i) => i.kind === "income").reduce((s, i) => s + i.amount_idr, 0),
  );
}

export interface ActualRow {
  id: number; name: string; kind: BudgetKind; grp: string | null;
  planned_idr: number; actual_idr: number | null; logged: boolean;
}

/**
 * Rencana vs realisasi untuk satu bulan. Pos dianggap tercatat bila nominal aktual diisi,
 * atau dicentang "sudah" (berarti sesuai rencana).
 */
export function monthActuals(items: BudgetItem[], logs: BudgetLog[], month: string) {
  const byItem = new Map(logs.map((l) => [l.item_id, l]));
  const rows: ActualRow[] = resolveMonth(items, month).map((i) => {
    const l = byItem.get(i.id);
    const actual = l?.actual_idr ?? (l?.done === 1 ? i.amount_idr : null);
    return { id: i.id, name: i.name, kind: i.kind, grp: i.grp, planned_idr: i.amount_idr, actual_idr: actual, logged: actual !== null };
  });
  const part = (k: BudgetKind) => {
    const r = rows.filter((x) => x.kind === k && !(x.planned_idr === 0 && x.actual_idr === null));
    const logged = r.filter((x) => x.logged);
    const planned = r.reduce((s, x) => s + x.planned_idr, 0);
    // Pos yang belum dicatat dianggap sesuai rencana supaya total tetap sebanding
    const actual = r.reduce((s, x) => s + (x.actual_idr ?? x.planned_idr), 0);
    // Tidak ada satu pun pos yang dicatat: jangan tampilkan realisasi seolah sama dengan rencana
    const none = logged.length === 0;
    return { planned, actual: none ? null : actual, diff: none ? null : actual - planned, items: r.length, logged: logged.length, coverage: r.length ? logged.length / r.length : 0 };
  };
  const expense = part("expense"), invest = part("invest"), saving = part("saving"), income = part("income");
  return { month, rows, income, expense, saving, invest, recorded: expense.coverage >= 0.5 };
}

/** Realisasi beberapa bulan terakhir + rata-rata selisih (dipakai untuk mengoreksi proyeksi). */
export async function getActuals(env: Env, monthsArg?: number, endArg?: string) {
  const current = (await getPeriod(env)).month, end = endArg ? checkMonth(endArg, "end") : current;
  const n = Math.min(Math.max(Math.floor(Number(monthsArg) || 6), 1), 24);
  const start = addMonths(end, -(n - 1));
  // Bulan berjalan belum lengkap, jadi catatan hariannya tidak dianggap realisasi penuh
  const lastFull = addMonths(current, -1);
  const [items, sums, logs] = await Promise.all([
    listBudget(env),
    start <= lastFull ? entrySums(env, start, end < lastFull ? end : lastFull) : Promise.resolve([]),
    env.DB.prepare("SELECT month, item_id, actual_idr, done, note FROM budget_log WHERE user_id = :uid AND month >= ?1 AND month <= ?2")
      .bind(start, end)
      .all<BudgetLog & { month: string }>(),
  ]);
  const months = Array.from({ length: n }, (_, k) => {
    const m = addMonths(start, k);
    return monthActuals(items, mergeLogs(logs.results.filter((l) => l.month === m), sums.filter((s) => s.month === m)), m);
  });
  return { ...summarizeActuals(months), months: months.map(({ rows: _r, ...m }) => m), items_variance: itemVariance(months) };
}

export function summarizeActuals(months: ReturnType<typeof monthActuals>[]) {
  const rec = months.filter((m) => m.recorded).slice(-3);
  const avg = (f: (m: (typeof rec)[number]) => number) => (rec.length ? rec.reduce((s, m) => s + f(m), 0) / rec.length : 0);
  const overspend = Math.round(avg((m) => (m.expense.diff ?? 0) + (m.saving.diff ?? 0)));
  const investGap = Math.round(avg((m) => (m.invest.coverage >= 0.5 ? m.invest.planned - (m.invest.actual ?? m.invest.planned) : 0)));
  return {
    recorded_months: rec.map((m) => m.month),
    has_data: rec.length > 0,
    avg_overspend_idr: overspend,
    avg_invest_gap_idr: investGap,
    /** Pengurang setoran investasi per bulan saat proyeksi memakai realisasi (tidak pernah menambah). */
    contribution_correction_idr: Math.max(0, Math.max(overspend, 0) + Math.max(investGap, 0)),
  };
}

function itemVariance(months: ReturnType<typeof monthActuals>[]) {
  const map = new Map<number, { id: number; name: string; kind: BudgetKind; n: number; over: number; diff: number; planned: number }>();
  for (const m of months)
    for (const r of m.rows) {
      if (r.kind === "income" || r.actual_idr === null) continue;
      const e = map.get(r.id) ?? { id: r.id, name: r.name, kind: r.kind, n: 0, over: 0, diff: 0, planned: 0 };
      e.n++; e.diff += r.actual_idr - r.planned_idr; e.planned += r.planned_idr;
      if (r.planned_idr > 0 && r.actual_idr > r.planned_idr * 1.1) e.over++;
      map.set(r.id, e);
    }
  return [...map.values()]
    .map((e) => ({ id: e.id, name: e.name, kind: e.kind, months: e.n, months_over: e.over, avg_diff_idr: Math.round(e.diff / e.n), diff_pct: e.planned ? (e.diff / e.planned) * 100 : null }))
    .sort((a, b) => b.avg_diff_idr - a.avg_diff_idr);
}
