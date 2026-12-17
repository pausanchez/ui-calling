import { memoryKeys } from "./runtime/util";
import type { LiveState, SessionStatus, UiEvent, UiFile, UiSession } from "./types";

/**
 * Which events `listEvents` returns. `after` is the ID of an event already read: only events appended
 * after it come back, so an agent can catch up without re-reading the whole conversation. A store must
 * honor it, and must throw if no event has that ID: returning everything again would duplicate context
 * without anyone noticing.
 */
export type EventQuery = { conversationId?: string; sessionId?: string; after?: string; limit?: number };

/** Which of a session's events `countEvents` counts: all of them, or only those of a kind, a wake flag, at or after `since` (ISO). */
export type CountQuery = { sessionId: string; kind?: UiEvent["kind"]; wake?: boolean; since?: string };

/** Whether an event matches a count query. Stores can use it to stay consistent with each other. */
export function matchesCount(event: UiEvent, q: CountQuery): boolean {
  return (
    event.sessionId === q.sessionId &&
    (q.kind === undefined || event.kind === q.kind) &&
    (q.wake === undefined || event.wake === q.wake) &&
    (q.since === undefined || event.at >= q.since)
  );
}

/**
 * Which of a session's events `findEvent` looks for. Every field given must hold; a list means any of its values (an
 * empty one matches nothing).
 * - `since`: at or after this ISO time. `after`: appended after this session's event with this ID, as in `listEvents`
 *   (it orders events with the same time too); the store throws `UnknownEventError` if the session has no such event.
 * - `payload`: fields of the event's payload, which must be an object with each one as its own field, equal and of
 *   the same JSON type: the number 1 doesn't match the string "1", nor `true`. Keys are field names, not paths.
 * - `last`: the newest match instead of the oldest.
 */
export type EventMatch = {
  sessionId: string;
  id?: string;
  type?: string | string[];
  kind?: UiEvent["kind"] | UiEvent["kind"][];
  wake?: boolean;
  since?: string;
  after?: string;
  payload?: Record<string, PayloadValue | PayloadValue[]>;
  last?: boolean;
};

/** A payload field's value `findEvent` can compare. */
export type PayloadValue = string | number | boolean;

/**
 * The values a payload field of an `EventMatch` can match: strings, booleans and finite numbers. Others (NaN, null, an
 * object, from an untyped caller) never match, so every store answers alike. None left: the field matches nothing.
 */
export function payloadValues(want: PayloadValue | PayloadValue[]): PayloadValue[] {
  return (Array.isArray(want) ? want : [want]).filter(
    (v) => typeof v === "string" || typeof v === "boolean" || (typeof v === "number" && Number.isFinite(v)),
  );
}

/**
 * Whether an event matches `q`, all but `after` (which needs the order events were appended in: see `findEventIn`).
 * Stores can use it to stay consistent with each other.
 */
export function matchesEvent(event: UiEvent, q: EventMatch): boolean {
  const anyOf = <T>(want: T | T[] | undefined, got: unknown) => want === undefined || (Array.isArray(want) ? want.includes(got as T) : want === got);
  if (
    event.sessionId !== q.sessionId ||
    (q.id !== undefined && event.id !== q.id) ||
    !anyOf(q.type, event.type) ||
    !anyOf(q.kind, event.kind) ||
    (q.wake !== undefined && event.wake !== q.wake) ||
    (q.since !== undefined && !(event.at >= q.since))
  )
    return false;
  const wanted = q.payload ? Object.entries(q.payload) : [];
  if (!wanted.length) return true;
  const p = event.payload;
  if (typeof p !== "object" || p === null || Array.isArray(p)) return false;
  return wanted.every(([k, v]) => Object.hasOwn(p, k) && payloadValues(v).includes((p as Record<string, unknown>)[k] as PayloadValue));
}

/** `findEvent` over events read with `listEvents` (in append order): what the runtime does for a store without it. */
export function findEventIn(events: UiEvent[], q: EventMatch): UiEvent | undefined {
  let from = 0;
  if (q.after !== undefined) {
    from = events.findIndex((e) => e.id === q.after) + 1;
    if (from === 0) throw new UnknownEventError(q.after);
  }
  const rest = events.slice(from);
  return q.last ? rest.findLast((e) => matchesEvent(e, q)) : rest.find((e) => matchesEvent(e, q));
}

