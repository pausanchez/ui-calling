import { serve } from "@hono/node-server";
import { MODE } from "./agent";
import { app } from "./app";
import { PUBLIC_URL } from "./ui";
import { checkWhatsApp } from "./whatsapp-setup";

// DEMO_API_PORT lets a second copy run beside a dev server (the e2e tests do; see playwright.config.ts).
const port = Number(process.env.DEMO_API_PORT ?? 8787);
serve({ fetch: app.fetch, port }, () => {
  console.log(`ui-calling demo API on http://localhost:${port} · agent: ${MODE} · links: ${PUBLIC_URL}/s/…`);
  // tunnel.ts runs its own check once it has pointed the webhook here.
  if (process.env.DEMO_WHATSAPP_CHECK !== "0") void checkWhatsApp(PUBLIC_URL).then((lines) => lines.forEach((l) => console.log(l)));
});
