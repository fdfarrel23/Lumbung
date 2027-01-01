// Pengingat & laporan bulanan lewat satu bot Telegram milik instans.
// Token bot disimpan sebagai secret (TELEGRAM_BOT_TOKEN) oleh pengelola; chat id disimpan di settings
// setelah pengguna mengirim kode sambungan ke bot, supaya orang lain yang menemukan bot tidak bisa menerima data.
import { getCalendar } from "./advisor.ts";
import { addMonths, currentMonth, listBudget, monthActuals, monthLogs } from "./budget.ts";
import { getPayday } from "./period.ts";
import { getHealth } from "./health.ts";
import { getPassiveIncome } from "./income.ts";
import { getNetWorth } from "./networth.ts";
import { getForecast, listGoals } from "./planning.ts";
import { ValidationError, jakartaDate, splitChange, userEnv, type Env, type RootEnv } from "./service.ts";
import { getFees } from "./txn.ts";

const API = "https://api.telegram.org";
const idr = (n: number) => "Rp" + Math.round(n).toLocaleString("id-ID");
const sidr = (n: number) => (n >= 0 ? "+" : "−") + idr(Math.abs(n));
const esc = (s: string) => s.replace(/[&<>]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;" }[c]!));
const MON = ["Jan", "Feb", "Mar", "Apr", "Mei", "Jun", "Jul", "Agu", "Sep", "Okt", "Nov", "Des"];
const ym = (m: string) => `${MON[Number(m.slice(5, 7)) - 1]} ${m.slice(0, 4)}`;

async function getSetting(env: Env, key: string) {
  return (await env.DB.prepare("SELECT value FROM settings WHERE user_id = :uid AND key = ?1").bind(key).first<{ value: string }>())?.value ?? null;
}
async function setSetting(env: Env, key: string, value: string | null) {
  if (value === null) await env.DB.prepare("DELETE FROM settings WHERE user_id = :uid AND key = ?1").bind(key).run();
  else await env.DB.prepare("INSERT INTO settings (user_id, key, value) VALUES (:uid, ?1, ?2) ON CONFLICT(user_id, key) DO UPDATE SET value = excluded.value").bind(key, value).run();
}

async function tg(env: Env, method: string, body: unknown, f: typeof fetch = fetch) {
  if (!env.TELEGRAM_BOT_TOKEN) throw new ValidationError("Secret TELEGRAM_BOT_TOKEN belum diisi di Worker");
  const r = await f(`${API}/bot${env.TELEGRAM_BOT_TOKEN}/${method}`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });
  const j = (await r.json().catch(() => ({}))) as any;
  if (!j.ok) throw new ValidationError("Telegram menolak: " + (j.description ?? `HTTP ${r.status}`));
  return j.result;
}

export async function sendTelegram(env: Env, html: string, f: typeof fetch = fetch) {
  const chat = await getSetting(env, "telegram_chat_id");
  if (!chat) throw new ValidationError("Telegram belum tersambung");
  return tg(env, "sendMessage", { chat_id: chat, text: html, parse_mode: "HTML", disable_web_page_preview: true }, f);
}

/** Pesan bebas (mis. dari Claude lewat MCP). Selalu teks biasa dan hanya ke chat yang sudah tersambung. */
export async function sendTelegramText(env: Env, message: unknown, f: typeof fetch = fetch) {
  const text = typeof message === "string" ? message.trim() : "";
  if (!text) throw new ValidationError("message wajib diisi");
  if (text.length > 4000) throw new ValidationError("message maksimal 4000 karakter");
  await sendTelegram(env, esc(text), f);
  return { ok: true };
}

export async function telegramStatus(env: Env) {
  const [chat, code, name] = await Promise.all([getSetting(env, "telegram_chat_id"), getSetting(env, "telegram_link_code"), getSetting(env, "telegram_chat_name")]);
  let bot: string | null = null;
  if (env.TELEGRAM_BOT_TOKEN) { try { bot = (await tg(env, "getMe", {})).username; } catch { bot = null; } }
  return { token_set: !!env.TELEGRAM_BOT_TOKEN, bot_username: bot, connected: !!chat, chat_name: name, link_code: chat ? null : code,
    schedule: "Setiap hari 07.30 WIB: pengingat agenda (hari ini dan 3 hari lagi), hari gajian, kupon. Tanggal 1: laporan bulan sebelumnya." };
}

/** Buat kode sambungan baru. Pengguna mengirim "/start KODE" ke bot, lalu menekan Hubungkan. */
export async function newLinkCode(env: Env) {
  const a = new Uint8Array(10); crypto.getRandomValues(a);
  const code = [...a].map((b) => "ABCDEFGHJKLMNPQRSTUVWXYZ23456789"[b % 32]).join("");
  await setSetting(env, "telegram_link_code", code);
  return { code };
}

