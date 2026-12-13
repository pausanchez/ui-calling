import {
  UnknownEventError,
  findEventIn,
  payloadValues,
  type CountQuery,
  type EventKeyClaim,
  type EventMatch,
  type EventQuery,
  type ForgetFilter,
  type ForgetResult,
  type LiveState,
  type SessionCounter,
  type SessionStatus,
  type UiEvent,
  type UiFile,
  type UiSession,
  type UiStore,
} from "@ui-calling/core";

/**
 * Anything that runs a parameterized query: a `pg` Pool or Client, PGlite, or a serverless driver with the same
 * shape (Neon's `Pool`, Vercel Postgres). Only `rows` and the affected-row count are read.
 */
export type PgQueryable = {
  query(text: string, params?: unknown[]): Promise<{ rows: any[]; rowCount?: number | null; affectedRows?: number }>;
};

/**
 * Sessions, events, files and turn leases in Postgres, for several instances or hosts without a lasting disk.
 * Every method that must be atomic (the turn lease, a status move) is one statement, so it's safe on a pool shared
 * by many processes. `forget` is two, and safe to run again if the second fails.
 *
 *   import { Pool } from "pg";
 *   createUiCalling({ store: postgresStore(new Pool({ connectionString: process.env.DATABASE_URL })), ... })
 *
 * Tables are created on first use (`CREATE TABLE IF NOT EXISTS`). If your migrations own the schema, pass
 * `{ createTables: false }` and run `POSTGRES_SCHEMA` in one of them.
 */
