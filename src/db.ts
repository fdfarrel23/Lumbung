// Lapisan isolasi antar pengguna.
// Semua query ke tabel data pengguna wajib menyaring user_id lewat penanda :uid, mis.
//   env.DB.prepare("SELECT * FROM goals WHERE user_id = :uid AND id = ?1").bind(id)
// :uid diisi otomatis dari sesi. Query yang lupa menulisnya langsung gagal (fail-closed), bukan bocor.

export const TENANT_TABLES = [
  "manual_prices", "assets", "snapshots", "targets", "goals", "settings", "budget_items", "budget_log", "categories", "entries",
  "fixed_assets", "liabilities", "wishlist", "protections", "fin_events", "asset_feeds", "feed_prices", "income_events",
  "inv_transactions", "notify_log",
] as const;

// Nama tabel yang didahului kata kunci SQL, supaya tidak tertukar dengan nama kolom
const TENANT_RE = new RegExp(`\\b(?:from|join|into|update)\\s+(?:${TENANT_TABLES.join("|")})\\b`, "i");

export class TenantStatement {
  private inner: D1PreparedStatement;
  private uid: number | null;
  constructor(inner: D1PreparedStatement, uid: number | null) { this.inner = inner; this.uid = uid; }
  bind(...values: unknown[]): TenantStatement {
    return new TenantStatement(this.inner.bind(...values, ...(this.uid === null ? [] : [this.uid])), null);
  }
  /** Statement D1 asli, dengan :uid sudah terisi. */
  raw(): D1PreparedStatement { return this.uid === null ? this.inner : this.inner.bind(this.uid); }
  first<T = Record<string, unknown>>(): Promise<T | null> { return this.raw().first<T>(); }
  all<T = Record<string, unknown>>(): Promise<D1Result<T>> { return this.raw().all<T>(); }
  run<T = Record<string, unknown>>(): Promise<D1Result<T>> { return this.raw().run<T>(); }
}

export class TenantDB {
  private db: D1Database;
  readonly uid: number;
  constructor(db: D1Database, uid: number) {
    if (!Number.isSafeInteger(uid) || uid <= 0) throw new Error("user id tidak valid");
    this.db = db; this.uid = uid;
  }
  prepare(sql: string): TenantStatement {
    const scoped = sql.includes(":uid");
    if (!scoped && TENANT_RE.test(sql)) throw new Error("Query tanpa filter pengguna ditolak: " + sql.slice(0, 80));
    if (!scoped) return new TenantStatement(this.db.prepare(sql), null);
    const n = Math.max(0, ...[...sql.matchAll(/\?(\d+)/g)].map((m) => Number(m[1])));
    return new TenantStatement(this.db.prepare(sql.replaceAll(":uid", "?" + (n + 1))), this.uid);
  }
  batch(stmts: TenantStatement[]) { return this.db.batch(stmts.map((s) => s.raw())); }
}
