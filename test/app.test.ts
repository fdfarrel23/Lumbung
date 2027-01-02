import { mock, test } from "node:test";
import assert from "node:assert/strict";
import { TENANT_TABLES, TenantDB } from "../src/db.ts";
import { tick } from "../src/app.ts";
import { jakartaDate } from "../src/service.ts";
import { parseReceipt } from "../src/receipt.ts";
import { Client, ORIGIN, setup } from "./helpers.ts";

const PW = "padi-kuning-sawah-7";
const month = jakartaDate().slice(0, 7), today = jakartaDate();

test("penjaga tenant: query tanpa :uid ditolak, dan semua tabel ber-user_id terdaftar", () => {
  const { raw, env } = setup();
  const db = new TenantDB(env.DB, 1);
  for (const t of TENANT_TABLES) assert.throws(() => db.prepare(`SELECT * FROM ${t}`), /ditolak/);
  assert.throws(() => db.prepare("DELETE FROM entries WHERE id = ?1"), /ditolak/);
  assert.throws(() => db.prepare("UPDATE assets SET name = 'x'"), /ditolak/);
  const withUser = raw.prepare("SELECT m.name FROM sqlite_master m WHERE m.type='table' AND EXISTS (SELECT 1 FROM pragma_table_info(m.name) WHERE name='user_id')").all().map((r: any) => r.name).sort();
  assert.deepEqual(withUser, [...TENANT_TABLES, "sessions", "api_tokens"].sort());
});

test("daftar, masuk, keluar, dan halaman terlindungi", async () => {
  const s = setup(), a = new Client(s);
  assert.equal((await a.req("GET", "/")).headers.get("location"), "/masuk");
  assert.equal((await a.req("GET", "/api/assets")).status, 401);
  const r = await a.register("farel.test");
  assert.equal(r.status, 201); assert.match(r.json.recovery_code, /^([A-Z2-9]{4}-){4}[A-Z2-9]{4}$/);
  assert.match([...a.jar.keys()][0], /^__Host-/);
  assert.equal((await a.req("GET", "/")).status, 200);
  assert.equal((await a.req("GET", "/api/me")).json.username, "farel.test");
  await a.req("POST", "/auth/logout");
  assert.equal((await a.req("GET", "/api/me")).status, 401);
  assert.equal((await a.req("POST", "/auth/login", { username: "FAREL.test", password: PW, captcha: await a.captcha() })).status, 200);
  const row: any = s.raw.prepare("SELECT * FROM users").get();
  assert.ok(!JSON.stringify(row).includes(PW)); assert.match(row.pass_hash, /^scrypt\$/);
});

test("captcha wajib, sekali pakai, dan tidak bisa dipalsukan", async () => {
  const s = setup(), a = new Client(s);
  const reg = (username: string, captcha?: string) => a.req("POST", "/auth/register", { username, password: PW, captcha });
  assert.equal((await reg("tanpa")).status, 400);
  assert.equal((await reg("palsu", "aaaa." + (Date.now() + 1e5) + ".sig.1")).status, 400);
  const c = await a.captcha();
  assert.equal((await reg("satu", c)).status, 201);
  assert.equal((await reg("dua", c)).status, 400);
});

test("turnstile dipakai bila dikonfigurasi, dengan cek action dan hostname", async () => {
  const s = setup({ TURNSTILE_SITE_KEY: "0xk", TURNSTILE_SECRET_KEY: "0xs" }), a = new Client(s), real = globalThis.fetch;
  let reply: any;
  globalThis.fetch = (async () => Response.json(reply)) as typeof fetch;
  try {
    const go = (username: string) => a.req("POST", "/auth/register", { username, password: PW, captcha: "tok" });
    reply = { success: false }; assert.equal((await go("aaa")).status, 400);
    reply = { success: true, action: "login", hostname: "lumbung.test" }; assert.equal((await go("aaa")).status, 400);
    reply = { success: true, action: "register", hostname: "jahat.test" }; assert.equal((await go("aaa")).status, 400);
    reply = { success: true, action: "register", hostname: "lumbung.test" }; assert.equal((await go("aaa")).status, 201);
  } finally { globalThis.fetch = real; }
});

test("kata sandi lemah, username ganda, dan tebak-tebakan dibatasi", async () => {
  const s = setup(), a = new Client(s), b = new Client(s, "10.0.0.2");
  for (const p of ["pendek", "aaaaaaaaaaaa", "password12", "indonesia12"]) assert.equal((await new Client(s, "9.9.9." + p.length).register("x-user", p)).status, 400, p);
  await a.register("budi");
  assert.match((await b.register("BUDI")).json.error, /sudah dipakai/);
  let last = 0;
  for (let i = 0; i < 9; i++) last = (await b.req("POST", "/auth/login", { username: "budi", password: "salah-salah-" + i, captcha: i < 3 ? await b.captcha() : "x" })).status;
  assert.equal(last, 429);
});

