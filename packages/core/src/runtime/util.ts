// Small helpers the runtime's modules share.

/** The built-in tool a woken turn can call instead of writing to the user. Not prefixed: it isn't a surface. */
export const STAY_SILENT = "stay_silent";

/** A screen's idempotency key: what `crypto.randomUUID()` makes, or anything of the same kind. */
export const EVENT_KEY = /^[A-Za-z0-9_-]{8,64}$/;

/**
 * A limit from the options as a whole number a database column takes, whatever "no limit" was written as (Infinity,
 * MAX_SAFE_INTEGER). NaN (an environment variable that isn't set) is the default.
 */
export const limit = (value: number | undefined, normal: number) => Math.min(Math.ceil(value === undefined || Number.isNaN(value) ? normal : value), 2 ** 31 - 1);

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
