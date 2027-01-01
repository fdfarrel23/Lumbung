// Periode budget: dari gajian ke gajian. Kunci periode tetap "YYYY-MM" supaya anggaran dan checklist lama tidak berubah.
// Gajian tanggal 16 ke atas membiayai bulan berikutnya: gaji 26 Des = budget Januari (26 Des - 25 Jan).
// Gajian tanggal 1-15 membiayai bulan itu juga: gaji 5 Jan = budget Januari (5 Jan - 4 Feb). Tanggal 1 = bulan kalender biasa.
import { addMonths } from "./budget.ts";
import { ValidationError, jakartaDate, type Env } from "./service.ts";

export interface Period { month: string; start: string; end: string; payday: number; current: boolean }

export const shiftDate = (d: string, n: number) => new Date(Date.parse(d) + n * 864e5).toISOString().slice(0, 10);

export function periodStart(month: string, payday: number): string {
  const m = payday > 15 ? addMonths(month, -1) : month;
  const last = new Date(Date.UTC(Number(m.slice(0, 4)), Number(m.slice(5)), 0)).getUTCDate();
  return `${m}-${String(Math.min(payday, last)).padStart(2, "0")}`; // gajian tanggal 31 di Februari = hari terakhir
}
export const periodEnd = (month: string, payday: number) => shiftDate(periodStart(addMonths(month, 1), payday), -1);

/** Periode yang memuat satu tanggal. */
export function periodOf(date: string, payday: number): string {
  const m = date.slice(0, 7), later = payday > 15 ? addMonths(m, 1) : m;
  return date >= periodStart(later, payday) ? later : addMonths(later, -1);
}
export function makePeriod(month: string, payday: number, today = jakartaDate()): Period {
  const start = periodStart(month, payday), end = periodEnd(month, payday);
  return { month, start, end, payday, current: today >= start && today <= end };
}

export async function getPayday(env: Env): Promise<number> {
  const n = Number((await env.DB.prepare("SELECT value FROM settings WHERE user_id = :uid AND key = 'payday'").all<{ value: string }>()).results[0]?.value);
  return Number.isInteger(n) && n >= 1 && n <= 31 ? n : 1;
}
export async function getPeriod(env: Env, month?: string): Promise<Period> {
  const payday = await getPayday(env), today = jakartaDate();
  return makePeriod(month ?? periodOf(today, payday), payday, today);
}
export async function setPayday(env: Env, body: any): Promise<Period> {
  const n = Number(body?.payday);
  if (!Number.isInteger(n) || n < 1 || n > 31) throw new ValidationError("Tanggal gajian harus 1 sampai 31");
  await env.DB.prepare("INSERT INTO settings (user_id, key, value) VALUES (:uid, 'payday', ?1) ON CONFLICT(user_id, key) DO UPDATE SET value = excluded.value").bind(String(n)).run();
  return getPeriod(env);
}
