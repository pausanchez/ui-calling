import { Pool } from "pg";

/**
 * One `pg` pool per instance, from DATABASE_URL: any Postgres (Neon, a local server). Tables are created on first
 * use. Serverless functions open and close often: use the provider's pooled address (Neon's `-pooler` host).
 */
const url = (process.env.DATABASE_URL ?? "")
  // Pasted with quotes into a host's settings, the quotes become part of the value.
  .replace(/^["']|["']$/g, "")
  // A Prisma flag: node-postgres would send it to the server as a setting and fail.
  .replace(/([?&])pgbouncer=true(&|$)/, (_, sep, end) => (end ? sep : ""));

if (!url && process.env.NEXT_PHASE !== "phase-production-build") console.warn("[try] DATABASE_URL isn't set: every request will fail");

const local = /@(localhost|127\.0\.0\.1)[:/]/.test(url);

// In development it survives hot reloads on globalThis.
const g = globalThis as unknown as { tryPool?: Pool };
export const pool =
  g.tryPool ??
  new Pool({
    connectionString: url,
    // Hosted Postgres: TLS with the certificate checked. A local server usually has none.
    ssl: local ? undefined : true,
    max: 3,
    // A frozen serverless instance thaws with dead sockets: don't keep idle ones long.
    idleTimeoutMillis: 5_000,
  });
// An idle connection the server closed (a database scaling to zero) emits this; unheard, it would crash the instance.
pool.on("error", (err) => console.error("[try] idle Postgres connection failed", err.message));
if (process.env.NODE_ENV !== "production") g.tryPool = pool;
