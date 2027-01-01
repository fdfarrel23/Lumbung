// Akun dan sesi: username + kata sandi, login Google (OAuth 2.0 + PKCE), kode pemulihan, token API pribadi.
import { Hono, type Context } from "hono";
import { deleteCookie, getCookie, setCookie } from "hono/cookie";
import { captchaMode, newChallenge, requireCaptcha } from "./captcha.ts";
import { TENANT_TABLES } from "./db.ts";
import { hashPassword, normalizeRecovery, randomToken, recoveryCode, safeEqual, sha256, sha256b64u, verifyPassword } from "./crypto.ts";
import { ValidationError, userEnv, type RootEnv } from "./service.ts";
import { seedCategories } from "./spending.ts";

export interface User {
  id: number; username: string | null; display_name: string; email: string | null; google_sub: string | null;
  pass_hash: string | null; recovery_hash: string | null; created_at: string;
}
export type AppEnv = { Bindings: RootEnv; Variables: { user: User; via: "session" | "token" } };
type Ctx = Context<AppEnv>;

/** "Ingat saya": 30 hari. Tanpa itu: cookie hilang saat browser ditutup, dan sesi di server paling lama 1 hari. */
const SESSION_DAYS = 30, SHORT_DAYS = 1;
const NEXT = "/#ringkasan";

export class RateLimitError extends Error {}
export class AuthError extends Error {}

// ---------- Alamat & cookie ----------

export const originOf = (c: Ctx) => (c.env.PUBLIC_URL ? new URL(c.env.PUBLIC_URL).origin : new URL(c.req.url).origin);
const secure = (c: Ctx) => originOf(c).startsWith("https:");
// Prefiks __Host- hanya boleh di HTTPS; di http://localhost atau jaringan rumah dipakai nama biasa
const cookieName = (c: Ctx, n: string) => (secure(c) ? "__Host-" : "") + "lumbung_" + n;
const cookieOpts = (c: Ctx, maxAge: number | null) => ({ path: "/", httpOnly: true, secure: secure(c), sameSite: "Lax" as const, ...(maxAge === null ? {} : { maxAge }) });
/** IP klien: Cloudflare mengisi cf-connecting-ip; server Node mengisi header yang sama (src/server.ts). */
export const ipOf = (c: Ctx) => c.req.header("cf-connecting-ip") ?? "";

/** Tolak permintaan lintas situs (CSRF) untuk semua metode yang mengubah data. */
export function assertSameOrigin(c: Ctx) {
  const o = c.req.header("origin");
  if (o ? o !== originOf(c) : c.req.header("sec-fetch-site") === "cross-site") throw new AuthError("Permintaan dari situs lain ditolak");
}

// ---------- Batas percobaan ----------

/** Hitung satu kejadian; melempar error bila melewati batas dalam jendela waktu. */
export async function hit(env: RootEnv, key: string, limit: number, windowMs: number, msg = "Terlalu banyak percobaan. Coba lagi beberapa menit lagi.") {
  const now = Date.now();
  const r = await env.DB.prepare(
    `INSERT INTO rate_limits (key, count, reset_at) VALUES (?1, 1, ?2)
     ON CONFLICT(key) DO UPDATE SET count = CASE WHEN reset_at < ?3 THEN 1 ELSE count + 1 END, reset_at = CASE WHEN reset_at < ?3 THEN ?2 ELSE reset_at END
     RETURNING count`,
  ).bind(key, now + windowMs, now).first<{ count: number }>();
  if ((r?.count ?? 1) > limit) throw new RateLimitError(msg);
}
const clearHits = (env: RootEnv, key: string) => env.DB.prepare("DELETE FROM rate_limits WHERE key = ?1").bind(key).run();
const MIN = 60_000;

// ---------- Validasi ----------

function checkUsername(v: unknown) {
  const s = String(v ?? "").trim();
  if (!/^[A-Za-z0-9](?:[A-Za-z0-9._-]{1,28})[A-Za-z0-9]$/.test(s)) throw new ValidationError("Username 3-30 karakter: huruf, angka, titik, strip, atau garis bawah");
  return s;
}
const COMMON = ["password", "12345678", "qwertyui", "sayang", "indonesia", "lumbung", "bismillah", "iloveyou", "11111111"];
function checkPassword(v: unknown, username = "") {
  const s = String(v ?? "");
  if (s.length < 10) throw new ValidationError("Kata sandi minimal 10 karakter");
  if (s.length > 200) throw new ValidationError("Kata sandi maksimal 200 karakter");
  const low = s.toLowerCase(), rest = COMMON.reduce((x, w) => x.replaceAll(w, ""), low);
  if (rest.length < 4 || new Set(low).size < 5 || (username && low.includes(username.toLowerCase()) && low.length - username.length < 5)) throw new ValidationError("Kata sandi terlalu mudah ditebak. Coba rangkaian 3-4 kata acak.");
  return s;
}
const checkName = (v: unknown, fallback: string) => String(v ?? "").trim().replace(/\s+/g, " ").slice(0, 60) || fallback;

