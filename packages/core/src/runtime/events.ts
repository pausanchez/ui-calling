import { matchesCount, type CountQuery, type SessionCounter, type UiStore } from "../store";
import { SurfaceError, type ErrorSource, type SessionStatus, type UiEvent, type UiSession } from "../types";
import type { ErrorInfo, TraceStep, UiCallingOptions } from "../runtime";
import { CountsElsewhere, eventFinder, type Claim, type HeldEvent, type OnTheirWay } from "./context";
import { randomId } from "./util";

/** What the events module needs from the rest of the runtime, until those parts are modules of their own. */
export type EventsDeps = {
  listeners: Set<(event: UiEvent) => void | Promise<void>>;
  hasClaims: boolean;
  maxEvents: number;
  maxWakes: number;
  count(session: UiSession, counter: SessionCounter, by: number, max?: number): Promise<number | undefined>;
  warnNoCount(why?: string): void;
  claimKey(sessionId: string, key: string, o?: { staleMs?: number; renew?: boolean }): Promise<Claim>;
  oneAtATime<T>(sessionId: string, fn: () => Promise<T>): Promise<T>;
  updateSession(id: string, patch: Partial<UiSession>): Promise<void>;
};

/**
 * Recording events: taking one of a link's `maxEventsPerSession` first, storing it, handing it to `onEvent` and
 * `onTrace`, deciding whether it wakes the agent (`maxWakesPerMinute`, once per error code), and moving a session's status.
 * The other modules get `record`, `trace` and `moveSession` from here, through the shared context.
 */
