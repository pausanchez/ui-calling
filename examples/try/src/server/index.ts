import { attachDatabasePool, waitUntil } from "@vercel/functions";
import { createDemo } from "./demo";
import { pool } from "./pool";

/**
 * The demo for the Next.js routes: Postgres from DATABASE_URL, links on this deployment's address, and woken turns
 * kept alive with `waitUntil` (outside Vercel it just lets the promise run).
 */
// Vercel closes the pool's idle connections before it suspends the instance.
attachDatabasePool(pool);

export const demo = createDemo({ db: pool, baseUrl: publicUrl(), keepAlive: waitUntil, cronSecret: process.env.CRON_SECRET });

function publicUrl() {
  if (process.env.PUBLIC_URL) return process.env.PUBLIC_URL;
  // Vercel sets these: the production domain on production, the deployment's own address on previews.
  const host = process.env.VERCEL_ENV === "production" ? process.env.VERCEL_PROJECT_PRODUCTION_URL : process.env.VERCEL_URL;
  return host ? `https://${host}` : "http://localhost:3000";
}
