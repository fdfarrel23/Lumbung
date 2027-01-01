-- Lumbung: skema awal multi-pengguna.
-- Setiap tabel data pengguna punya user_id. Akses dari aplikasi selalu lewat TenantDB (src/db.ts),
-- yang menolak query ke tabel ini bila tidak memakai penanda :uid.

CREATE TABLE users (
  id            INTEGER PRIMARY KEY AUTOINCREMENT,
  username      TEXT UNIQUE COLLATE NOCASE,
  display_name  TEXT NOT NULL,
  email         TEXT,
  google_sub    TEXT UNIQUE,
  pass_hash     TEXT,
  recovery_hash TEXT,
  snap_at       TEXT,
  notified_on   TEXT,
  created_at    TEXT NOT NULL DEFAULT (datetime('now')),
  last_login_at TEXT
);

CREATE TABLE sessions (
  token_hash TEXT PRIMARY KEY,
  user_id    INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  expires_at INTEGER NOT NULL,
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE INDEX idx_sessions_user ON sessions (user_id);

-- Token akses pribadi untuk MCP (Claude) dan REST API
CREATE TABLE api_tokens (
  id           INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id      INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  name         TEXT NOT NULL,
  prefix       TEXT NOT NULL,
  token_hash   TEXT NOT NULL UNIQUE,
  created_at   TEXT NOT NULL DEFAULT (datetime('now')),
  last_used_at TEXT
);
CREATE INDEX idx_tokens_user ON api_tokens (user_id);

CREATE TABLE rate_limits (
  key      TEXT PRIMARY KEY,
  count    INTEGER NOT NULL,
  reset_at INTEGER NOT NULL
);

-- Pengaturan instans (bukan milik pengguna), mis. kunci penandatangan captcha bawaan
CREATE TABLE system_settings (
  key   TEXT PRIMARY KEY,
  value TEXT NOT NULL
);

-- Harga pasar terakhir per simbol, dipakai bersama semua pengguna
CREATE TABLE prices (
  symbol     TEXT PRIMARY KEY,
  price      REAL NOT NULL,
  currency   TEXT NOT NULL,
  source     TEXT NOT NULL,
  fetched_at TEXT NOT NULL
);

-- ================= Data per pengguna =================

CREATE TABLE manual_prices (
  user_id    INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  symbol     TEXT NOT NULL,
  price      REAL NOT NULL,
  currency   TEXT NOT NULL,
  fetched_at TEXT NOT NULL,
  PRIMARY KEY (user_id, symbol)
);

CREATE TABLE assets (
  id         INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id    INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  type       TEXT NOT NULL CHECK (type IN ('stock', 'gold', 'cash', 'bond', 'fund')),
  symbol     TEXT NOT NULL,
  name       TEXT,
  quantity   REAL NOT NULL CHECK (quantity >= 0),
  avg_cost   REAL NOT NULL DEFAULT 0 CHECK (avg_cost >= 0),
  currency   TEXT NOT NULL DEFAULT 'IDR',
  platform   TEXT,
  liquidity  TEXT CHECK (liquidity IN ('liquid', 'semi', 'locked')),
  emergency  INTEGER NOT NULL DEFAULT 0 CHECK (emergency IN (0, 1)),
  notes      TEXT,
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  updated_at TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE INDEX idx_assets_user ON assets (user_id, type);

CREATE TABLE snapshots (
  user_id         INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  date            TEXT NOT NULL,
  total_value_idr REAL NOT NULL,
  total_cost_idr  REAL NOT NULL,
  usd_idr         REAL,
  cash_idr        REAL,
  PRIMARY KEY (user_id, date)
);

CREATE TABLE targets (
  user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  type    TEXT NOT NULL CHECK (type IN ('stock', 'gold', 'cash', 'bond', 'fund')),
  pct     REAL NOT NULL CHECK (pct >= 0 AND pct <= 100),
  PRIMARY KEY (user_id, type)
);

CREATE TABLE goals (
  id                       INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id                  INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  name                     TEXT NOT NULL,
  target_amount_idr        REAL NOT NULL CHECK (target_amount_idr > 0),
  target_date              TEXT NOT NULL,
  monthly_contribution_idr REAL NOT NULL DEFAULT 0 CHECK (monthly_contribution_idr >= 0),
  notes                    TEXT,
  created_at               TEXT NOT NULL DEFAULT (datetime('now')),
  updated_at               TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE INDEX idx_goals_user ON goals (user_id);

CREATE TABLE settings (
  user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  key     TEXT NOT NULL,
  value   TEXT NOT NULL,
  PRIMARY KEY (user_id, key)
);

-- Pos anggaran = amplop budget. daily = 1: belanja harian, aplikasi menghitung jatah aman per hari.
CREATE TABLE budget_items (
  id           INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id      INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  name         TEXT NOT NULL,
  kind         TEXT NOT NULL CHECK (kind IN ('income', 'expense', 'saving', 'invest')),
  amount_idr   REAL NOT NULL CHECK (amount_idr >= 0),
  notes        TEXT,
  sort         INTEGER NOT NULL DEFAULT 0,
  grp          TEXT,
  platform     TEXT,
  from_month   TEXT,
  to_month     TEXT,
  pct          REAL,
  base_item_id INTEGER,
  remainder    INTEGER NOT NULL DEFAULT 0,
  daily        INTEGER NOT NULL DEFAULT 0 CHECK (daily IN (0, 1)),
  created_at   TEXT NOT NULL DEFAULT (datetime('now')),
  updated_at   TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE INDEX idx_budget_user ON budget_items (user_id, sort);

CREATE TABLE budget_log (
  user_id    INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  month      TEXT NOT NULL,
  item_id    INTEGER NOT NULL,
  actual_idr REAL,
  done       INTEGER NOT NULL DEFAULT 0 CHECK (done IN (0, 1)),
  note       TEXT,
  updated_at TEXT NOT NULL DEFAULT (datetime('now')),
  PRIMARY KEY (user_id, month, item_id)
);

CREATE TABLE categories (
  id             INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id        INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  name           TEXT NOT NULL,
  kind           TEXT NOT NULL CHECK (kind IN ('income', 'expense')),
  icon           TEXT NOT NULL DEFAULT '🏷️',
  budget_item_id INTEGER,
  sort           INTEGER NOT NULL DEFAULT 0,
  UNIQUE (user_id, kind, name)
);

-- Catatan uang harian: pemasukan dan pengeluaran, diambil dari pos anggaran mana
CREATE TABLE entries (
  id             INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id        INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  date           TEXT NOT NULL,
  kind           TEXT NOT NULL CHECK (kind IN ('income', 'expense')),
  amount_idr     REAL NOT NULL CHECK (amount_idr > 0),
  title          TEXT NOT NULL,
  category_id    INTEGER,
  budget_item_id INTEGER,
  notes          TEXT,
  source         TEXT NOT NULL DEFAULT 'manual' CHECK (source IN ('manual', 'receipt', 'mcp')),
  created_at     TEXT NOT NULL DEFAULT (datetime('now')),
  updated_at     TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE INDEX idx_entries_user_date ON entries (user_id, date);

CREATE TABLE fixed_assets (
  id            INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id       INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  name          TEXT NOT NULL,
  purchase_date TEXT NOT NULL,
  cost_idr      REAL NOT NULL CHECK (cost_idr >= 0),
  reference_idr REAL NOT NULL CHECK (reference_idr >= 0),
  rate_year1    REAL NOT NULL CHECK (rate_year1 >= 0 AND rate_year1 < 1),
  rate_after    REAL NOT NULL CHECK (rate_after >= 0 AND rate_after < 1),
  notes         TEXT,
  created_at    TEXT NOT NULL DEFAULT (datetime('now')),
  updated_at    TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE INDEX idx_fixed_user ON fixed_assets (user_id);

CREATE TABLE liabilities (
  id                  INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id             INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  name                TEXT NOT NULL,
  balance_idr         REAL NOT NULL CHECK (balance_idr >= 0),
  monthly_payment_idr REAL NOT NULL DEFAULT 0 CHECK (monthly_payment_idr >= 0),
  end_month           TEXT,
  notes               TEXT,
  created_at          TEXT NOT NULL DEFAULT (datetime('now')),
  updated_at          TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE INDEX idx_liab_user ON liabilities (user_id);

CREATE TABLE wishlist (
  id               INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id          INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  name             TEXT NOT NULL,
  price_idr        REAL NOT NULL CHECK (price_idr > 0),
  category         TEXT NOT NULL DEFAULT 'keinginan' CHECK (category IN ('kebutuhan','produktif','keinginan')),
  shop_kind        TEXT NOT NULL DEFAULT 'lainnya' CHECK (shop_kind IN ('apple_mac','apple_audio','elektronik','lainnya')),
  priority         INTEGER NOT NULL DEFAULT 2 CHECK (priority BETWEEN 1 AND 3),
  after_goal       INTEGER NOT NULL DEFAULT 1,
  tenor_months     INTEGER NOT NULL DEFAULT 12 CHECK (tenor_months BETWEEN 1 AND 48),
  interest_pct     REAL NOT NULL DEFAULT 0 CHECK (interest_pct >= 0 AND interest_pct <= 10),
  admin_fee_idr    REAL NOT NULL DEFAULT 0 CHECK (admin_fee_idr >= 0),
  fund_monthly_idr REAL,
  target_month     TEXT,
  status           TEXT NOT NULL DEFAULT 'planned' CHECK (status IN ('planned','bought')),
  notes            TEXT,
  created_at       TEXT NOT NULL DEFAULT (datetime('now')),
  updated_at       TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE INDEX idx_wish_user ON wishlist (user_id);

CREATE TABLE protections (
  id             INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id        INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  kind           TEXT NOT NULL CHECK (kind IN ('bpjs_kes', 'health', 'jht', 'jp', 'life', 'disability', 'accident', 'vehicle', 'other')),
  name           TEXT NOT NULL,
  provider       TEXT,
  source         TEXT NOT NULL DEFAULT 'personal' CHECK (source IN ('employer', 'personal', 'government')),
  coverage_idr   REAL CHECK (coverage_idr IS NULL OR coverage_idr >= 0),
  premium_idr    REAL CHECK (premium_idr IS NULL OR premium_idr >= 0),
  premium_period TEXT NOT NULL DEFAULT 'monthly' CHECK (premium_period IN ('monthly', 'yearly')),
  balance_idr    REAL CHECK (balance_idr IS NULL OR balance_idr >= 0),
  renewal_date   TEXT,
  notes          TEXT,
  created_at     TEXT NOT NULL DEFAULT (datetime('now')),
  updated_at     TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE INDEX idx_prot_user ON protections (user_id);

CREATE TABLE fin_events (
  id         INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id    INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  title      TEXT NOT NULL,
  date       TEXT NOT NULL,
  kind       TEXT NOT NULL DEFAULT 'other' CHECK (kind IN ('income', 'bill', 'coupon', 'maturity', 'tax', 'insurance', 'goal', 'other')),
  amount_idr REAL,
  repeat     TEXT NOT NULL DEFAULT 'none' CHECK (repeat IN ('none', 'monthly', 'yearly')),
  notes      TEXT,
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  updated_at TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE INDEX idx_events_user ON fin_events (user_id, date);

CREATE TABLE asset_feeds (
  asset_id      INTEGER PRIMARY KEY,
  user_id       INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  source        TEXT NOT NULL CHECK (source IN ('nav', 'bond_price', 'par')),
  code          TEXT,
  units         REAL CHECK (units IS NULL OR units >= 0),
  nominal_idr   REAL CHECK (nominal_idr IS NULL OR nominal_idr >= 0),
  coupon_rate   REAL CHECK (coupon_rate IS NULL OR (coupon_rate >= 0 AND coupon_rate < 1)),
  coupon_freq   INTEGER CHECK (coupon_freq IS NULL OR coupon_freq IN (1, 2, 4, 12)),
  maturity_date TEXT,
  purchase_date TEXT,
  coupon_tax    REAL NOT NULL DEFAULT 0.1,
  enabled       INTEGER NOT NULL DEFAULT 1 CHECK (enabled IN (0, 1)),
  last_price    REAL,
  last_date     TEXT,
  last_source   TEXT,
  last_error    TEXT,
  checked_at    TEXT,
  created_at    TEXT NOT NULL DEFAULT (datetime('now')),
  updated_at    TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE INDEX idx_feeds_user ON asset_feeds (user_id);
CREATE INDEX idx_feeds_due ON asset_feeds (source, enabled, checked_at);

CREATE TABLE feed_prices (
  asset_id INTEGER NOT NULL,
  user_id  INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  date     TEXT NOT NULL,
  price    REAL NOT NULL,
  PRIMARY KEY (asset_id, date)
);
CREATE INDEX idx_feed_prices_user ON feed_prices (user_id);

CREATE TABLE income_events (
  id         INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id    INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  date       TEXT NOT NULL,
  asset_id   INTEGER,
  symbol     TEXT,
  kind       TEXT NOT NULL CHECK (kind IN ('coupon', 'dividend', 'interest', 'cashback', 'other')),
  gross_idr  REAL NOT NULL CHECK (gross_idr >= 0),
  tax_idr    REAL NOT NULL DEFAULT 0 CHECK (tax_idr >= 0),
  notes      TEXT,
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE INDEX idx_income_user_date ON income_events (user_id, date);

CREATE TABLE inv_transactions (
  id         INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id    INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  date       TEXT NOT NULL,
  asset_id   INTEGER,
  symbol     TEXT,
  platform   TEXT,
  side       TEXT NOT NULL CHECK (side IN ('buy', 'sell', 'topup', 'withdraw')),
  amount_idr REAL NOT NULL CHECK (amount_idr >= 0),
  units      REAL,
  usd_amount REAL CHECK (usd_amount IS NULL OR usd_amount >= 0),
  fx_mid     REAL CHECK (fx_mid IS NULL OR fx_mid > 0),
  fee_idr    REAL NOT NULL DEFAULT 0 CHECK (fee_idr >= 0),
  tax_idr    REAL NOT NULL DEFAULT 0 CHECK (tax_idr >= 0),
  notes      TEXT,
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE INDEX idx_txn_user_date ON inv_transactions (user_id, date);

CREATE TABLE notify_log (
  user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  key     TEXT NOT NULL,
  sent_at TEXT NOT NULL DEFAULT (datetime('now')),
  PRIMARY KEY (user_id, key)
);