/**
 * What `claimEventKey` found for a screen's idempotency key: no one had it (`claimed`, run the action), another
 * request is still running it (`running`), or it already ran (`done`, with the event it recorded, if any).
 */
export type EventKeyClaim = { status: "claimed" } | { status: "running" } | { status: "done"; eventId?: string };

/** Thrown by `listEvents` when `after` isn't the ID of a stored event. */
export class UnknownEventError extends Error {
  constructor(public eventId: string) {
    super(`No event with id "${eventId}" to list events after`);
    this.name = "UnknownEventError";
  }
}

/** Thrown by `ui.turn()` when another turn held the conversation for longer than `waitMs`. */
export class TurnBusyError extends Error {
  constructor(public conversationId: string) {
    super(`Another agent turn is still running for conversation "${conversationId}"`);
    this.name = "TurnBusyError";
  }
}

/**
 * Why `ui.turn()` stopped a turn: it ran past `timeoutMs`, or it lost the conversation's lease, so another turn may
 * be running. The turn's `signal` aborts with this error; pass the signal to the model call so the turn stops there.
 */
export class TurnAbortedError extends Error {
  constructor(
    public conversationId: string,
    public reason: "timeout" | "lease_lost",
    hint = "",
  ) {
    super(
      (reason === "timeout"
        ? `The agent turn for conversation "${conversationId}" ran past timeoutMs and was stopped`
        : `The agent turn for conversation "${conversationId}" lost its lease and was stopped: another turn may have started`) + hint,
    );
    this.name = "TurnAbortedError";
  }
}

/**
 * Persistence for sessions and events. The in-memory default loses everything on restart;
 * use `sqliteStore()` from @ui-calling/sqlite, or implement this for your database. Keep the whole `UiSession` (new
 * optional fields get added) and merge patches into it.
 */