test("CSRF: permintaan dari situs lain ditolak", async () => {
  const s = setup(), a = new Client(s); await a.register("csrf");
  assert.equal((await a.req("POST", "/api/entries", { kind: "expense", amount_idr: 1, title: "x" }, { origin: "https://jahat.test" })).status, 403);
  assert.equal((await a.req("POST", "/auth/logout", {}, { origin: "https://jahat.test" })).status, 403);
});

test("kode pemulihan: sekali pakai dan memutus sesi lama", async () => {
  const s = setup(), a = new Client(s), b = new Client(s, "10.0.0.2");
  const code = (await a.register("lupa")).json.recovery_code;
  const reset = async (recovery_code: string) => b.req("POST", "/auth/reset", { username: "lupa", recovery_code, password: "gabah-baru-melimpah-9", captcha: await b.captcha() });
  assert.equal((await reset("AAAA-BBBB-CCCC-DDDD-EEEE")).status, 403);
  const r = await reset(code.toLowerCase().replaceAll("-", " "));
  assert.equal(r.status, 200); assert.notEqual(r.json.recovery_code, code);
  assert.equal((await reset(code)).status, 403);
  assert.equal((await a.req("GET", "/api/me")).status, 401);
});

test("REGISTRATION=first: hanya pengguna pertama", async () => {
  const s = setup({ REGISTRATION: "first" }), a = new Client(s), b = new Client(s);
  assert.equal((await a.req("GET", "/auth/config")).json.registration, true);
  assert.equal((await a.register("pemilik")).status, 201);
  assert.equal((await b.req("GET", "/auth/config")).json.registration, false);
  assert.match((await b.register("tamu")).json.error, /ditutup/);
});

test("login Google: akun baru, masuk lagi, state salah, dan penautan", async () => {
  const s = setup({ GOOGLE_CLIENT_ID: "id", GOOGLE_CLIENT_SECRET: "rahasia" }), real = globalThis.fetch;
  let sub = "g-1", sent = "";
  globalThis.fetch = (async (u: any, o: any) => { if (String(u).includes("/token")) { sent = String(o.body); return Response.json({ access_token: "t" }); } return Response.json({ sub, email: "a@b.c", email_verified: true, name: "Siti Aminah" }); }) as typeof fetch;
  const flow = async (c: Client, q = "", state?: string) => {
    const u = new URL((await c.req("GET", "/auth/google" + q)).headers.get("location")!);
    assert.equal(u.searchParams.get("redirect_uri"), ORIGIN + "/auth/google/callback"); assert.equal(u.searchParams.get("code_challenge_method"), "S256");
    return c.req("GET", `/auth/google/callback?code=abc&state=${state ?? u.searchParams.get("state")}`);
  };
  try {
    const a = new Client(s), b = new Client(s), c = new Client(s);
    assert.match((await flow(a, "", "palsu")).headers.get("location")!, /error=google/);
    await flow(a); assert.match(sent, /code_verifier=/);
    const me = (await a.req("GET", "/api/me")).json;
    assert.equal(me.display_name, "Siti Aminah"); assert.equal(me.has_password, false);
    await flow(b); assert.equal((s.raw.prepare("SELECT COUNT(*) AS n FROM users").get() as any).n, 1);
    // Akun Google tidak bisa melepas Google sebelum punya kata sandi
    assert.equal((await a.req("DELETE", "/api/account/google")).status, 400);
    assert.equal((await a.req("PUT", "/api/account/password", { username: "siti", password: PW })).status, 200);
    assert.equal((await a.req("DELETE", "/api/account/google")).status, 200);
    await c.register("cici"); sub = "g-2"; await flow(c, "?link=1");
    assert.equal((await c.req("GET", "/api/me")).json.google_linked, true);
    sub = "g-2"; assert.match((await flow(a, "?link=1")).headers.get("location")!, /google_dipakai/);
  } finally { globalThis.fetch = real; }
});