// ---------- Sesi ----------

async function startSession(c: Ctx, userId: number, remember: boolean) {
  const token = randomToken();
  await c.env.DB.batch([
    c.env.DB.prepare("INSERT INTO sessions (token_hash, user_id, expires_at) VALUES (?1, ?2, ?3)").bind(await sha256(token), userId, Date.now() + (remember ? SESSION_DAYS : SHORT_DAYS) * 864e5),
    c.env.DB.prepare("UPDATE users SET last_login_at = datetime('now') WHERE id = ?1").bind(userId),
  ]);
  setCookie(c, cookieName(c, "sesi"), token, cookieOpts(c, remember ? SESSION_DAYS * 86400 : null));
}

export async function sessionUser(c: Ctx): Promise<User | null> {
  const token = getCookie(c, cookieName(c, "sesi"));
  if (!token) return null;
  return c.env.DB.prepare("SELECT u.* FROM sessions s JOIN users u ON u.id = s.user_id WHERE s.token_hash = ?1 AND s.expires_at > ?2")
    .bind(await sha256(token), Date.now()).first<User>();
}

export async function tokenUser(env: RootEnv, token: string | null | undefined): Promise<User | null> {
  if (!token) return null;
  if (env.REGISTRATION === "first" && env.API_TOKEN && env.API_TOKEN.length >= 16 && safeEqual(await sha256(token), await sha256(env.API_TOKEN)))
    return env.DB.prepare("SELECT * FROM users ORDER BY id LIMIT 1").first<User>();
  if (!/^lmb_[\w-]{40,60}$/.test(token)) return null;
  const h = await sha256(token);
  const u = await env.DB.prepare("SELECT u.* FROM api_tokens t JOIN users u ON u.id = t.user_id WHERE t.token_hash = ?1").bind(h).first<User>();
  if (u) await env.DB.prepare("UPDATE api_tokens SET last_used_at = datetime('now') WHERE token_hash = ?1 AND (last_used_at IS NULL OR last_used_at < datetime('now', '-10 minutes'))").bind(h).run();
  return u;
}
export const bearer = (c: Ctx) => { const h = c.req.header("authorization") ?? ""; return h.startsWith("Bearer ") ? h.slice(7).trim() : null; };

export const publicUser = (u: User) => ({ username: u.username, display_name: u.display_name, email: u.email, has_password: !!u.pass_hash, google_linked: !!u.google_sub, created_at: u.created_at });

// ---------- Pendaftaran ----------

export async function registrationOpen(env: RootEnv) {
  if ((env.REGISTRATION ?? "open") !== "first") return true;
  return !(await env.DB.prepare("SELECT 1 FROM users LIMIT 1").first());
}

async function createUser(env: RootEnv, v: { username?: string | null; display_name: string; email?: string | null; google_sub?: string | null; pass_hash?: string | null; recovery_hash?: string | null }) {
  // Syarat "hanya pengguna pertama" diperiksa di dalam INSERT supaya dua pendaftar bersamaan tidak lolos keduanya
  const only = env.REGISTRATION === "first" ? "WHERE NOT EXISTS (SELECT 1 FROM users)" : "WHERE 1";
  let u: User | null;
  try {
    u = await env.DB.prepare(`INSERT INTO users (username, display_name, email, google_sub, pass_hash, recovery_hash) SELECT ?1, ?2, ?3, ?4, ?5, ?6 ${only} RETURNING *`)
      .bind(v.username ?? null, v.display_name, v.email ?? null, v.google_sub ?? null, v.pass_hash ?? null, v.recovery_hash ?? null).first<User>();
  } catch (e) {
    if (/UNIQUE/i.test(String(e))) throw new ValidationError("Username sudah dipakai. Pilih yang lain.");
    throw e;
  }
  if (!u) throw new ValidationError("Pendaftaran ditutup oleh pengelola");
  await seedCategories(userEnv(env, u.id));
  return u;
}

