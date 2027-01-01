// Menu Catatan Harian: catatan pemasukan/pengeluaran, kategori, dan sisa tiap budget.
// Budget = pos di tabel budget_items (sama dengan menu Alokasi Gaji), jadi rencana dan catatan harian selalu sinkron.
import { addMonths, checkMonth, isBill, listBudget, resolveMonth, type BudgetItem, type BudgetLog } from "./budget.ts";
import { getPeriod, periodEnd, periodStart, shiftDate, type Period } from "./period.ts";
import { ValidationError, jakartaDate, type Env } from "./service.ts";

export const ENTRY_KINDS = ["income", "expense"] as const;
export type EntryKind = (typeof ENTRY_KINDS)[number];

export interface Category { id: number; name: string; kind: EntryKind; icon: string; budget_item_id: number | null; sort: number }
export interface Entry {
  id: number; date: string; kind: EntryKind; amount_idr: number; title: string; category_id: number | null; budget_item_id: number | null;
  notes: string | null; source: string; created_at: string;
}

const DEFAULTS: [EntryKind, string, string][] = [
  ["expense", "Makan & minum", "🍚"], ["expense", "Belanja dapur", "🧺"], ["expense", "Transportasi", "🛵"], ["expense", "Tempat tinggal", "🏠"],
  ["expense", "Tagihan & pulsa", "💡"], ["expense", "Kesehatan", "💊"], ["expense", "Pendidikan", "📚"], ["expense", "Keluarga & sosial", "🤝"],
  ["expense", "Belanja pribadi", "🛍️"], ["expense", "Hiburan", "🎬"], ["expense", "Cicilan & utang", "🧾"], ["expense", "Tabungan & investasi", "🌾"], ["expense", "Lainnya", "🏷️"],
  ["income", "Gaji", "💼"], ["income", "Bonus & THR", "🎁"], ["income", "Usaha & sampingan", "🧑‍💻"], ["income", "Pemasukan lain", "💰"],
];

export async function seedCategories(env: Env) {
  await env.DB.batch(DEFAULTS.map(([kind, name, icon], i) =>
    env.DB.prepare("INSERT OR IGNORE INTO categories (user_id, name, kind, icon, sort) VALUES (:uid, ?1, ?2, ?3, ?4)").bind(name, kind, icon, i)));
}

// ---------- Kategori ----------

export const listCategories = async (env: Env) =>
  (await env.DB.prepare("SELECT id, name, kind, icon, budget_item_id, sort FROM categories WHERE user_id = :uid ORDER BY kind, sort, id").all<Category>()).results;

async function ownBudget(env: Env, v: unknown, kind: EntryKind): Promise<number | null> {
  if (v === null || v === undefined || v === "") return null;
  const i = await env.DB.prepare("SELECT id, kind FROM budget_items WHERE user_id = :uid AND id = ?1").bind(Number(v)).first<{ id: number; kind: string }>();
  if (!i) throw new ValidationError("Budget tidak ditemukan");
  if ((i.kind === "income") !== (kind === "income")) throw new ValidationError(kind === "income" ? "Pemasukan hanya bisa dikaitkan ke pos pemasukan" : "Pengeluaran tidak bisa diambil dari pos pemasukan");
  return i.id;
}

export async function saveCategory(env: Env, body: any, id?: number): Promise<Category | null> {
  if (typeof body !== "object" || body === null) throw new ValidationError("Body harus objek");
  const old = id ? await env.DB.prepare("SELECT * FROM categories WHERE user_id = :uid AND id = ?1").bind(id).first<Category>() : null;
  if (id && !old) return null;
  const kind = (old?.kind ?? body.kind) as EntryKind;
  if (!ENTRY_KINDS.includes(kind)) throw new ValidationError("kind harus income atau expense");
  const name = body.name === undefined && old ? old.name : String(body.name ?? "").trim().slice(0, 40);
  if (!name) throw new ValidationError("Nama kategori wajib diisi");
  const icon = [...String(body.icon ?? old?.icon ?? "🏷️").trim()].slice(0, 8).join("") || "🏷️";
  const budget = body.budget_item_id === undefined && old ? old.budget_item_id : await ownBudget(env, body.budget_item_id, kind);
  try {
    return id
      ? await env.DB.prepare("UPDATE categories SET name = ?2, icon = ?3, budget_item_id = ?4 WHERE user_id = :uid AND id = ?1 RETURNING *").bind(id, name, icon, budget).first<Category>()
      : await env.DB.prepare("INSERT INTO categories (user_id, name, kind, icon, budget_item_id, sort) VALUES (:uid, ?1, ?2, ?3, ?4, 100) RETURNING *").bind(name, kind, icon, budget).first<Category>();
  } catch (e) { if (/UNIQUE/i.test(String(e))) throw new ValidationError("Kategori dengan nama itu sudah ada"); throw e; }
}