/** Isi satu akun dengan semua jenis data. */
async function fill(a: Client, tag: string) {
  const ok = async (m: string, p: string, b: unknown) => { const r = await a.req(m, p, b); assert.ok(r.status < 300, `${m} ${p}: ${r.text}`); return r.json; };
  const asset = await ok("POST", "/api/assets", { type: "fund", symbol: tag + "RD", name: tag, quantity: 1e6, avg_cost: 9e5 });
  const gold = await ok("POST", "/api/assets", { type: "gold", symbol: "ANTAM", name: tag, quantity: 5, avg_cost: 2e6 });
  await ok("PUT", "/api/prices/manual", { symbol: "ANTAM", price: tag === "A" ? 2_500_000 : 1_000_000 });
  await ok("PUT", `/api/feeds/${asset.id}`, { source: "par", nominal_idr: 1e6, coupon_rate: 0.06, coupon_freq: 12 });
  await ok("POST", "/api/spending/starter", { income_idr: 10_000_000 });
  const sp = (await a.req("GET", "/api/spending")).json;
  const cat = sp.categories.find((c: any) => c.name === "Makan & minum");
  const entry = await ok("POST", "/api/entries", { kind: "expense", amount_idr: 50_000, title: tag + " makan", category_id: cat.id });
  const goal = await ok("POST", "/api/goals", { name: tag, target_amount_idr: 1e8, target_date: "2030-01-01" });
  const fixed = await ok("POST", "/api/fixed-assets", { name: tag, purchase_date: "2026-01-01", cost_idr: 1e7, reference_idr: 1e7, rate_year1: 0.2, rate_after: 0.1 });
  const liab = await ok("POST", "/api/liabilities", { name: tag, balance_idr: 1e6 });
  const wish = await ok("POST", "/api/wishlist", { name: tag, price_idr: 1e6 });
  const prot = await ok("POST", "/api/protections", { kind: "jht", name: tag, balance_idr: 1e6 });
  const ev = await ok("POST", "/api/events", { title: tag, date: "2027-06-01" });
  const inc = await ok("POST", "/api/income", { date: today, kind: "coupon", gross_idr: 1000, asset_id: asset.id });
  const txn = await ok("POST", "/api/transactions", { date: today, side: "buy", amount_idr: 1000, asset_id: asset.id, units: 1 });
  await ok("PUT", "/api/targets", { stock: 20, gold: 20, cash: 20, bond: 20, fund: 20 });
  await ok("PUT", "/api/assumptions", { inflation: 0.05 });
  await ok("PUT", "/api/budget/log", { month, item_id: sp.budgets[0].id, done: true });
  return { asset, gold, cat, entry, goal, fixed, liab, wish, prot, ev, inc, txn: txn, bud: sp.budgets[0] };
}
const GETS = ["/assets", "/portfolio", "/prices", "/history", "/insights", "/forecast?years=3&source=budget", "/targets", "/assumptions", "/goals", "/wishlist", "/health", "/networth", "/budget", "/budget/plan",
  "/budget/actuals", "/allocation-plan", "/resilience", "/goal-ladder", "/calendar", "/feeds", "/passive-income", "/fees", "/telegram", "/spending", "/period", "/categories", "/me", "/account", "/account/export"];

test("isolasi: pengguna B tidak bisa membaca, mengubah, atau menghapus data A lewat endpoint mana pun", async () => {
  const s = setup(), a = new Client(s), b = new Client(s, "10.0.0.2");
  await a.register("aaa"); await b.register("bbb");
  const A = await fill(a, "A");
  // B masih kosong: semua halaman harus jalan dan tidak memuat data A
  for (const g of GETS) { const r = await b.req("GET", "/api" + g); assert.equal(r.status, 200, g + r.text); assert.ok(!/"A"|A makan|ARD/.test(r.text), "bocor di " + g); }
  const before = JSON.stringify((await a.req("GET", "/api/account/export")).json.data);
  const idm: [string, number][] = [["assets", A.asset.id], ["goals", A.goal.id], ["fixed-assets", A.fixed.id], ["liabilities", A.liab.id], ["wishlist", A.wish.id], ["protections", A.prot.id], ["events", A.ev.id], ["entries", A.entry.id], ["categories", A.cat.id], ["budget", A.bud.id]];
  for (const [p, id] of idm) {
    const patch = await b.req("PATCH", `/api/${p}/${id}`, { name: "curi", title: "curi", symbol: "CURI" });
    assert.ok([404, 400].includes(patch.status), `PATCH ${p}: ${patch.status}`);
  }
  for (const [p, id] of [...idm, ["feeds", A.asset.id], ["income", A.inc.id], ["transactions", A.txn.id ?? A.txn.transaction?.id ?? 1]] as [string, number][]) assert.equal((await b.req("DELETE", `/api/${p}/${id}`)).status, 404, "DELETE " + p);
  assert.equal((await b.req("PUT", `/api/feeds/${A.asset.id}`, { source: "par", nominal_idr: 1 })).status, 400);
  assert.equal((await b.req("PUT", "/api/budget/log", { month, item_id: A.bud.id, done: true })).status, 400);
  assert.equal((await b.req("POST", "/api/entries", { kind: "expense", amount_idr: 1, title: "x", budget_item_id: A.bud.id })).status, 400);
  assert.equal((await b.req("POST", "/api/entries", { kind: "expense", amount_idr: 1, title: "x", category_id: A.cat.id })).status, 400);
  assert.equal(JSON.stringify((await a.req("GET", "/api/account/export")).json.data), before);
  // Harga manual emas milik masing-masing
  await fill(b, "B");
  const px = async (c: Client) => (await c.req("GET", "/api/prices")).json.find((p: any) => p.symbol === "ANTAM").price;
  assert.equal(await px(a), 2_500_000); assert.equal(await px(b), 1_000_000);
});