export function postgresStore(db: PgQueryable, opts: { createTables?: boolean } = {}): UiStore & { ready: Promise<void> } {
  // Created on first use, not at import: `next build` imports route modules and shouldn't touch the database.
  let schema: Promise<void> | undefined;
  // One DO block: a single statement (drivers on the extended protocol, PGlite and some serverless ones, refuse
  // several at once) and a single transaction, so the advisory lock covers all of it. Without the lock, instances
  // starting together on an empty database race inside CREATE TABLE IF NOT EXISTS and one fails on Postgres's
  // catalog (pg_type_typname_nsp_index). A failure isn't kept: the next query tries again.
  const ready = () =>
    (schema ??=
      opts.createTables === false
        ? Promise.resolve()
        : db.query(`DO $$ BEGIN PERFORM pg_advisory_xact_lock(${SCHEMA_LOCK}); ${POSTGRES_SCHEMA} END $$`).then(
            () => undefined,
            (e) => {
              schema = undefined;
              throw e;
            },
          ));
  const q = async (text: string, params: unknown[] = []) => {
    await ready();
    return db.query(text, params);
  };
  const changed = (r: { rowCount?: number | null; affectedRows?: number }) => Number(r.rowCount ?? r.affectedRows ?? 0);
  const fileOf = (row: { data: UiFile; bytes: Uint8Array }) => ({ file: row.data, bytes: new Uint8Array(row.bytes) });

  const store: UiStore & { ready: Promise<void> } = {
    get ready() {
      return ready();
    },

    async createSession(session: UiSession, tokenHash: string) {
      await q(
        "INSERT INTO ui_sessions (id, token_hash, conversation_id, subject, status, expires_at, data) VALUES ($1, $2, $3, $4, $5, $6, $7)",
        [session.id, tokenHash, session.conversationId, session.subject, session.status, session.expiresAt, JSON.stringify(session)],
      );
    },
    // A session that `forget` is deleting, or deleted (see forget), is gone for every session method.
    async getSessionByTokenHash(tokenHash: string) {
      return (await q(`SELECT data FROM ui_sessions WHERE token_hash = $1 AND ${LIVE}`, [tokenHash])).rows[0]?.data as UiSession | undefined;
    },
    async getSession(id: string) {
      return (await q(`SELECT data FROM ui_sessions WHERE id = $1 AND ${LIVE}`, [id])).rows[0]?.data as UiSession | undefined;
    },
    // jsonb `||` merges in the database, so two instances patching different fields don't overwrite each other.
    async updateSession(id: string, patch: Partial<UiSession>) {
      await q(`UPDATE ui_sessions SET status = coalesce($2, status), data = data || $3::jsonb WHERE id = $1 AND ${LIVE}`, [id, patch.status ?? null, JSON.stringify(patch)]);
    },
    async updateSessionIf(id: string, status: SessionStatus, patch: Partial<UiSession>) {
      const r = await q(`UPDATE ui_sessions SET status = coalesce($3, status), data = data || $4::jsonb WHERE id = $1 AND status = $2 AND ${LIVE}`, [
        id,
        status,
        patch.status ?? null,
        JSON.stringify(patch),
      ]);
      return changed(r) > 0;
    },
    async mergeLive(id: string, patch: Record<string, unknown>, at: string, release: string[] = []) {
      // One statement: the row lock makes a second update at once wait, then merge into what the first wrote.
      // updateSession's `data || patch` touches only the keys it sets, so it never loses `live`.
      const r = await q(
        `UPDATE ui_sessions SET data = jsonb_set(data, '{live}', jsonb_build_object(
           'revision', coalesce((data #>> '{live,revision}')::int, 0) + 1,
           'data', (coalesce(data #> '{live,data}', '{}'::jsonb) || $2::jsonb) - $4::text[],
           'at', $3::text))
         WHERE id = $1 AND ${LIVE} RETURNING data -> 'live' AS live`,
        [id, JSON.stringify(patch), at, release],
      );
      return r.rows[0]?.live as LiveState | undefined;
    },
    async addToSession(id: string, counter: SessionCounter, by: number, max?: number) {
      // One statement: a second one at once waits for the row, then checks `max` against what the first wrote.
      const r = await q(
        `UPDATE ui_sessions SET data = jsonb_set(data, ARRAY[$2::text], to_jsonb(coalesce((data ->> $2)::int, 0) + $3::int))
         WHERE id = $1 AND ${LIVE} AND ($4::int IS NULL OR coalesce((data ->> $2)::int, 0) + $3::int <= $4::int)
         RETURNING (data ->> $2)::int AS n`,
        [id, counter, by, max ?? null],
      );
      return r.rows.length ? Number(r.rows[0].n) : undefined;
    },
    async listSessions({ status, conversationId, subject }: { status?: SessionStatus; conversationId?: string; subject?: string }) {
      const r = await q(
        `SELECT data FROM ui_sessions WHERE ${LIVE} AND ($1::text IS NULL OR status = $1) AND ($2::text IS NULL OR conversation_id = $2) AND ($3::text IS NULL OR subject = $3)`,
        [status ?? null, conversationId ?? null, subject ?? null],
      );
      return r.rows.map((row) => row.data as UiSession);
    },

    // Events keep their JSON as written (json, not jsonb), so the payload's key order reaches the agent unchanged.
    // `seq` is taken at insert, but commits may land in another order: one numbered 10 that commits after 11 would
    // be skipped by a reader that caught up in between. So a conversation's inserts take turns, each holding its
    // conversation's lock until it commits, and take their number only once they hold it: within a conversation,
    // `seq` order is commit order. Other conversations don't wait.
    // Not for a session `forget` deleted (notForgotten), like files and keys: an action that ends after it stores
    // nothing (UIC-133).
    async appendEvent(event: UiEvent) {
      await q(
        `INSERT INTO ui_events (id, session_id, conversation_id, kind, wake, at, data)
         SELECT $1, $2, $3, $4, $5, $6, $7 FROM (SELECT pg_advisory_xact_lock(${EVENT_ORDER_LOCK}, hashtext($3))) AS turn
          WHERE ${notForgotten("$2")}`,
        [
        event.id,
        event.sessionId,
        event.conversationId,
        event.kind,
        event.wake,
        event.at,
        JSON.stringify(event),
        ],
      );
    },
    async listEvents({ conversationId, sessionId, after, limit }: EventQuery) {
      let from = 0;
      if (after !== undefined) {
        const row = (await q("SELECT seq FROM ui_events WHERE id = $1", [after])).rows[0];
        if (!row) throw new UnknownEventError(after);
        from = Number(row.seq);
      }
      const r = await q(
        `SELECT data FROM ui_events
          WHERE seq > $1 AND ($2::text IS NULL OR conversation_id = $2) AND ($3::text IS NULL OR session_id = $3)
          ORDER BY seq LIMIT $4`,
        [from, conversationId ?? null, sessionId ?? null, limit ?? null],
      );
      return r.rows.map((row) => parseJson<UiEvent>(row.data));
    },
    async countEvents({ sessionId, kind, wake, since }: CountQuery) {
      const r = await q(
        `SELECT count(*) AS n FROM ui_events
          WHERE session_id = $1 AND ($2::text IS NULL OR kind = $2) AND ($3::boolean IS NULL OR wake = $3) AND ($4::text IS NULL OR at >= $4)`,
        [sessionId, kind ?? null, wake ?? null, since ?? null],
      );
      return Number(r.rows[0].n);
    },
    async findEvent(m: EventMatch) {
      // Postgres's text can't hold a NUL or a lone surrogate. A query with one reads the log. An event with one stored
      // (escaped in its JSON) makes json operators fail, and inside a transaction that error would end it: such an event
      // skips them and counts as a match, and when it's the one found, the log answers instead.
      const fromLog = async () => findEventIn(await store.listEvents({ sessionId: m.sessionId }), m);
      if (!fitsText(m)) return fromLog();
      const params: unknown[] = [];
      const p = (v: unknown) => `$${params.push(v)}`;
      const where = [`session_id = ${p(m.sessionId)}`];
      const anyOf = (expr: string, want: string | string[] | undefined) => {
        if (want === undefined) return true;
        const list = typeof want === "string" ? [want] : want;
        if (!list.length) return false;
        where.push(`${expr} = ANY(${p(list)}::text[])`);
        return true;
      };
      if (m.id !== undefined) where.push(`id = ${p(m.id)}`);
      const columns = where.length;
      if (!anyOf("data ->> 'type'", m.type)) return undefined;
      const typed = where.splice(columns);
      if (!anyOf("kind", m.kind)) return undefined;
      if (m.wake !== undefined) where.push(`wake = ${p(m.wake)}::boolean`);
      if (m.since !== undefined) where.push(`at >= ${p(m.since)}::text`);
      if (m.after !== undefined) {
        const row = (await q("SELECT seq FROM ui_events WHERE id = $1 AND session_id = $2", [m.after, m.sessionId])).rows[0];
        if (!row) throw new UnknownEventError(m.after);
        where.push(`seq > ${p(String(row.seq))}::bigint`);
      }
      const json = [...typed];
      const fields = Object.entries(m.payload ?? {});
      if (fields.length) json.push("json_typeof(data -> 'payload') = 'object'");
      for (const [key, want] of fields) {
        // -> with the key as a parameter: a key with a dot or a quote is a field name. json_typeof keeps JSON's types
        // apart; CASE, so a string is never cast to a number.
        const field = `(data -> 'payload' -> ${p(key)}::text)`;
        // One array parameter per JSON type, so a long list needs no more parameters than a short one.
        const values = payloadValues(want);
        if (!values.length) return undefined;
        const texts = values.filter((v) => typeof v === "string");
        const numbers = values.filter((v) => typeof v === "number").map(String);
        const alts: string[] = [];
        if (texts.length) alts.push(`(json_typeof(${field}) = 'string' AND ${field} #>> '{}' = ANY(${p(texts)}::text[]))`);
        if (numbers.length)
          alts.push(`(CASE WHEN json_typeof(${field}) = 'number' THEN ${field}::text::numeric = ANY(${p(numbers)}::numeric[]) ELSE false END)`);
        for (const b of [true, false]) if (values.includes(b)) alts.push(`(json_typeof(${field}) = 'boolean' AND ${field}::text = '${b}')`);
        json.push(`(${alts.join(" OR ")})`);
      }
      const risky = `data::text ~ ${p(ESCAPED_OUTSIDE_TEXT)}`;
      // CASE, so the json operators never run on a risky event.
      if (json.length) where.push(`(CASE WHEN ${risky} THEN true ELSE ${json.join(" AND ")} END)`);
      const r = await q(
        `SELECT data, ${risky} AS risky FROM ui_events WHERE ${where.join(" AND ")} ORDER BY seq ${m.last ? "DESC" : "ASC"} LIMIT 1`,
        params,
      );
      const row = r.rows[0];
      if (row?.risky) return fromLog();
      return row ? parseJson<UiEvent>(row.data) : undefined;
    },

    // Bytes in a bytea column: fine for photos and documents. For large files, implement these four on object storage.
    async putFile(file: UiFile, bytes: Uint8Array) {
      await q(`INSERT INTO ui_files (id, session_id, data, bytes) SELECT $1, $2, $3, $4 WHERE ${notForgotten("$2")}`, [file.id, file.sessionId, JSON.stringify(file), bytes]);
    },
    async getFile(id: string) {
      const row = (await q("SELECT data, bytes FROM ui_files WHERE id = $1", [id])).rows[0];
      return row ? fileOf(row) : undefined;
    },
    async listFiles(sessionId: string) {
      return (await q("SELECT data FROM ui_files WHERE session_id = $1 ORDER BY seq", [sessionId])).rows.map((row) => row.data as UiFile);
    },
    async deleteFile(id: string) {
      await q("DELETE FROM ui_files WHERE id = $1", [id]);
    },
    async fileExists(id: string) {
      return (await q("SELECT 1 FROM ui_files WHERE id = $1", [id])).rows.length > 0;
    },

    // A pool may run each query on a different connection, so BEGIN … COMMIT across calls wouldn't hold. So, two
    // statements. The first marks the sessions FORGETTING, once the writes that hold their row (notForgotten) commit:
    // from then on no write stores anything for them. The second, which reads after those commits, deletes all they
    // have and leaves of each session only its ID, FORGOTTEN, so a write that ends later is refused too (UIC-133);
    // it also deletes those older than FORGOTTEN_KEEP_MS. If it fails, the sessions stay marked: their links no longer
    // open, their events and files are still there, and forget with the same filter finds them again.
    async forget(filter: ForgetFilter): Promise<ForgetResult> {
      const [where, value] =
        "conversationId" in filter
          ? ["conversation_id = $1", filter.conversationId]
          : "subject" in filter
            ? ["subject = $1", filter.subject]
            : ["expires_at < $1", filter.expiredBefore];
      // FOR UPDATE, which a write's FOR KEY SHARE waits for (and the mark's own UPDATE alone doesn't take).
      const marked = await q(
        `UPDATE ui_sessions SET status = '${FORGETTING}'
          WHERE id IN (SELECT id FROM ui_sessions WHERE (${where}) AND status <> '${FORGOTTEN}' FOR UPDATE) RETURNING id`,
        [value],
      );
      const ids = marked.rows.map((row) => row.id as string);
      if (!ids.length) return { sessions: 0, events: 0, files: 0 };
      const now = Date.now();
      const r = await q(
        `WITH s AS (UPDATE ui_sessions SET status = '${FORGOTTEN}', token_hash = '${FORGOTTEN}:' || id, conversation_id = '', subject = '',
                      expires_at = $2, data = '{}'::jsonb
                     WHERE id = ANY($1::text[]) AND status = '${FORGETTING}' RETURNING id),
              e AS (DELETE FROM ui_events WHERE session_id = ANY($1::text[]) RETURNING 1),
              f AS (DELETE FROM ui_files WHERE session_id = ANY($1::text[]) RETURNING 1),
              k AS (DELETE FROM ui_event_keys WHERE session_id = ANY($1::text[])),
              old AS (DELETE FROM ui_sessions WHERE status = '${FORGOTTEN}' AND expires_at < $3)
         SELECT (SELECT count(*) FROM s) AS sessions, (SELECT count(*) FROM e) AS events, (SELECT count(*) FROM f) AS files`,
        [ids, new Date(now).toISOString(), new Date(now - FORGOTTEN_KEEP_MS).toISOString()],
      );
      const row = r.rows[0];
      return { sessions: Number(row.sessions), events: Number(row.events), files: Number(row.files) };
    },

    // One statement claims the key: when it's new, or when a claim that never finished went stale. An upsert that
    // updates nothing returns no row, so what holds the key is read after.
    // Until a key is done, event_id keeps the claim's holder: no new column, so tables made before holders still work.
    async claimEventKey(sessionId: string, key: string, staleMs: number, holder?: string): Promise<EventKeyClaim> {
      const r = await q(
        `INSERT INTO ui_event_keys (session_id, key, claimed_at, event_id) SELECT $1, $2, now(), $4 WHERE ${notForgotten("$1")}
         ON CONFLICT (session_id, key) DO UPDATE SET claimed_at = excluded.claimed_at, event_id = excluded.event_id
         WHERE NOT ui_event_keys.done
           AND (ui_event_keys.claimed_at <= now() - $3 * interval '1 millisecond' OR ui_event_keys.event_id = excluded.event_id)
         RETURNING 1`,
        [sessionId, key, staleMs, holder ?? null],
      );
      if (r.rows.length) return { status: "claimed" };
      const row = (await q("SELECT done, event_id FROM ui_event_keys WHERE session_id = $1 AND key = $2", [sessionId, key])).rows[0];
      // None when another instance freed it just now (the next retry gets it), or when its session is gone.
      return row?.done ? { status: "done", ...(row.event_id ? { eventId: row.event_id } : {}) } : { status: "running" };
    },
    async finishEventKey(sessionId: string, key: string, eventId: string | undefined) {
      await q(
        `INSERT INTO ui_event_keys (session_id, key, claimed_at, done, event_id) SELECT $1, $2, now(), true, $3 WHERE ${notForgotten("$1")}
         ON CONFLICT (session_id, key) DO UPDATE SET done = true, event_id = excluded.event_id`,
        [sessionId, key, eventId ?? null],
      );
    },
    async releaseEventKey(sessionId: string, key: string, holder?: string) {
      await q("DELETE FROM ui_event_keys WHERE session_id = $1 AND key = $2 AND NOT done AND ($3::text IS NULL OR event_id IS NULL OR event_id = $3)", [sessionId, key, holder ?? null]);
    },

    // The database's clock, not each instance's: leases mean the same thing on every machine.
    async acquireTurn(conversationId: string, holder: string, ttlMs: number) {
      const r = await q(
        `INSERT INTO ui_turns (conversation_id, holder, expires_at) VALUES ($1, $2, now() + $3 * interval '1 millisecond')
         ON CONFLICT (conversation_id) DO UPDATE SET holder = excluded.holder, expires_at = excluded.expires_at
         WHERE ui_turns.expires_at <= now() OR ui_turns.holder = excluded.holder
         RETURNING 1`,
        [conversationId, holder, ttlMs],
      );
      return r.rows.length > 0;
    },
    async releaseTurn(conversationId: string, holder: string) {
      await q("DELETE FROM ui_turns WHERE conversation_id = $1 AND holder = $2", [conversationId, holder]);
    },
  };
  return store;
}