export async function deleteCategory(env: Env, id: number) {
  await env.DB.prepare("UPDATE entries SET category_id = NULL WHERE user_id = :uid AND category_id = ?1").bind(id).run();
  return ((await env.DB.prepare("DELETE FROM categories WHERE user_id = :uid AND id = ?1").bind(id).run()).meta.changes ?? 0) > 0;
}

// ---------- Catatan ----------

export function checkDate(v: unknown) {
  const s = String(v ?? "");
  if (!/^\d{4}-\d{2}-\d{2}$/.test(s) || Number.isNaN(Date.parse(s)) || new Date(s).toISOString().slice(0, 10) !== s) throw new ValidationError("date harus tanggal YYYY-MM-DD");
  return s;
}

async function validateEntry(env: Env, body: any, old: Entry | null) {
  if (typeof body !== "object" || body === null) throw new ValidationError("Body harus objek");
  const kind = (body.kind ?? old?.kind) as EntryKind;
  if (!ENTRY_KINDS.includes(kind)) throw new ValidationError("kind harus income atau expense");
  const amount = Math.round(Number(body.amount_idr ?? old?.amount_idr));
  if (!Number.isFinite(amount) || amount <= 0 || amount > 1e13) throw new ValidationError("Nominal harus lebih dari 0");
  const date = body.date === undefined ? old?.date ?? jakartaDate() : checkDate(body.date);
  let category: Category | null = null;
  const cid = body.category_id === undefined ? old?.category_id : body.category_id;
  if (cid) {
    category = await env.DB.prepare("SELECT * FROM categories WHERE user_id = :uid AND id = ?1").bind(Number(cid)).first<Category>();
    if (!category) throw new ValidationError("Kategori tidak ditemukan");
    if (category.kind !== kind) { if (body.category_id) throw new ValidationError("Kategori tidak cocok dengan jenis catatan"); category = null; }
  }
  // Budget tidak disebut: ikuti budget bawaan kategori. null = sengaja di luar budget.
  const budget = body.budget_item_id !== undefined ? await ownBudget(env, body.budget_item_id, kind)
    : old ? (old.kind === kind ? old.budget_item_id : null) : category?.budget_item_id ?? null;
  const title = String(body.title ?? old?.title ?? "").trim().slice(0, 100) || category?.name || (kind === "income" ? "Pemasukan" : "Pengeluaran");
  const notes = body.notes === undefined ? old?.notes ?? null : body.notes ? String(body.notes).slice(0, 1000) : null;
  return [date, kind, amount, title, category?.id ?? null, budget, notes] as const;
}

export async function createEntry(env: Env, body: any, source?: string): Promise<Entry> {
  const v = await validateEntry(env, body, null);
  const src = source ?? (body.source === "receipt" ? "receipt" : "manual");
  return (await env.DB.prepare(
    "INSERT INTO entries (user_id, date, kind, amount_idr, title, category_id, budget_item_id, notes, source) VALUES (:uid, ?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8) RETURNING *",
  ).bind(...v, src).first<Entry>())!;
}
export async function updateEntry(env: Env, id: number, body: any): Promise<Entry | null> {
  const old = await env.DB.prepare("SELECT * FROM entries WHERE user_id = :uid AND id = ?1").bind(id).first<Entry>();
  if (!old) return null;
  const v = await validateEntry(env, body, old);
  return env.DB.prepare(
    "UPDATE entries SET date = ?2, kind = ?3, amount_idr = ?4, title = ?5, category_id = ?6, budget_item_id = ?7, notes = ?8, updated_at = datetime('now') WHERE user_id = :uid AND id = ?1 RETURNING *",
  ).bind(id, ...v).first<Entry>();
}
export const deleteEntry = async (env: Env, id: number) =>
  ((await env.DB.prepare("DELETE FROM entries WHERE user_id = :uid AND id = ?1").bind(id).run()).meta.changes ?? 0) > 0;