test("budgeting: sisa budget, budget bawaan kategori, jatah harian, dan sinkron ke Anggaran", async () => {
  const s = setup(), a = new Client(s); await a.register("budget");
  const st = await a.req("POST", "/api/spending/starter", { income_idr: 10_000_000 });
  assert.equal(st.status, 201); assert.deepEqual([st.json.budget_planned_idr, st.json.saving_planned_idr], [8_000_000, 2_000_000]); assert.equal(st.json.income_planned_idr, 10_000_000);
  assert.equal((await a.req("POST", "/api/spending/starter", { income_idr: 1e7 })).status, 400);
  const cat = (n: string) => st.json.categories.find((c: any) => c.name === n).id;
  const e = (await a.req("POST", "/api/entries", { kind: "expense", amount_idr: 200_000, title: "Warung", category_id: cat("Makan & minum") })).json;
  await a.req("POST", "/api/entries", { kind: "income", amount_idr: 10_000_000, title: "Gaji", category_id: cat("Gaji") });
  await a.req("POST", "/api/entries", { kind: "expense", amount_idr: 30_000, title: "Lain", budget_item_id: null });
  let r = (await a.req("GET", "/api/spending")).json;
  const makan = () => r.budgets.find((b: any) => b.name.startsWith("Makan"));
  assert.deepEqual([makan().planned_idr, makan().spent_idr, makan().remaining_idr], [1_700_000, 200_000, 1_500_000]);
  assert.equal(makan().per_day_idr, Math.floor(1_700_000 / r.days_left));
  assert.equal(makan().today_left_idr, Math.floor(1_700_000 / r.days_left - 200_000));
  assert.deepEqual([r.income_idr, r.expense_idr, r.net_idr, r.unbudgeted_idr], [10_000_000, 230_000, 9_770_000, 30_000]);
  assert.equal((await a.req("GET", "/api/budget")).json.items.find((i: any) => i.id === makan().id).recorded_idr, 200_000);
  await a.req("PATCH", "/api/entries/" + e.id, { amount_idr: 1_800_000 });
  r = (await a.req("GET", "/api/spending")).json;
  assert.equal(makan().status, "over"); assert.equal(makan().remaining_idr, -100_000);
  // Pemasukan tidak bisa diambil dari budget pengeluaran, dan sebaliknya
  assert.equal((await a.req("POST", "/api/entries", { kind: "income", amount_idr: 1, title: "x", budget_item_id: makan().id })).status, 400);
  for (const bad of [{ amount_idr: 0 }, { amount_idr: -5 }, { amount_idr: "abc" }, { date: "2026-02-30" }]) assert.equal((await a.req("POST", "/api/entries", { kind: "expense", amount_idr: 1, title: "x", ...bad })).status, 400);
  // Hapus budget: catatan tetap ada
  await a.req("DELETE", "/api/budget/" + makan().id);
  r = (await a.req("GET", "/api/spending")).json;
  assert.equal(r.entries.length, 3); assert.equal(r.unbudgeted_idr, 1_830_000);
});

test("MCP: token pribadi, pencabutan, dan tidak bisa mengatur akun", async () => {
  const s = setup(), a = new Client(s), b = new Client(s); await a.register("mcpuser");
  const { token } = (await a.req("POST", "/api/account/tokens", { name: "Claude" })).json;
  assert.match(token, /^lmb_/); assert.ok(!JSON.stringify(s.raw.prepare("SELECT * FROM api_tokens").all()).includes(token));
  const call = (name: string, args = {}) => b.req("POST", "/mcp/" + token, { jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } });
  assert.equal((await b.req("POST", "/mcp", { jsonrpc: "2.0", id: 1, method: "tools/list" })).status, 401);
  const list = (await b.req("POST", "/mcp", { jsonrpc: "2.0", id: 1, method: "tools/list" }, { authorization: "Bearer " + token })).json.result.tools;
  assert.ok(list.some((t: any) => t.name === "add_entry"));
  for (const t of list.filter((t: any) => t.annotations?.readOnlyHint)) { const r = (await call(t.name, { id: 1, asset_id: 1 })).json; assert.ok(!/kesalahan internal/.test(JSON.stringify(r)), t.name); }
  const r = await call("add_entry", { kind: "expense", amount_idr: 25000, title: "Kopi" });
  assert.equal(JSON.parse(r.json.result.content[0].text).source, "mcp");
  assert.equal((await b.req("GET", "/api/account", undefined, { authorization: "Bearer " + token })).status, 403);
  const id = (await a.req("GET", "/api/account")).json.tokens[0].id;
  await a.req("DELETE", "/api/account/tokens/" + id);
  assert.equal((await call("get_portfolio")).status, 401);
});

