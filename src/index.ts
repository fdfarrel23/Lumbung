// Titik masuk Cloudflare Workers. Untuk Node/Docker lihat src/server.ts.
import { createApp, tick } from "./app.ts";
import type { RootEnv } from "./service.ts";
// @ts-ignore - diimpor sebagai teks oleh wrangler (rules: Text)
import index from "../public/index.html";
// @ts-ignore
import auth from "../public/auth.html";

const app = createApp({ index, auth });

export default {
  fetch: app.fetch,
  async scheduled(_event: ScheduledController, env: RootEnv, ctx: ExecutionContext) { ctx.waitUntil(tick(env)); },
} satisfies ExportedHandler<RootEnv>;