export function createEvents(
  { opts, store }: { opts: UiCallingOptions; store: UiStore },
  { listeners, hasClaims, maxEvents, maxWakes, count, warnNoCount, claimKey, oneAtATime, updateSession }: EventsDeps,
) {
  /**
   * Take one of the link's `maxEventsPerSession` before doing anything the event would record, so requests sent at once
   * share them. False when none is left. `held` keeps it until the event is `recorded`, or it's given back.
   */
  async function takeEvent(session: UiSession, held: HeldEvent, stored?: number): Promise<boolean> {
    if (store.addToSession && !countsElsewhere) {
      stored ??= await countEvents({ sessionId: session.id });
      if (stored >= maxEvents) return false;
      try {
        // Stored without taking one, by an older version or by the runtime itself (`abandoned`): count them in. `max` is
        // what they come to, so of two requests at once only one does.
        const uncounted = stored - (session.eventsTaken ?? 0);
        if (uncounted > 0) await count(session, "eventsTaken", uncounted, stored);
        if ((await count(session, "eventsTaken", 1, maxEvents)) === undefined) return false;
        held.by = session;
        return true;
      } catch (err) {
        // A PIN limit that can't be kept lets no PIN through. Not being able to count events doesn't stop every action.
        if (!(err instanceof CountsElsewhere)) throw err;
        countsElsewhere = true;
        warnNoCount(`${err.message}: until then, the limit on events recorded holds only within this process`);
      }
    }
    warnNoCount();
    // Without the atomic count, nothing is written to the session: the events stored, and those on their way here.
    const here = onTheirWay.get(session.id) ?? { held: new Set(), stored: [], asking: 0 };
    onTheirWay.set(session.id, here);
    here.asking++;
    const take = () => {
      here.held.add(held);
      held.by = session;
      held.here = here;
      return true;
    };
    try {
      // Those stored while counting may not be in the count, so they're added.
      let from = here.stored.length;
      const counted = await countEvents({ sessionId: session.id });
      if (counted >= maxEvents) return false;
      if (counted + here.held.size + here.stored.length - from < maxEvents) return take();
      // Close to the limit, one in the count may also be held, until its request hears it's stored: go by their IDs.
      from = here.stored.length;
      const ids = new Set((await store.listEvents({ sessionId: session.id })).map((e) => e.id));
      const others = [...[...here.held].map((h) => h.id), ...here.stored.slice(from)].filter((id) => !id || !ids.has(id));
      return ids.size + others.length < maxEvents && take();
    } finally {
      here.asking--;
      forgetOnTheirWay(session.id, here);
    }
  }
  let countsElsewhere = false;
  const onTheirWay = new Map<string, OnTheirWay>();
  function forgetOnTheirWay(sessionId: string, here: OnTheirWay) {
    if (here.asking) return;
    here.stored = [];
    if (!here.held.size) onTheirWay.delete(sessionId);
  }

  /** The event taken is stored, or given back. With an `id`, the store was asked to save it: it may have, even if it answered an error. */
  function recorded(held: HeldEvent) {
    const { by, here, id } = held;
    held.by = held.here = held.id = undefined;
    if (!by || !here) return;
    here.held.delete(held);
    if (id) here.stored.push(id);
    forgetOnTheirWay(by.id, here);
  }

  /** Give back an event taken and not recorded. If this fails, the link can record one fewer. */
  async function giveBack(held: HeldEvent) {
    const { by, here } = held;
    recorded(held);
    if (by && !here) await count(by, "eventsTaken", -1).catch((err) => console.error("[ui-calling] giving back an event failed", err));
  }

  /** Record an event that wakes the agent, or a quiet one when the link already woke it `maxWakesPerMinute` times this minute. */
  async function recordWaking(session: UiSession, e: Parameters<typeof record>[1], held: HeldEvent) {
    const recent = () => countEvents({ sessionId: session.id, kind: "domain", wake: true, since: new Date(Date.now() - 60_000).toISOString() });
    if (!hasClaims) return oneAtATime(`wakes:${session.id}`, async () => record(session, { ...e, wake: (await recent()) < maxWakes }, held));
    // One key per wake allowed, each free again after a minute: however many ask at once, only `maxWakes` get one.
    const n = await recent();
    let wake = false;
    let own: Claim | undefined;
    try {
      for (let i = 0; n < maxWakes && i < maxWakes && own?.status !== "claimed"; i++) {
        own = await claimKey(session.id, `ui-calling:wake:${(n + i) % maxWakes}`, { staleMs: 60_000, renew: false });
      }
      wake = own?.status === "claimed";
    } catch (err) {
      // The action already ran: it's recorded, and the agent woken by what was counted.
      console.error("[ui-calling] claiming a wake failed", err);
      wake = n < maxWakes;
    }
    try {
      return await record(session, { ...e, wake }, held);
    } catch (err) {
      // Keep the wake if the event landed after all (only its answer was lost): it did wake the agent.
      if (own?.status === "claimed") {
        const landed = e.id ? await eventFinder(store, session.id)({ id: e.id }).catch(() => undefined) : undefined;
        if (!landed || landed.attempt !== held.built?.attempt) await own.release();
      }
      throw err;
    }
  }

  async function countEvents(q: CountQuery) {
    if (store.countEvents) return store.countEvents(q);
    return (await store.listEvents({ sessionId: q.sessionId })).filter((e) => matchesCount(e, q)).length;
  }

  /** Apply `patch` only if the session is still `from`, so two requests or instances can't both make the move. */
  async function moveSession(id: string, from: SessionStatus, patch: Partial<UiSession>) {
    if (store.updateSessionIf) return store.updateSessionIf(id, from, patch);
    // A store that can't do it in one step: at least one move per session at a time in this process.
    return oneAtATime(`status:${id}`, async () => {
      if ((await store.getSession(id))?.status !== from) return false;
      await updateSession(id, patch);
      return true;
    });
  }

  // `id`: only a keyed action's own event passes one, made from its key (`keyedEventId`).
  async function record(session: UiSession, e: Omit<UiEvent, "id" | "sessionId" | "conversationId" | "subject" | "surface" | "at"> & { id?: string }, held?: HeldEvent) {
    const ev: UiEvent = {
      id: randomId(10),
      sessionId: session.id,
      conversationId: session.conversationId,
      subject: session.subject,
      surface: session.surface,
      at: new Date().toISOString(),
      ...(session.traceparent ? { traceparent: session.traceparent } : {}),
      ...e,
    };
    if (held) {
      held.id = ev.id;
      held.built = ev;
    }
    await store.appendEvent(ev);
    trace(session, { step: "event.recorded", type: ev.type, eventId: ev.id, wake: ev.wake });
    deliver(ev);
    return ev;
  }

  /** Hands a stored event to `onEvent` and the listeners: they can't undo it, slow it down or fail the user's action. */
  function deliver(ev: UiEvent) {
    for (const handler of [opts.onEvent, ...listeners]) {
      try {
        void Promise.resolve(handler?.(ev)).catch((err) => console.error("[ui-calling] onEvent failed", err));
      } catch (err) {
        console.error("[ui-calling] onEvent failed", err);
      }
    }
  }

  /** The agent turn's trace context, if any. Like tracing, it never fails the tool call. */
  function captureTrace() {
    try {
      const tp = opts.traceContext?.();
      return typeof tp === "string" && tp ? tp : undefined;
    } catch (err) {
      console.error("[ui-calling] traceContext failed", err);
      return undefined;
    }
  }

  /** Hand one step to `onTrace`. Tracing never fails or slows the request. */
  function trace(session: UiSession, step: Omit<TraceStep, "at" | "sessionId" | "conversationId" | "surface">, at = new Date()) {
    if (!opts.onTrace) return;
    try {
      const out = {
        at: at.toISOString(),
        sessionId: session.id,
        conversationId: session.conversationId,
        surface: session.surface,
        ...(session.traceparent ? { traceparent: session.traceparent } : {}),
        ...step,
      };
      void Promise.resolve(opts.onTrace(out as TraceStep)).catch((err) => console.error("[ui-calling] onTrace failed", err));
    } catch (err) {
      console.error("[ui-calling] onTrace failed", err);
    }
  }

  function toErrorInfo(err: unknown): ErrorInfo {
    if (err instanceof SurfaceError) {
      return { code: err.code, message: err.message, retryable: err.options.retryable ?? false, ...(err.options.refused ? { refused: true } : {}) };
    }
    if (opts.describeError) return opts.describeError(err);
    // Raw messages can carry redacted values, SQL or hostnames: log them here, give the agent a generic line.
    console.error("[ui-calling] unexpected error", err);
    return { code: "unexpected", message: "An unexpected error happened on the server", retryable: false };
  }

  const ERROR_TEXT: Record<ErrorSource, string> = {
    load: "The screen couldn't load its data",
    partial: "Part of the screen couldn't load; the user still has the rest",
    action: "The user's action did NOT go through",
    client: "The screen reported an error",
    render: "The screen crashed while rendering",
  };

  /**
   * Record a failure for the agent, if the link may still record events. Wakes it once per session for each code (the
   * screen's own errors: once), also when several fail at once. `held`: an event the caller already took.
   */
  async function recordError(session: UiSession, info: ErrorInfo, source: ErrorSource, action?: string, attempted?: string, held: HeldEvent = {}) {
    if (!held.by && !(await takeEvent(session, held))) {
      console.warn(`[ui-calling] ${session.surface} ${source} error ${info.code}, not recorded (this link reached maxEventsPerSession): ${info.message}`);
      return undefined;
    }
    try {
      const event = await storeError(session, info, source, action, attempted, held);
      recorded(held);
      return event;
    } finally {
      await giveBack(held);
    }
  }

  async function storeError(session: UiSession, info: ErrorInfo, source: ErrorSource, action?: string, attempted?: string, held?: HeldEvent) {
    console.warn(`[ui-calling] ${session.surface} ${source} error ${info.code}: ${info.message}`);
    // The screen picks its own error codes, so a client could wake the agent at will with new ones:
    // client and render errors wake it once per session. Server errors wake it once per code, whichever way they
    // came: a carrier outage that fails an action and then the reload is one thing to tell the agent, not two.
    const fromScreen = source === "client" || source === "render";
    const screenSource = (e: UiEvent) => ["client", "render"].includes((e.payload as { source?: string }).source!);
    const isRepeat = async () => {
      // One recorded quietly told the agent nothing.
      const find = eventFinder(store, session.id);
      if (fromScreen) return Boolean(await find({ kind: "error", wake: true, payload: { source: ["client", "render"] } }));
      const same = await find({ kind: "error", wake: true, payload: { code: info.code } });
      if (!same || !screenSource(same)) return Boolean(same);
      // The first with this code came from the screen: rare, so read them all to look for one that didn't.
      return (await find.all()).some(
        (e) => e.kind === "error" && e.wake && !screenSource(e) && (e.payload as { code?: string }).code === info.code,
      );
    };
    const save = (wake: boolean) =>
      record(session, {
        type: "error",
        kind: "error",
        payload: { source, action, ...info },
        description: fromScreen
          ? // Text from the browser is quoted as data, never written as the runtime's own words.
            `${ERROR_TEXT[source]}. ${JSON.stringify(info.code)}${info.retryable ? ", retryable" : ""}: ${JSON.stringify(info.message)}` +
            (attempted ? ` (while ${JSON.stringify(attempted)})` : "")
          : // `attempted` is the event's describe(): what the user asked for, not something that happened.
            `${ERROR_TEXT[source]}.${attempted ? (source === "partial" ? ` While ${attempted}.` : ` Attempted: ${attempted}.`) : ""} ` +
            `${info.code}${info.retryable ? ", retryable" : ""}: ${info.message}`,
        wake,
      }, held);
    // A refused action (wrong code, shift full) is explained by the screen, where the user still is: waking the
    // agent would post a stale reply behind their back. It's recorded, so the agent reads it on its next turn.
    if (opts.wakeOnError === false || (source === "action" && info.refused)) return save(false);
    if (!hasClaims) return oneAtATime(`errors:${session.id}`, async () => save(!(await isRepeat())));
    const key = fromScreen ? "ui-calling:error:screen" : `ui-calling:error:server:${String(info.code).slice(0, 200)}`;
    let own: Claim | undefined;
    try {
      own = await claimKey(session.id, key);
    } catch (err) {
      console.error("[ui-calling] claiming an error's wake failed", err);
    }
    // Another was stored and woke the agent, or is being stored and will. If that one fails, the next error with this
    // code wakes it: this one is recorded, and the agent reads it on its next turn.
    if (own && own.status !== "claimed") return save(false);
    try {
      const event = await save(!(await isRepeat()));
      await own?.finish(event.id).catch((err) => console.error("[ui-calling] finishEventKey failed", err));
      return event;
    } catch (err) {
      // Not stored, so the agent wasn't woken: the next one does it.
      await own?.release();
      throw err;
    }
  }

  return { takeEvent, recorded, giveBack, recordWaking, countEvents, moveSession, record, deliver, captureTrace, trace, toErrorInfo, recordError, storeError };
}
