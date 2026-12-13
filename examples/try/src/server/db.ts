/**
 * What the demo needs from Postgres: one `query`. A `pg` Pool has it (production, `next dev`), and so does PGlite
 * (the tests), so the same code runs on both.
 */
export type Db = { query(text: string, params?: unknown[]): Promise<{ rows: any[] }> };
