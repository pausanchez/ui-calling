import type { EventDef } from "../surface";
import type { UiSession } from "../types";
import type { SessionCounter } from "../store";
import { LIFECYCLE_TEXT, eventFinder, type Claim, type RuntimeContext } from "./context";

/**
 * How long to wait before trying again after the store failed `failures` times in a row: 1 s, doubling, at most
 * 5 min, ±20% so the screens an outage hit don't all come back at the same moment.
 */
function retryDelay(failures: number) {
  const base = Math.min(RETRY_MAX_MS, RETRY_FIRST_MS * 2 ** Math.max(0, failures - 1));
  return Math.round(base * (0.8 + Math.random() * 0.4));
}
const RETRY_FIRST_MS = 1000;
const RETRY_MAX_MS = 5 * 60_000;

/** How long an action whose instance died (it never ended its count) still keeps a screen from being abandoned. */
const ACTING_STALE_MS = 60_000;
/** The lock a check and an action's start take, so a check either sees the action or decides before it began. */
const GATE = "ui-calling:abandon";
/** The one `returned` recorded after `abandoned` outside the caps: whoever claims it first (the check or a return). */
const BACK = "ui-calling:back-after-abandoned";

type AbandonDeps = {
  claimKey(sessionId: string, key: string, o?: { staleMs?: number; renew?: boolean }): Promise<Claim>;
  count(session: UiSession, counter: SessionCounter, by: number): Promise<number | undefined>;
};

/**
 * `abandoned`: an opened screen left idle for `abandonAfterMs`. Checked by in-process timers, by `restore()` after a
 * restart, and by `ui.sweep()` from a cron where no process stays alive.
 */
