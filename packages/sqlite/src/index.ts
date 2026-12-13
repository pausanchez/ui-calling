import { mkdirSync } from "node:fs";
import { dirname } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { UnknownEventError, addWithin, findEventIn, payloadValues, matchesForget, mergeLive, type CountQuery, type EventKeyClaim, type EventMatch, type EventQuery, type ForgetFilter, type SessionCounter, type SessionStatus, type UiEvent, type UiFile, type UiSession, type UiStore } from "@ui-calling/core";

/**
 * Sessions and events in a SQLite file, on Node's built-in `node:sqlite`: nothing to install, nothing
 * to run. Links and the agent's context survive restarts and deploys on the same machine.
 *
 *   createUiCalling({ store: sqliteStore(), ... })   // see DEFAULT_PATH
 *
 * Needs a writable disk that outlives the process. On serverless platforms (e.g. Vercel functions)
 * use a hosted database instead: implement `UiStore` for it.
 *
 * `store.db` is the open `DatabaseSync`: keep your own tables (drafts, mock data) next to ui-calling's.
 */
export function sqliteStore(path = DEFAULT_PATH()): SqliteStore {
  // Opened on first use, not on import: `next build` imports route modules to collect page data, and would
  // otherwise create the production database in the project (or a Docker build layer) every time.
  let opened: SqliteStore | undefined;
  const get = () => (opened ??= open(path));
  const lazy =
    <K extends keyof UiStore>(key: K) =>
    (...args: unknown[]) =>
      (get()[key] as (...a: unknown[]) => unknown)(...args);
  return {
    get db() {
      return get().db;
    },
    close: () => opened?.close(),
    createSession: lazy("createSession"),
    getSessionByTokenHash: lazy("getSessionByTokenHash"),
    getSession: lazy("getSession"),
    updateSession: lazy("updateSession"),
    updateSessionIf: lazy("updateSessionIf"),
    mergeLive: lazy("mergeLive"),
    addToSession: lazy("addToSession"),
    appendEvent: lazy("appendEvent"),
    listEvents: lazy("listEvents"),
    countEvents: lazy("countEvents"),
    findEvent: lazy("findEvent"),
    listSessions: lazy("listSessions"),
    putFile: lazy("putFile"),
    getFile: lazy("getFile"),
    listFiles: lazy("listFiles"),
    deleteFile: lazy("deleteFile"),
    fileExists: lazy("fileExists"),
    forget: lazy("forget"),
    claimEventKey: lazy("claimEventKey"),
    finishEventKey: lazy("finishEventKey"),
    releaseEventKey: lazy("releaseEventKey"),
    acquireTurn: lazy("acquireTurn"),
    releaseTurn: lazy("releaseTurn"),
  } as SqliteStore;
}

export type SqliteStore = UiStore & { db: DatabaseSync; close(): void };

/**
 * `UI_CALLING_DB` when set (a test's own file, or `:memory:`). Otherwise `.ui-calling/ui-calling.db` in production,
 * and in development `node_modules/.cache/ui-calling/`: Next's dev server watches the whole project, and a database
 * inside it reloads the page on every event the screen records, so the screen never finishes loading. Dev servers
 * ignore `node_modules`.
 */
function DEFAULT_PATH() {
  if (process.env.UI_CALLING_DB) return process.env.UI_CALLING_DB;
  return process.env.NODE_ENV === "production" ? ".ui-calling/ui-calling.db" : "node_modules/.cache/ui-calling/ui-calling.db";
}

/** A session `forget` deleted keeps its row, with only its ID, for this long (see forget). */
const FORGOTTEN_KEEP_MS = 24 * 60 * 60 * 1000;
const FORGOTTEN = "ui-calling:forgotten";
const LIVE = `status <> '${FORGOTTEN}'`;
/** That forget didn't delete the session whose ID is the last parameter. A session this file never had isn't refused. */
const NOT_FORGOTTEN = `NOT EXISTS (SELECT 1 FROM ui_sessions WHERE id = ? AND status = '${FORGOTTEN}')`;

/** How long a read-then-write waits for another process holding the file's write lock. */
const WRITE_WAIT_MS = 30_000;
// SQLITE_BUSY and its extended codes (BUSY_RECOVERY, BUSY_SNAPSHOT, …).
const isBusy = (err: unknown) => ((err as { errcode?: number }).errcode ?? 0) % 256 === 5;