test("pindah server: ekspor lalu impor menghasilkan angka yang sama", async () => {
  const s1 = setup(), s2 = setup(), a = new Client(s1), x = new Client(s2), b = new Client(s2, "10.0.0.2");
  await a.register("asal"); await x.register("lain"); await fill(x, "B"); await b.register("tujuan");
  await fill(a, "A");
  const dump = (await a.req("GET", "/api/account/export")).json;
  assert.ok(!/user_id|pass_hash/.test(JSON.stringify(dump)));
  const r = await b.req("POST", "/api/account/import", dump); assert.equal(r.status, 200, r.text);
  for (const g of ["/spending", "/networth", "/budget", "/portfolio", "/passive-income"]) {
    const clean = (o: unknown) => JSON.stringify(o, (k, v) => (/(^|_)id$|_at$|^fetched|^income_sources$/.test(k) ? undefined : v));
    assert.equal(clean((await b.req("GET", "/api" + g)).json), clean((await a.req("GET", "/api" + g)).json), g);
  }
  assert.match((await b.req("POST", "/api/account/import", dump)).json.error, /kosong/);
  const c = new Client(s2, "10.0.0.3"); await c.register("rusak");
  const bad = structuredClone(dump); bad.data.entries[0].kind = "ngawur";
  assert.equal((await c.req("POST", "/api/account/import", bad)).status, 400);
  const left = (await c.req("GET", "/api/account/export")).json.data;
  assert.equal(left.assets.length + left.entries.length, 0); assert.equal(left.categories.length, 17);
});

test("hapus akun menghapus semua baris miliknya saja", async () => {
  const s = setup(), a = new Client(s), b = new Client(s, "10.0.0.2"); await a.register("pergi"); await b.register("tetap"); await fill(a, "A"); await fill(b, "B");
  assert.equal((await a.req("POST", "/api/account/delete", { confirm: "HAPUS", password: "salah-salah-1" })).status, 400);
  assert.equal((await a.req("POST", "/api/account/delete", { confirm: "HAPUS", password: PW })).status, 200);
  for (const t of [...TENANT_TABLES, "sessions", "api_tokens"]) assert.equal((s.raw.prepare(`SELECT COUNT(*) AS n FROM ${t} WHERE user_id = 1`).get() as any).n, 0, t);
  assert.equal((await b.req("GET", "/api/assets")).json.length, 2);
});

test("struk: hasil model divalidasi, batas harian, dan endpoint AI sendiri", async () => {
  const cats: any = [{ id: 7, name: "Belanja dapur", kind: "expense", budget_item_id: 3 }];
  const ok = parseReceipt('```json\n{"is_receipt":true,"kind":"expense","merchant":"TOKO PADI","date":"2026-12-28","total":"130.000","category":"belanja dapur","items":[{"name":"Beras","amount":135300},{"name":"Diskon","amount":-5300}]}\n```', cats, "2027-01-01");
  assert.deepEqual([ok.amount_idr, ok.date, ok.category_id, ok.budget_item_id, ok.warnings.length], [130000, "2026-12-28", 7, 3, 0]);
  const odd = parseReceipt('{"total":5000,"date":"2031-01-01","category":"ngawur"}', cats, "2027-01-01");
  assert.deepEqual([odd.date, odd.category_id, odd.warnings.length], ["2027-01-01", null, 1]);
  for (const bad of ["maaf", '{"is_receipt":false,"total":10}', '{"total":0}']) assert.throws(() => parseReceipt(bad, cats, "2027-01-01"), /tidak terbaca/);

  const s = setup({ AI_BASE_URL: "http://ollama:11434/v1/", AI_MODEL: "m", RECEIPT_DAILY_LIMIT: "2" }), a = new Client(s), real = globalThis.fetch; await a.register("struk");
  let url = ""; globalThis.fetch = (async (u: any) => { url = String(u); return Response.json({ choices: [{ message: { content: '{"total":1000,"merchant":"X"}' } }] }); }) as typeof fetch;
  try {
    const image = "data:image/jpeg;base64,/9j/AA==";
    assert.equal((await a.req("POST", "/api/receipts/scan", { image })).json.amount_idr, 1000); assert.equal(url, "http://ollama:11434/v1/chat/completions");
    assert.equal((await a.req("POST", "/api/receipts/scan", { image: "https://jahat.test/x.png" })).status, 400);
    assert.equal((await a.req("POST", "/api/receipts/scan", { image })).status, 429);
    assert.equal((await a.req("GET", "/api/spending")).json.entries.length, 0, "memindai tidak menyimpan apa pun");
  } finally { globalThis.fetch = real; }
});

