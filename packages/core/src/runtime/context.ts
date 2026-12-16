import { findEventIn, type EventKeyClaim, type EventMatch, type UiStore } from "../store";
import type { LifecycleEvent, SessionStatus, UiEvent, UiSession } from "../types";
import type { SurfaceImpl, TraceStep, UiCallingOptions } from "../runtime";

/**
 * What the runtime's modules share: the options and store, and the few steps every part goes through
 * (moving a session, recording an event). `createUiCalling` builds it once and hands it to each module.
 */
export type RuntimeContext = {
  opts: UiCallingOptions;
  store: UiStore;
  impls: Map<string, SurfaceImpl<any>>;
  /** A time as the agent reads it, in the runtime's `timeZone`. */
  time: (date: Date | string | number) => string;
  /** Apply `patch` only if the session is still `from`, so two requests or instances can't both make the move. */
  moveSession(id: string, from: SessionStatus, patch: Partial<UiSession>): Promise<boolean>;
  /** One step of an interaction, to `onTrace`. Never throws. */
  trace(session: UiSession, step: Omit<TraceStep, "at" | "sessionId" | "conversationId" | "surface">, at?: Date): void;
  record(session: UiSession, e: Omit<UiEvent, "id" | "sessionId" | "conversationId" | "subject" | "surface" | "at"> & { id?: string }, held?: HeldEvent): Promise<UiEvent>;
};

/**
 * Look up one session's events with the store's `findEvent`. A store without it is read once, on the first
 * lookup, and every later one searches that same read (`all()` too): never one `listEvents` per question.
 */
export function eventFinder(store: UiStore, sessionId: string) {
  let read: Promise<UiEvent[]> | undefined;
  /** The whole log, read once: for the rare question `findEvent` can't ask. */
  const all = () => (read ??= store.listEvents({ sessionId }));
  const find = async (q: Omit<EventMatch, "sessionId">): Promise<UiEvent | undefined> => {
    const match = { ...q, sessionId };
    if (store.findEvent) return store.findEvent(match);
    return findEventIn(await all(), match);
  };
  return Object.assign(find, { all });
}

export const LIFECYCLE_TEXT: Record<LifecycleEvent, string> = {
  opened: "User opened the screen",
  returned: "User came back to the screen",
  left: "User left the screen",
  completed: "User finished on the screen",
  abandoned: "User opened the screen but took no action",
};

// Internal types the modules share. Kept here, not exported from runtime.ts, so they stay out of the package.
/** Events of one link being recorded on this instance, for a store without the atomic count. */
export type OnTheirWay = {
  held: Set<HeldEvent>;
  /** IDs of those that ended while someone is counting, stored or maybe stored. */
  stored: string[];
  /** Requests counting right now. */
  asking: number;
};
/** One of a link's `maxEventsPerSession`, taken and not recorded yet. `id`: the event's, once it's being stored. */
export type HeldEvent = {
  by?: UiSession;
  here?: OnTheirWay;
  id?: string;
  /** The event this request built, before the store answered: tells its own write apart from another attempt's. */
  built?: UiEvent;
  /** The request's own claim: on its action's key, or on the link's first open. */
  key?: OwnClaim;
  /** Ends the action's count for the abandon check (`startAction`), however the request ends. */
  endAction?: () => Promise<void>;
};
/** A key claimed by one attempt. `release` never throws: a claim that couldn't be freed goes stale. */
export type OwnClaim = { status: "claimed"; finish(eventId?: string): Promise<void>; release(): Promise<void>; stop(): void };
export type Claim = OwnClaim | Exclude<EventKeyClaim, { status: "claimed" }>;

/** The store spreads another one whose `addToSession` looks for sessions where this one doesn't keep them. */
export class CountsElsewhere extends Error {
  constructor() {
    super("The store's addToSession doesn't find a session its getSession does. If your store spreads another one and keeps sessions elsewhere, replace addToSession too");
    this.name = "CountsElsewhere";
  }
}