function open(path: string) {
  if (path !== ":memory:") mkdirSync(dirname(path), { recursive: true });
  const db = new DatabaseSync(path);
  db.exec(`
    PRAGMA journal_mode = WAL;
    -- Several processes can share the file (turn leases are for that): wait for a writer instead of failing.
    PRAGMA busy_timeout = 5000;
    CREATE TABLE IF NOT EXISTS ui_sessions (
      id TEXT PRIMARY KEY,
      token_hash TEXT NOT NULL UNIQUE,
      conversation_id TEXT NOT NULL,
      status TEXT NOT NULL,
      json TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS ui_sessions_status ON ui_sessions (status);
    CREATE INDEX IF NOT EXISTS ui_sessions_conversation ON ui_sessions (conversation_id);
    -- An expression index: no new column, so a database made before it needs no migration (deleteFile's lookup).
    CREATE INDEX IF NOT EXISTS ui_sessions_subject ON ui_sessions (json_extract(json, '$.subject'));
    CREATE TABLE IF NOT EXISTS ui_events (
      seq INTEGER PRIMARY KEY AUTOINCREMENT,
      id TEXT NOT NULL UNIQUE,
      session_id TEXT NOT NULL,
      conversation_id TEXT NOT NULL,
      json TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS ui_events_session ON ui_events (session_id, seq);
    CREATE INDEX IF NOT EXISTS ui_events_conversation ON ui_events (conversation_id, seq);
    CREATE TABLE IF NOT EXISTS ui_files (
      seq INTEGER PRIMARY KEY AUTOINCREMENT,
      id TEXT NOT NULL UNIQUE,
      session_id TEXT NOT NULL,
      json TEXT NOT NULL,
      bytes BLOB NOT NULL
    );
    CREATE INDEX IF NOT EXISTS ui_files_session ON ui_files (session_id, seq);
    CREATE TABLE IF NOT EXISTS ui_event_keys (
      session_id TEXT NOT NULL,
      key TEXT NOT NULL,
      done INTEGER NOT NULL DEFAULT 0,
      event_id TEXT,
      claimed_at INTEGER NOT NULL,
      PRIMARY KEY (session_id, key)
    );
    CREATE TABLE IF NOT EXISTS ui_turns (
      conversation_id TEXT PRIMARY KEY,
      holder TEXT NOT NULL,
      expires_at INTEGER NOT NULL
    );
  `);

  const q = {
    busyTimeout: db.prepare("PRAGMA busy_timeout"),
    insertSession: db.prepare("INSERT INTO ui_sessions (id, token_hash, conversation_id, status, json) VALUES (?, ?, ?, ?, ?)"),
    // A forgotten session (see forget) is a row with only its ID: no session for any of these.
    byToken: db.prepare(`SELECT json FROM ui_sessions WHERE token_hash = ? AND ${LIVE}`),
    byId: db.prepare(`SELECT json FROM ui_sessions WHERE id = ? AND ${LIVE}`),
    updateSession: db.prepare("UPDATE ui_sessions SET status = ?, json = ? WHERE id = ?"),
    // One statement, so two processes can't both make the same move: the status check and the write happen together.
    // json_patch merges into the stored JSON, so a field another process wrote meanwhile isn't lost.
    updateSessionIf: db.prepare("UPDATE ui_sessions SET status = ?, json = json_patch(json, ?) WHERE id = ? AND status = ?"),
    sessionsByStatus: db.prepare(`SELECT json FROM ui_sessions WHERE status = ? AND ${LIVE}`),
    allSessions: db.prepare(`SELECT json FROM ui_sessions WHERE ${LIVE}`),
    sessionsOfConversation: db.prepare(`SELECT json FROM ui_sessions WHERE conversation_id = ? AND ${LIVE}`),
    sessionsOfSubject: db.prepare(`SELECT json FROM ui_sessions WHERE json_extract(json, '$.subject') = ? AND ${LIVE}`),
    // Event, file and key writes store nothing for a session that forget deleted: an action or upload still running
    // then ends after it (UIC-133). One statement each, so a forget in another process lands wholly before or after.
    insertEvent: db.prepare(`INSERT INTO ui_events (id, session_id, conversation_id, json) SELECT ?, ?, ?, ? WHERE ${NOT_FORGOTTEN}`),
    seqOf: db.prepare("SELECT seq FROM ui_events WHERE id = ?"),
    seqInSession: db.prepare("SELECT seq FROM ui_events WHERE id = ? AND session_id = ?"),
    // Plain ?, each value twice: before Node 22.20 and 24.7, node:sqlite takes a numbered ?2 for a named parameter.
    countEvents: db.prepare(`
      SELECT count(*) AS n FROM ui_events WHERE session_id = ?
        AND (? IS NULL OR json_extract(json, '$.kind') = ?)
        AND (? IS NULL OR json_extract(json, '$.wake') = ?)
        AND (? IS NULL OR json_extract(json, '$.at') >= ?)`),
    insertFile: db.prepare(`INSERT INTO ui_files (id, session_id, json, bytes) SELECT ?, ?, ?, ? WHERE ${NOT_FORGOTTEN}`),
    fileById: db.prepare("SELECT json, bytes FROM ui_files WHERE id = ?"),
    filesBySession: db.prepare("SELECT json FROM ui_files WHERE session_id = ? ORDER BY seq"),
    deleteFile: db.prepare("DELETE FROM ui_files WHERE id = ?"),
    fileExists: db.prepare("SELECT 1 FROM ui_files WHERE id = ?"),
    deleteEventsOf: db.prepare("DELETE FROM ui_events WHERE session_id = ?"),
    deleteFilesOf: db.prepare("DELETE FROM ui_files WHERE session_id = ?"),
    // What's left of a forgotten session: its ID, to refuse what an action that was running writes when it ends.
    forgetSession: db.prepare(`UPDATE ui_sessions SET status = '${FORGOTTEN}', token_hash = '${FORGOTTEN}' || ':' || id, conversation_id = '',
      json = json_object('forgottenAt', ?) WHERE id = ? AND ${LIVE}`),
    pruneForgotten: db.prepare(`DELETE FROM ui_sessions WHERE status = '${FORGOTTEN}' AND json_extract(json, '$.forgottenAt') < ?`),
    // One statement, so two processes can't both take the lease: the update only happens if it expired or is ours.
    acquireTurn: db.prepare(`
      INSERT INTO ui_turns (conversation_id, holder, expires_at) VALUES (?, ?, ?)
      ON CONFLICT (conversation_id) DO UPDATE SET holder = excluded.holder, expires_at = excluded.expires_at
      WHERE ui_turns.expires_at <= ? OR ui_turns.holder = excluded.holder`),
    releaseTurn: db.prepare("DELETE FROM ui_turns WHERE conversation_id = ? AND holder = ?"),
    // One statement, like the lease: a key is claimed when it's new, when a claim that never finished went stale, or
    // again by its holder. Until a key is done, event_id keeps the holder: no new column, so a database made before
    // holders needs no migration.
    claimKey: db.prepare(`
      INSERT INTO ui_event_keys (session_id, key, claimed_at, event_id) SELECT ?, ?, ?, ? WHERE ${NOT_FORGOTTEN}
      ON CONFLICT (session_id, key) DO UPDATE SET claimed_at = excluded.claimed_at, event_id = excluded.event_id
      WHERE ui_event_keys.done = 0 AND (ui_event_keys.claimed_at <= ? OR ui_event_keys.event_id = excluded.event_id)`),
    keyOf: db.prepare("SELECT done, event_id FROM ui_event_keys WHERE session_id = ? AND key = ?"),
    finishKey: db.prepare(`
      INSERT INTO ui_event_keys (session_id, key, claimed_at, done, event_id) SELECT ?, ?, ?, 1, ? WHERE ${NOT_FORGOTTEN}
      ON CONFLICT (session_id, key) DO UPDATE SET done = 1, event_id = excluded.event_id`),
    releaseKey: db.prepare("DELETE FROM ui_event_keys WHERE session_id = ? AND key = ? AND done = 0 AND (? IS NULL OR event_id IS NULL OR event_id = ?)"),
    deleteKeysOf: db.prepare("DELETE FROM ui_event_keys WHERE session_id = ?"),
  };
  // One statement per combination of filters, so each query can use the (…, seq) indexes.
  const eventQueries = new Map<string, ReturnType<DatabaseSync["prepare"]>>();
  const eventQuery = (filters: string[]) => {
    const key = filters.join(",");
    if (!eventQueries.has(key)) {
      const where = filters.length ? `WHERE ${filters.map((f) => `${f} = ?`).join(" AND ")} AND seq > ?` : "WHERE seq > ?";
      eventQueries.set(key, db.prepare(`SELECT json FROM ui_events ${where} ORDER BY seq LIMIT ?`));
    }
    return eventQueries.get(key)!;
  };
  // findEvent's statements, by their SQL: a handful of shapes in practice, bounded all the same.
  const findQueries = new Map<string, ReturnType<DatabaseSync["prepare"]>>();
  const prepared = (sql: string) => {
    let stmt = findQueries.get(sql);
    if (!stmt) {
      if (findQueries.size >= 200) findQueries.clear();
      findQueries.set(sql, (stmt = db.prepare(sql)));
    }
    return stmt;
  };
  /**
   * Runs a write when no other process holds the file's write lock. While another does, it asks again between short
   * pauses, for up to WRITE_WAIT_MS: SQLite's own wait (busy_timeout) would block this whole process meanwhile, and
   * gives up after it even when the other process kept taking the lock back in turn (UIC-139). Your own busy_timeout
   * on `store.db` is kept for your queries.
   */
  const whenFree = async <T>(fn: () => T, transaction: boolean): Promise<T> => {
    const until = Date.now() + WRITE_WAIT_MS;
    for (let pause = 2; ; pause = Math.min(pause * 2, 100)) {
      const own = (q.busyTimeout.get() as { timeout: number }).timeout;
      db.exec("PRAGMA busy_timeout = 0");
      try {
        if (!transaction) return fn();
        db.exec("BEGIN IMMEDIATE");
        try {
          const out = fn();
          db.exec("COMMIT");
          return out;
        } catch (err) {
          db.exec("ROLLBACK");
          throw err;
        }
      } catch (err) {
        if (!isBusy(err) || Date.now() >= until) throw err;
      } finally {
        db.exec(`PRAGMA busy_timeout = ${own}`);
      }
      await new Promise((r) => setTimeout(r, pause / 2 + Math.random() * pause));
    }
  };
  /** A read then a write as one step. IMMEDIATE takes the write lock before reading, so another process sharing the
   * file can't write in between (and lose this write, or have it lose theirs). */
  const atomic = <T>(fn: () => T) => whenFree(fn, true);
  const write = <T>(fn: () => T) => whenFree(fn, false);
  const one = <T>(row: unknown) => (row ? (JSON.parse((row as { json: string }).json) as T) : undefined);
  const many = <T>(rows: unknown[]) => rows.map((r) => JSON.parse((r as { json: string }).json) as T);

  const store: SqliteStore = {
    /** The underlying database, if your app wants its own tables in the same file. */
    db,
    close: () => db.close(),

    async createSession(session: UiSession, tokenHash: string) {
      await write(() => q.insertSession.run(session.id, tokenHash, session.conversationId, session.status, JSON.stringify(session)));
    },
    async getSessionByTokenHash(tokenHash: string) {
      return one<UiSession>(q.byToken.get(tokenHash));
    },
    async getSession(id: string) {
      return one<UiSession>(q.byId.get(id));
    },
    async updateSession(id: string, patch: Partial<UiSession>) {
      await atomic(() => {
        const current = one<UiSession>(q.byId.get(id));
        if (!current) return;
        const next = { ...current, ...patch };
        q.updateSession.run(next.status, JSON.stringify(next), id);
      });
    },
    async updateSessionIf(id: string, status: SessionStatus, patch: Partial<UiSession>) {
      return Number((await write(() => q.updateSessionIf.run(patch.status ?? status, JSON.stringify(patch), id, status))).changes) > 0;
    },
    async mergeLive(id: string, patch: Record<string, unknown>, at: string, release?: string[]) {
      return atomic(() => {
        const current = one<UiSession>(q.byId.get(id));
        if (!current) return undefined;
        const live = mergeLive(current.live, patch, at, release);
        q.updateSession.run(current.status, JSON.stringify({ ...current, live }), id);
        return live;
      });
    },
    async addToSession(id: string, counter: SessionCounter, by: number, max?: number) {
      return atomic(() => {
        const current = one<UiSession>(q.byId.get(id));
        const next = current && addWithin(current[counter], by, max);
        if (current && next !== undefined) q.updateSession.run(current.status, JSON.stringify({ ...current, [counter]: next }), id);
        return next;
      });
    },
    async appendEvent(event: UiEvent) {
      await write(() => q.insertEvent.run(event.id, event.sessionId, event.conversationId, JSON.stringify(event), event.sessionId));
    },
    async countEvents({ sessionId, kind, wake, since }: CountQuery) {
      // JSON booleans come out of json_extract as 1 and 0.
      const [k, w, at] = [kind ?? null, wake === undefined ? null : Number(wake), since ?? null];
      const row = q.countEvents.get(sessionId, k, k, w, w, at, at) as { n: number };
      return Number(row.n);
    },
    async findEvent(m: EventMatch) {
      // node:sqlite turns a lone surrogate into U+FFFD when it binds it, which could match another event: read the log.
      if (!bindsAsIs(m)) return findEventIn(await store.listEvents({ sessionId: m.sessionId }), m);
      const where = ["session_id = ?"];
      const params: (string | number)[] = [m.sessionId];
      // A list goes in as one JSON array (json_each), so a long one needs no more variables than a short one.
      const inList = (expr: string, list: (string | number)[]) => {
        where.push(`${expr} IN (SELECT value FROM json_each(?))`);
        params.push(JSON.stringify(list));
      };
      const anyOf = (expr: string, want: string | string[] | undefined) => {
        if (want === undefined) return true;
        const list = typeof want === "string" ? [want] : want;
        if (!list.length) return false;
        inList(expr, list);
        return true;
      };
      if (m.id !== undefined) {
        where.push("id = ?");
        params.push(m.id);
      }
      if (!anyOf("json_extract(json, '$.type')", m.type) || !anyOf("json_extract(json, '$.kind')", m.kind)) return undefined;
      if (m.wake !== undefined) {
        // json_type, not json_extract: true and false come out of json_extract as 1 and 0.
        where.push("json_type(json, '$.wake') = ?");
        params.push(m.wake ? "true" : "false");
      }
      if (m.since !== undefined) {
        where.push("json_extract(json, '$.at') >= ?");
        params.push(m.since);
      }
      if (m.after !== undefined) {
        const row = q.seqInSession.get(m.after, m.sessionId) as { seq: number } | undefined;
        if (!row) throw new UnknownEventError(m.after);
        where.push("seq > ?");
        params.push(row.seq);
      }
      const fields = Object.entries(m.payload ?? {});
      if (fields.length) where.push("json_type(json, '$.payload') = 'object'");
      for (const [key, want] of fields) {
        // json_each, not a path: a key with a dot or a quote is a field name. Its type column keeps JSON's types apart.
        const values = payloadValues(want);
        if (!values.length) return undefined;
        const texts = values.filter((v) => typeof v === "string");
        const numbers = values.filter((v) => typeof v === "number");
        const alts: string[] = [];
        const listed: string[] = [];
        if (texts.length) {
          alts.push("(p.type = 'text' AND p.value IN (SELECT value FROM json_each(?)))");
          listed.push(JSON.stringify(texts));
        }
        if (numbers.length) {
          alts.push("(p.type IN ('integer', 'real') AND p.value IN (SELECT value FROM json_each(?)))");
          listed.push(JSON.stringify(numbers));
        }
        for (const b of [true, false]) if (values.includes(b)) alts.push(`p.type = '${b}'`);
        where.push(`EXISTS (SELECT 1 FROM json_each(ui_events.json, '$.payload') AS p WHERE p.key = ? AND (${alts.join(" OR ")}))`);
        params.push(key, ...listed);
      }
      const sql = `SELECT json FROM ui_events WHERE ${where.join(" AND ")} ORDER BY seq ${m.last ? "DESC" : "ASC"} LIMIT 1`;
      return one<UiEvent>(prepared(sql).get(...params));
    },
    async listEvents({ conversationId, sessionId, after, limit }: EventQuery) {
      let from = 0;
      if (after !== undefined) {
        const row = q.seqOf.get(after) as { seq: number } | undefined;
        if (!row) throw new UnknownEventError(after);
        from = row.seq;
      }
      const filters: string[] = [];
      const params: (string | number)[] = [];
      if (conversationId) {
        filters.push("conversation_id");
        params.push(conversationId);
      }
      if (sessionId) {
        filters.push("session_id");
        params.push(sessionId);
      }
      // LIMIT -1 is SQLite for "no limit".
      return many<UiEvent>(eventQuery(filters).all(...params, from, limit ?? -1));
    },
    async listSessions({ status, conversationId, subject }: { status?: SessionStatus; conversationId?: string; subject?: string }) {
      const found = many<UiSession>(
        conversationId
          ? q.sessionsOfConversation.all(conversationId)
          : subject
            ? q.sessionsOfSubject.all(subject)
            : status
              ? q.sessionsByStatus.all(status)
              : q.allSessions.all(),
      );
      return found.filter((s) => (!status || s.status === status) && (!subject || s.subject === subject));
    },
    // Files sit in the same database as blobs: fine for screenshots and photos on one machine.
    // For larger files or several servers, implement these four on object storage.
    async putFile(file: UiFile, bytes: Uint8Array) {
      await write(() => q.insertFile.run(file.id, file.sessionId, JSON.stringify(file), bytes, file.sessionId));
    },
    async getFile(id: string) {
      const row = q.fileById.get(id) as { json: string; bytes: Uint8Array } | undefined;
      return row ? { file: JSON.parse(row.json) as UiFile, bytes: new Uint8Array(row.bytes) } : undefined;
    },
    async listFiles(sessionId: string) {
      return many<UiFile>(q.filesBySession.all(sessionId));
    },
    async deleteFile(id: string) {
      await write(() => q.deleteFile.run(id));
    },
    async fileExists(id: string) {
      return q.fileExists.get(id) !== undefined;
    },
    async claimEventKey(sessionId: string, key: string, staleMs: number, holder?: string): Promise<EventKeyClaim> {
      // The time is read once the file is free: a wait for another process doesn't age the claim.
      const claimed = await write(() => {
        const now = Date.now();
        return q.claimKey.run(sessionId, key, now, holder ?? null, sessionId, now - staleMs);
      });
      if (Number(claimed.changes) > 0) return { status: "claimed" };
      const row = q.keyOf.get(sessionId, key) as { done: number; event_id: string | null } | undefined;
      // Gone when another process freed it just now (the next retry gets it), or when forget deleted its session.
      return row?.done ? { status: "done", ...(row.event_id ? { eventId: row.event_id } : {}) } : { status: "running" };
    },
    async finishEventKey(sessionId: string, key: string, eventId: string | undefined) {
      await write(() => q.finishKey.run(sessionId, key, Date.now(), eventId ?? null, sessionId));
    },
    async releaseEventKey(sessionId: string, key: string, holder?: string) {
      await write(() => q.releaseKey.run(sessionId, key, holder ?? null, holder ?? null));
    },
    async acquireTurn(conversationId: string, holder: string, ttlMs: number) {
      const taken = await write(() => {
        const now = Date.now();
        return q.acquireTurn.run(conversationId, holder, now + ttlMs, now);
      });
      return Number(taken.changes) > 0;
    },
    async releaseTurn(conversationId: string, holder: string) {
      await write(() => q.releaseTurn.run(conversationId, holder));
    },
    async forget(filter: ForgetFilter) {
      // The session's subject and expiry live in its JSON: pick the sessions in code, then delete by ID.
      const ids = many<UiSession>(q.allSessions.all()).filter((s) => matchesForget(s, filter)).map((s) => s.id);
      const result = { sessions: 0, events: 0, files: 0 };
      await atomic(() => {
        const now = Date.now();
        for (const id of ids) {
          result.events += Number(q.deleteEventsOf.run(id).changes);
          result.files += Number(q.deleteFilesOf.run(id).changes);
          q.deleteKeysOf.run(id);
          result.sessions += Number(q.forgetSession.run(new Date(now).toISOString(), id).changes);
        }
        q.pruneForgotten.run(new Date(now - FORGOTTEN_KEEP_MS).toISOString());
      });
      return result;
    },
  };
  return store;
}
/** Whether every string in a findEvent query reaches SQLite as it is: none has a lone surrogate. */
function bindsAsIs(m: EventMatch): boolean {
  const strings = [m.sessionId, m.id, m.since, m.after, m.type, m.kind, Object.entries(m.payload ?? {})].flat(3);
  return strings.every((v) => typeof v !== "string" || v.isWellFormed());
}
export { sqliteIdentity, type SqliteIdentity, type VerifyResult } from "./identity";
