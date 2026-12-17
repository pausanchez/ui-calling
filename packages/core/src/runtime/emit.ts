import { z } from "zod";
import type { AnySurface, SurfaceInput } from "../surface";
import { LIFECYCLE_EVENTS, SurfaceError, UiCallingError, type LifecycleEvent, type UiEvent, type UiFile, type UiFileRef, type UiSession } from "../types";
import type { SurfaceContext, TraceStep, Unchanged } from "../runtime";
import type { createAbandon } from "./abandon";
import { LIFECYCLE_TEXT, eventFinder, type Claim, type HeldEvent, type OwnClaim, type RuntimeContext } from "./context";
import type { createEvents } from "./events";
import { throwForced } from "./dev";
import { fileRef, type createFiles } from "./files";
import type { createLive } from "./live";
import { safeDescribe, safeSummary } from "./summary";
import { EVENT_KEY, UNCHANGED, canonicalJson, isUnchanged, keyedEventId, operationKey, randomId, sha256, withoutNonce } from "./util";
import type { createVerify } from "./verify";

type Events = ReturnType<typeof createEvents>;
type Live = ReturnType<typeof createLive>;
type Files = ReturnType<typeof createFiles>;

/** What an event gets back: `repeat` when it was a retry of an action that already ran. */
type EmitAnswer = { event: UiEvent | undefined; data: unknown; live?: ReturnType<Live["liveForScreen"]>; repeat?: true };

/** What the emit module needs from the rest of the runtime, until those parts are modules of their own. */
export type EmitDeps = Pick<Events, "takeEvent" | "recorded" | "giveBack" | "recordWaking" | "countEvents" | "recordError" | "toErrorInfo" | "deliver"> &
  Pick<Live, "liveFields" | "freshLive" | "shown" | "liveForScreen" | "writeLive"> &
  Pick<Files, "usableFile" | "withFileIds" | "eventFiles"> &
  Pick<ReturnType<typeof createAbandon>, "watchAbandon" | "startAction" | "seen" | "backAfterAbandoned" | "complete"> &
  Pick<ReturnType<typeof createVerify>, "verifiedSession"> & {
    hasClaims: boolean;
    claimKey(sessionId: string, key: string, options?: { staleMs?: number; renew?: boolean }): Promise<Claim>;
    maxEvents: number;
    atSession(err: UiCallingError, session: UiSession): UiCallingError;
    updateSession(id: string, patch: Partial<UiSession>): Promise<void>;
  };

/** What the screen may report about its own failures (e.g. a third-party API it calls from the browser). */
const CLIENT_ERROR = z.object({
  source: z.enum(["client", "render"]).default("client"),
  code: z.string().max(60).default("client_error"),
  message: z.string().max(500),
  retryable: z.boolean().default(false),
  /** What the user was doing, e.g. "loading the carrier map". */
  context: z.string().max(200).optional(),
});

/** The claim on a link's first `opened`: not a valid screen key (`:`), so no action's key can take it. */
const OPENED_KEY = "ui-calling:opened";
/** How long a load waits for another load recording the link's first open. */
const OPEN_WAIT_MS = 2_000;

const CLIENT_LIFECYCLE = new Set<string>(["opened", "left", "completed"]);
/**
 * How many lifecycle events a link records before it stops storing `left` and `returned`: 100, or a fifth of
 * `maxEventsPerSession` if that's fewer. Each tab switch, or a camera opening over the page, is one of each: without
 * a cap of their own they'd use up the link's events, and the user's actions would be refused (UIC-109). Past it
 * they're answered as if recorded, so the screen sees nothing wrong.
 */
const MAX_LIFECYCLE = 100;

/**
 * What the screen sends: an action (its handler, its key, the event the agent reads), a lifecycle step (the first
 * open, recorded once however many loads race for it), or an error the screen reports. Also the context handlers
 * and `resolve` get (`ctxOf`).
 */
