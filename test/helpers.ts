import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { createApp } from "../src/app.ts";
import { leadingZeroBits } from "../src/captcha.ts";
import { migrate, openDatabase } from "../src/sqlite.ts";
import type { RootEnv } from "../src/service.ts";

const sha256 = (x: string) => createHash("sha256").update(x).digest("hex");
export const ORIGIN = "https://lumbung.test";
export function setup(extra: Partial<RootEnv> = {}) {
  const { raw, d1 } = openDatabase(":memory:");
  migrate(raw, new URL("../migrations", import.meta.url).pathname);
  const env: RootEnv = { DB: d1, ...extra };
  const app = createApp({ index: "<title>app</title>", auth: "<title>masuk</title>" });
  return { raw, env, app };
}
type S = ReturnType<typeof setup>;

export class Client {
  jar = new Map<string, string>(); s: S; ip: string;
  constructor(s: S, ip = "10.0.0.1") { this.s = s; this.ip = ip; }
  async req(method: string, path: string, body?: unknown, headers: Record<string, string> = {}) {
    const res = await this.s.app.fetch(new Request(ORIGIN + path, {
      method, redirect: "manual", body: body === undefined ? undefined : JSON.stringify(body),
      headers: { "cf-connecting-ip": this.ip, origin: ORIGIN, cookie: [...this.jar].map(([k, v]) => `${k}=${v}`).join("; "), ...(body === undefined ? {} : { "content-type": "application/json" }), ...headers },
    }), this.s.env);
    for (const c of res.headers.getSetCookie()) { const [k, v] = c.split(";")[0].split("="); if (v) this.jar.set(k, v); else this.jar.delete(k); }
    const text = await res.text();
    let json: any = null; try { json = JSON.parse(text); } catch { /* halaman HTML */ }
    return { status: res.status, json, text, headers: res.headers };
  }
  async captcha() {
    const { challenge, difficulty } = (await this.req("GET", "/auth/challenge")).json;
    for (let n = 0; ; n++) if (leadingZeroBits(sha256(`${challenge}.${n}`)) >= difficulty) return `${challenge}.${n}`;
  }
  async register(username: string, password = "padi-kuning-sawah-7") {
    return this.req("POST", "/auth/register", { username, password, captcha: await this.captcha() });
  }
}
export const html = (f: string) => readFileSync(new URL("../public/" + f, import.meta.url), "utf8");
