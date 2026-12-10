// A real Postgres server for the tests that need two connections at once (PGlite is one connection). Only when
// TEST_DATABASE_URL is set, as in CI: `npm test` without it skips them and needs no server. Not DATABASE_URL, so a
// shell pointed at an app's own database never runs tests against it. Each `database()` is a fresh schema, dropped
// at `close()`, so runs never see each other's rows.
import { randomUUID } from "node:crypto";
import { Pool } from "pg";

export const testDatabaseUrl = process.env.TEST_DATABASE_URL || undefined;

export function pgServer(url: string) {
  const pools: Pool[] = [];
  const schemas: string[] = [];
  const admin = new Pool({ connectionString: url, max: 1 });
  return {
    /** A new empty schema, and a way to open as many pools on it as there are instances. */
    async database() {
      const schema = `t_${randomUUID().replaceAll("-", "")}`;
      await admin.query(`CREATE SCHEMA ${schema}`);
      schemas.push(schema);
      return {
        pool() {
          // Idle connections close soon (pg waits 10 s): a server takes 100, and quick tests with their own pools pass that.
          const p = new Pool({ connectionString: url, options: `-c search_path=${schema}`, max: 4, idleTimeoutMillis: 200 });
          pools.push(p);
          return p;
        },
      };
    },
    async close() {
      await Promise.all(pools.map((p) => p.end()));
      for (const s of schemas) await admin.query(`DROP SCHEMA ${s} CASCADE`);
      await admin.end();
    },
  };
}