// ---------- Rute ----------

const auth = new Hono<AppEnv>();
const body = async (c: Ctx): Promise<any> => {
  const b = await c.req.json().catch(() => null);
  if (!b || typeof b !== "object") throw new ValidationError("Body bukan JSON valid");
  return b;
};
auth.use("*", async (c, next) => { if (c.req.method !== "GET") assertSameOrigin(c); await next(); });

auth.get("/config", async (c) => c.json({
  captcha: captchaMode(c.env), turnstile_site_key: captchaMode(c.env) === "turnstile" ? c.env.TURNSTILE_SITE_KEY : null,
  google: googleReady(c.env), registration: await registrationOpen(c.env),
}));
auth.get("/challenge", async (c) => c.json(await newChallenge(c.env)));

auth.post("/register", async (c) => {
  const b = await body(c), ip = ipOf(c);
  const username = checkUsername(b.username), password = checkPassword(b.password, username);
  await hit(c.env, "reg:" + ip, 10, 60 * MIN, "Terlalu banyak pendaftaran dari jaringan ini. Coba lagi nanti.");
  await requireCaptcha(c.env, b.captcha, "register", new URL(originOf(c)).hostname, ip);
  if (!(await registrationOpen(c.env))) throw new ValidationError("Pendaftaran ditutup oleh pengelola");
  const code = recoveryCode();
  const u = await createUser(c.env, { username, display_name: checkName(b.display_name, username), pass_hash: await hashPassword(c.env, password), recovery_hash: await sha256(normalizeRecovery(code)) });
  await startSession(c, u.id, b.remember === true);
  return c.json({ ok: true, recovery_code: code }, 201);
});

auth.post("/login", async (c) => {
  const b = await body(c), ip = ipOf(c), name = String(b.username ?? "").trim().slice(0, 60), pw = String(b.password ?? "").slice(0, 200);
  const key = `login:${name.toLowerCase()}:${ip}`;
  await hit(c.env, "login-ip:" + ip, 60, 15 * MIN);
  await hit(c.env, key, 8, 15 * MIN);
  await requireCaptcha(c.env, b.captcha, "login", new URL(originOf(c)).hostname, ip);
  const u = name ? await c.env.DB.prepare("SELECT * FROM users WHERE username = ?1").bind(name).first<User>() : null;
  if (!(await verifyPassword(c.env, pw, u?.pass_hash))) throw new AuthError("Username atau kata sandi salah");
  await clearHits(c.env, key);
  await startSession(c, u!.id, b.remember === true);
  return c.json({ ok: true });
});

auth.post("/reset", async (c) => {
  const b = await body(c), ip = ipOf(c), name = String(b.username ?? "").trim().slice(0, 60);
  await hit(c.env, "reset:" + ip, 10, 60 * MIN);
  await hit(c.env, "reset-u:" + name.toLowerCase(), 20, 60 * MIN);
  const password = checkPassword(b.password, name);
  await requireCaptcha(c.env, b.captcha, "reset", new URL(originOf(c)).hostname, ip);
  const code = recoveryCode();
  const old = await sha256(normalizeRecovery(String(b.recovery_code ?? "")));
  const hash = await hashPassword(c.env, password);
  // Kode lama langsung diganti dalam satu perintah, jadi hanya bisa dipakai sekali
  const u = await c.env.DB.prepare("UPDATE users SET pass_hash = ?3, recovery_hash = ?4 WHERE username = ?1 AND recovery_hash = ?2 RETURNING *")
    .bind(name, old, hash, await sha256(normalizeRecovery(code))).first<User>();
  if (!u) throw new AuthError("Username atau kode pemulihan salah");
  await c.env.DB.prepare("DELETE FROM sessions WHERE user_id = ?1").bind(u.id).run();
  await startSession(c, u.id, b.remember === true);
  return c.json({ ok: true, recovery_code: code });
});

auth.post("/logout", async (c) => {
  const t = getCookie(c, cookieName(c, "sesi"));
  if (t) await c.env.DB.prepare("DELETE FROM sessions WHERE token_hash = ?1").bind(await sha256(t)).run();
  deleteCookie(c, cookieName(c, "sesi"), { path: "/", secure: secure(c) });
  return c.json({ ok: true });
});

// ---------- Google ----------

const googleReady = (env: RootEnv) => !!(env.GOOGLE_CLIENT_ID && env.GOOGLE_CLIENT_SECRET);
const redirectUri = (c: Ctx) => originOf(c) + "/auth/google/callback";