/**
 * A NUL or a lone surrogate, escaped in an event's JSON (\u0000, \ud800…), which json operators can't turn into text.
 * Also an escaped backslash before "u0000", and surrogate pairs another writer escaped: those only read the log for nothing.
 */
const ESCAPED_OUTSIDE_TEXT = "\\\\u(0000|[dD][89a-fA-F])";

/** Whether every string in a findEvent query fits in Postgres's text: no NUL, no lone surrogate. */
function fitsText(m: EventMatch): boolean {
  const strings = [m.sessionId, m.id, m.since, m.after, m.type, m.kind, Object.entries(m.payload ?? {})].flat(3);
  return strings.every((v) => typeof v !== "string" || (v.isWellFormed() && !v.includes("\0")));
}

// Drivers return json columns parsed, except where a type parser is turned off: accept both.
function parseJson<T>(value: unknown): T {
  return (typeof value === "string" ? JSON.parse(value) : value) as T;
}

/** The statuses `forget` gives the sessions it's deleting, then deleted (see forget). Neither is a session any more. */
const FORGETTING = "ui-calling:forgetting";
const FORGOTTEN = "ui-calling:forgotten";
/** How long a forgotten session's ID is kept, to refuse what an action that was running then writes when it ends. */
const FORGOTTEN_KEEP_MS = 24 * 60 * 60 * 1000;
const LIVE = `status NOT IN ('${FORGETTING}', '${FORGOTTEN}')`;
/**
 * The condition of an insert of a session's event, file or key, its ID the parameter `id`: that `forget` isn't
 * deleting the session and didn't delete it. A session this table never had (a store that keeps sessions elsewhere)
 * isn't refused. FOR KEY SHARE holds the session's row until the insert commits, so forget's mark (FOR UPDATE) waits
 * for it; an insert that comes during the mark waits for it, and Postgres reads the row again as the mark left it.
 * OFFSET 0 keeps the planner from moving the status check under the lock: it would then lock only a forgotten row.
 */