test("cron: harga bersama, NAB sekali per kode, dan snapshot tiap pengguna", async () => {
  const s = setup(), a = new Client(s), b = new Client(s, "10.0.0.2"); await a.register("cron-a"); await b.register("cron-b");
  const real = globalThis.fetch, seen: string[] = [];
  const f = (async (u: any) => { seen.push(String(u)); if (String(u).includes("kontan")) return new Response("x", { status: 500 }); return Response.json({ chart: { result: [{ meta: { regularMarketPrice: String(u).includes("BBCA") ? 9000 : 16000, currency: "IDR" } }] } }); }) as typeof fetch;
  globalThis.fetch = f;
  try {
    for (const c of [a, b]) {
      await c.req("POST", "/api/assets", { type: "stock", symbol: "BBCA.JK", quantity: 100, avg_cost: 8000 });
      const rd = (await c.req("POST", "/api/assets", { type: "fund", symbol: "RD", quantity: 1e6 })).json;
      await c.req("PUT", "/api/feeds/" + rd.id, { source: "nav", code: "16585", units: 10 });
    }
    s.raw.exec("UPDATE asset_feeds SET checked_at = NULL"); seen.length = 0;
    await tick(s.env, new Date(), f);
    assert.equal(seen.filter((u) => u.includes("kontan")).length, 1); assert.equal(seen.filter((u) => u.includes("BBCA")).length, 1);
    for (const c of [a, b]) { const h = (await c.req("GET", "/api/history")).json; assert.equal(h.length, 1); assert.equal(h[0].total_value_idr, 1_900_000); }
  } finally { globalThis.fetch = real; }
});

test("cron tetap di bawah 50 query per eksekusi (batas paket gratis Cloudflare)", async () => {
  const s = setup({ TELEGRAM_BOT_TOKEN: "t" }), real = globalThis.fetch;
  for (let i = 0; i < 6; i++) { const c = new Client(s, "10.1.0." + i); await c.register("user" + i); await fill(c, "A"); s.raw.prepare("INSERT INTO settings (user_id, key, value) VALUES (?, 'telegram_chat_id', '1')").run(i + 1); }
  let n = 0; const db = s.env.DB as any;
  const wrap = (st: any): any => ({ bind: (...a: any[]) => wrap(st.bind(...a)), first: (c: any) => (n++, st.first(c)), all: () => (n++, st.all()), run: () => (n++, st.run()), exec: () => st.exec() });
  const env = { ...s.env, DB: { prepare: (q: string) => wrap(db.prepare(q)), batch: (x: any[]) => (n++, db.batch(x)) } as any };
  let sent = 0; globalThis.fetch = (async (u: any) => { if (String(u).includes("telegram")) { sent++; return Response.json({ ok: true, result: {} }); } return new Response("x", { status: 500 }); }) as typeof fetch;
  try {
    // Jam dibekukan di tanggal 1 (hari laporan bulanan), supaya hasil tes tidak bergantung tanggal menjalankannya
    const first = new Date("2027-02-01T01:00:00Z");
    mock.timers.enable({ apis: ["Date"], now: first });
    for (let i = 0; i < 8; i++) { n = 0; await tick(env, new Date(first.getTime() + i * 3e5), globalThis.fetch); assert.ok(n <= 48, `putaran ${i}: ${n} query`); }
    assert.ok(sent >= 1); assert.equal((s.raw.prepare("SELECT COUNT(*) AS n FROM users WHERE notified_on = '2027-02-01'").get() as any).n, 6);
    // Halaman terberat juga harus muat
    for (const g of GETS) { n = 0; const c = new Client({ ...s, env } as any, "10.1.0.0"); (c as any).jar = new Map(); await c.req("POST", "/auth/login", { username: "user0", password: PW, captcha: await c.captcha() }); n = 0; await c.req("GET", "/api" + g); assert.ok(n <= 45, `${g}: ${n} query`); s.raw.exec("DELETE FROM rate_limits"); }
  } finally { mock.timers.reset(); globalThis.fetch = real; }
});

test("API_TOKEN tetap hanya berlaku di server pribadi", async () => {
  const API_TOKEN = "token-tetap-yang-panjang", auth = { authorization: "Bearer " + API_TOKEN };
  const s = setup({ REGISTRATION: "first", API_TOKEN }), a = new Client(s), x = new Client(s);
  assert.equal((await x.req("GET", "/api/me", undefined, auth)).status, 401, "belum ada pengguna");
  await a.register("pemilik");
  assert.equal((await x.req("GET", "/api/me", undefined, auth)).json.username, "pemilik");
  assert.equal((await x.req("GET", "/api/account", undefined, auth)).status, 403);
  assert.equal((await x.req("GET", "/api/me", undefined, { authorization: "Bearer salah" })).status, 401);
  const p = setup({ API_TOKEN }), b = new Client(p), y = new Client(p); await b.register("publik");
  assert.equal((await y.req("GET", "/api/me", undefined, auth)).status, 401, "server terbuka mengabaikan API_TOKEN");
  const k = setup({ REGISTRATION: "first", API_TOKEN: "pendek" }), c = new Client(k), z = new Client(k); await c.register("kunci");
  assert.equal((await z.req("GET", "/api/me", undefined, { authorization: "Bearer pendek" })).status, 401);
});

