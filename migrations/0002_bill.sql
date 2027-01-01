-- Cara pakai budget: 1 = tagihan dibayar sekali, 0 = belanja sedikit demi sedikit, NULL = ditebak dari nama dan kelompok.
ALTER TABLE budget_items ADD COLUMN bill INTEGER CHECK (bill IN (0, 1));