export interface UiStore {
  createSession(session: UiSession, tokenHash: string): Promise<void>;
  getSessionByTokenHash(tokenHash: string): Promise<UiSession | undefined>;
  getSession(id: string): Promise<UiSession | undefined>;
  updateSession(id: string, patch: Partial<UiSession>): Promise<void>;
  /**
   * Optional, and needed for several instances: apply `patch` only if the session's status is still `status`,
   * atomically, and return whether it did. The runtime uses it so two tabs or two instances can't both record
   * the first `opened`, or both mark a screen `abandoned`. Without it, the runtime reads, then writes.
   */
  updateSessionIf?(id: string, status: SessionStatus, patch: Partial<UiSession>): Promise<boolean>;
  /**
   * Optional, and needed for several instances: merge `patch` into the session's `live.data` (a field in `patch`
   * replaces the one stored, others stay), remove the fields named in `release`, add one to `live.revision` (from 0)
   * and set `live.at`, atomically, and return the new `live` (undefined when there's no such session). `ui.update`
   * uses it so two updates at once both land. Without it, the runtime reads, then writes, one update at a time per
   * instance. Use `mergeLive` from `@ui-calling/core` to build the new value. `updateSession` must never lose it:
   * make its read and write one atomic step too.
   */
  mergeLive?(id: string, patch: Record<string, unknown>, at: string, release?: string[]): Promise<LiveState | undefined>;
  /**
   * Optional, and needed for several instances: add `by` to one of the session's counters (0 until it's set) and
   * return the new value, atomically. With `max`, only if the new value isn't over it: otherwise change nothing and
   * return undefined, as when there's no such session. The runtime takes an attempt from the limit with it *before*
   * checking a PIN, sending a code or running an action, so requests sent at once can't get past `maxVerifyAttempts` or
   * `maxEventsPerSession`. Without it, the limits hold within one instance, with a warning: attempts and codes are read,
   * then written, one at a time per session, and events are counted in memory. As with `live`, `updateSession`
   * must never write back an older count.
   */
  addToSession?(id: string, counter: SessionCounter, by: number, max?: number): Promise<number | undefined>;
  /**
   * Events come back from `listEvents` in the order they were appended. Like `putFile`, `claimEventKey` and
   * `finishEventKey`, it stores nothing for a session `forget` deleted (an action still running then, which ends
   * after it), and that isn't an error: keep the IDs `forget` deleted for a while. With several instances, a write that
   * began before `forget` must be deleted by it or refused: see `postgresStore`. An event whose `id` is already stored
   * should be refused (throw), never ignored or replaced: a keyed action's event takes an ID made from its key, so two
   * attempts of one action that both reach the store record it once. A store that accepts the duplicate records such a
   * race twice, as before IDs came from keys. Events come back from `listEvents` and `findEvent` with every field as
   * stored (`attempt` tells a write's own event apart).
   */
  appendEvent(event: UiEvent): Promise<void>;
  /** Matching events in append order: only those after `query.after`, and at most `query.limit`. */
  listEvents(query: EventQuery): Promise<UiEvent[]>;
  /** Optional: how many of a session's events match, without reading them. Without it, the runtime counts `listEvents`. */
  countEvents?(query: CountQuery): Promise<number>;
  /**
   * Optional: a session's first event that matches (or its last, with `last`), without reading them all. Without it,
   * the runtime reads `listEvents`. `matchesEvent` and `findEventIn` say what matches. Every keyed action looks for its
   * own event by ID first, so implement it (at least by `id`) on a store with long logs.
   */
  findEvent?(query: EventMatch): Promise<UiEvent | undefined>;
  /**
   * Optional, all three together, and what makes a screen's retries safe. The screen sends a key with each action and
   * sends the same one when it retries. `claimEventKey` must be atomic: it claims the key for this session when no one
   * holds it, or when a claim that never finished is older than `staleMs` (the instance running it died); otherwise it
   * says what it found. `finishEventKey` marks it done with the event it recorded (none for `ctx.unchanged()`), whoever
   * holds it and even if no one does: the action ran. `releaseEventKey` frees it after a failed action, so a retry runs
   * it again. Without them, a retry runs twice.
   *
   * `holder` names the attempt, as in `acquireTurn`: claiming a key its holder already has renews it, and releasing
   * frees only a claim of that holder's, or one with no holder. Save when a key was claimed and compare it with the
   * `staleMs` of each call, which changes and can be very large: don't save when it expires. The runtime renews a key
   * while its handler runs. A store that ignores `holder` still works, but there a handler can run again each time
   * `staleMs` goes by, while the first one still does.
   */
  claimEventKey?(sessionId: string, key: string, staleMs: number, holder?: string): Promise<EventKeyClaim>;
  finishEventKey?(sessionId: string, key: string, eventId: string | undefined): Promise<void>;
  releaseEventKey?(sessionId: string, key: string, holder?: string): Promise<void>;
  /**
   * Optional. Lets the runtime re-arm abandon timers for screens left open across a restart, `ui.sweep()` find them,
   * and `ui.update(contract, { conversationId })` find a conversation's screens. Honor `conversationId` so that last
   * one doesn't read every session (the runtime filters again, so a store that ignores it still works).
   */
  listSessions?(query: { status?: SessionStatus; conversationId?: string; subject?: string }): Promise<UiSession[]>;
  /**
   * Optional, all four together: needed only by surfaces that declare `files`. Bytes can live elsewhere
   * (e.g. object storage) as long as `getFile` returns them. `listFiles` returns a session's files in upload order, each
   * as `putFile` got it: the runtime keeps in `place` which of the slot's `maxFiles` places it holds.
   */
  putFile?(file: UiFile, bytes: Uint8Array): Promise<void>;
  getFile?(id: string): Promise<{ file: UiFile; bytes: Uint8Array } | undefined>;
  listFiles?(sessionId: string): Promise<UiFile[]>;
  deleteFile?(id: string): Promise<void>;
  /**
   * Optional: a file's details without its bytes. The runtime checks which link may use a file with it (every event
   * that names files, every delete); without it, `getFile`. Worth having when bytes live elsewhere.
   */
  getFileInfo?(id: string): Promise<UiFile | undefined>;
  /** Optional: whether a file is stored, without reading its bytes. `ui.removedImages` uses it before every model call; without it, `getFile`. */
  fileExists?(id: string): Promise<boolean>;
  /**
   * Optional: delete matching sessions with their events and files, for a deletion request or a retention
   * policy. `ui.forget(...)` needs it. Returns how many of each it deleted.
   */
  forget?(filter: ForgetFilter): Promise<ForgetResult>;
  /**
   * Optional, both together: a lease so only one agent turn runs per conversation, across instances. `ui.turn()`
   * uses it. `acquireTurn` must be atomic: it takes the lease (and returns true) when no one holds it, when it
   * expired, or when `holder` already holds it (which renews it for another `ttlMs`); otherwise it returns false.
   * `releaseTurn` frees it only if `holder` still holds it.
   */
  acquireTurn?(conversationId: string, holder: string, ttlMs: number): Promise<boolean>;
  releaseTurn?(conversationId: string, holder: string): Promise<void>;
}

