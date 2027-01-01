// Hash kata sandi, token acak, dan pembanding waktu-tetap.
import { scrypt, timingSafeEqual } from "node:crypto";

const enc = new TextEncoder();
// OWASP: scrypt N=2^14, r=8, p=5 (16 MB). Parameter ikut disimpan, jadi bisa dinaikkan tanpa merusak akun lama.
const N = 2 ** 14, R = 8, P = 5, LEN = 32;

const b64u = (b: Uint8Array) => btoa(String.fromCharCode(...b)).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
const unb64u = (s: string) => Uint8Array.from(atob(s.replace(/-/g, "+").replace(/_/g, "/")), (c) => c.charCodeAt(0));

/**
 * Tempat scrypt dijalankan. Di Cloudflare paket gratis, satu request hanya mendapat 10 ms CPU, jadi hash dikerjakan
 * Durable Object (batas 30 detik) lewat binding HASHER. Tanpa binding (Node/Docker, paket berbayar) dijalankan langsung.
 */
export interface HashHost { HASHER?: { idFromName(n: string): unknown; get(id: any): { derive(pw: string, salt: Uint8Array, n: number, r: number, p: number): Promise<Uint8Array> } } }

const derive = (env: HashHost, pw: string, salt: Uint8Array, n: number, r: number, p: number): Promise<Uint8Array> => {
  if (!env.HASHER) return deriveLocal(pw, salt, n, r, p);
  // Dibagi ke beberapa objek supaya login bersamaan tidak saling menunggu
  return env.HASHER.get(env.HASHER.idFromName("h" + (crypto.getRandomValues(new Uint8Array(1))[0] % 8))).derive(pw, salt, n, r, p);
};

export const deriveLocal = (pw: string, salt: Uint8Array, n: number, r: number, p: number): Promise<Uint8Array> =>
  new Promise((res, rej) => scrypt(enc.encode(pw.normalize("NFKC")), salt, LEN, { N: n, r, p, maxmem: 128 * n * r * 2 }, (e, k) => (e ? rej(e) : res(new Uint8Array(k)))));

export async function hashPassword(env: HashHost, pw: string): Promise<string> {
  const salt = crypto.getRandomValues(new Uint8Array(16));
  return ["scrypt", N, R, P, b64u(salt), b64u(await derive(env, pw, salt, N, R, P))].join("$");
}

// Dipakai saat username tidak ada, supaya lama respons tidak membocorkan akun mana yang terdaftar
const DUMMY = `scrypt$${N}$${R}$${P}$${b64u(new Uint8Array(16))}$${b64u(new Uint8Array(LEN))}`;

export async function verifyPassword(env: HashHost, pw: string, stored: string | null | undefined): Promise<boolean> {
  const [alg, n, r, p, salt, hash] = (stored ?? DUMMY).split("$");
  if (alg !== "scrypt") return false;
  const got = await derive(env, pw, unb64u(salt), Number(n), Number(r), Number(p));
  return timingSafeEqual(got, unb64u(hash)) && !!stored;
}

export const randomToken = (bytes = 32) => b64u(crypto.getRandomValues(new Uint8Array(bytes)));

export async function sha256(s: string): Promise<string> {
  return [...new Uint8Array(await crypto.subtle.digest("SHA-256", enc.encode(s)))].map((b) => b.toString(16).padStart(2, "0")).join("");
}
export async function sha256b64u(s: string) { return b64u(new Uint8Array(await crypto.subtle.digest("SHA-256", enc.encode(s)))); }

export async function hmac(key: string, s: string): Promise<string> {
  const k = await crypto.subtle.importKey("raw", enc.encode(key), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  return b64u(new Uint8Array(await crypto.subtle.sign("HMAC", k, enc.encode(s))));
}

export function safeEqual(a: string, b: string) {
  const x = enc.encode(a), y = enc.encode(b);
  return x.length === y.length && timingSafeEqual(x, y);
}

/** Kode pemulihan yang mudah disalin: 5 kelompok 4 huruf/angka (100 bit), tanpa karakter yang mirip. */
export function recoveryCode(): string {
  const A = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789";
  const c = [...crypto.getRandomValues(new Uint8Array(20))].map((b) => A[b % 32]).join("");
  return c.match(/.{4}/g)!.join("-");
}
export const normalizeRecovery = (s: string) => s.toUpperCase().replace(/[^A-Z0-9]/g, "");