// ---------- Ringkasan periode ----------

export type BudgetStatus = "over" | "watch" | "full" | "ok";
/** Merah: lewat. Kuning: sisa <15%, atau belanja bertahap jauh lebih cepat dari jalannya periode. Penuh: terpakai pas (mis. kos sudah dibayar). */
export function budgetStatus(planned: number, spent: number, gradual: boolean, elapsed: number): BudgetStatus {
  if (spent > planned) return "over";
  if (planned > 0 && spent >= planned * 0.995) return "full"; // sisa recehan dianggap habis
  const used = planned > 0 ? spent / planned : 0;
  return used >= 0.85 || (gradual && used >= 0.3 && used > elapsed + 0.15) ? "watch" : "ok";
}

/** Tabungan dan investasi = uang yang disimpan, bukan dibelanjakan. Tidak dihitung di sisa budget maupun pengeluaran. */
const isSaved = (kind: string) => kind === "saving" || kind === "invest";
/** Tagihan dan setoran tabungan/investasi yang dicentang di Alokasi Gaji berarti uangnya sudah keluar, walau tidak dicatat satu per satu. */
const settledByTick = (i: BudgetItem) => isSaved(i.kind) || isBill(i);

export function summarizeSpending(items: BudgetItem[], entries: Entry[], categories: Category[], period: Period, today: string, logs: BudgetLog[] = []) {
  const { month, start, end } = period, span = (a: string, b: string) => Math.round((Date.parse(b) - Date.parse(a)) / 864e5) + 1;
  const days = span(start, end);
  const day = today > end ? days : today < start ? 0 : span(start, today);
  const left = today > end ? 0 : today < start ? days : days - day + 1; // termasuk hari ini
  const paid = new Map(logs.filter((l) => l.done === 1).map((l) => [l.item_id, l.actual_idr]));
  const elapsed = day / days;
  const sum = (f: (e: Entry) => boolean) => entries.reduce((s, e) => s + (f(e) ? e.amount_idr : 0), 0);
  const active = resolveMonth(items, month);
  // Pos yang tidak berlaku bulan ini tapi punya catatan tetap ditampilkan, supaya uangnya tidak hilang dari hitungan
  const extra = items.filter((i) => !active.some((a) => a.id === i.id) && entries.some((e) => e.budget_item_id === i.id)).map((i) => ({ ...i, amount_idr: 0 }));
  const spentToday = new Map<number, number>();
  for (const e of entries) if (e.budget_item_id && e.date === today) spentToday.set(e.budget_item_id, (spentToday.get(e.budget_item_id) ?? 0) + e.amount_idr);
  const budgets = [...active, ...extra].filter((i) => i.kind !== "income").map((i) => {
    const isPaid = settledByTick(i) && paid.has(i.id), noted = sum((e) => e.budget_item_id === i.id);
    // Yang terbesar, supaya tagihan yang dicentang sekaligus dicatat tidak terhitung dua kali
    const spent = isPaid ? Math.max(noted, paid.get(i.id) ?? i.amount_idr) : noted, remaining = i.amount_idr - spent, daily = i.daily === 1;
    // Jatah per hari dihitung dari sisa pagi ini, lalu dikurangi belanja hari ini
    const perDay = daily && left > 0 ? Math.max(0, remaining + (spentToday.get(i.id) ?? 0)) / left : null;
    return {
      id: i.id, name: i.name, grp: i.grp, kind: i.kind, daily, bill: isBill(i), paid: isPaid, planned_idr: i.amount_idr, spent_idr: spent, remaining_idr: remaining,
      used_pct: i.amount_idr > 0 ? (spent / i.amount_idr) * 100 : spent > 0 ? 100 : 0, status: isSaved(i.kind) ? (spent > 0 && spent >= i.amount_idr ? "full" : "ok") as BudgetStatus : budgetStatus(i.amount_idr, spent, !isBill(i), elapsed), // menabung lebih bukan masalah
      per_day_idr: perDay === null ? null : Math.floor(perDay), today_left_idr: perDay === null ? null : Math.floor(perDay - (spentToday.get(i.id) ?? 0)),
    };
  });
  const savedIds = new Set(items.filter((i) => isSaved(i.kind)).map((i) => i.id)), isSpend = (e: Entry) => e.kind === "expense" && !(e.budget_item_id && savedIds.has(e.budget_item_id));
  // Gaji yang dicentang diterima di Alokasi Gaji = uang sudah masuk. Kalau juga dicatat manual, dipakai yang terbesar
  const incomes = active.filter((i) => i.kind === "income").map((i) => {
    const noted = sum((e) => e.budget_item_id === i.id);
    return { id: i.id, name: i.name, planned_idr: i.amount_idr, received_idr: paid.has(i.id) ? Math.max(noted, paid.get(i.id) ?? i.amount_idr) : noted, noted };
  });
  const income = sum((e) => e.kind === "income") + incomes.reduce((s, i) => s + i.received_idr - i.noted, 0), notedExpense = sum(isSpend);
  const shop = budgets.filter((b) => b.kind === "expense"), saved = budgets.filter((b) => isSaved(b.kind));
  // Kewajiban yang dicentang tanpa dicatat ikut dihitung, supaya pengeluaran cocok dengan sisa budget
  const expense = notedExpense + shop.reduce((s, b) => s + b.spent_idr - sum((e) => e.budget_item_id === b.id), 0);
  const dailies = budgets.filter((b) => b.per_day_idr !== null);
  const by = new Map<number | null, number>();
  for (const e of entries) if (isSpend(e)) by.set(e.category_id, (by.get(e.category_id) ?? 0) + e.amount_idr);
  const flex = shop.filter((b) => !b.bill), bills = shop.filter((b) => b.bill), total = (l: typeof shop, f: (b: (typeof shop)[number]) => number) => l.reduce((s, b) => s + f(b), 0);
  const unbudgeted = sum((e) => e.kind === "expense" && !e.budget_item_id);
  const billsLeft = total(bills, (b) => Math.max(0, b.remaining_idr));
  // Uang yang benar-benar bebas: sisa budget setelah tagihan yang belum dibayar dan pengeluaran di luar budget
  const free = total(shop, (b) => b.remaining_idr) - billsLeft - unbudgeted;
  return {
    month, period, today, days, day, days_left: left, elapsed_pct: elapsed * 100,
    income_idr: income, income_planned_idr: active.filter((i) => i.kind === "income").reduce((s, i) => s + i.amount_idr, 0),
    expense_idr: expense, expense_noted_idr: notedExpense, net_idr: income - expense,
    budget_planned_idr: shop.reduce((s, b) => s + b.planned_idr, 0),
    budget_spent_idr: shop.reduce((s, b) => s + b.spent_idr, 0),
    budget_remaining_idr: shop.reduce((s, b) => s + b.remaining_idr, 0),
    saving_planned_idr: saved.reduce((s, b) => s + b.planned_idr, 0), saving_moved_idr: saved.reduce((s, b) => s + b.spent_idr, 0),
    free_idr: free, free_per_day_idr: left > 0 ? Math.floor(Math.max(0, free) / left) : null,
    flex_planned_idr: total(flex, (b) => b.planned_idr), flex_spent_idr: total(flex, (b) => b.spent_idr),
    bills_planned_idr: total(bills, (b) => b.planned_idr), bills_paid_idr: total(bills, (b) => b.spent_idr), bills_left_idr: billsLeft,
    unbudgeted_idr: unbudgeted,
    safe_today_idr: dailies.length ? dailies.reduce((s, b) => s + Math.max(0, b.today_left_idr!), 0) : null,
    budgets,
    income_budgets: incomes.map(({ noted, ...i }) => i),
    by_category: [...by].map(([id, v]) => { const c = categories.find((x) => x.id === id); return { category_id: id, name: c?.name ?? "Tanpa kategori", icon: c?.icon ?? "🏷️", amount_idr: v, pct: notedExpense ? (v / notedExpense) * 100 : 0 }; }).sort((a, b) => b.amount_idr - a.amount_idr),
  };
}