/** Which sessions to forget. Give exactly one. */
export type ForgetFilter =
  | { conversationId: string }
  | { subject: string }
  /** Sessions whose link expired before this ISO time (and the user is done with them). */
  | { expiredBefore: string };

export type ForgetResult = { sessions: number; events: number; files: number };

/** Whether a session matches a forget filter. Stores can use it to stay consistent with each other. */
export function matchesForget(session: UiSession, filter: ForgetFilter): boolean {
  if ("conversationId" in filter) return session.conversationId === filter.conversationId;
  if ("subject" in filter) return session.subject === filter.subject;
  return session.expiresAt < filter.expiredBefore;
}

/** The session's `live` after one more `ui.update`: `patch`'s fields over the ones stored, `release`'s gone, the revision one up. */
export function mergeLive(current: LiveState | undefined, patch: Record<string, unknown>, at: string, release: string[] = []): LiveState {
  const data: Record<string, unknown> = { ...current?.data, ...patch };
  for (const k of release) delete data[k];
  return { revision: (current?.revision ?? 0) + 1, data, at };
}

/** The session's counters that `addToSession` adds to. */
export type SessionCounter = "verifyChecks" | "verifyFailures" | "verifySends" | "eventsTaken" | "acting";

/** A counter after adding `by`, or undefined when that's over `max`: what `addToSession` returns. */
export function addWithin(current: number | undefined, by: number, max?: number): number | undefined {
  const next = (current ?? 0) + by;
  return max !== undefined && next > max ? undefined : next;
}

/** How long `MemoryStore` remembers a forgotten session's ID, as the SQL stores do. */
const FORGOTTEN_KEEP_MS = 24 * 60 * 60 * 1000;

export class MemoryStore implements UiStore {
  private sessions = new Map<string, UiSession>();
  private byToken = new Map<string, string>();
  private events: UiEvent[] = [];
  private eventIds = new Set<string>();
  private files = new Map<string, { file: UiFile; bytes: Uint8Array }>();
  private turns = new Map<string, { holder: string; until: number }>();
  private keyring = memoryKeys();
  /** Sessions `forget` deleted, and when: what an action that was running then writes when it ends is refused. */
  private forgotten = new Map<string, number>();

  async createSession(session: UiSession, tokenHash: string) {
    this.sessions.set(session.id, session);
    this.byToken.set(tokenHash, session.id);
  }

  async getSessionByTokenHash(tokenHash: string) {
    const id = this.byToken.get(tokenHash);
    return id ? this.sessions.get(id) : undefined;
  }

  async getSession(id: string) {
    return this.sessions.get(id);
  }

  async updateSession(id: string, patch: Partial<UiSession>) {
    const s = this.sessions.get(id);
    if (s) this.sessions.set(id, { ...s, ...patch });
  }

  async updateSessionIf(id: string, status: SessionStatus, patch: Partial<UiSession>) {
    const s = this.sessions.get(id);
    if (s?.status !== status) return false;
    this.sessions.set(id, { ...s, ...patch });
    return true;
  }

  async addToSession(id: string, counter: SessionCounter, by: number, max?: number) {
    const s = this.sessions.get(id);
    const next = s && addWithin(s[counter], by, max);
    if (s && next !== undefined) this.sessions.set(id, { ...s, [counter]: next });
    return next;
  }

  async mergeLive(id: string, patch: Record<string, unknown>, at: string, release?: string[]) {
    const s = this.sessions.get(id);
    if (!s) return undefined;
    const live = mergeLive(s.live, patch, at, release);
    this.sessions.set(id, { ...s, live });
    return live;
  }