export function createEmit(
  { opts, store, impls, time, moveSession, record, trace }: RuntimeContext,
  {
    hasClaims, claimKey, maxEvents, verifiedSession, atSession, updateSession, takeEvent, recorded, giveBack, recordWaking, countEvents,
    recordError, toErrorInfo, deliver, liveFields, freshLive, shown, liveForScreen, writeLive, usableFile, withFileIds, eventFiles, watchAbandon, startAction, seen: cameBack, backAfterAbandoned, complete,
  }: EmitDeps,
) {
  function ctxOf(session: UiSession, keys: { eventKey?: string; operationKey?: string } = {}, stored = true): SurfaceContext {
    const ctx: SurfaceContext = {
      ...(keys.eventKey ? { eventKey: keys.eventKey } : {}),
      ...(keys.operationKey ? { operationKey: keys.operationKey } : {}),
      // Not the device nonce: handlers log and pass on what they're given.
      session: withoutNonce(session),
      input: session.input as SurfaceInput<AnySurface>,
      subject: session.subject,
      conversationId: session.conversationId,
      locale: session.locale,
      files: async (ids) => {
        const own = (await store.listFiles?.(session.id)) ?? [];
        if (!ids) return own.map(fileRef);
        // By ID, files from this user's earlier links to the same screen count too: a draft outlives its link.
        const found = await Promise.all(ids.map(async (id) => own.find((f) => f.id === id) ?? (await usableFile(session, id))));
        return found.filter((f): f is UiFile => Boolean(f)).map(fileRef);
      },
      resolve: () => impls.get(session.surface)!.resolve(session.input as never, ctx),
      unchanged: (data) => ({ [UNCHANGED]: true, data }) as Unchanged,
      release: async (...fields) => {
        const own = liveFields(session.surface) ?? [];
        const names = (fields as string[]).filter((f) => own.includes(f));
        if (stored && names.length) await writeLive(session, {}, names);
      },
      reportError: async (err, attempted) => {
        if (!stored) return;
        const info = toErrorInfo(err);
        // resolve runs on every load and after every event: one report per code, not one per run.
        // One recorded quietly told the agent nothing, unless errors never wake it.
        const told = opts.wakeOnError === false ? {} : { wake: true };
        if (await eventFinder(store, session.id)({ kind: "error", ...told, payload: { code: info.code } })) return;
        await recordError(session, info, "partial", undefined, attempted);
      },
    };
    return ctx;
  }

  /** Whether this link's first `opened` is stored. */
  async function hasOpened(sessionId: string) {
    return Boolean(await eventFinder(store, sessionId)({ type: "opened" }));
  }

  /**
   * Whether a load is the link's first open. The link being marked opened isn't enough: the `opened` event is a second
   * write, which can fail (or the instance can die) after the first, and then no later load would wake the agent or
   * snapshot what they saw. So a load is the first open until an `opened` event is stored, and one load at a time
   * may record it (a claim, like an action's key). `t: undefined`: another load is recording it right now.
   */
  async function firstOpen(session: UiSession, held: HeldEvent): Promise<{ t?: LifecycleEvent; own?: OwnClaim }> {
    const openedAt = new Date().toISOString();
    if (!hasClaims) {
      // Without claims the move is the lock; a link marked opened with no `opened` stored opens again (two tabs
      // loading at that moment may then both record it).
      if (await moveSession(session.id, "sent", { status: "opened", openedAt })) return { t: "opened" };
      return { t: (await hasOpened(session.id)) ? "returned" : "opened" };
    }
    const until = Date.now() + OPEN_WAIT_MS;
    for (;;) {
      const claim = await claimKey(session.id, OPENED_KEY);
      if (claim.status === "done") return { t: "returned" };
      if (claim.status === "claimed") {
        held.key = claim;
        try {
          // Stored, but the write answered an error: done, not a second first open.
          if (await hasOpened(session.id)) {
            await claim.finish();
            return { t: "returned" };
          }
          // Already opened when an earlier try's event wasn't stored: it stays as it is.
          await moveSession(session.id, "sent", { status: "opened", openedAt });
        } catch (err) {
          await claim.release();
          throw err;
        }
        return { t: "opened", own: claim };
      }
      // Another load is recording it: wait for how that ends, so this one is `returned` after it, or the first open.
      // A forgotten link's claim is never free: nothing to record.
      if (Date.now() >= until || !(await store.getSession(session.id))) return {};
      await new Promise((r) => setTimeout(r, 50));
    }
  }

  /**
   * For a `left`, or an `opened` that will be a `returned`: whether it goes unrecorded, because the link has all the
   * comings and goings it keeps. Asked before the event takes one of the link's events, so these leave the user's
   * actions the rest (requests arriving at the same moment can each get past it, as with any count read first).
   * Past the cap, a `returned` right after a `left` (or the link's abandon) is still recorded, so the last step the
   * agent reads never says they're gone while they're back; the other way round it can, for the rest of the link
   * (or until `abandoned`). A return not recorded still counts as activity for the abandon check; one that can't
   * (the check just called the screen abandoned) is recorded.
   */
  async function comingAndGoing(session: UiSession, type: string): Promise<{ step: "left" | "returned"; drop: boolean } | undefined> {
    const step = type === "left" ? "left" : type === "opened" && (await hasOpened(session.id)) ? "returned" : undefined;
    if (!step) return;
    const cap = Math.min(MAX_LIFECYCLE, Math.floor(maxEvents / 5));
    if ((await countEvents({ sessionId: session.id, kind: "lifecycle" })) < cap) return { step, drop: false };
    if (step === "returned") {
      const last = await eventFinder(store, session.id)({ kind: "lifecycle", last: true });
      if (last?.type === "left" || last?.type === "abandoned") return { step, drop: false };
      return { step, drop: await cameBack(session) };
    }
    return { step, drop: true };
  }

  async function emitEvent(token: string, type: string, rawPayload: unknown, key: string | undefined, seen: (s: UiSession) => void) {
    const held: HeldEvent = {};
    try {
      return await runEvent(token, type, rawPayload, key, seen, held);
    } finally {
      // However it ended. One neither finished nor freed (the store failed after the handler ran) goes stale from here.
      held.key?.stop();
      await held.endAction?.();
      // Nothing was recorded: a repeat, `ctx.unchanged()`, or a store that failed.
      await giveBack(held);
    }
  }

  async function runEvent(token: string, type: string, rawPayload: unknown, screenKey: string | undefined, seen: (s: UiSession) => void, held: HeldEvent): Promise<EmitAnswer> {
    if (screenKey !== undefined && !EVENT_KEY.test(screenKey)) throw new UiCallingError("invalid_payload", "The event key must be 8–64 letters, digits, - or _");
    let session = await verifiedSession(token);
    seen(session);
    const impl = impls.get(session.surface)!;
    // Own keys only: "constructor" or "__proto__" aren't events.
    const def = Object.hasOwn(impl.surface.events, type) ? impl.surface.events[type] : undefined;
    // What a retry with this key must send again: the request as the screen sent it, before the contract fills in
    // defaults (a timestamp differs on every try) or transforms it. Taken now, before the handler: zod hands it some
    // of the body's own objects (`z.any()`, loose objects), which it may change. Redacted fields (a PIN) are left out:
    // a short one could be guessed from its hash.
    // A `once` action's key leaves out the top-level fields a plain `z.object` drops (an unknown field, extra client
    // metadata): those would make every send a new action. Any other schema (a transform, a loose object) keeps them.
    const shape = def?.once && def.payload instanceof z.ZodObject && def.payload._zod.def.catchall === undefined ? def.payload.shape : undefined;
    let requestHash: string | undefined;
    if (def && (screenKey !== undefined || def.once)) {
      const sent = rawPayload && typeof rawPayload === "object" && !Array.isArray(rawPayload) && (def.redact?.length || shape)
        ? Object.fromEntries(Object.entries(rawPayload).filter(([k]) => !def.redact?.includes(k) && (!shape || Object.hasOwn(shape, k))))
        : rawPayload;
      requestHash = await sha256(`${type}\n${canonicalJson(sent) ?? ""}`);
    }
    // A `once` action's key is the action itself, whatever the screen sent: a reload or another tab finds it (UIC-174).
    // Not a valid screen key (`:`), so the two never meet.
    const key = def?.once ? `once:${requestHash}` : screenKey;
    // Whoever holds the link can post events: cap them so a loop or a script can't flood the agent.
    const tooMany = () => new UiCallingError("too_many_events", "This screen has sent too many events");
    // Leaving and coming back are never refused: the screen sends them on its own, and has nothing to tell the user.
    const step = await comingAndGoing(session, type);
    const unrecorded = { event: undefined, data: undefined };
    if (step?.drop) return unrecorded;
    const stored = await countEvents({ sessionId: session.id });
    // A full link: the return isn't recorded, and still counts as activity. Unless the screen was just called
    // abandoned (it can't count then): one return after `abandoned` is recorded past the cap, as `abandoned` itself
    // is, so the agent's last word isn't that they left while they're back (UIC-180).
    const notRecorded = async (): Promise<EmitAnswer> => {
      if (step?.step !== "returned" || (await cameBack(session))) return unrecorded;
      const last = await eventFinder(store, session.id)({ kind: "lifecycle", last: true });
      if (last?.type !== "abandoned") return unrecorded;
      // Coming back is never refused: if the store fails here, the return goes unrecorded, as before.
      const event = await backAfterAbandoned(session, last.state).catch((err) => {
        console.error("[ui-calling] couldn't record the user's return after abandoned", err);
        return undefined;
      });
      return { event, data: undefined };
    };
    // A retry of the action that filled the link isn't refused: it's answered from the event it stored (below).
    const filledByThis = async () =>
      key !== undefined && !!(await eventFinder(store, session.id)({ id: await keyedEventId(session.id, key) }).catch(() => undefined));
    if (stored >= maxEvents && !(type !== "error" && !step && (await filledByThis()))) {
      if (step) return notRecorded();
      throw tooMany();
    }

    if (type === "error") {
      const parsed = CLIENT_ERROR.safeParse(rawPayload);
      if (!parsed.success) throw new UiCallingError("invalid_payload", z.prettifyError(parsed.error));
      const { source, context, ...info } = parsed.data;
      if (!(await takeEvent(session, held, stored))) throw tooMany();
      const event = await recordError(session, info, source, undefined, context, held);
      return { event, data: undefined };
    }

    if ((LIFECYCLE_EVENTS as readonly string[]).includes(type)) {
      if (!CLIENT_LIFECYCLE.has(type)) throw new UiCallingError("unknown_event", `${type} is server-only`);
      if (!(await takeEvent(session, held, stored))) {
        if (step) return notRecorded();
        throw tooMany();
      }
      let t: LifecycleEvent | undefined = type as LifecycleEvent;
      const first = t === "opened" ? await firstOpen(session, held) : undefined;
      if (first) t = first.t;
      // Another load is recording this link's first open right now: it speaks for this one too.
      if (!t) return { event: undefined, data: undefined };
      if (t === "completed") await complete(session.id);
      try {
        const now = await store.getSession(session.id);
        // Forgotten while this load waited for the first open's claim.
        if (!now) throw new UiCallingError("not_found", "Unknown link");
        session = now;
        // On first open, capture what the user is looking at: data may have changed since the link was sent.
        // A load failure was already recorded by open(); here it only means no snapshot.
        const state =
          t === "opened"
            ? await impl.resolve(session.input as never, ctxOf(session)).then((d) => safeSummary(impl, shown(session, d, session.live), { time }), () => undefined)
            : undefined;
        // A first open stored only after they acted on the screen (its first try failed, and the screen doesn't
        // send it again): the agent already heard about those actions, so it isn't "they just opened it".
        const late = t === "opened" && (await countEvents({ sessionId: session.id, kind: "domain" })) > 0;
        const event = await record(session, {
          type: t,
          kind: "lifecycle",
          payload: late ? { late: true } : {},
          description: late ? `${LIFECYCLE_TEXT.opened} (recorded late: they had already acted on it)` : LIFECYCLE_TEXT[t],
          state,
          // Only the first open: `returned` and `left` are steps the agent reads on its next turn.
          wake: t === "opened" && !late && opts.wakeOnOpen === true,
        }, held);
        recorded(held);
        await first?.own?.finish(event.id).catch((err) => console.error("[ui-calling] couldn't mark the first open done", err));
        if (t === "opened") watchAbandon(session);
        return { event, data: undefined };
      } catch (err) {
        // The first open wasn't stored: free it, so the next load is recorded as `opened`. If this write fails too,
        // the claim goes stale after `eventKeyStaleMs` and the same happens then.
        await first?.own?.release();
        throw err;
      }
    }

    if (!def) throw new UiCallingError("unknown_event", `Unknown event ${type}`);
    const parsed = def.payload.safeParse(rawPayload);
    if (!parsed.success) throw new UiCallingError("invalid_payload", z.prettifyError(parsed.error));
    const payload = def.files?.length ? withFileIds(session, def.files, parsed.data) : parsed.data;

    // Redacted fields go to the handler only: never to storage, describe() or the agent.
    const visible = def.redact?.length
      ? { ...(payload as object), ...Object.fromEntries(def.redact.map((k: string) => [k, "[redacted]"])) }
      : payload;
    // A retry of an action that already ran: its result, never a second run.
    const repeat = async (event: UiEvent | undefined) => {
      // The same key for another action: answering with the first one's result would tell the screen the new one
      // worked. An action whose handler said nothing changed, whose event is gone, or that an older version
      // recorded left no hash to compare: its repeat is taken on trust.
      if (event && (event.type !== type || (event.requestHash !== undefined && event.requestHash !== requestHash))) {
        throw atSession(new UiCallingError("key_reused", "This action's key was already used for a different action: send it with a new key"), session);
      }
      trace(session, { step: "event.repeat", type, key, ...(event ? { eventId: event.id } : {}) });
      const data = await ctxOf(session).resolve().catch(() => undefined);
      const live = await freshLive(session);
      return { event, data: shown(session, data, live), live: liveForScreen(live) };
    };
    // Claim the key before running anything: a retry that arrives while the first try is still running, or after
    // it finished, must not run the handler again.
    let own: OwnClaim | undefined;
    let keyedId: string | undefined;
    if (key !== undefined) {
      let claim: OwnClaim | undefined;
      if (hasClaims) {
        const found = await claimKey(session.id, key);
        if (found.status === "running") throw atSession(new UiCallingError("in_progress", "This action is still being processed", 409, true), session);
        if (found.status === "done") {
          return { ...(await repeat(found.eventId ? await eventFinder(store, session.id)({ id: found.eventId }) : undefined)), repeat: true as const };
        }
        claim = found;
      }
      // The event's ID comes from the key, so an attempt that stored its event but never finished the key (its
      // instance died, or the store's answer was lost) is found instead of running the handler again (UIC-173). On a
      // store without claims, so is a retry of an action that finished.
      keyedId = await keyedEventId(session.id, key);
      let earlier: UiEvent | undefined;
      try {
        earlier = await eventFinder(store, session.id)({ id: keyedId });
      } catch (err) {
        await claim?.release();
        throw err;
      }
      if (earlier) {
        await claim?.finish(earlier.id).catch((err) => console.error("[ui-calling] finishEventKey failed", err));
        // The attempt that stored it may never have handed it to onEvent (its answer was lost, or it died): the agent
        // hears of it now, at least once.
        if (claim) deliver(earlier);
        return { ...(await repeat(earlier)), repeat: true as const };
      }
      if (claim) held.key = own = claim;
    }
    // Every file ID the event points at must be this user's, before the handler runs: handlers don't check it
    // themselves. After the key, so a retry of an action that already ran gets its result even if a file is gone since.
    let files: UiFileRef[] | undefined;
    if (def.files?.length) {
      try {
        files = await eventFiles(session, def.files, payload as Record<string, unknown>, def.redact);
      } catch (err) {
        await own?.release();
        throw err;
      }
    }
    // Before the handler: an action that couldn't be recorded doesn't run.
    try {
      if (!(await takeEvent(session, held, stored))) throw tooMany();
    } catch (err) {
      await own?.release();
      throw err;
    }
    // The handler runs from here: an abandon check waits until the action ends (in emitEvent's finally). Not before:
    // a request refused above (a bad payload, over the limit, a repeat) isn't the user acting.
    held.endAction = await startAction(session);
    const handler = impl.on?.[type as never] as ((p: unknown, c: SurfaceContext) => Promise<unknown>) | undefined;
    let data: unknown;
    const started = Date.now();
    const finished = (outcome: TraceStep["outcome"]) =>
      handler && trace(session, { step: "handler.finished", type, ...(key ? { key } : {}), ms: Date.now() - started, outcome });
    try {
      throwForced(session, type);
      const opKey = def.once ? await operationKey(session.id, key!) : undefined;
      data = handler ? await handler(payload, ctxOf(session, { eventKey: screenKey, operationKey: opKey })) : undefined;
    } catch (err) {
      finished("failed");
      // A code the contract doesn't list: the screen has no message for it.
      if (def.reasons && err instanceof SurfaceError && !def.reasons.includes(err.code)) {
        console.warn(`[ui-calling] ${session.surface}: the ${type} handler threw "${err.code}", which the event's reasons don't list`);
      }
      // Nothing happened, so a retry may run it again.
      await own?.release();
      // The intent still matters: the agent learns what the user tried and why it didn't happen.
      const info = toErrorInfo(err);
      await recordError(session, info, "action", type, safeDescribe(def, visible, type), held);
      throw atSession(
        info.refused
          ? new UiCallingError("refused", "That action was refused", 422, info.retryable, info.code)
          : new UiCallingError("upstream_error", "That action couldn't be completed", 502, info.retryable, info.code),
        session,
      );
    }
    finished(isUnchanged(data) ? "unchanged" : "ok");
    // The handler said nothing happened (a repeat): no event, no wake, just the screen's current data.
    if (isUnchanged(data)) {
      // A `once` action that changed nothing (sent before the step it needs, or through another link) isn't done: it
      // has no event to answer a later send with, and that send may find things changed. Its key is freed.
      if (def.once) await own?.release();
      else await own?.finish();
      const raw = data.data ?? (await ctxOf(session).resolve().catch(() => undefined));
      const live = await freshLive(session);
      return { event: undefined, data: shown(session, raw, live), live: liveForScreen(live) };
    }
    // What the screen will show: the handler's data, with what the agent set (ui.update) still over it.
    const live = await freshLive(session);
    const screen = data ? shown(session, data, live) : undefined;
    // If recording fails from here on, the request fails and the key stays claimed: the screen never shows a
    // success the agent can't see, and a retry after `eventKeyStaleMs` runs the handler again with the same key.
    const write = (def.wake ? recordWaking : record)(session, {
      type,
      kind: "domain",
      payload: visible,
      description: safeDescribe(def, visible, type),
      // The outcome of the action, so the agent knows what the user now sees (e.g. the new ticket number).
      state: screen ? safeSummary(impl, screen, { after: { type, payload: visible } as never, time }) : undefined,
      wake: def.wake ?? false,
      ...(def.includePayload === false ? { payloadForAgent: false } : {}),
      ...(files?.length ? { files } : {}),
      ...(requestHash ? { requestHash } : {}),
      ...(keyedId ? { id: keyedId, attempt: randomId(10) } : {}),
    }, held);
    let event: UiEvent;
    try {
      event = await write;
    } catch (err) {
      // The write may have landed with only its answer lost, or another attempt with this key stored it first: if the
      // event is there, the action is recorded and the user gets their success (UIC-173).
      const stored = keyedId ? await eventFinder(store, session.id)({ id: keyedId }).catch(() => undefined) : undefined;
      if (!stored) throw err;
      const built = held.built;
      if (!built?.attempt || stored.attempt !== built.attempt) {
        // Another attempt with this key stored it first. It may not have told the agent (its answer was lost too, or it
        // died), so this one does: at least once. Answered as its repeat (`key_reused` for another payload).
        await own?.finish(stored.id).catch((e) => console.error("[ui-calling] finishEventKey failed", e));
        deliver(stored);
        return { ...(await repeat(stored)), repeat: true as const };
      }
      recorded(held);
      trace(session, { step: "event.recorded", type, eventId: stored.id, wake: stored.wake });
      deliver(stored);
      await own?.finish(stored.id).catch((e) => console.error("[ui-calling] finishEventKey failed", e));
      return { event: stored, data: screen, live: liveForScreen(live) };
    }
    recorded(held);
    // The event is recorded and the user gets their success: a failure here only delays a retry nobody needs.
    await own?.finish(event.id).catch((err) => console.error("[ui-calling] finishEventKey failed", err));
    return { event, data: screen, live: liveForScreen(live) };
  }

  return { ctxOf, emitEvent };
}
