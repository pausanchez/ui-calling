import { serve } from "@hono/node-server";
import { Hono } from "hono";
import { uiCallingRoutes } from "@ui-calling/server";
import { ui } from "__UI_IMPORT__";

/**
 * Your API server. In development Vite proxies /api here (vite.config), so the screens and the CLI reach it at
 * your Vite address. Add your agent's routes (chat, webhook) next to ui-calling's.
 * `npm run dev` runs it with Vite (uiCallingApi in vite.config) and restarts it when you change it; `npm run dev:api` runs it alone.
 */
// strict: false: a proxy or host that adds a trailing slash still reaches the routes.
const app = new Hono({ strict: false });

// The screens' API. In development also the routes `npx ui-calling link` and `events` use (they need this machine's dev key).
app.route("/api/ui", uiCallingRoutes(ui, { dev: process.env.NODE_ENV !== "production" }));

const port = Number(process.env.API_PORT ?? __API_PORT__);
serve({ fetch: app.fetch, port }, () => console.log(`API on http://localhost:${port}`));