  // Nothing for a session `forget` deleted while its action or upload was still going.
  async appendEvent(event: UiEvent) {
    if (this.forgotten.has(event.sessionId)) return;
    if (this.eventIds.has(event.id)) throw new Error(`Event ${event.id} is already stored`);
    this.eventIds.add(event.id);
    this.events.push(event);
  }

  async claimEventKey(sessionId: string, key: string, staleMs: number, holder?: string): Promise<EventKeyClaim> {
    if (this.forgotten.has(sessionId)) return { status: "running" };
    return this.keyring.claimEventKey(sessionId, key, staleMs, holder);
  }

  async finishEventKey(sessionId: string, key: string, eventId: string | undefined) {
    if (!this.forgotten.has(sessionId)) await this.keyring.finishEventKey(sessionId, key, eventId);
  }

  async releaseEventKey(sessionId: string, key: string, holder?: string) {
    await this.keyring.releaseEventKey(sessionId, key, holder);
  }

  async countEvents(q: CountQuery) {
    return this.events.filter((e) => matchesCount(e, q)).length;
  }

  async findEvent(q: EventMatch) {
    return findEventIn(this.events.filter((e) => e.sessionId === q.sessionId), q);
  }

  async putFile(file: UiFile, bytes: Uint8Array) {
    if (!this.forgotten.has(file.sessionId)) this.files.set(file.id, { file, bytes });
  }

  async getFile(id: string) {
    return this.files.get(id);
  }

  async listFiles(sessionId: string) {
    return [...this.files.values()].map((f) => f.file).filter((f) => f.sessionId === sessionId);
  }

  async deleteFile(id: string) {
    this.files.delete(id);
  }

  async fileExists(id: string) {
    return this.files.has(id);
  }

  async forget(filter: ForgetFilter) {
    const ids = new Set([...this.sessions.values()].filter((s) => matchesForget(s, filter)).map((s) => s.id));
    const before = { events: this.events.length, files: this.files.size };
    const now = Date.now();
    for (const [id, at] of this.forgotten) if (at < now - FORGOTTEN_KEEP_MS) this.forgotten.delete(id);
    for (const id of ids) {
      this.sessions.delete(id);
      this.forgotten.set(id, now);
    }
    for (const [hash, id] of this.byToken) if (ids.has(id)) this.byToken.delete(hash);
    this.events = this.events.filter((e) => !ids.has(e.sessionId));
    this.eventIds = new Set(this.events.map((e) => e.id));
    for (const [id, f] of this.files) if (ids.has(f.file.sessionId)) this.files.delete(id);
    for (const k of this.keyring.keys.keys()) if (ids.has(k.slice(0, k.indexOf(":")))) this.keyring.keys.delete(k);
    return { sessions: ids.size, events: before.events - this.events.length, files: before.files - this.files.size };
  }

  async acquireTurn(conversationId: string, holder: string, ttlMs: number) {
    const lease = this.turns.get(conversationId);
    if (lease && lease.holder !== holder && lease.until > Date.now()) return false;
    this.turns.set(conversationId, { holder, until: Date.now() + ttlMs });
    return true;
  }

  async releaseTurn(conversationId: string, holder: string) {
    if (this.turns.get(conversationId)?.holder === holder) this.turns.delete(conversationId);
  }

  async listSessions({ status, conversationId, subject }: { status?: SessionStatus; conversationId?: string; subject?: string }) {
    return [...this.sessions.values()].filter(
      (s) => (!status || s.status === status) && (!conversationId || s.conversationId === conversationId) && (!subject || s.subject === subject),
    );
  }

  async listEvents({ conversationId, sessionId, after, limit }: EventQuery) {
    let from = 0;
    if (after !== undefined) {
      from = this.events.findIndex((e) => e.id === after) + 1;
      if (from === 0) throw new UnknownEventError(after);
    }
    const matching = this.events
      .slice(from)
      .filter((e) => (!conversationId || e.conversationId === conversationId) && (!sessionId || e.sessionId === sessionId));
    return limit === undefined ? matching : matching.slice(0, limit);
  }
}