const notForgotten = (id: string) =>
  `NOT EXISTS (SELECT 1 FROM (SELECT status FROM ui_sessions WHERE id = ${id} FOR KEY SHARE OFFSET 0) AS s WHERE s.status IN ('${FORGETTING}', '${FORGOTTEN}'))`;

// Any fixed number: instances creating the tables take this lock, so they do it one after another.
const SCHEMA_LOCK = 7_301_966_412;
// Another fixed number, the first half of a two-number lock whose second half is the conversation's hash: a
// conversation's event inserts take it one after another (two-number locks never meet one-number ones).
const EVENT_ORDER_LOCK = 730_196_641;

/** The tables `postgresStore` uses, for your migrations when you pass `{ createTables: false }`. Safe to run twice. */
export const POSTGRES_SCHEMA = `
CREATE TABLE IF NOT EXISTS ui_sessions (
  id text PRIMARY KEY,
  token_hash text NOT NULL UNIQUE,
  conversation_id text NOT NULL,
  subject text NOT NULL,
  status text NOT NULL,
  expires_at text NOT NULL,
  data jsonb NOT NULL
);
CREATE INDEX IF NOT EXISTS ui_sessions_status ON ui_sessions (status);
CREATE INDEX IF NOT EXISTS ui_sessions_conversation ON ui_sessions (conversation_id);
CREATE INDEX IF NOT EXISTS ui_sessions_subject ON ui_sessions (subject);
CREATE INDEX IF NOT EXISTS ui_sessions_expires ON ui_sessions (expires_at);
CREATE TABLE IF NOT EXISTS ui_events (
  seq bigserial PRIMARY KEY,
  id text NOT NULL UNIQUE,
  session_id text NOT NULL,
  conversation_id text NOT NULL,
  kind text NOT NULL,
  wake boolean NOT NULL,
  at text NOT NULL,
  data json NOT NULL
);
CREATE INDEX IF NOT EXISTS ui_events_session ON ui_events (session_id, seq);
CREATE INDEX IF NOT EXISTS ui_events_conversation ON ui_events (conversation_id, seq);
CREATE TABLE IF NOT EXISTS ui_files (
  seq bigserial PRIMARY KEY,
  id text NOT NULL UNIQUE,
  session_id text NOT NULL,
  data jsonb NOT NULL,
  bytes bytea NOT NULL
);
CREATE INDEX IF NOT EXISTS ui_files_session ON ui_files (session_id, seq);
CREATE TABLE IF NOT EXISTS ui_event_keys (
  session_id text NOT NULL,
  key text NOT NULL,
  done boolean NOT NULL DEFAULT false,
  event_id text,
  claimed_at timestamptz NOT NULL,
  PRIMARY KEY (session_id, key)
);
CREATE TABLE IF NOT EXISTS ui_turns (
  conversation_id text PRIMARY KEY,
  holder text NOT NULL,
  expires_at timestamptz NOT NULL
);
`;
