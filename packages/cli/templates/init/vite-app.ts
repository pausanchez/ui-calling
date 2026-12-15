import { Hono } from "hono";
import { uiCallingRoutes } from "@ui-calling/server";
import { ui } from "__UI_IMPORT__";

/**
 * Your API. In development `npm run dev` serves it inside Vite (uiCallingApi in vite.config), reloaded when you change
 * it; `npm run dev:api` runs it alone (index.ts), as in production. Add your agent's routes (chat, webhook) next to
 * ui-calling's.
 */
// strict: false: a proxy or host that adds a trailing slash still reaches the routes.
export const app = new Hono({ strict: false });

// The screens' API. In development also the routes `npx ui-calling link` and `events` use (they need this machine's dev key).
app.route("/api/ui", uiCallingRoutes(ui, { dev: process.env.NODE_ENV !== "production" }));