auth.get("/google", async (c) => {
  if (!googleReady(c.env)) return c.redirect("/masuk?error=google_off");
  const link = c.req.query("link") === "1";
  // Menautkan akun hanya boleh dimulai dari halaman Lumbung sendiri
  if (link && c.req.header("sec-fetch-site") === "cross-site") return c.redirect("/masuk");
  const state = randomToken(18), verifier = randomToken(32);
  setCookie(c, cookieName(c, "oauth"), `${state}.${verifier}.${link ? 1 : 0}.${c.req.query("remember") === "1" ? 1 : 0}`, cookieOpts(c, 600));
  const q = new URLSearchParams({
    client_id: c.env.GOOGLE_CLIENT_ID!, redirect_uri: redirectUri(c), response_type: "code", scope: "openid email profile",
    state, code_challenge: await sha256b64u(verifier), code_challenge_method: "S256", prompt: "select_account",
  });
  return c.redirect("https://accounts.google.com/o/oauth2/v2/auth?" + q);
});

auth.get("/google/callback", async (c) => {
  const [state, verifier, link, remember] = (getCookie(c, cookieName(c, "oauth")) ?? "").split(".");
  deleteCookie(c, cookieName(c, "oauth"), { path: "/", secure: secure(c) });
  const code = c.req.query("code");
  if (!googleReady(c.env) || !state || state !== c.req.query("state") || !code) return c.redirect("/masuk?error=google");
  let p: { sub?: string; email?: string; email_verified?: boolean; name?: string };
  try {
    const r = await fetch("https://oauth2.googleapis.com/token", {
      method: "POST", headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({ client_id: c.env.GOOGLE_CLIENT_ID!, client_secret: c.env.GOOGLE_CLIENT_SECRET!, code, code_verifier: verifier, grant_type: "authorization_code", redirect_uri: redirectUri(c) }),
    });
    const t = (await r.json()) as { access_token?: string; error?: string };
    if (!t.access_token) throw new Error("token: " + t.error);
    // Profil diambil langsung dari Google lewat TLS dengan token yang baru ditukar, jadi tidak bergantung pada data dari browser
    p = await (await fetch("https://openidconnect.googleapis.com/v1/userinfo", { headers: { Authorization: "Bearer " + t.access_token } })).json();
    if (!p.sub) throw new Error("userinfo kosong");
  } catch (e) { console.error("google login", e); return c.redirect("/masuk?error=google"); }

  const owner = await c.env.DB.prepare("SELECT * FROM users WHERE google_sub = ?1").bind(p.sub).first<User>();
  const email = p.email_verified ? p.email ?? null : null;
  if (link === "1") {
    const me = await sessionUser(c);
    if (!me) return c.redirect("/masuk");
    if (owner && owner.id !== me.id) return c.redirect("/?akun=google_dipakai#ringkasan");
    await c.env.DB.prepare("UPDATE users SET google_sub = ?2, email = COALESCE(?3, email) WHERE id = ?1").bind(me.id, p.sub, email).run();
    return c.redirect("/?akun=google_ok#ringkasan");
  }
  // Tidak menggabungkan akun berdasarkan email: penautan hanya lewat menu Akun saat sudah masuk
  let u = owner;
  if (!u) {
    try { u = await createUser(c.env, { display_name: checkName(p.name, "Teman Lumbung"), email, google_sub: p.sub }); }
    catch (e) { if (e instanceof ValidationError) return c.redirect("/masuk?error=belum_sambung"); throw e; }
  }
  await startSession(c, u.id, remember === "1");
  return c.redirect(NEXT);
});

// ---------- Akun (hanya lewat sesi browser, tidak lewat token API) ----------

export const account = new Hono<AppEnv>();
account.use("*", async (c, next) => { if (c.get("via") !== "session") throw new AuthError("Pengaturan akun hanya bisa diubah dari aplikasi web"); await next(); });
account.get("/", async (c) => {
  const u = c.get("user");
  const tokens = (await c.env.DB.prepare("SELECT id, name, prefix, created_at, last_used_at FROM api_tokens WHERE user_id = ?1 ORDER BY id DESC").bind(u.id).all()).results;
  return c.json({ ...publicUser(u), tokens, google_available: googleReady(c.env), mcp_url: originOf(c) + "/mcp" });
});
account.patch("/", async (c) => {
  const b = await body(c), u = c.get("user");
  await c.env.DB.prepare("UPDATE users SET display_name = ?2 WHERE id = ?1").bind(u.id, checkName(b.display_name, u.display_name)).run();
  return c.json({ ok: true });
});

