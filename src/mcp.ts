// MCP server minimal (Streamable HTTP, stateless, JSON-RPC 2.0) tanpa dependensi tambahan.
import { getHealth } from "./health.ts";
import { FEED_SOURCES, listFeeds, upsertFeed } from "./feeds.ts";
import { INCOME_KINDS, createIncome, getPassiveIncome } from "./income.ts";
import { SIDES, createTxn, getFees } from "./txn.ts";
import {
  EVENT_KINDS, PROTECTION_KINDS, createEvent, createProtection, deleteEvent, deleteProtection, getActuals, getAllocationPlan,
  getCalendar, getGoalLadder, getResilience, updateProtection,
} from "./advisor.ts";
import { CATEGORIES, SHOP_KINDS, createWish, deleteWish, getWishlistPlan, updateWish } from "./wishlist.ts";
import {
  createFixedAsset, createLiability, deleteFixedAsset, deleteLiability, getNetWorth, updateFixedAsset, updateLiability,
} from "./networth.ts";
import { BUDGET_KINDS, createBudgetItem, deleteBudgetItem, getBudget, getBudgetPlan, setBudgetLog, updateBudgetItem } from "./budget.ts";
import {
  ASSET_TYPES,
  CURRENCIES,
  ValidationError,
  createAsset,
  deleteAsset,
  getAsset,
  getPortfolio,
  getPrices,
  getSnapshots,
  listAssets,
  recordSnapshot,
  refreshPrices,
  setManualPrice,
  updateAsset,
  type Env,
} from "./service.ts";
import {
  createGoal,
  deleteGoal,
  getAssumptions,
  getForecast,
  getInsights,
  getTargets,
  listGoals,
  setAssumptions,
  setTargets,
  updateGoal,
} from "./planning.ts";
import { sendTelegramText } from "./telegram.ts";
import { ENTRY_KINDS, createEntry, deleteEntry, getSpending, listCategories, updateEntry } from "./spending.ts";

const SUPPORTED_PROTOCOLS = ["2025-11-25", "2025-06-18", "2025-03-26", "2024-11-05"];

const assetProps = {
  type: {
    type: "string",
    enum: ASSET_TYPES,
    description: "stock = saham, gold = emas, cash = kas, bond = obligasi/SBN, fund = reksa dana/RDPU. cash/bond/fund bernilai manual: quantity = nilai saat ini",
  },
  symbol: {
    type: "string",
    description:
      "Saham: ticker Yahoo Finance (BBCA.JK, TLKM.JK, AAPL). Emas: ANTAM (IDR/gram, harga diisi manual) atau XAU (spot, IDR/gram). Kas: kode bebas, mis. RDN",
  },
  name: { type: "string", description: "Nama tampilan (opsional)" },
  quantity: { type: "number", description: "Jumlah: lembar/unit saham (boleh pecahan), gram emas. Untuk cash/bond/fund: nilai saat ini dalam mata uang aset" },
  platform: { type: "string", description: "Tempat aset disimpan, mis. Bibit, GoTrade, Antam/LM, Rekening Bank" },
  liquidity: { type: "string", enum: ["liquid", "semi", "locked"], description: "Seberapa cepat bisa dicairkan" },
  emergency: { type: "boolean", description: "true bila dihitung sebagai dana darurat" },
  avg_cost: { type: "number", description: "Harga beli rata-rata per unit, dalam currency aset" },
  currency: { type: "string", enum: CURRENCIES, description: "Mata uang harga beli. Default IDR (USD untuk saham US)" },
  notes: { type: "string" },
};

interface Tool {
  name: string;
  description: string;
  inputSchema: Record<string, unknown>;
  annotations?: Record<string, unknown>;
  run: (env: Env, args: any) => Promise<unknown>;
}