test("ingat saya: cookie 30 hari bila dicentang, cookie sesi dan kedaluwarsa 1 hari bila tidak", async () => {
  const s = setup({ GOOGLE_CLIENT_ID: "id", GOOGLE_CLIENT_SECRET: "x" }), a = new Client(s), real = globalThis.fetch; await a.register("ingat");
  const days = () => Math.round(((s.raw.prepare("SELECT expires_at FROM sessions ORDER BY rowid DESC LIMIT 1").get() as any).expires_at - Date.now()) / 864e5);
  const login = async (remember?: unknown) => (await a.req("POST", "/auth/login", { username: "ingat", password: PW, remember, captcha: await a.captcha() })).headers.getSetCookie().find((c) => c.includes("sesi"))!;
  assert.match(await login(true), /Max-Age=2592000/); assert.equal(days(), 30);
  for (const v of [false, undefined, "true"]) { assert.ok(!/Max-Age|Expires/i.test(await login(v))); assert.equal(days(), 1); }
  await login(true); await a.req("PUT", "/api/account/password", { current_password: PW, password: "gabah-baru-melimpah-9" }); assert.equal(days(), 30);
  globalThis.fetch = (async (u: any) => Response.json(String(u).includes("/token") ? { access_token: "t" } : { sub: "g", name: "G" })) as typeof fetch;
  try {
    for (const [q, d] of [["?remember=1", 30], ["", 1]] as const) {
      const g = new Client(s), u = new URL((await g.req("GET", "/auth/google" + q)).headers.get("location")!);
      await g.req("GET", "/auth/google/callback?code=a&state=" + u.searchParams.get("state")); assert.equal(days(), d);
    }
    const p = setup({ GOOGLE_CLIENT_ID: "id", GOOGLE_CLIENT_SECRET: "x", REGISTRATION: "first" }), o = new Client(p); await o.register("pemilik");
    const t = new Client(p), u = new URL((await t.req("GET", "/auth/google")).headers.get("location")!);
    assert.match((await t.req("GET", "/auth/google/callback?code=a&state=" + u.searchParams.get("state"))).headers.get("location")!, /belum_sambung/);
  } finally { globalThis.fetch = real; }
});

test("periode gajian: 26 ke 25, catatan dan checklist masuk ke periode yang benar", async () => {
  const s = setup(), a = new Client(s); await a.register("gajian");
  await a.req("POST", "/api/spending/starter", { income_idr: 10_000_000 });
  assert.equal((await a.req("GET", "/api/period")).json.payday, 1);
  for (const payday of [0, 32, 2.5, "x"]) assert.equal((await a.req("PUT", "/api/period", { payday })).status, 400);
  const p = (await a.req("PUT", "/api/period", { payday: 26 })).json;
  assert.equal(p.payday, 26); assert.ok(p.current && p.start.endsWith("-26") && p.end.endsWith("-25"));
  const bud = (await a.req("GET", "/api/budget?month=2027-01")).json, item = bud.items.find((i: any) => i.kind === "expense");
  assert.deepEqual([bud.period.start, bud.period.end], ["2026-12-26", "2027-01-25"]);
  for (const [date, amount_idr] of [["2026-12-25", 1000], ["2026-12-26", 2000], ["2027-01-25", 4000], ["2027-01-26", 8000]] as const)
    await a.req("POST", "/api/entries", { kind: "expense", title: "x", date, amount_idr, budget_item_id: item.id });
  const jan = (await a.req("GET", "/api/spending?month=2027-01")).json;
  assert.equal(jan.expense_idr, 6000); assert.equal(jan.days, 31);
  assert.equal((await a.req("GET", "/api/budget?month=2027-01")).json.items.find((i: any) => i.id === item.id).recorded_idr, 6000);
  assert.equal((await a.req("GET", "/api/spending?month=2027-02")).json.expense_idr, 8000);
});

test("kewajiban yang dicentang dibayar mengurangi sisa budget, tanpa hitung ganda", async () => {
  const s = setup(), a = new Client(s); await a.register("lunas");
  const mk = async (b: unknown) => (await a.req("POST", "/api/budget", b)).json.id;
  const cicil = await mk({ name: "Cicilan", kind: "expense", amount_idr: 2_652_000, grp: "Kewajiban" }), makan = await mk({ name: "Makan", kind: "expense", amount_idr: 750_000, grp: "Hidup bulanan" });
  const get = async () => (await a.req("GET", "/api/spending")).json, m = (await get()).month;
  const of = (r: any, id: number) => r.budgets.find((b: any) => b.id === id);
  for (const item_id of [cicil, makan]) await a.req("PUT", "/api/budget/log", { month: m, item_id, done: true });
  let r = await get();
  assert.deepEqual([of(r, cicil).remaining_idr, of(r, cicil).paid, of(r, makan).remaining_idr, r.budget_remaining_idr], [0, true, 750_000, 750_000]);
  await a.req("POST", "/api/entries", { kind: "expense", title: "Cicilan", amount_idr: 2_652_000, budget_item_id: cicil });
  r = await get(); assert.equal(of(r, cicil).spent_idr, 2_652_000);
  await a.req("PUT", "/api/budget/log", { month: m, item_id: cicil, done: false });
  assert.equal(of(await get(), cicil).paid, false);
});