/** Buktikan pemilik akun sebelum tindakan sensitif. Akun khusus Google (tanpa kata sandi) cukup dengan sesi aktif. */
async function reauth(c: Ctx, pw: unknown) {
  const u = c.get("user");
  if (!u.pass_hash) return;
  await hit(c.env, "reauth:" + u.id, 8, 15 * MIN);
  if (!(await verifyPassword(c.env, String(pw ?? "").slice(0, 200), u.pass_hash))) throw new ValidationError("Kata sandi saat ini salah");
  await clearHits(c.env, "reauth:" + u.id);
}

/** Ganti kata sandi, atau pasang username + kata sandi pertama untuk akun Google. */
account.put("/password", async (c) => {
  const b = await body(c), u = c.get("user");
  await reauth(c, b.current_password);
  const username = u.username ?? checkUsername(b.username), password = checkPassword(b.password, username), code = recoveryCode();
  try {
    await c.env.DB.prepare("UPDATE users SET username = ?2, pass_hash = ?3, recovery_hash = ?4 WHERE id = ?1").bind(u.id, username, await hashPassword(c.env, password), await sha256(normalizeRecovery(code))).run();
  } catch (e) { if (/UNIQUE/i.test(String(e))) throw new ValidationError("Username sudah dipakai. Pilih yang lain."); throw e; }
  const cur = await c.env.DB.prepare("SELECT expires_at - ?2 > ?3 AS long FROM sessions WHERE token_hash = ?1").bind(await sha256(getCookie(c, cookieName(c, "sesi")) ?? ""), Date.now(), SHORT_DAYS * 864e5).first<{ long: number }>();
  await c.env.DB.prepare("DELETE FROM sessions WHERE user_id = ?1").bind(u.id).run();
  await startSession(c, u.id, !!cur?.long);
  return c.json({ ok: true, recovery_code: code });
});
account.delete("/google", async (c) => {
  const u = c.get("user");
  if (!u.pass_hash) throw new ValidationError("Pasang username dan kata sandi dulu, supaya kamu tetap bisa masuk");
  await c.env.DB.prepare("UPDATE users SET google_sub = NULL, email = NULL WHERE id = ?1").bind(u.id).run();
  return c.json({ ok: true });
});
account.post("/logout-all", async (c) => {
  await c.env.DB.prepare("DELETE FROM sessions WHERE user_id = ?1").bind(c.get("user").id).run();
  return c.json({ ok: true });
});
account.post("/tokens", async (c) => {
  const b = await body(c), u = c.get("user"), token = "lmb_" + randomToken(32);
  const n = await c.env.DB.prepare("SELECT COUNT(*) AS n FROM api_tokens WHERE user_id = ?1").bind(u.id).first<{ n: number }>();
  if ((n?.n ?? 0) >= 10) throw new ValidationError("Maksimal 10 token. Hapus yang tidak dipakai dulu.");
  await c.env.DB.prepare("INSERT INTO api_tokens (user_id, name, prefix, token_hash) VALUES (?1, ?2, ?3, ?4)").bind(u.id, checkName(b.name, "Claude"), token.slice(0, 10), await sha256(token)).run();
  return c.json({ token }, 201);
});
account.delete("/tokens/:id", async (c) => {
  await c.env.DB.prepare("DELETE FROM api_tokens WHERE id = ?1 AND user_id = ?2").bind(Number(c.req.param("id")) || 0, c.get("user").id).run();
  return c.json({ ok: true });
});
account.post("/delete", async (c) => {
  const b = await body(c);
  if (b.confirm !== "HAPUS") throw new ValidationError("Ketik HAPUS untuk mengonfirmasi");
  await reauth(c, b.password);
  await deleteUser(c.env, c.get("user").id);
  deleteCookie(c, cookieName(c, "sesi"), { path: "/", secure: secure(c) });
  return c.json({ ok: true });
});

/** Hapus akun dan seluruh datanya secara eksplisit (tidak hanya mengandalkan ON DELETE CASCADE). */
export async function deleteUser(env: RootEnv, id: number) {
  await env.DB.batch([...TENANT_TABLES, "sessions", "api_tokens"].map((t) => env.DB.prepare(`DELETE FROM ${t} WHERE user_id = ?1`).bind(id)).concat(env.DB.prepare("DELETE FROM users WHERE id = ?1").bind(id)));
}

export default auth;