const TOOLS: Tool[] = [
  {
    name: "get_spending",
    description: "Catatan Harian (budgeting) satu periode gajian (lihat period.start dan period.end; gajian 26 Des = bulan Januari): pemasukan & pengeluaran yang dicatat, sisa tiap budget belanja (budget_remaining_idr tidak termasuk tabungan/investasi; itu ada di saving_planned_idr dan saving_moved_idr), uang bebas sampai gajian setelah tagihan (free_idr, free_per_day_idr), jatah aman hari ini, pengeluaran per kategori, dan daftar catatan.",
    inputSchema: { type: "object", properties: { month: { type: "string", description: "YYYY-MM, default bulan ini" } } },
    annotations: { readOnlyHint: true },
    run: (env, a) => getSpending(env, a?.month),
  },
  {
    name: "list_categories",
    description: "Daftar kategori pemasukan/pengeluaran beserta budget bawaannya.",
    inputSchema: { type: "object", properties: {} },
    annotations: { readOnlyHint: true },
    run: (env) => listCategories(env),
  },
  {
    name: "add_entry",
    description: "Catat satu pemasukan atau pengeluaran. Bila budget_item_id tidak diisi, dipakai budget bawaan kategori; isi null untuk di luar budget.",
    inputSchema: {
      type: "object",
      properties: { kind: { type: "string", enum: ENTRY_KINDS }, amount_idr: { type: "number", exclusiveMinimum: 0 }, title: { type: "string" }, date: { type: "string", description: "YYYY-MM-DD, default hari ini" },
        category_id: { type: ["integer", "null"] }, budget_item_id: { type: ["integer", "null"] }, notes: { type: "string" } },
      required: ["kind", "amount_idr", "title"],
    },
    run: (env, a) => createEntry(env, a, "mcp"),
  },
  {
    name: "update_entry",
    description: "Ubah satu catatan pemasukan/pengeluaran. Hanya field yang dikirim yang berubah.",
    inputSchema: {
      type: "object",
      properties: { id: { type: "integer" }, kind: { type: "string", enum: ENTRY_KINDS }, amount_idr: { type: "number" }, title: { type: "string" }, date: { type: "string" },
        category_id: { type: ["integer", "null"] }, budget_item_id: { type: ["integer", "null"] }, notes: { type: "string" } },
      required: ["id"],
    },
    run: async (env, a) => { const { id, ...rest } = a; return (await updateEntry(env, Number(id), rest)) ?? Promise.reject(new ValidationError("Catatan tidak ditemukan")); },
  },
  {
    name: "delete_entry",
    description: "Hapus satu catatan. Konfirmasi ke pengguna dulu.",
    inputSchema: { type: "object", properties: { id: { type: "integer" } }, required: ["id"] },
    annotations: { destructiveHint: true },
    run: async (env, a) => ({ deleted: await deleteEntry(env, Number(a.id)) }),
  },
  {
    name: "get_portfolio",
    description:
      "Ringkasan portofolio dengan harga terakhir: nilai per posisi, total nilai (IDR), untung/rugi, dan aset yang belum punya harga.",
    inputSchema: { type: "object", properties: {} },
    annotations: { readOnlyHint: true },
    run: (env) => getPortfolio(env),
  },
  {
    name: "list_assets",
    description: "Daftar aset yang tercatat (tanpa harga). Bisa difilter per type.",
    inputSchema: { type: "object", properties: { type: { type: "string", enum: ASSET_TYPES } } },
    annotations: { readOnlyHint: true },
    run: (env, a) => listAssets(env, a?.type),
  },
  {
    name: "get_asset",
    description: "Ambil satu aset berdasarkan id.",
    inputSchema: { type: "object", properties: { id: { type: "integer" } }, required: ["id"] },
    annotations: { readOnlyHint: true },
    run: async (env, a) => (await getAsset(env, Number(a.id))) ?? Promise.reject(new ValidationError("Aset tidak ditemukan")),
  },
  {
    name: "add_asset",
    description: "Tambah aset baru.",
    inputSchema: {
      type: "object",
      properties: assetProps,
      required: ["type", "symbol", "quantity"],
    },
    run: (env, a) => createAsset(env, a),
  },
  {
    name: "update_asset",
    description: "Ubah field aset berdasarkan id (hanya field yang dikirim yang berubah).",
    inputSchema: {
      type: "object",
      properties: { id: { type: "integer" }, ...assetProps },
      required: ["id"],
    },
    run: async (env, a) => {
      const { id, ...rest } = a ?? {};
      return (await updateAsset(env, Number(id), rest)) ?? Promise.reject(new ValidationError("Aset tidak ditemukan"));
    },
  },
  {
    name: "delete_asset",
    description: "Hapus aset berdasarkan id. Tidak bisa dibatalkan; konfirmasi ke pengguna dulu.",
    inputSchema: { type: "object", properties: { id: { type: "integer" } }, required: ["id"] },
    annotations: { destructiveHint: true },
    run: async (env, a) => {
      if (!(await deleteAsset(env, Number(a.id)))) throw new ValidationError("Aset tidak ditemukan");
      return { deleted: Number(a.id) };
    },
  },
  {
    name: "get_prices",
    description: "Harga terakhir yang tersimpan per simbol beserta sumber dan waktu pengambilan.",
    inputSchema: { type: "object", properties: {} },
    annotations: { readOnlyHint: true },
    run: (env) => getPrices(env),
  },
  {
    name: "refresh_prices",
    description: "Ambil harga terbaru sekarang (biasanya otomatis tiap 5 menit).",
    inputSchema: { type: "object", properties: {} },
    run: async (env) => {
      const r = await refreshPrices(env);
      await recordSnapshot(env);
      return r;
    },
  },
  {
    name: "get_history",
    description: "Riwayat nilai portofolio harian (snapshot).",
    inputSchema: { type: "object", properties: { days: { type: "integer", description: "Maks 365" } } },
    annotations: { readOnlyHint: true },
    run: (env, a) => getSnapshots(env, Math.min(Math.max(Number(a?.days) || 90, 1), 365)),
  },
  {
    name: "get_insights",
    description:
      "Analisis portofolio: alokasi vs target, konsentrasi posisi, progres tiap goal, setoran bulanan yang dibutuhkan, dan peringatan. Berbasis asumsi, bukan saran beli/jual.",
    inputSchema: { type: "object", properties: {} },
    annotations: { readOnlyHint: true },
    run: (env) => getInsights(env),
  },
  {
    name: "get_forecast",
    description:
      "Proyeksi nilai portofolio per tahun (pesimis/dasar/optimis, plus nilai riil setelah inflasi) dengan setoran bulanan opsional.",
    inputSchema: {
      type: "object",
      properties: {
        years: { type: "integer", description: "1-40, default 10" },
        monthly: { type: "number", description: "Setoran per bulan dalam IDR, default 0" },
        source: { type: "string", enum: ["manual", "budget"], description: "budget = setoran per bulan mengikuti pos Investasi di anggaran (fase, THR, sampingan)" },
        adjust: { type: "string", enum: ["plan", "actual"], description: "actual = setoran dikoreksi rata-rata selisih realisasi 3 bulan tercatat terakhir (hanya untuk source=budget)" },
      },
    },
    annotations: { readOnlyHint: true },
    run: (env, a) => getForecast(env, { years: a?.years, monthly: a?.monthly, source: a?.source, adjust: a?.adjust }),
  },
  {
    name: "get_targets",
    description: "Target alokasi (persen) per jenis aset, atau null bila belum diatur.",
    inputSchema: { type: "object", properties: {} },
    annotations: { readOnlyHint: true },
    run: (env) => getTargets(env),
  },
  {
    name: "set_targets",
    description: "Atur target alokasi (persen). Total stock+gold+cash+bond+fund harus 100.",
    inputSchema: {
      type: "object",
      properties: { stock: { type: "number" }, gold: { type: "number" }, cash: { type: "number" }, bond: { type: "number" }, fund: { type: "number" } },
      required: ["stock", "gold", "cash", "bond", "fund"],
    },
    run: (env, a) => setTargets(env, a),
  },
  {
    name: "set_manual_price",
    description: "Isi harga manual untuk satu simbol (mis. ANTAM per gram dari buyback Logam Mulia). ANTAM tidak punya harga otomatis, jadi selalu memakai harga ini.",
    inputSchema: { type: "object", properties: { symbol: { type: "string" }, price: { type: "number" } }, required: ["symbol", "price"] },
    run: (env, a) => setManualPrice(env, a),
  },
  {
    name: "get_wishlist_plan",
    description:
      "Rencana belanja besar (wishlist): untuk tiap barang, kapan aman membeli, bayar tunai atau cicilan, dampaknya ke target utama, cek 5 aturan beli sehat, dan jendela harga turun (kalender promo/rilis produk).",
    inputSchema: { type: "object", properties: {} },
    annotations: { readOnlyHint: true },
    run: (env) => getWishlistPlan(env),
  },
  {
    name: "add_wishlist_item",
    description: "Tambah barang ke wishlist.",
    inputSchema: { type: "object", properties: {
        name: { type: "string" },
        price_idr: { type: "number" },
        category: { type: "string", enum: [...CATEGORIES], description: "kebutuhan (mendesak), produktif (alat kerja/penghasilan), keinginan" },
        shop_kind: { type: "string", enum: [...SHOP_KINDS], description: "untuk kalender harga turun: apple_mac, apple_audio, elektronik, lainnya" },
        priority: { type: "integer", description: "1 = paling penting" },
        after_goal: { type: "boolean", description: "true = tunggu target utama tercapai dulu" },
        tenor_months: { type: "integer" },
        interest_pct: { type: "number", description: "bunga flat %/bulan bila ditawari cicilan berbunga" },
        admin_fee_idr: { type: "number" },
        fund_monthly_idr: { type: "number", description: "nominal menabung paralel per bulan (opsional)" },
        target_month: { type: "string", description: "bulan beli paling awal pilihan sendiri (YYYY-MM); kosong = otomatis" },
        status: { type: "string", enum: ["planned", "bought"] },
        notes: { type: "string" },
      }, required: ["name", "price_idr"] },
    run: (env, a) => createWish(env, a),
  },
  {
    name: "update_wishlist_item",
    description: "Ubah barang wishlist (mis. tandai status bought setelah dibeli).",
    inputSchema: { type: "object", properties: {
        id: { type: "integer" },
        name: { type: "string" },
        price_idr: { type: "number" },
        category: { type: "string", enum: [...CATEGORIES], description: "kebutuhan (mendesak), produktif (alat kerja/penghasilan), keinginan" },
        shop_kind: { type: "string", enum: [...SHOP_KINDS], description: "untuk kalender harga turun: apple_mac, apple_audio, elektronik, lainnya" },
        priority: { type: "integer", description: "1 = paling penting" },
        after_goal: { type: "boolean", description: "true = tunggu target utama tercapai dulu" },
        tenor_months: { type: "integer" },
        interest_pct: { type: "number", description: "bunga flat %/bulan bila ditawari cicilan berbunga" },
        admin_fee_idr: { type: "number" },
        fund_monthly_idr: { type: "number", description: "nominal menabung paralel per bulan (opsional)" },
        target_month: { type: "string", description: "bulan beli paling awal pilihan sendiri (YYYY-MM); kosong = otomatis" },
        status: { type: "string", enum: ["planned", "bought"] },
        notes: { type: "string" },
      }, required: ["id"] },
    run: (env, a) => updateWish(env, Number(a.id), a),
  },
  {
    name: "delete_wishlist_item",
    description: "Hapus barang wishlist berdasarkan id.",
    inputSchema: { type: "object", properties: { id: { type: "integer" } }, required: ["id"] },
    annotations: { destructiveHint: true },
    run: async (env, a) => ({ deleted: await deleteWish(env, Number(a.id)) }),
  },
  {
    name: "get_financial_health",
    description:
      "Cek kesehatan keuangan: cakupan dana darurat (bulan), rasio menabung, rasio cicilan, konsentrasi kelas aset, porsi saham AS (batas 30%), dan porsi aset yang bisa cair cepat, masing-masing dengan status good/watch/risk dan saran.",
    inputSchema: { type: "object", properties: {} },
    annotations: { readOnlyHint: true },
    run: (env) => getHealth(env),
  },
  {
    name: "get_net_worth",
    description:
      "Kekayaan bersih: aset likuid (portofolio) + aset tetap yang menyusut (mis. motor) - liabilitas (cicilan/utang). Target keuangan hanya memakai aset likuid.",
    inputSchema: { type: "object", properties: {} },
    annotations: { readOnlyHint: true },
    run: (env) => getNetWorth(env),
  },
  {
    name: "add_fixed_asset",
    description:
      "Tambah aset tetap yang menyusut (motor, gadget). reference_idr = nilai acuan pasar saat beli (harga baru), cost_idr = yang kamu keluarkan, rate_year1/rate_after = susut per tahun (desimal, mis. 0.3 dan 0.2).",
    inputSchema: {
      type: "object",
      properties: {
        name: { type: "string" },
        purchase_date: { type: "string", description: "YYYY-MM-DD" },
        cost_idr: { type: "number" },
        reference_idr: { type: "number" },
        rate_year1: { type: "number" },
        rate_after: { type: "number" },
        notes: { type: "string" },
      },
      required: ["name", "purchase_date", "cost_idr", "reference_idr", "rate_year1", "rate_after"],
    },
    run: (env, a) => createFixedAsset(env, a),
  },
  {
    name: "update_fixed_asset",
    description: "Ubah aset tetap berdasarkan id.",
    inputSchema: {
      type: "object",
      properties: {
        id: { type: "integer" },
        name: { type: "string" },
        purchase_date: { type: "string" },
        cost_idr: { type: "number" },
        reference_idr: { type: "number" },
        rate_year1: { type: "number" },
        rate_after: { type: "number" },
        notes: { type: "string" },
      },
      required: ["id"],
    },
    run: (env, a) => updateFixedAsset(env, Number(a.id), a),
  },
  {
    name: "delete_fixed_asset",
    description: "Hapus aset tetap berdasarkan id.",
    inputSchema: { type: "object", properties: { id: { type: "integer" } }, required: ["id"] },
    annotations: { destructiveHint: true },
    run: async (env, a) => ({ deleted: await deleteFixedAsset(env, Number(a.id)) }),
  },
  {
    name: "add_liability",
    description: "Tambah liabilitas (cicilan/utang): sisa saldo, cicilan per bulan, dan bulan terakhir (YYYY-MM).",
    inputSchema: {
      type: "object",
      properties: {
        name: { type: "string" },
        balance_idr: { type: "number" },
        monthly_payment_idr: { type: "number" },
        end_month: { type: "string" },
        notes: { type: "string" },
      },
      required: ["name", "balance_idr"],
    },
    run: (env, a) => createLiability(env, a),
  },
  {
    name: "update_liability",
    description: "Ubah liabilitas berdasarkan id (mis. kurangi sisa saldo setelah bayar cicilan).",
    inputSchema: {
      type: "object",
      properties: {
        id: { type: "integer" },
        name: { type: "string" },
        balance_idr: { type: "number" },
        monthly_payment_idr: { type: "number" },
        end_month: { type: "string" },
        notes: { type: "string" },
      },
      required: ["id"],
    },
    run: (env, a) => updateLiability(env, Number(a.id), a),
  },
  {
    name: "delete_liability",
    description: "Hapus liabilitas berdasarkan id.",
    inputSchema: { type: "object", properties: { id: { type: "integer" } }, required: ["id"] },
    annotations: { destructiveHint: true },
    run: async (env, a) => ({ deleted: await deleteLiability(env, Number(a.id)) }),
  },
  {
    name: "get_budget",
    description:
      "Alokasi Gaji (anggaran) satu periode gajian (default periode berjalan; rentang tanggalnya di period): pemasukan, pos pengeluaran/tabungan/investasi yang berlaku, sisa belum dialokasikan, rasio menabung, dan progres realisasi (mana yang sudah dibayar/dieksekusi).",
    inputSchema: { type: "object", properties: { month: { type: "string", description: "YYYY-MM, default bulan ini" } } },
    annotations: { readOnlyHint: true },
    run: (env, a) => getBudget(env, a?.month),
  },
  {
    name: "get_budget_plan",
    description: "Rencana anggaran beberapa bulan ke depan (pemasukan, pengeluaran, tabungan, investasi, rasio menabung per bulan).",
    inputSchema: { type: "object", properties: { start: { type: "string", description: "YYYY-MM" }, months: { type: "integer", description: "1-36, default 12" } } },
    annotations: { readOnlyHint: true },
    run: (env, a) => getBudgetPlan(env, a?.start, Number(a?.months ?? 12)),
  },
  {
    name: "add_budget_item",
    description:
      "Tambah pos anggaran. kind: income, expense, saving (sinking fund), invest. grp = kelompok tampilan (mis. Hidup bulanan), platform = tujuan dana, from_month/to_month (YYYY-MM) = masa berlaku; kosong = berlaku terus. Pos sekali saja (THR, lembur): from_month = to_month. Agar alokasi ikut pemasukan: isi pct + base_item_id, atau remainder=true untuk menampung sisa.",
    inputSchema: {
      type: "object",
      properties: {
        name: { type: "string" },
        kind: { type: "string", enum: [...BUDGET_KINDS] },
        amount_idr: { type: "number", description: "Nominal per bulan" },
        grp: { type: "string" },
        platform: { type: "string" },
        from_month: { type: "string" },
        to_month: { type: "string" },
        notes: { type: "string" },
        pct: { type: ["number", "null"], description: "Isi agar nominal otomatis = pct% dari pos pemasukan base_item_id (kosong base = total pemasukan bulan itu)" },
        base_item_id: { type: ["integer", "null"], description: "id pos pemasukan acuan untuk pct" },
        remainder: { type: "boolean", description: "true = pos ini menampung sisa pemasukan yang belum dialokasikan" },
      },
      required: ["name", "kind", "amount_idr"],
    },
    run: (env, a) => createBudgetItem(env, a),
  },
  {
    name: "update_budget_item",
    description: "Ubah pos anggaran berdasarkan id (field yang sama dengan add_budget_item).",
    inputSchema: {
      type: "object",
      properties: {
        id: { type: "integer" },
        name: { type: "string" },
        kind: { type: "string", enum: [...BUDGET_KINDS] },
        amount_idr: { type: "number" },
        grp: { type: "string" },
        platform: { type: "string" },
        from_month: { type: "string" },
        to_month: { type: "string" },
        notes: { type: "string" },
        pct: { type: ["number", "null"], description: "Isi agar nominal otomatis = pct% dari pos pemasukan base_item_id (kosong base = total pemasukan bulan itu)" },
        base_item_id: { type: ["integer", "null"], description: "id pos pemasukan acuan untuk pct" },
        remainder: { type: "boolean", description: "true = pos ini menampung sisa pemasukan yang belum dialokasikan" },
      },
      required: ["id"],
    },
    run: (env, a) => updateBudgetItem(env, Number(a.id), a),
  },
  {
    name: "delete_budget_item",
    description: "Hapus pos anggaran berdasarkan id.",
    inputSchema: { type: "object", properties: { id: { type: "integer" } }, required: ["id"] },
    annotations: { destructiveHint: true },
    run: async (env, a) => ({ deleted: await deleteBudgetItem(env, Number(a.id)) }),
  },
  {
    name: "set_budget_actual",
    description: "Catat realisasi pos anggaran di satu bulan: done = sudah dibayar/dieksekusi, actual_idr = nominal sebenarnya.",
    inputSchema: {
      type: "object",
      properties: {
        month: { type: "string", description: "YYYY-MM" },
        item_id: { type: "integer" },
        done: { type: "boolean" },
        actual_idr: { type: "number" },
        note: { type: "string" },
      },
      required: ["month", "item_id"],
    },
    run: (env, a) => setBudgetLog(env, a),
  },
  {
    name: "list_goals",
    description: "Daftar tujuan keuangan.",
    inputSchema: { type: "object", properties: {} },
    annotations: { readOnlyHint: true },
    run: (env) => listGoals(env),
  },
  {
    name: "add_goal",
    description: "Tambah tujuan keuangan (mis. dana nikah, DP rumah).",
    inputSchema: {
      type: "object",
      properties: {
        name: { type: "string" },
        target_amount_idr: { type: "number" },
        target_date: { type: "string", description: "YYYY-MM-DD" },
        monthly_contribution_idr: { type: "number" },
        notes: { type: "string" },
      },
      required: ["name", "target_amount_idr", "target_date"],
    },
    run: (env, a) => createGoal(env, a),
  },
  {
    name: "update_goal",
    description: "Ubah goal berdasarkan id.",
    inputSchema: {
      type: "object",
      properties: {
        id: { type: "integer" },
        name: { type: "string" },
        target_amount_idr: { type: "number" },
        target_date: { type: "string" },
        monthly_contribution_idr: { type: "number" },
        notes: { type: "string" },
      },
      required: ["id"],
    },
    run: async (env, a) => {
      const { id, ...rest } = a ?? {};
      return (await updateGoal(env, Number(id), rest)) ?? Promise.reject(new ValidationError("Goal tidak ditemukan"));
    },
  },
  {
    name: "delete_goal",
    description: "Hapus goal berdasarkan id. Konfirmasi ke pengguna dulu.",
    inputSchema: { type: "object", properties: { id: { type: "integer" } }, required: ["id"] },
    annotations: { destructiveHint: true },
    run: async (env, a) => {
      if (!(await deleteGoal(env, Number(a.id)))) throw new ValidationError("Goal tidak ditemukan");
      return { deleted: Number(a.id) };
    },
  },
  {
    name: "get_budget_actuals",
    description: "Rencana vs realisasi anggaran beberapa bulan terakhir: total per jenis, cakupan pencatatan, rata-rata selisih, pos yang sering melebihi rencana, dan koreksi setoran untuk proyeksi.",
    inputSchema: { type: "object", properties: { months: { type: "number", description: "1..24, default 6" }, end: { type: "string", description: "YYYY-MM, default bulan ini" } } },
    annotations: { readOnlyHint: true },
    run: (env, a) => getActuals(env, a?.months, a?.end),
  },
  {
    name: "get_allocation_plan",
    description: "Alokasi per kelas aset vs target (tersimpan atau saran), ke mana setoran bulan depan sebaiknya diarahkan agar seimbang tanpa menjual, kinerja per kelas (modal vs nilai), dan posisi saham yang terlalu kecil.",
    inputSchema: { type: "object", properties: {} },
    annotations: { readOnlyHint: true },
    run: (env) => getAllocationPlan(env),
  },
  {
    name: "get_resilience",
    description: "Ketahanan keuangan: dana darurat bertingkat (lapis 1-3 dengan potongan nilai), ruang longgar anggaran per bulan, stress test (kehilangan kerja, pasar jatuh, rupiah menguat, penghasilan turun), dan checklist proteksi.",
    inputSchema: { type: "object", properties: {} },
    annotations: { readOnlyHint: true },
    run: (env) => getResilience(env),
  },
  {
    name: "get_goal_ladder",
    description: "Tangga target: dana darurat 6 bulan, goal yang ada beserta proyeksi tanggal tercapai, dan angka kebebasan finansial (25x pengeluaran setahun).",
    inputSchema: { type: "object", properties: {} },
    annotations: { readOnlyHint: true },
    run: (env) => getGoalLadder(env),
  },
  {
    name: "get_calendar",
    description: "Agenda keuangan ke depan: kupon & jatuh tempo obligasi (dibaca dari catatan aset), gajian/THR, batas SPT, cicilan terakhir, perpanjangan asuransi, tanggal target, dan agenda yang disimpan.",
    inputSchema: { type: "object", properties: { months: { type: "number", description: "1..24, default 12" } } },
    annotations: { readOnlyHint: true },
    run: (env, a) => getCalendar(env, a?.months),
  },
  {
    name: "add_protection",
    description: "Catat proteksi: BPJS Kesehatan, asuransi kesehatan, JHT/JP (dengan saldo), asuransi jiwa, dll.",
    inputSchema: { type: "object", properties: {
        kind: { type: "string", enum: [...PROTECTION_KINDS] }, name: { type: "string" }, provider: { type: "string" },
        source: { type: "string", enum: ["employer", "personal", "government"] }, coverage_idr: { type: "number" }, premium_idr: { type: "number" },
        premium_period: { type: "string", enum: ["monthly", "yearly"] }, balance_idr: { type: "number" }, renewal_date: { type: "string", description: "YYYY-MM-DD" }, notes: { type: "string" },
      }, required: ["kind"] },
    run: (env, a) => createProtection(env, a),
  },
  {
    name: "update_protection",
    description: "Ubah data proteksi (mis. saldo JHT terbaru).",
    inputSchema: { type: "object", properties: { id: { type: "number" }, balance_idr: { type: "number" }, coverage_idr: { type: "number" }, premium_idr: { type: "number" }, renewal_date: { type: "string" }, notes: { type: "string" } }, required: ["id"] },
    run: async (env, a) => { const { id, ...rest } = a; const r = await updateProtection(env, Number(id), rest); if (!r) throw new ValidationError("Proteksi tidak ditemukan"); return r; },
  },
  {
    name: "delete_protection",
    description: "Hapus satu data proteksi.",
    inputSchema: { type: "object", properties: { id: { type: "number" } }, required: ["id"] },
    annotations: { destructiveHint: true },
    run: async (env, a) => ({ deleted: await deleteProtection(env, Number(a.id)) }),
  },
  {
    name: "add_event",
    description: "Tambah agenda keuangan (sekali, bulanan, atau tahunan).",
    inputSchema: { type: "object", properties: {
        title: { type: "string" }, date: { type: "string", description: "YYYY-MM-DD" }, kind: { type: "string", enum: [...EVENT_KINDS] },
        repeat: { type: "string", enum: ["none", "monthly", "yearly"] }, amount_idr: { type: "number" }, notes: { type: "string" },
      }, required: ["title", "date"] },
    run: (env, a) => createEvent(env, a),
  },
  {
    name: "delete_event",
    description: "Hapus agenda keuangan yang disimpan.",
    inputSchema: { type: "object", properties: { id: { type: "number" } }, required: ["id"] },
    annotations: { destructiveHint: true },
    run: async (env, a) => ({ deleted: await deleteEvent(env, Number(a.id)) }),
  },
  {
    name: "get_passive_income",
    description: "Pendapatan pasif: kupon/dividen/bunga yang diterima 12 bulan terakhir, perkiraan 12 bulan ke depan (kupon obligasi bersih pajak + imbal hasil RDPU dari riwayat NAB), persentase biaya hidup yang tertutup, dan kupon yang sudah lewat tapi belum dicatat.",
    inputSchema: { type: "object", properties: {} },
    annotations: { readOnlyHint: true },
    run: (env) => getPassiveIncome(env),
  },
  {
    name: "add_passive_income",
    description: "Catat pendapatan pasif yang sudah masuk (kupon, dividen, bunga, cashback).",
    inputSchema: { type: "object", properties: {
        date: { type: "string", description: "YYYY-MM-DD" }, kind: { type: "string", enum: [...INCOME_KINDS] }, gross_idr: { type: "number" },
        tax_idr: { type: "number" }, asset_id: { type: "number" }, symbol: { type: "string" }, notes: { type: "string" },
      }, required: ["date", "kind", "gross_idr"] },
    run: (env, a) => createIncome(env, a),
  },
  {
    name: "get_investment_fees",
    description: "Biaya investasi dari transaksi yang dicatat: biaya platform, pajak, selisih kurs saat membeli saham AS, total per tahun dan per platform, plus perkiraan biaya tahunan ETF.",
    inputSchema: { type: "object", properties: {} },
    annotations: { readOnlyHint: true },
    run: (env) => getFees(env),
  },
  {
    name: "add_investment_transaction",
    description: "Catat transaksi investasi. amount_idr = total rupiah yang keluar/masuk (termasuk biaya). Untuk saham AS isi usd_amount (dolar yang diterima) agar selisih kurs terhitung. units = unit reksa dana atau nominal obligasi; bila aset punya harga otomatis, unitnya ikut diperbarui.",
    inputSchema: { type: "object", properties: {
        date: { type: "string" }, side: { type: "string", enum: [...SIDES] }, amount_idr: { type: "number" }, asset_id: { type: "number" }, symbol: { type: "string" },
        platform: { type: "string" }, units: { type: "number" }, usd_amount: { type: "number" }, fx_mid: { type: "number" }, fee_idr: { type: "number" }, tax_idr: { type: "number" }, notes: { type: "string" },
      }, required: ["date", "side", "amount_idr"] },
    run: (env, a) => createTxn(env, a),
  },
  {
    name: "list_price_feeds",
    description: "Daftar harga otomatis per aset (reksa dana dari NAB, obligasi dari harga jual, atau nilai nominal), termasuk harga terakhir dan error pengambilan.",
    inputSchema: { type: "object", properties: {} },
    annotations: { readOnlyHint: true },
    run: (env) => listFeeds(env),
  },
  {
    name: "set_price_feed",
    description: "Atur harga otomatis untuk satu aset reksa dana/obligasi. nav: code = id produk pusatdata.kontan.co.id + units. bond_price: code = seri (FR0095) + nominal_idr + kupon. par: nominal_idr (mis. SBR).",
    inputSchema: { type: "object", properties: {
        asset_id: { type: "number" }, source: { type: "string", enum: [...FEED_SOURCES] }, code: { type: "string" }, units: { type: "number" }, nominal_idr: { type: "number" },
        coupon_rate: { type: "number", description: "desimal, 0.06375" }, coupon_freq: { type: "number" }, maturity_date: { type: "string" }, purchase_date: { type: "string", description: "YYYY-MM-DD, bunga berjalan dihitung sejak tanggal ini" }, coupon_tax: { type: "number" }, enabled: { type: "boolean" },
      }, required: ["asset_id", "source"] },
    run: async (env, a) => { const { asset_id, ...rest } = a; return upsertFeed(env, Number(asset_id), rest); },
  },
  {
    name: "send_telegram",
    description:
      "Kirim pesan teks ke Telegram pemilik aplikasi (hanya chat yang sudah tersambung; penerima tidak bisa diganti). Untuk ringkasan seperti rekomendasi alokasi gaji. Maksimal 4000 karakter. Jangan sertakan token, password, atau URL rahasia.",
    inputSchema: {
      type: "object",
      properties: { message: { type: "string", maxLength: 4000, description: "Teks biasa (bukan HTML/Markdown)" } },
      required: ["message"],
      additionalProperties: false,
    },
    run: (env, a) => sendTelegramText(env, a.message),
  },
  {
    name: "get_assumptions",
    description: "Asumsi forecasting: imbal hasil dan volatilitas tahunan per jenis aset, serta inflasi (desimal).",
    inputSchema: { type: "object", properties: {} },
    annotations: { readOnlyHint: true },
    run: (env) => getAssumptions(env),
  },
  {
    name: "set_assumptions",
    description:
      "Ubah asumsi forecasting (parsial). Contoh: {\"inflation\":0.035,\"salary_growth\":0.05,\"returns\":{\"stock\":{\"mean\":0.09}}}. Nilai berupa desimal. salary_growth = kenaikan gaji/thn, raise_invest_share = porsi kenaikan yang diinvestasikan (0..1).",
    inputSchema: {
      type: "object",
      properties: { inflation: { type: "number" }, salary_growth: { type: "number" }, raise_invest_share: { type: "number" }, returns: { type: "object" } },
    },
    run: (env, a) => setAssumptions(env, a),
  },
];

