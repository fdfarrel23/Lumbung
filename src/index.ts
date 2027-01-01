// Titik masuk Cloudflare Workers. Untuk Node/Docker lihat src/server.ts.
import { DurableObject } from "cloudflare:workers";
import { createApp, tick } from "./app.ts";
import { deriveLocal } from "./crypto.ts";
import type { RootEnv } from "./service.ts";
// @ts-ignore - diimpor sebagai teks oleh wrangler (rules: Text)
import index from "../public/index.html";
// @ts-ignore
import auth from "../public/auth.html";

/** Menghitung hash kata sandi di luar batas CPU request. Tidak menyimpan apa pun. */
export class PasswordHasher extends DurableObject {
  derive(pw: string, salt: Uint8Array, n: number, r: number, p: number) { return deriveLocal(pw, salt, n, r, p); }
}

const app = createApp({ index, auth });

export default {
  fetch: app.fetch,
  async scheduled(_event: ScheduledController, env: RootEnv, ctx: ExecutionContext) { ctx.waitUntil(tick(env)); },
} satisfies ExportedHandler<RootEnv>;