export async function getSpending(env: Env, monthArg?: string) {
  const period = await getPeriod(env, monthArg ? checkMonth(monthArg) : undefined), today = jakartaDate();
  const prev = addMonths(period.month, -1), prevStart = periodStart(prev, period.payday), prevEnd = periodEnd(prev, period.payday);
  // Periode lalu sampai hari ke-sekian yang sama, supaya perbandingannya adil
  const sameDay = shiftDate(prevStart, Math.round((Date.parse(today) - Date.parse(period.start)) / 864e5));
  const [items, categories, entries, before, logs] = await Promise.all([
    listBudget(env), listCategories(env),
    env.DB.prepare("SELECT * FROM entries WHERE user_id = :uid AND date >= ?1 AND date <= ?2 ORDER BY date DESC, id DESC").bind(period.start, period.end).all<Entry>(),
    env.DB.prepare("SELECT SUM(amount_idr) AS s FROM entries WHERE user_id = :uid AND kind = 'expense' AND date >= ?1 AND date <= ?2 AND (budget_item_id IS NULL OR budget_item_id NOT IN (SELECT id FROM budget_items WHERE user_id = :uid AND kind IN ('saving', 'invest')))")
      .bind(prevStart, period.current && sameDay < prevEnd ? sameDay : prevEnd).first<{ s: number | null }>(),
    env.DB.prepare("SELECT item_id, actual_idr, done, note FROM budget_log WHERE user_id = :uid AND month = ?1").bind(period.month).all<BudgetLog>(),
  ]);
  return { ...summarizeSpending(items, entries.results, categories, period, today, logs.results), prev_expense_idr: before?.s ?? null, categories, entries: entries.results, has_budget: items.length > 0 };
}