export function createAbandon({ opts, store, impls, time, moveSession, record, trace }: RuntimeContext, { claimKey, count }: AbandonDeps) {
  /** The gate, held for a few store calls at most: gone stale in 10 s if its holder died. */
  async function gate(sessionId: string) {
    const claim = await claimKey(sessionId, GATE, { staleMs: 10_000, renew: false });
    return claim.status === "claimed" ? claim : undefined;
  }

  /**
   * The gate, waiting for it a little: a check holds it for a few store calls. Past ~0.6 s (a check stalled, or its
   * instance died with it: stale after 10 s), undefined, and the caller goes on without it. On a store without claims
   * it's held in this process only, like the other in-process fallbacks.
   */
  async function waitForGate(sessionId: string) {
    let own = await gate(sessionId);
    for (let wait = 10; !own && wait <= 320; wait *= 2) {
      await new Promise((r) => setTimeout(r, wait));
      own = await gate(sessionId);
    }
    return own;
  }

  /**
   * Finish the screen: `completed` from whatever state it's in now, never with a blind write. Under the gate, so an
   * abandon being written lands before it: the agent never reads "abandoned" after "completed".
   */
  async function complete(sessionId: string) {
    const own = abandonMs((await store.getSession(sessionId))?.surface ?? "") ? await waitForGate(sessionId).catch(() => undefined) : undefined;
    try {
      for (let i = 0; i < 5; i++) {
        const now = (await store.getSession(sessionId))?.status;
        if (!now || now === "completed" || (await moveSession(sessionId, now, { status: "completed" }))) return;
      }
    } finally {
      await own?.release();
    }
  }

  /**
   * The user started an action: count it while its handler runs, so no check calls them gone meanwhile (UIC-151).
   * Under the gate: a check either sees the count, or moved the screen to `abandoned` before it: then the agent reads
   * "abandoned", then the action, the order in which the server saw them (a tap still on its way when the check
   * decided counts as after). Returns the action's end. Bookkeeping only: if the store
   * fails here the action still runs, as it did before.
   */
  async function startAction(session: UiSession): Promise<(() => Promise<void>) | undefined> {
    if (session.status !== "opened" || !abandonMs(session.surface)) return;
    try {
      const own = await waitForGate(session.id);
      try {
        if (!(await moveSession(session.id, "opened", { actingAt: new Date().toISOString() }))) return;
        if ((await count(session, "acting", 1)) === undefined) return;
      } finally {
        await own?.release();
      }
      return () => count(session, "acting", -1).then(() => undefined, (err) => console.error("[ui-calling] couldn't end an action's count", err));
    } catch (err) {
      console.error("[ui-calling] couldn't count an action for the abandon check", err);
      return;
    }
  }

  /**
   * The user came back to the screen and it wasn't recorded (the link has all the comings and goings it keeps): their
   * latest activity still moves, so the abandon check doesn't call them gone while they keep coming back (UIC-109).
   * False when it couldn't (the screen was just called abandoned, or the store failed): then the return is recorded.
   */
  async function seen(session: UiSession): Promise<boolean> {
    if (!abandonMs(session.surface)) return true;
    if (session.status !== "opened") return false;
    return moveSession(session.id, "opened", { actingAt: new Date().toISOString() }).catch((err) => {
      console.error("[ui-calling] couldn't note the user coming back for the abandon check", err);
      return false;
    });
  }

  /** How long a screen of this surface may sit idle before `abandoned`: its own setting, else the runtime's. 0 = never. */
  function abandonMs(surface: string) {
    // A surface this runtime doesn't implement (removed or renamed since the link was sent): without its contract,
    // a submitted screen can't be told from an abandoned one, so it's never judged.
    const impl = impls.get(surface);
    if (!impl) return 0;
    const own = impl.surface.abandonAfterMs;
    return own === false ? 0 : (own ?? opts.abandonAfterMs ?? 0);
  }

  /**
   * Record `abandoned` if an opened screen has sat idle long enough. Returns "abandoned" when this call recorded it,
   * how long to wait before checking again when the user is still within the time, or undefined when there's nothing to watch.
   */
  async function checkAbandon(sessionId: string): Promise<number | "abandoned" | undefined> {
    // Without the gate first: most checks find the user finished or still within the time, and lock nothing.
    const due = await judge(sessionId, false);
    if (due !== "due") return due;
    // Another check, or an action starting: try again shortly.
    const own = await gate(sessionId);
    if (!own) return 250;
    try {
      return await judge(sessionId, true);
    } finally {
      await own.release();
    }
  }

  /** Whether the screen is abandoned. Unlocked, "due" when it looks so; under the gate, it records it. */
  async function judge(sessionId: string, locked: false): Promise<number | "due" | undefined>;
  async function judge(sessionId: string, locked: true): Promise<number | "abandoned" | undefined>;
  async function judge(sessionId: string, locked: boolean): Promise<number | "due" | "abandoned" | undefined> {
    // Under the gate, what this read says holds until the move below.
    const session = await store.getSession(sessionId);
    if (!session || session.status !== "opened") return;
    const after = abandonMs(session.surface);
    if (!after) return;
    const find = eventFinder(store, sessionId);
    const defs = impls.get(session.surface)?.surface.events ?? {};
    // Finishing means an event the contract says wakes the agent (e.g. "submitted"), whether or not this one did:
    // past `maxWakesPerMinute` it's recorded quietly, and the user still finished. Quiet ones are steps along the way.
    // A user whose action failed did act too: the agent already heard about the error.
    // A refusal doesn't count: the user may have given up on it.
    const finishing = Object.entries(defs as Record<string, EventDef>).filter(([, d]) => d.wake).map(([type]) => type);
    const finished =
      (await find({ kind: "domain", type: finishing })) ?? (await find({ kind: "error", wake: true, payload: { source: "action" } }));
    if (finished) {
      // An expired link takes no more events: settle it, so sweeps and restarts stop reading it.
      if (Date.parse(session.expiresAt) < Date.now()) await moveSession(sessionId, "opened", { abandonSettledAt: new Date().toISOString() });
      return;
    }
    // Still moving through the steps: check again once they've been idle long enough.
    const last = await find({ kind: "domain", last: true });
    const seen = await find({ type: ["opened", "returned"], last: true });
    // An action still running: the user isn't idle. Unless its count is older than a minute (its instance died).
    const actingAt = session.actingAt ? Date.parse(session.actingAt) : 0;
    if ((session.acting ?? 0) > 0 && Date.now() - actingAt < ACTING_STALE_MS) return Math.min(after, 1000);
    const lastActive = Math.max(
      Date.parse(session.openedAt ?? session.createdAt),
      // The start of their last action: one that changed nothing (`unchanged`) or failed quietly records no step.
      actingAt,
      // The agent changing the screen (ui.update) gives the user something new to look at.
      ...(session.live ? [Date.parse(session.live.at)] : []),
      ...[last, seen].filter((e) => e !== undefined).map((e) => Date.parse(e.at)),
    );
    const idle = Date.now() - lastActive;
    if (idle < after) return after - idle;
    // Found long after it happened: still recorded, the link expired or not, but too late to be worth waking for.
    if (!locked) return "due";
    const late = idle - after > (opts.abandonWakeWithinMs ?? 24 * 60 * 60_000);
    // Another timer, instance or sweep may get here at the same moment: only the one that makes the move records it.
    if (!(await moveSession(sessionId, "opened", { status: "abandoned" }))) return;
    // A return not recorded (the link keeps no more comings and goings) can land between the read above and the move:
    // it moved `actingAt` while the screen was still opened (so can an action that started without the gate). Then
    // they're back: don't wake the agent to say they left, and say so after `abandoned` (UIC-180). Nothing moves
    // `actingAt` once the screen is abandoned, so one read right after the move tells.
    const now = await store.getSession(sessionId).catch((err) => {
      console.error("[ui-calling] couldn't check whether the user came back while abandon was recorded", err);
      return undefined;
    });
    const back = !!now?.actingAt && now.actingAt !== session.actingAt;
    await record(session, {
      type: "abandoned",
      kind: "lifecycle",
      payload: { afterMs: after, ...(last ? { lastStep: last.type } : {}), ...(late ? { late: true, abandonedAt: new Date(lastActive + after).toISOString() } : {}) },
      description:
        (last ? `User stopped partway without finishing. Last step: ${last.description}` : LIFECYCLE_TEXT.abandoned) +
        (late ? ` (recorded late: idle since ${time(new Date(lastActive))})` : ""),
      state: last?.state,
      wake: !late && !back,
    });
    // Recorded already: a failure from here on is logged, not reported as a failed check.
    if (back) await backAfterAbandoned(now!, last?.state).catch((err) => console.error("[ui-calling] couldn't record the user's return after abandoned", err));
    return "abandoned";
  }

  /**
   * Record that the user came back to a screen just called abandoned, past the link's caps as `abandoned` itself is:
   * otherwise the agent's last word is that they left while they're back. Once per link, whoever claims it first (the
   * check, or a return the caps would drop), so a burst of returns or a script can't flood the link. Undefined when
   * another already did.
   */
  async function backAfterAbandoned(session: UiSession, state: string | undefined) {
    const claim = await claimKey(session.id, BACK);
    if (claim.status !== "claimed") return undefined;
    try {
      const event = await record(session, { type: "returned", kind: "lifecycle", payload: {}, description: LIFECYCLE_TEXT.returned, state, wake: false });
      await claim.finish(event.id).catch((err) => console.error("[ui-calling] couldn't mark the return after abandoned done", err));
      return event;
    } catch (err) {
      await claim.release();
      throw err;
    }
  }

  // One timer per screen: re-arming one (a restore retried, a check that ran again) replaces it, never adds another.
  const timers = new Map<string, ReturnType<typeof setTimeout>>();
  // Checks of a screen that failed in a row, for the wait before the next one. Cleared once one gets through.
  const failures = new Map<string, number>();

  // Screens being checked right now: a restore landing meanwhile leaves them to the check already running.
  const checking = new Set<string>();

  /**
   * Run one screen's check, and watch it again when it's not done. Never throws: returns false when the store failed,
   * after logging and tracing it.
   */
  async function checkOnce(session: UiSession): Promise<boolean> {
    if (checking.has(session.id)) return true;
    checking.add(session.id);
    try {
      const again = await checkAbandon(session.id);
      failures.delete(session.id);
      if (typeof again === "number") watchAbandon(session, again);
      return true;
    } catch (err) {
      // A timer has nobody to throw to (an unhandled rejection would stop the process): log and trace it.
      const n = (failures.get(session.id) ?? 0) + 1;
      failures.set(session.id, n);
      console.error(`[ui-calling] abandon check failed (${n} in a row), trying again`, err);
      // The kind and code any other failed request gets for a store that threw.
      trace(session, { step: "event.failed", type: "abandoned", kind: "infrastructure", code: "internal" });
      return false;
    } finally {
      checking.delete(session.id);
    }
  }

  /** From a timer: a one-off store failure mustn't leave the screen unwatched until the next restart. */
  async function checkAndWatch(session: UiSession) {
    if (!(await checkOnce(session))) watchAbandon(session, retryDelay(failures.get(session.id) ?? 1));
  }

  function watchAbandon(session: UiSession, delayMs = abandonMs(session.surface)) {
    if (!abandonMs(session.surface) || opts.abandonTimers === false) return;
    // In-process timers stay dependency-free; `restored` below re-arms them after a restart. Hosts that don't
    // keep a process alive turn them off and call `ui.sweep()` from a cron instead.
    clearTimeout(timers.get(session.id));
    const t = setTimeout(() => {
      if (timers.get(session.id) === t) timers.delete(session.id);
      void checkAndWatch(session);
    }, delayMs);
    // Never keeps the process alive: a server or a test exits with screens still being watched.
    (t as { unref?: () => void }).unref?.();
    timers.set(session.id, t);
  }

  // With a persistent store, screens opened before a restart still get their abandon check,
  // after whatever time they had left.
  // Started on the first request (or `ui.ready`), not at creation: creating the runtime must not open the store,
  // or `next build`, which imports routes, would create the production database.
  // `ready` resolves after the first attempt, failed or not; a failed one is tried again in the background.
  let restored: Promise<void> | undefined;
  let restoreFailures = 0;
  const restore = (): Promise<void> => (restored ??=
    opts.abandonTimers !== false && [...impls.keys()].some((name) => abandonMs(name)) && store.listSessions
      ? restoreOnce()
      : Promise.resolve());

  async function restoreOnce(): Promise<void> {
    let sessions: UiSession[];
    try {
      sessions = await store.listSessions!({ status: "opened" });
    } catch (err) {
      // Not memoized as done: until it gets through, screens opened before the restart have no timer.
      const wait = retryDelay(++restoreFailures);
      console.error(`[ui-calling] couldn't restore abandon timers (${restoreFailures} in a row), trying again in ${wait} ms`, err);
      const t = setTimeout(() => void restoreOnce(), wait);
      (t as { unref?: () => void }).unref?.();
      return;
    }
    restoreFailures = 0;
    const due: UiSession[] = [];
    for (const s of sessions) {
      // An expired link is abandoned too: the user left it open and never came back.
      if (!s.openedAt || s.abandonSettledAt || !abandonMs(s.surface)) continue;
      const left = Date.parse(s.openedAt) + abandonMs(s.surface) - Date.now();
      if (left > 0) watchAbandon(s, left);
      else due.push(s);
    }
    // Already past their time (after downtime, or the first start after updating there can be many): checked
    // one after another, in the background, so the store isn't hit by all of them at once.
    void checkDue(due, 0);
  }

  /**
   * Check `due` in order. When the store fails, the rest wait together and go on from the screen that failed:
   * one queue, so after an outage they don't all come back at once.
   */
  async function checkDue(due: UiSession[], failed: number): Promise<void> {
    for (let i = 0; i < due.length; i++) {
      if (await checkOnce(due[i]!)) {
        failed = 0;
        continue;
      }
      const t = setTimeout(() => void checkDue(due.slice(i), failed + 1), retryDelay(failed + 1));
      (t as { unref?: () => void }).unref?.();
      return;
    }
  }

  async function sweep(): Promise<{ abandoned: number }> {
    if (!store.listSessions) throw new Error("sweep() needs a store with listSessions(): use sqliteStore(), MemoryStore, or add it to yours");
    let abandoned = 0;
    for (const s of await store.listSessions({ status: "opened" })) {
      if (s.abandonSettledAt || !abandonMs(s.surface)) continue;
      try {
        if ((await checkAbandon(s.id)) === "abandoned") abandoned++;
      } catch (err) {
        console.error("[ui-calling] abandon check failed", err);
      }
    }
    return { abandoned };
  }

  return { abandonMs, startAction, seen, backAfterAbandoned, complete, checkAbandon, watchAbandon, restore, sweep };
}