/**
 * Bot dipakai bersama oleh semua pengguna instans, jadi satu panggilan getUpdates memproses kode milik siapa pun
 * yang sedang menunggu. Kalau tidak, pesan pengguna lain ikut terbuang saat antrean dibersihkan.
 */
export async function linkTelegram(root: RootEnv, env: Env) {
  const mine = await getSetting(env, "telegram_link_code");
  if (!mine) {
    if (await getSetting(env, "telegram_chat_id")) return telegramStatus(env);
    throw new ValidationError("Buat kode sambungan dulu");
  }
  const updates = (await tg(env, "getUpdates", { limit: 100, allowed_updates: ["message"] })) as any[];
  for (const u of updates) {
    if (u.message?.chat?.type !== "private") continue;
    const code = String(u.message.text ?? "").toUpperCase().match(/\b[A-HJ-NP-Z2-9]{10}\b/)?.[0];
    if (!code) continue;
    const owner = await root.DB.prepare("SELECT user_id FROM settings WHERE key = 'telegram_link_code' AND value = ?1").bind(code).first<{ user_id: number }>();
    if (!owner) continue;
    const e = userEnv(root, owner.user_id), chat = u.message.chat;
    await setSetting(e, "telegram_chat_id", String(chat.id));
    await setSetting(e, "telegram_chat_name", [chat.first_name, chat.last_name].filter(Boolean).join(" ") || chat.username || "chat");
    await setSetting(e, "telegram_link_code", null);
    await sendTelegram(e, "✅ <b>Tersambung ke Lumbung.</b> Pengingat dan laporan bulanan keuanganmu akan dikirim ke sini.").catch(() => null);
  }
  if (updates.length) await tg(env, "getUpdates", { offset: updates[updates.length - 1].update_id + 1, limit: 1 }).catch(() => null);
  if (!(await getSetting(env, "telegram_chat_id"))) throw new ValidationError(`Pesan berisi kode ${mine} belum ditemukan. Kirim "/start ${mine}" ke bot, tunggu sebentar, lalu coba lagi.`);
  return telegramStatus(env);
}

export async function unlinkTelegram(env: Env) {
  await setSetting(env, "telegram_chat_id", null); await setSetting(env, "telegram_chat_name", null);
  return telegramStatus(env);
}

// ---------- Laporan bulanan ----------

export async function buildMonthlyReport(env: Env, monthArg?: string) {
  const month = monthArg ?? addMonths(currentMonth(), -1);
  const next = addMonths(month, 1);
  const [snaps, nw, goals, fc, items, logs, inc, fees, cal, hl] = await Promise.all([
    env.DB.prepare("SELECT date, total_value_idr, total_cost_idr, cash_idr FROM snapshots WHERE user_id = :uid AND date >= ?1 AND date < ?2 ORDER BY date").bind(month + "-01", next + "-01").all<{ date: string; total_value_idr: number; total_cost_idr: number; cash_idr: number | null }>().then((r) => r.results),
    getNetWorth(env), listGoals(env), getForecast(env, { years: 10, source: "budget" }), listBudget(env),
    monthLogs(env, month),
    getPassiveIncome(env), getFees(env), getCalendar(env, 1), getHealth(env),
  ]);
  const L: string[] = [`📊 <b>Laporan keuangan ${ym(month)}</b>`, ""];
  if (snaps.length >= 2) {
    const a = snaps[0], b = snaps[snaps.length - 1];
    L.push(`<b>Aset likuid</b> ${idr(b.total_value_idr)} (${sidr(b.total_value_idr - a.total_value_idr)})`);
    const s = splitChange(snaps);
    if (s) L.push(`• dari setoran bersih (sejak ${s.from}): ${sidr(s.deposit)}`, `• dari pergerakan harga: ${sidr(s.market)}`);
  } else L.push(`<b>Aset likuid</b> ${idr(nw.liquid_idr)}`);
  L.push(`<b>Kekayaan bersih</b> ${idr(nw.net_worth_idr)}`, "");
  const g = goals[0], hit = fc.goal_hits?.[0];
  if (g) {
    const pct = Math.min((nw.liquid_idr / g.target_amount_idr) * 100, 100);
    L.push(`🎯 <b>${esc(g.name)}</b>: ${pct.toFixed(0)}%`, `Proyeksi tercapai ${hit?.base ? ym(hit.base) : "belum dalam 10 tahun"} (target ${ym(g.target_date.slice(0, 7))})`, "");
  }
  const act = monthActuals(items, logs, month);
  if (act.recorded) {
    const d = act.expense.diff ?? 0;
    L.push(`🧾 <b>Realisasi anggaran</b>: pengeluaran ${d === 0 ? "pas rencana" : d > 0 ? `lebih ${idr(d)}` : `hemat ${idr(-d)}`}; investasi ${act.invest.actual === null ? "belum dicatat," : idr(act.invest.actual)} dari ${idr(act.invest.planned)}`);
  } else L.push(`🧾 <b>Realisasi anggaran</b> ${ym(month)} belum dicatat (${Math.round(act.expense.coverage * 100)}% pos). Centang di Checklist gajian supaya proyeksi akurat.`);
  const pi = inc.received_months.find((r) => r.month === month);
  L.push(`💸 <b>Pendapatan pasif</b>: ${idr(pi?.net_idr ?? 0)} diterima · perkiraan ${idr(inc.projected_12m_idr / 12)}/bln`);
  const fy = fees.transactions.filter((t) => t.date.startsWith(month));
  if (fy.length) L.push(`🏷️ <b>Biaya investasi</b>: ${idr(fy.reduce((s, t) => s + t.cost.total_idr, 0))} dari ${fy.length} transaksi`);
  const staleBonds = (await env.DB.prepare("SELECT a.symbol, f.last_date FROM asset_feeds f JOIN assets a ON a.id = f.asset_id WHERE f.user_id = :uid AND a.user_id = :uid AND f.enabled = 1 AND f.source = 'bond_price' AND (f.last_date IS NULL OR f.last_date < date('now', '-30 days'))").all<{ symbol: string; last_date: string | null }>()).results;
  if (staleBonds.length) L.push(`🔄 Perbarui harga obligasi (lihat di aplikasi investasimu): ${staleBonds.map((b) => `${esc(b.symbol)}${b.last_date ? ` (terakhir ${b.last_date})` : ""}`).join(", ")}`);
  const risks = hl.checks.filter((c) => c.status === "risk");
  if (risks.length) L.push("", "⚠️ <b>Perlu perhatian</b>", ...risks.map((c) => `• ${esc(c.label)}: ${esc(c.display)}`));
  const soon = cal.events.filter((e) => e.days >= 0 && e.days <= 14 && e.kind !== "income").slice(0, 6);
  if (soon.length) L.push("", "📅 <b>2 minggu ke depan</b>", ...soon.map((e) => `• ${e.date.slice(8)}/${e.date.slice(5, 7)} ${esc(e.title)}`));
  return L.join("\n");
}