test("tabungan dan investasi dipisah dari belanja: tidak menambah sisa budget atau pengeluaran", async () => {
  const s = setup(), a = new Client(s); await a.register("simpan");
  const mk = async (b: unknown) => (await a.req("POST", "/api/budget", b)).json.id;
  const makan = await mk({ name: "Makan", kind: "expense", amount_idr: 750_000 }), inv = await mk({ name: "Dana darurat", kind: "invest", amount_idr: 4_000_000 });
  const get = async () => (await a.req("GET", "/api/spending")).json;
  await a.req("POST", "/api/entries", { kind: "expense", title: "Warteg", amount_idr: 50_000, budget_item_id: makan });
  await a.req("POST", "/api/entries", { kind: "expense", title: "Setor", amount_idr: 1_000_000, budget_item_id: inv });
  let r = await get();
  assert.deepEqual([r.budget_planned_idr, r.budget_remaining_idr, r.expense_idr, r.saving_planned_idr, r.saving_moved_idr], [750_000, 700_000, 50_000, 4_000_000, 1_000_000]);
  await a.req("PUT", "/api/budget/log", { month: r.month, item_id: inv, done: true });
  r = await get(); assert.deepEqual([r.budget_remaining_idr, r.saving_moved_idr], [700_000, 4_000_000]);
});

test("gaji yang dicentang diterima dihitung sebagai pemasukan, tanpa hitung ganda", async () => {
  const s = setup(), a = new Client(s); await a.register("gaji");
  const mk = async (b: unknown) => (await a.req("POST", "/api/budget", b)).json.id;
  const gaji = await mk({ name: "Gaji", kind: "income", amount_idr: 9_800_000 }), cicil = await mk({ name: "Kartu", kind: "expense", amount_idr: 300_000, grp: "Kewajiban" });
  const get = async () => (await a.req("GET", "/api/spending")).json, m = (await get()).month;
  assert.equal((await get()).income_idr, 0);
  for (const item_id of [gaji, cicil]) await a.req("PUT", "/api/budget/log", { month: m, item_id, done: true });
  let r = await get(); assert.deepEqual([r.income_idr, r.expense_idr, r.expense_noted_idr, r.net_idr], [9_800_000, 300_000, 0, 9_500_000]);
  await a.req("POST", "/api/entries", { kind: "income", title: "Gaji", amount_idr: 9_800_000, budget_item_id: gaji });
  await a.req("POST", "/api/entries", { kind: "income", title: "Jual barang", amount_idr: 100_000 });
  r = await get(); assert.equal(r.income_idr, 9_900_000);
});

test("uang bebas sampai gajian: sisa budget dikurangi tagihan yang belum dibayar dan belanja di luar budget", async () => {
  const s = setup(), a = new Client(s); await a.register("bebas");
  const mk = async (b: unknown) => (await a.req("POST", "/api/budget", { kind: "expense", ...(b as object) })).json.id;
  const kos = await mk({ name: "Kos", amount_idr: 500_000 }), makan = await mk({ name: "Makan", amount_idr: 900_000 }), gym = await mk({ name: "Gym", amount_idr: 200_000, bill: true }), lstr = await mk({ name: "Listrik-listrikan", amount_idr: 100_000, bill: false });
  await a.req("POST", "/api/entries", { kind: "expense", title: "x", amount_idr: 100_000, budget_item_id: makan });
  await a.req("POST", "/api/entries", { kind: "expense", title: "y", amount_idr: 50_000 });
  const get = async () => (await a.req("GET", "/api/spending")).json;
  let r = await get(); const bill = (id: number) => r.budgets.find((b: any) => b.id === id).bill;
  assert.deepEqual([bill(kos), bill(makan), bill(gym), bill(lstr)], [true, false, true, false]);
  assert.deepEqual([r.bills_left_idr, r.free_idr, r.free_per_day_idr], [700_000, 850_000, Math.floor(850_000 / r.days_left)]);
  await a.req("PUT", "/api/budget/log", { month: r.month, item_id: kos, done: true });
  r = await get(); assert.deepEqual([r.bills_left_idr, r.bills_paid_idr, r.free_idr], [200_000, 500_000, 850_000], "membayar tagihan tidak mengubah uang bebas");
  await a.req("PATCH", "/api/budget/" + gym, { bill: false });
  assert.equal((await get()).free_idr, 1_050_000);
});
