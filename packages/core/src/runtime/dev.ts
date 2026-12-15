import type { AnySurface } from "../surface";
import { SurfaceError, type UiSession } from "../types";

/**
 * A failure `ui-calling link --fail` stored on a development link (UIC-165): `resolve`, or one event's handler, fails
 * with this `SurfaceError` without running, so a screen's error states can be tried without code of your own.
 */
export type DevFailure = { event?: string; reason: string; retryable?: boolean; refused?: boolean };
/** What `ui-calling link --state` asks for: a link the runtime treats as past its expiry, or one already finished. */
export type DevState = "expired" | "completed";

/** Throws the failure forced on this link for `resolve` (no `event`) or that event's handler. Never in production. */
export function throwForced(session: UiSession, event?: string) {
  const f = session.devFail;
  if (!f || f.event !== event || globalThis.process?.env?.NODE_ENV === "production") return;
  const where = event ? `the ${event} handler` : "resolve";
  throw new SurfaceError(f.reason, `${where} failed with ${f.reason}, forced with \`ui-calling link --fail\` (development only)`, {
    retryable: f.retryable,
    refused: f.refused,
  });
}

/** Why a forced state or failure doesn't fit this surface's contract, or nothing when it does. */
export function devProblem(surface: AnySurface, force: { state?: unknown; fail?: Partial<DevFailure> }) {
  if (force.state !== undefined && force.state !== "expired" && force.state !== "completed") {
    return `A state is "expired" or "completed", not ${JSON.stringify(force.state)}.`;
  }
  const fail = force.fail;
  if (!fail) return;
  if (typeof fail.reason !== "string" || !/^[\w.-]+$/.test(fail.reason)) return "A forced failure needs a reason: a code like orders_api_unavailable.";
  if (fail.event === undefined) return;
  const events = surface.events as Record<string, { reasons?: readonly string[] }>;
  const def = Object.hasOwn(events, fail.event) ? events[fail.event] : undefined;
  if (!def) return `No event "${fail.event}" on ${surface.name}. Events: ${Object.keys(events).join(", ") || "none"}.`;
  // The reasons the screen has messages for: one it doesn't list would only test the fallback.
  if (!def.reasons?.length) return `${fail.event} lists no reasons in its contract: add the codes its handler can fail with (reasons: [...]) first.`;
  if (!def.reasons.includes(fail.reason)) return `${fail.event} fails with ${def.reasons.join(" or ")}, not ${fail.reason}.`;
}
