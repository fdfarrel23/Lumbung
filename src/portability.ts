// Ekspor dan impor seluruh data satu akun (JSON). Dipakai untuk cadangan dan pindah antar server Lumbung.
import { TENANT_TABLES, type TenantStatement } from "./db.ts";
import { ValidationError, type Env } from "./service.ts";

const SKIP = new Set(["notify_log"]);
/** Kolom yang menunjuk ke id tabel lain; id baru dibuat saat impor lalu dipetakan ulang. */
const REFS: Record<string, Record<string, string>> = {
  budget_items: { base_item_id: "budget_items" }, budget_log: { item_id: "budget_items" }, categories: { budget_item_id: "budget_items" },
  entries: { category_id: "categories", budget_item_id: "budget_items" }, asset_feeds: { asset_id: "assets" }, feed_prices: { asset_id: "assets" },
  income_events: { asset_id: "assets" }, inv_transactions: { asset_id: "assets" },
};
// Induk lebih dulu
const ORDER = ["assets", "budget_items", "categories", ...TENANT_TABLES.filter((t) => !["assets", "budget_items", "categories"].includes(t) && !SKIP.has(t))];
const PRIVATE_SETTINGS = ["telegram_chat_id", "telegram_chat_name", "telegram_link_code"];

export async function exportData(env: Env) {
  const data: Record<string, unknown[]> = {};
  for (const t of ORDER) {
    data[t] = (await env.DB.prepare(`SELECT * FROM ${t} WHERE user_id = :uid`).all<Record<string, unknown>>()).results
      .filter((r) => !(t === "settings" && PRIVATE_SETTINGS.includes(String(r.key)))).map(({ user_id, ...r }) => r);
  }
  return { app: "lumbung", version: 1, exported_at: new Date().toISOString(), data };
}

/** Impor ke akun yang masih kosong. Kategori bawaan diganti dengan kategori dari berkas. */
export async function importData(env: Env, body: any) {
  if (body?.app !== "lumbung" || body.version !== 1 || typeof body.data !== "object" || !body.data) throw new ValidationError("Berkas bukan ekspor Lumbung");
  for (const t of ["assets", "budget_items", "entries", "goals", "liabilities", "fixed_assets", "wishlist"])
    if (await env.DB.prepare(`SELECT 1 FROM ${t} WHERE user_id = :uid LIMIT 1`).first()) throw new ValidationError("Impor hanya untuk akun yang masih kosong");
  let total = 0;
  const rowsOf = (t: string): Record<string, unknown>[] => {
    const r = body.data[t] ?? [];
    if (!Array.isArray(r) || r.some((x) => typeof x !== "object" || x === null)) throw new ValidationError(`Bagian ${t} rusak`);
    if ((total += r.length) > 50_000) throw new ValidationError("Berkas terlalu besar");
    return r;
  };
  const plan = ORDER.map((t) => [t, rowsOf(t)] as const);
  const ids: Record<string, Map<unknown, number>> = {};
  const counts: Record<string, number> = {};
  const wipe = () => env.DB.batch([...ORDER].reverse().map((t) => env.DB.prepare(`DELETE FROM ${t} WHERE user_id = :uid`)));
  await env.DB.prepare("DELETE FROM categories WHERE user_id = :uid").run();
  try {
    for (const [t, rows] of plan) {
      if (!rows.length) continue;
      // Nama kolom hanya diambil dari skema, tidak pernah dari berkas
      const schema = (await env.DB.prepare(`PRAGMA table_info(${t})`).all<{ name: string }>()).results.map((c) => c.name).filter((c) => c !== "user_id");
      const hasId = schema.includes("id"), map = (ids[t] = new Map<unknown, number>());
      const stmts: TenantStatement[] = [], src: unknown[] = [];
      for (const r of rows) {
        const cols = schema.filter((c) => c !== "id" && r[c] !== undefined);
        const vals = cols.map((c) => {
          const ref = REFS[t]?.[c], v = r[c];
          if (v !== null && typeof v !== "string" && typeof v !== "number") throw new ValidationError(`Nilai ${t}.${c} tidak valid`);
          return ref && ref !== t ? (v === null ? null : ids[ref]?.get(v) ?? null) : v;
        });
        // Anak tanpa induk (mis. feed dari aset yang sudah dihapus) dilewati
        if (cols.some((c, i) => REFS[t]?.[c] && ["asset_feeds", "feed_prices", "budget_log"].includes(t) && vals[i] === null)) continue;
        stmts.push(env.DB.prepare(`INSERT INTO ${t} (user_id, ${cols.join(", ")}) VALUES (:uid, ${cols.map((_, i) => "?" + (i + 1)).join(", ")})${hasId ? " RETURNING id" : ""}`).bind(...vals));
        src.push(r.id);
      }
      for (let i = 0; i < stmts.length; i += 50) {
        const res = await env.DB.batch(stmts.slice(i, i + 50));
        if (hasId) res.forEach((x, k) => map.set(src[i + k], (x.results[0] as { id: number }).id));
      }
      counts[t] = stmts.length;
      if (t === "budget_items") {
        const fix = rows.filter((r) => r.base_item_id != null).map((r) => env.DB.prepare("UPDATE budget_items SET base_item_id = ?2 WHERE user_id = :uid AND id = ?1").bind(map.get(r.id) ?? 0, map.get(r.base_item_id) ?? null));
        if (fix.length) await env.DB.batch(fix);
      }
    }
  } catch (e) {
    await wipe(); await (await import("./spending.ts")).seedCategories(env);
    if (e instanceof ValidationError) throw e;
    console.error("import", e); throw new ValidationError("Impor gagal: isi berkas tidak sesuai. Tidak ada data yang disimpan.");
  }
  return { ok: true, imported: counts };
}