// ---------- Tugas harian ----------

async function once(env: Env, key: string, fn: () => Promise<unknown>) {
  const r = await env.DB.prepare("INSERT OR IGNORE INTO notify_log (user_id, key) VALUES (:uid, ?1)").bind(key).run();
  if ((r.meta.changes ?? 0) === 0) return false;
  try { await fn(); return true; } catch (e) { await env.DB.prepare("DELETE FROM notify_log WHERE user_id = :uid AND key = ?1").bind(key).run(); throw e; }
}

export async function dailyJob(env: Env) {
  if (!env.TELEGRAM_BOT_TOKEN || !(await getSetting(env, "telegram_chat_id"))) return { skipped: "telegram belum tersambung" };
  const today = jakartaDate();
  const sent: string[] = [];
  const cal = await getCalendar(env, 1);
  for (const e of cal.events.filter((x) => x.days === 0 || (x.days === 3 && x.kind !== "income" && x.kind !== "coupon"))) {
    const isPay = e.kind === "income" && /cair|gaji/i.test(e.title);
    const isCoupon = e.kind === "coupon";
    const msg = isPay
      ? `💰 <b>Hari gajian.</b> Buka Checklist gajian, jalankan pos sesuai rencana, dan centang yang sudah dibayar. Kalau nominalnya beda, isi "nominal beda?".`
      : isCoupon ? `💸 <b>${esc(e.title)}</b> hari ini. Kalau sudah masuk, catat di Portofolio → Pendapatan pasif.`
      : `${e.days === 0 ? "📌 Hari ini" : "⏰ 3 hari lagi"}: <b>${esc(e.title)}</b>${e.amount_idr ? ` (${idr(e.amount_idr)})` : ""}`;
    if (await once(env, `ev:${e.date}:${e.days}:${e.title}`, () => sendTelegram(env, msg))) sent.push(e.title);
  }
  // Gajian tanggal 2-15: periode bulan lalu baru selesai sehari sebelum gajian, jadi laporannya menunggu
  const payday = await getPayday(env), reportDay = payday <= 15 ? payday : 1;
  if (Number(today.slice(8)) === reportDay) {
    const m = addMonths(today.slice(0, 7), -1);
    if (await once(env, `report:${m}`, async () => sendTelegram(env, await buildMonthlyReport(env, m)))) sent.push("laporan " + m);
  }
  // Bersihkan log lama
  await env.DB.prepare("DELETE FROM notify_log WHERE user_id = :uid AND sent_at < datetime('now', '-120 days')").run();
  return { sent };
}

