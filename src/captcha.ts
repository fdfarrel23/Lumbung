// Captcha. Dua mode, dipilih otomatis:
// - turnstile: bila TURNSTILE_SITE_KEY dan TURNSTILE_SECRET_KEY diisi.
// - pow: bawaan, tanpa pihak ketiga. Browser harus memecahkan teka-teki hash kecil (proof of work). Cocok untuk self-host.
import { hmac, randomToken, safeEqual, sha256 } from "./crypto.ts";
import { ValidationError, type RootEnv } from "./service.ts";

export type CaptchaAction = "login" | "register" | "reset";
const DIFFICULTY = 16; // jumlah bit nol di depan; ±65 ribu hash, kurang dari 1 detik di HP
const TTL = 5 * 60_000;

export const captchaMode = (env: RootEnv) => (env.TURNSTILE_SITE_KEY && env.TURNSTILE_SECRET_KEY ? "turnstile" : "pow");

async function signingKey(env: RootEnv): Promise<string> {
  await env.DB.prepare("INSERT OR IGNORE INTO system_settings (key, value) VALUES ('captcha_key', ?1)").bind(randomToken()).run();
  return (await env.DB.prepare("SELECT value FROM system_settings WHERE key = 'captcha_key'").first<{ value: string }>())!.value;
}

export async function newChallenge(env: RootEnv) {
  const body = `${randomToken(12)}.${Date.now() + TTL}`;
  return { challenge: `${body}.${await hmac(await signingKey(env), body)}`, difficulty: DIFFICULTY };
}

export function leadingZeroBits(hex: string) {
  let n = 0;
  for (const c of hex) { const v = parseInt(c, 16); if (v === 0) { n += 4; continue; } return n + Math.clz32(v) - 28; }
  return n;
}

async function verifyPow(env: RootEnv, token: string) {
  const [salt, exp, sig, nonce] = token.split(".");
  if (!salt || !exp || !sig || !nonce || nonce.length > 16) return false;
  const body = `${salt}.${exp}`;
  if (!safeEqual(sig, await hmac(await signingKey(env), body)) || Number(exp) < Date.now()) return false;
  if (leadingZeroBits(await sha256(`${body}.${sig}.${nonce}`)) < DIFFICULTY) return false;
  // Satu teka-teki hanya berlaku sekali
  const r = await env.DB.prepare("INSERT OR IGNORE INTO rate_limits (key, count, reset_at) VALUES (?1, 1, ?2)").bind("pow:" + salt, Number(exp)).run();
  return (r.meta.changes ?? 0) > 0;
}

async function verifyTurnstile(env: RootEnv, token: string, action: CaptchaAction, host: string, ip: string, f: typeof fetch) {
  const r = await f("https://challenges.cloudflare.com/turnstile/v0/siteverify", {
    method: "POST", headers: { "Content-Type": "application/x-www-form-urlencoded" }, signal: AbortSignal.timeout(10_000),
    body: new URLSearchParams({ secret: env.TURNSTILE_SECRET_KEY!, response: token, ...(ip ? { remoteip: ip } : {}) }),
  });
  const j = (await r.json()) as { success?: boolean; action?: string; hostname?: string };
  if (!j.success) return false;
  if (env.TURNSTILE_SECRET_KEY!.startsWith("1x0000")) return true; // kunci uji Cloudflare tidak mengirim action/hostname asli
  return j.action === action && j.hostname === host;
}

export async function requireCaptcha(env: RootEnv, token: unknown, action: CaptchaAction, host: string, ip: string, f: typeof fetch = fetch) {
  const t = typeof token === "string" ? token : "";
  let ok = false;
  if (t && t.length <= 2048) {
    try { ok = captchaMode(env) === "turnstile" ? await verifyTurnstile(env, t, action, host, ip, f) : await verifyPow(env, t); }
    catch (e) { console.error("captcha", e); }
  }
  if (!ok) throw new ValidationError("Verifikasi captcha gagal atau kedaluwarsa. Coba sekali lagi.");
}
