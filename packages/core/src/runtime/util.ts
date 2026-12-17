// Small helpers the runtime's modules share.
import type { EventKeyClaim } from "../store";

/** The built-in tool a woken turn can call instead of writing to the user. Not prefixed: it isn't a surface. */
export const STAY_SILENT = "stay_silent";

/** A screen's idempotency key: what `crypto.randomUUID()` makes, or anything of the same kind. */
export const EVENT_KEY = /^[A-Za-z0-9_-]{8,64}$/;

/**
 * A limit from the options as a whole number a database column takes, whatever "no limit" was written as (Infinity,
 * MAX_SAFE_INTEGER). NaN (an environment variable that isn't set) is the default.
 */
export const limit = (value: number | undefined, normal: number) => Math.min(Math.ceil(value === undefined || Number.isNaN(value) ? normal : value), 2 ** 31 - 1);

/**
 * A keyed action's event ID, made from its session and key, so a later attempt with that key can look for what an
 * earlier one stored. Same length and alphabet as `randomId(10)`.
 */
export async function keyedEventId(sessionId: string, key: string) {
  const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(`ui-calling:event:${sessionId}\n${key}`)));
  return btoa(String.fromCharCode(...digest.slice(0, 10))).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

/**
 * A `once` action's operation key (`ctx.operationKey`): a hash of its link and action, so it's the same on every attempt
 * at that action on that link, from any tab or instance, and unique across links. Doesn't give the session ID away.
 */
export async function operationKey(sessionId: string, key: string) {
  const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(`ui-calling:operation:${sessionId}\n${key}`)));
  return btoa(String.fromCharCode(...digest.slice(0, 16))).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

export function randomId(bytes: number) {
  const b = crypto.getRandomValues(new Uint8Array(bytes));
  return btoa(String.fromCharCode(...b)).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

export async function sha256(s: string) {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(s));
  return Array.from(new Uint8Array(digest), (b) => b.toString(16).padStart(2, "0")).join("");
}

/**
 * A `bindToDevice` link's device secret: HMAC-SHA256 of the session's `deviceNonce` keyed by the link's token, cut to
 * 24 bytes so the cookie looks as before. Every instance computes the same one, so first loads on two of them agree;
 * the store has the nonce but not the token, and a forwarded link has the token but not the nonce.
 */
export async function deviceSecret(token: string, nonce: string) {
  const enc = new TextEncoder();
  const key = await crypto.subtle.importKey("raw", enc.encode(token), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  const mac = new Uint8Array(await crypto.subtle.sign("HMAC", key, enc.encode(nonce))).slice(0, 24);
  return btoa(String.fromCharCode(...mac)).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

/** A `verify` link's cookie for a browser that typed the right PIN or code: the same derivation, apart from the device's. */
export function verifiedSecret(token: string, nonce: string) {
  return deviceSecret(token, `verified:${nonce}`);
}

/** A session to hand to the developer's code (handlers, the verifier): without the device nonce, which with the link makes the cookie. */
export function withoutNonce<T extends { deviceNonce?: string }>(session: T): Omit<T, "deviceNonce"> {
  const { deviceNonce: _, ...rest } = session;
  return rest;
}

/** What marks `ctx.unchanged()`'s answer. */
export const UNCHANGED = Symbol("ui-calling.unchanged");
/** Whether a handler returned `ctx.unchanged()`. */
export const isUnchanged = (v: unknown): v is { readonly [UNCHANGED]: true; data?: unknown } => typeof v === "object" && v !== null && UNCHANGED in v;

/** Best match for a locale: exact tag, then its language ("es-MX" → "es"), then English, then anything. */
export function pickLocalized<T>(map: Record<string, T> | undefined, locale: string): T | undefined {
  if (!map) return undefined;
  const lang = locale.toLowerCase().split("-")[0];
  const key =
    Object.keys(map).find((k) => k.toLowerCase() === locale.toLowerCase()) ??
    Object.keys(map).find((k) => k.toLowerCase() === lang) ??
    (map.en !== undefined ? "en" : Object.keys(map)[0]);
  return key === undefined ? undefined : map[key];
}

/** A value written as JSON with its keys in order: the same value gives the same text, whatever order it came in. */
export function canonicalJson(value: unknown) {
  return JSON.stringify(value, (_, v: unknown) =>
    v && typeof v === "object" && !Array.isArray(v) ? Object.fromEntries(Object.entries(v).sort(([x], [y]) => (x < y ? -1 : x > y ? 1 : 0))) : v,
  );
}

/**
 * Event keys in this process's memory: `MemoryStore`'s, and the runtime's own on a store without claims. Keyed by
 * `<sessionId>:<key>`, so `MemoryStore.forget` can find a session's (the runtime's own are only IDs, kept until restart).
 */
export function memoryKeys() {
  const keys = new Map<string, { done: boolean; eventId?: string; at: number; holder?: string }>();
  return {
    keys,
    async claimEventKey(sessionId: string, key: string, staleMs: number, holder?: string): Promise<EventKeyClaim> {
      const k = `${sessionId}:${key}`;
      const found = keys.get(k);
      if (found?.done) return { status: "done", ...(found.eventId ? { eventId: found.eventId } : {}) };
      const mine = holder !== undefined && found?.holder === holder;
      if (found && !mine && found.at > Date.now() - staleMs) return { status: "running" };
      keys.set(k, { done: false, at: Date.now(), holder });
      return { status: "claimed" };
    },
    async finishEventKey(sessionId: string, key: string, eventId: string | undefined) {
      keys.set(`${sessionId}:${key}`, { done: true, eventId, at: Date.now() });
    },
    async releaseEventKey(sessionId: string, key: string, holder?: string) {
      const k = `${sessionId}:${key}`;
      const found = keys.get(k);
      if (found && !found.done && (holder === undefined || found.holder === undefined || found.holder === holder)) keys.delete(k);
    },
  };
}