type Rpc = { jsonrpc: "2.0"; id?: string | number | null; method?: string; params?: any };

const ok = (id: Rpc["id"], result: unknown) => ({ jsonrpc: "2.0", id, result });
const err = (id: Rpc["id"], code: number, message: string) => ({ jsonrpc: "2.0", id: id ?? null, error: { code, message } });

async function handleOne(env: Env, msg: Rpc): Promise<unknown | null> {
  const isNotification = msg.id === undefined;
  switch (msg.method) {
    case "initialize": {
      const asked = msg.params?.protocolVersion;
      return ok(msg.id, {
        protocolVersion: SUPPORTED_PROTOCOLS.includes(asked) ? asked : SUPPORTED_PROTOCOLS[1],
        capabilities: { tools: { listChanged: false } },
        serverInfo: { name: "lumbung", version: "1.0.0" },
        instructions:
          "Lumbung: keuangan pribadi pengguna (aset, anggaran, budgeting harian, tujuan). get_portfolio untuk nilai aset terkini; get_spending untuk sisa budget dan catatan harian; add_entry untuk mencatat pemasukan/pengeluaran. Konfirmasi ke pengguna sebelum menghapus apa pun.",
      });
    }
    case "ping":
      return ok(msg.id, {});
    case "tools/list":
      return ok(
        msg.id,
        { tools: TOOLS.map(({ run, ...t }) => t) },
      );
    case "tools/call": {
      const tool = TOOLS.find((t) => t.name === msg.params?.name);
      if (!tool) return err(msg.id, -32602, `Tool tidak dikenal: ${msg.params?.name}`);
      try {
        const data = await tool.run(env, msg.params?.arguments ?? {});
        return ok(msg.id, { content: [{ type: "text", text: JSON.stringify(data, null, 2) }] });
      } catch (e) {
        const message = e instanceof ValidationError ? e.message : "Terjadi kesalahan internal";
        if (!(e instanceof ValidationError)) console.error("tool error", tool.name, e);
        return ok(msg.id, { content: [{ type: "text", text: message }], isError: true });
      }
    }
    default:
      if (isNotification || msg.method?.startsWith("notifications/")) return null;
      return err(msg.id, -32601, `Method tidak didukung: ${msg.method}`);
  }
}

export async function handleMcp(env: Env, request: Request): Promise<Response> {
  if (request.method === "GET" || request.method === "DELETE") {
    return new Response("Method Not Allowed", { status: 405, headers: { Allow: "POST" } });
  }
  let body: any;
  try {
    body = await request.json();
  } catch {
    return Response.json(err(null, -32700, "Parse error"), { status: 400 });
  }
  const batch = Array.isArray(body);
  const msgs: Rpc[] = batch ? body : [body];
  const replies = (await Promise.all(msgs.map((m) => handleOne(env, m)))).filter((r) => r !== null);
  if (replies.length === 0) return new Response(null, { status: 202 });
  return Response.json(batch ? replies : replies[0]);
}
