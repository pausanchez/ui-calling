import { serve } from "@hono/node-server";
import { app } from "__APP_IMPORT__";

/** Your API on its own port (`npm run dev:api`, or in production). In development `npm run dev` serves app.ts inside Vite. */
const port = Number(process.env.API_PORT ?? __API_PORT__);
serve({ fetch: app.fetch, port }, () => console.log(`API on http://localhost:${port}`));