// ---------- Mulai cepat ----------

/** Titik awal 50/30/20 untuk pengguna baru: semua pos berupa persen dari gaji, jadi ikut menyesuaikan saat gaji diubah. */
const STARTER: [string, string, "expense" | "saving" | "invest", number, boolean, string[]][] = [
  ["Tempat tinggal & tagihan", "Kebutuhan", "expense", 25, false, ["Tempat tinggal", "Tagihan & pulsa"]],
  ["Makan & belanja dapur", "Kebutuhan", "expense", 17, true, ["Makan & minum", "Belanja dapur"]],
  ["Transportasi", "Kebutuhan", "expense", 8, true, ["Transportasi"]],
  ["Hiburan & nongkrong", "Keinginan", "expense", 15, true, ["Hiburan"]],
  ["Belanja pribadi", "Keinginan", "expense", 10, false, ["Belanja pribadi"]],
  ["Sosial & keluarga", "Keinginan", "expense", 5, false, ["Keluarga & sosial"]],
  ["Dana darurat", "Tabungan", "saving", 10, false, []],
  ["Investasi", "Tabungan", "invest", 10, false, ["Tabungan & investasi"]],
];

export async function createStarter(env: Env, body: any) {
  const income = Math.round(Number(body?.income_idr));
  if (!Number.isFinite(income) || income < 100_000 || income > 1e12) throw new ValidationError("Isi pemasukan per bulan minimal Rp100.000");
  if ((await listBudget(env)).length) throw new ValidationError("Alokasi Gaji sudah ada. Ubah lewat menu Alokasi Gaji atau Catatan Harian.");
  const ins = "INSERT INTO budget_items (user_id, name, kind, amount_idr, grp, sort, pct, base_item_id, daily) VALUES (:uid, ?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8) RETURNING id";
  const base = (await env.DB.prepare(ins).bind("Gaji", "income", income, "Pemasukan", 0, null, null, 0).first<{ id: number }>())!.id;
  const rows = await env.DB.batch([
    ...STARTER.map(([name, grp, kind, pct, daily], i) => env.DB.prepare(ins).bind(name, kind, 0, grp, i + 1, pct, base, daily ? 1 : 0)),
    env.DB.prepare("UPDATE categories SET budget_item_id = ?1 WHERE user_id = :uid AND kind = 'income' AND name = 'Gaji'").bind(base),
  ]);
  await env.DB.batch(STARTER.flatMap(([, , , , , cats], i) => cats.map((c) =>
    env.DB.prepare("UPDATE categories SET budget_item_id = ?1 WHERE user_id = :uid AND kind = 'expense' AND name = ?2").bind((rows[i].results[0] as { id: number }).id, c))));
  return getSpending(env);
}
