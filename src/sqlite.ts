// Adaptor D1 di atas SQLite bawaan Node, supaya kode yang sama jalan tanpa Cloudflare.
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";

type Val = null | number | bigint | string | Uint8Array;

class Stmt {
  private db: DatabaseSync; private sql: string; private args: Val[];
  constructor(db: DatabaseSync, sql: string, args: Val[] = []) { this.db = db; this.sql = sql; this.args = args; }
  bind(...a: unknown[]) { return new Stmt(this.db, this.sql, a.map((v) => (typeof v === "boolean" ? Number(v) : v) as Val)); }
  exec() {
    const before = (this.db.prepare("SELECT total_changes() AS n").get() as { n: number }).n;
    const results = this.db.prepare(this.sql).all(...this.args).map((r) => ({ ...(r as object) }));
    const after = this.db.prepare("SELECT total_changes() AS n, last_insert_rowid() AS id").get() as { n: number; id: number };
    return { results, success: true, meta: { changes: after.n - before, last_row_id: after.id } };
  }
  async all() { return this.exec(); }
  async run() { return this.exec(); }
  async first(col?: string) { const r = this.exec().results[0] as Record<string, unknown> | undefined; return r ? (col ? r[col] : r) : null; }
}

export function openDatabase(path: string) {
  const db = new DatabaseSync(path);
  db.exec("PRAGMA journal_mode = WAL; PRAGMA foreign_keys = ON; PRAGMA busy_timeout = 5000; PRAGMA synchronous = NORMAL;");
  const d1 = {
    prepare: (sql: string) => new Stmt(db, sql),
    async batch(stmts: Stmt[]) {
      db.exec("BEGIN IMMEDIATE");
      try { const out = stmts.map((s) => s.exec()); db.exec("COMMIT"); return out; } catch (e) { db.exec("ROLLBACK"); throw e; }
    },
  };
  return { raw: db, d1: d1 as unknown as D1Database };
}

/** Jalankan migrasi yang belum pernah dijalankan, berurutan, masing-masing dalam satu transaksi. */
export function migrate(db: DatabaseSync, dir: string) {
  db.exec("CREATE TABLE IF NOT EXISTS _migrations (name TEXT PRIMARY KEY, applied_at TEXT NOT NULL DEFAULT (datetime('now')))");
  const done = new Set(db.prepare("SELECT name FROM _migrations").all().map((r) => String((r as { name: string }).name)));
  const ran: string[] = [];
  for (const f of readdirSync(dir).filter((x) => x.endsWith(".sql")).sort()) {
    if (done.has(f)) continue;
    db.exec("BEGIN");
    try { db.exec(readFileSync(join(dir, f), "utf8")); db.prepare("INSERT INTO _migrations (name) VALUES (?)").run(f); db.exec("COMMIT"); } catch (e) { db.exec("ROLLBACK"); throw e; }
    ran.push(f);
  }
  return ran;
}
