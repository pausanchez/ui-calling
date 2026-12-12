import { z } from "zod";
import { mergeLive } from "../store";
import { liveInput, type AnySurface } from "../surface";
import { UiCallingError, type LiveState, type UiSession } from "../types";
import type { RuntimeContext } from "./context";

/** How often a waiting `ui.waitForUpdate` reads the store for an update made on another instance. */
const LIVE_CHECK_MS = 1_000;
/** The longest `ui.waitForUpdate` holds a request: under the timeouts of tunnels, proxies and serverless platforms. */
const MAX_LIVE_WAIT_MS = 55_000;

/** What the live module needs from the rest of the runtime, until those parts are modules of their own. */
export type LiveDeps = {
  oneAtATime<T>(sessionId: string, fn: () => Promise<T>): Promise<T>;
  usable(session: UiSession | undefined, unknown: string): UiSession;
  atSession(err: UiCallingError, session: UiSession): UiCallingError;
  verifiedSession(token: string): Promise<UiSession>;
};

/**
 * Live screens: the fields the agent sets with `ui.update` (a surface's `live`), merged over its data, and the
 * long poll (`waitForUpdate`) that brings each change to the screen.
 */
export function createLive({ store, impls, trace }: RuntimeContext, { oneAtATime, usable, atSession, verifiedSession }: LiveDeps) {
  const liveFields = (surface: string) => impls.get(surface)?.surface.live;
  /** What the agent set on a session, read again: an update made while a handler ran must not be lost. */
  async function freshLive(session: UiSession): Promise<LiveState | undefined> {
    return liveFields(session.surface) ? ((await store.getSession(session.id))?.live ?? { revision: 0, data: {}, at: session.createdAt }) : undefined;
  }
  /** `data` as the screen shows it: the agent's fields (`ui.update`) over it, only those the contract still lists. */
  function shown<T>(session: UiSession, data: T, live: LiveState | undefined): T {
    const fields = liveFields(session.surface);
    if (!fields || !live || !data || typeof data !== "object") return data;
    return { ...data, ...Object.fromEntries(Object.entries(live.data).filter(([k]) => fields.includes(k))) } as T;
  }
  /** The live state the screen gets with data, so it never takes an older one over a newer one. */
  const liveForScreen = (live: LiveState | undefined) => (live ? { revision: live.revision, data: live.data } : undefined);

  /** Merge `fields` into a session's live state, drop `release`, one revision up, and wake screens waiting here. */
  async function writeLive(session: UiSession, fields: Record<string, unknown>, release: string[]) {
    const at = new Date().toISOString();
    const live = store.mergeLive
      ? await store.mergeLive(session.id, fields, at, release)
      : await oneAtATime(session.id, async () => {
          const current = await store.getSession(session.id);
          if (!current) return undefined;
          const next = mergeLive(current.live, fields, at, release);
          await store.updateSession(session.id, { live: next });
          return next;
        });
    if (!live) throw new UiCallingError("not_found", "Unknown session");
    for (const wake of liveWaiters.get(session.id) ?? []) wake();
    trace(session, { step: "screen.updated", revision: live.revision });
    return live;
  }

  // ui.waitForUpdate: requests waiting for a session's next update on this instance, woken at once by ui.update here.
  // Updates made on another instance are found by reading the store again (LIVE_CHECK_MS).
  const liveWaiters = new Map<string, Set<() => void>>();

  /**
   * The screen's side of `update`, served as `GET /sessions/:token/live` by `@ui-calling/server`. Internal: reached
   * through `INTERNAL`, so it isn't part of `UiCalling` and can change.
   * Answers at once when the session's revision isn't `after` (the one the screen has), with every field set so far;
   * otherwise waits up to `waitMs` (at most 55 s) for one: woken at once by an update on this instance, reading the
   * store every second for one made on another. Then answers with the same revision and no data. Ends early when
   * `signal` aborts (the screen went away).
   */
  async function waitForUpdate(token: string, after: number, { waitMs = 0, signal }: { waitMs?: number; signal?: AbortSignal } = {}): Promise<{ revision: number; data?: Record<string, unknown> }> {
    let session = await verifiedSession(token);
    if (!liveFields(session.surface)) return { revision: 0 };
    const until = Date.now() + Math.max(0, Math.min(waitMs, MAX_LIVE_WAIT_MS));
    for (;;) {
      const revision = session.live?.revision ?? 0;
      // Behind or ahead (a store restored from a backup): either way, the screen takes what's stored.
      if (revision !== after) return { revision, data: session.live?.data ?? {} };
      const left = until - Date.now();
      if (left <= 0 || signal?.aborted) return { revision };
      await new Promise<void>((resolve) => {
        const waiters = liveWaiters.get(session.id) ?? new Set();
        liveWaiters.set(session.id, waiters);
        const done = () => {
          clearTimeout(timer);
          signal?.removeEventListener("abort", done);
          waiters.delete(done);
          if (!waiters.size && liveWaiters.get(session.id) === waiters) liveWaiters.delete(session.id);
          resolve();
        };
        const timer = setTimeout(done, Math.min(left, LIVE_CHECK_MS));
        signal?.addEventListener("abort", done);
        waiters.add(done);
      });
      session = usable(await store.getSession(session.id), "Unknown link");
    }
  }

  /** `ui.update`: set `fields` (and drop `release`) on one link, or on every link of this surface in a conversation. */
  async function update(surface: AnySurface, link: string | { conversationId: string }, fields: Record<string, unknown>, release: string[]) {
    const impl = impls.get(surface.name);
    if (!impl) throw new UiCallingError("unknown_surface", `No surface ${surface.name} in createUiCalling's surfaces`);
    const own = impl.surface.live;
    if (!own?.length) throw new Error(`${surface.name} isn't live: list the fields the agent may set in its contract's \`live\``);
    // The screens to change: one link, or every one of this surface in the conversation that can still show it.
    let sessions: UiSession[];
    if (typeof link === "string") {
      const session = usable(await store.getSession(link), "Unknown session");
      if (session.surface !== surface.name) {
        throw atSession(new UiCallingError("invalid_payload", `Session ${session.id} shows ${session.surface}, not ${surface.name}`), session);
      }
      sessions = [session];
    } else {
      if (!store.listSessions) throw new Error("ui.update(contract, { conversationId }) needs a store with listSessions");
      const { conversationId } = link as { conversationId: string };
      // The model often sends a link again: the user may be looking at any of them, so all get the change.
      const all = (await store.listSessions({ conversationId }))
        .filter((x) => x.conversationId === conversationId && x.surface === surface.name)
        .sort((x, y) => x.createdAt.localeCompare(y.createdAt));
      sessions = all.filter((x) => Date.parse(x.expiresAt) >= Date.now() && x.status !== "completed");
      // None left: say why, from the newest (completed or expired), so the agent doesn't say it's on screen.
      if (!sessions.length) usable(all.at(-1), `No ${surface.name} link in this conversation: open one first`);
    }
    const at = sessions.at(-1)!;
    const given = Object.entries((fields ?? {}) as Record<string, unknown>).filter(([, v]) => v !== undefined);
    const parsed = liveInput(impl.surface).safeParse(Object.fromEntries(given));
    if (!parsed.success) throw atSession(new UiCallingError("invalid_payload", z.prettifyError(parsed.error)), at);
    const freed = (release as string[]).filter((f) => !given.some(([k]) => k === f));
    const notOwn = freed.filter((f) => !own.includes(f));
    if (notOwn.length) throw atSession(new UiCallingError("invalid_payload", `Can't release ${notOwn.join(", ")}: not in ${surface.name}'s \`live\``), at);
    // Only the fields given: a default in the schema must not overwrite what resolve returns.
    const values = Object.fromEntries(given.map(([k]) => [k, (parsed.data as Record<string, unknown>)[k]]));
    const updated = await Promise.all(
      sessions.map(async (session) => ({
        sessionId: session.id,
        // Nothing to set: no revision used up.
        revision: !given.length && !freed.length ? (session.live?.revision ?? 0) : (await writeLive(session, values, freed)).revision,
      })),
    );
    return typeof link === "string" ? { revision: updated[0]!.revision } : { updated };
  }

  return { liveFields, freshLive, shown, liveForScreen, writeLive, liveWaiters, waitForUpdate, update };
}
