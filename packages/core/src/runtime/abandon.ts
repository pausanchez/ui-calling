import type { EventDef } from "../surface";
import type { UiSession } from "../types";
import { LIFECYCLE_TEXT, eventFinder, type RuntimeContext } from "./context";

/**
 * `abandoned`: an opened screen left idle for `abandonAfterMs`. Checked by in-process timers, by `restore()` after a
 * restart, and by `ui.sweep()` from a cron where no process stays alive.
 */
export function createAbandon({ opts, store, impls, time, moveSession, record }: RuntimeContext) {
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
    const lastActive = Math.max(
      Date.parse(session.openedAt ?? session.createdAt),
      // The agent changing the screen (ui.update) gives the user something new to look at.
      ...(session.live ? [Date.parse(session.live.at)] : []),
      ...[last, seen].filter((e) => e !== undefined).map((e) => Date.parse(e.at)),
    );
    const idle = Date.now() - lastActive;
    if (idle < after) return after - idle;
    // Found long after it happened: still recorded, the link expired or not, but too late to be worth waking for.
    const late = idle - after > (opts.abandonWakeWithinMs ?? 24 * 60 * 60_000);
    // Another timer, instance or sweep may get here at the same moment: only the one that makes the move records it.
    if (!(await moveSession(sessionId, "opened", { status: "abandoned" }))) return;
    await record(session, {
      type: "abandoned",
      kind: "lifecycle",
      payload: { afterMs: after, ...(last ? { lastStep: last.type } : {}), ...(late ? { late: true, abandonedAt: new Date(lastActive + after).toISOString() } : {}) },
      description:
        (last ? `User stopped partway without finishing. Last step: ${last.description}` : LIFECYCLE_TEXT.abandoned) +
        (late ? ` (recorded late: idle since ${time(new Date(lastActive))})` : ""),
      state: last?.state,
      wake: !late,
    });
    return "abandoned";
  }

  function watchAbandon(sessionId: string, surface: string, delayMs = abandonMs(surface)) {
    if (!abandonMs(surface) || opts.abandonTimers === false) return;
    // In-process timers stay dependency-free; `restored` below re-arms them after a restart. Hosts that don't
    // keep a process alive turn them off and call `ui.sweep()` from a cron instead.
    const t = setTimeout(async () => {
      try {
        const again = await checkAbandon(sessionId);
        if (typeof again === "number") watchAbandon(sessionId, surface, again);
      } catch (err) {
        // A timer has nobody to report to; an unhandled rejection here would stop the process.
        console.error("[ui-calling] abandon check failed", err);
      }
    }, delayMs);
    (t as { unref?: () => void }).unref?.();
  }

  // With a persistent store, screens opened before a restart still get their abandon check,
  // after whatever time they had left.
  // Started on the first request (or `ui.ready`), not at creation: creating the runtime must not open the store,
  // or `next build`, which imports routes, would create the production database.
  let restored: Promise<void> | undefined;
  const restore = (): Promise<void> => (restored ??=
    opts.abandonTimers !== false && [...impls.keys()].some((name) => abandonMs(name)) && store.listSessions
      ? store.listSessions({ status: "opened" }).then((sessions) => {
          const due: UiSession[] = [];
          for (const s of sessions) {
            // An expired link is abandoned too: the user left it open and never came back.
            if (!s.openedAt || s.abandonSettledAt || !abandonMs(s.surface)) continue;
            const left = Date.parse(s.openedAt) + abandonMs(s.surface) - Date.now();
            if (left > 0) watchAbandon(s.id, s.surface, left);
            else due.push(s);
          }
          // Already past their time (after downtime, or the first start after updating there can be many): checked
          // one after another, in the background, so the store isn't hit by all of them at once.
          void (async () => {
            for (const s of due) {
              try {
                const again = await checkAbandon(s.id);
                if (typeof again === "number") watchAbandon(s.id, s.surface, again);
              } catch (err) {
                console.error("[ui-calling] abandon check failed", err);
              }
            }
          })();
        }, (err) => console.error("[ui-calling] couldn't restore abandon timers", err))
      : Promise.resolve());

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

  return { abandonMs, checkAbandon, watchAbandon, restore, sweep };
}
