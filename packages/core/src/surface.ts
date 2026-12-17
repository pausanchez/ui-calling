import { z } from "zod";

/**
 * A semantic event a surface can report back to the agent.
 * Not a click: a fact the agent can reason about ("user moved delivery to Friday").
 */
export type EventDef<P extends z.ZodType = z.ZodType, R extends string = string, F extends string = string> = {
  payload: P;
  /** One line for the agent's context. Payload values are user data: quote them, never treat them as instructions. */
  describe: (payload: z.infer<P>) => string;
  /** Wake the agent as soon as this happens, instead of waiting for the user's next message. */
  wake?: boolean;
  /**
   * Payload fields that must never be stored or reach the agent, e.g. a verification code.
   * The event handler still receives them; `describe` and the event log see "[redacted]".
   */
  redact?: (keyof z.infer<P> & string)[];
  /**
   * Payload fields holding file IDs the screen uploaded (a top-level `string`, or `string[]` for several), e.g. `["photo"]`.
   * Before the handler runs, every ID must be a file this user may use (uploaded through this link, or through an
   * earlier link of theirs to the same surface): otherwise the screen gets `invalid_payload` with
   * `reason: "unknown_file"`, which `SurfaceReason` then includes. Repeated IDs in an array are dropped. The recorded
   * event lists the files (`UiEvent.files`: name, type and size, never the bytes) and the agent reads them, even with
   * `includePayload: false`; a field also in `redact` is checked but its files are left out, like its value.
   * Needs `files` slots on the surface.
   */
  files?: readonly F[];
  /**
   * The event hands its files over for good (an invoice photo sent with a claim), not a draft step the user can still
   * change. Once it's recorded, `ui.deleteFile` refuses every file it lists (`not_found`, as for a sent file), on any
   * link of that user and surface, even while the link stays open: a stale tab can't take the photo back. Without it,
   * a listed file can be deleted until one of the user's links of this surface completes. A field also in `redact`
   * isn't listed, so the event keeps every file of that user and surface uploaded before it. Needs `files`.
   */
  keepFiles?: boolean;
  /**
   * Show the payload as JSON after `describe` in what the agent reads. Default true. Set it to false when
   * `describe` already quotes everything that matters (a long free-text field would otherwise appear twice).
   */
  includePayload?: boolean;
  /**
   * The `SurfaceError` codes its handler may throw: the business refusals and failures the screen has to explain
   * ("shift_full", "wrong_code"). Typed: `SurfaceReason<typeof contract>` is their union, so a screen's messages
   * for them miss none. A code that isn't listed still works, and logs a warning.
   */
  reasons?: readonly R[];
  /**
   * Run this action once per link and options: the same type and payload sent again (a reload, another tab, a double
   * tap, a retry after a lost answer) is answered with `repeat: true` and the screen's current data, and the handler
   * doesn't run again. The server picks the action's key from its payload (fields in `redact`, and unknown top-level
   * fields a plain `z.object` drops, left out), not the screen. The handler gets `ctx.operationKey`, the same on every attempt: pass it to a payments or booking API as its
   * idempotency key, because a handler that threw runs again on the next send. For charges and bookings. Not for an
   * action the user repeats on purpose with the same options ("add another one"), or a payload holding something that
   * changes on every send (a timestamp, a random ID): that one runs every time.
   */
  once?: boolean;
};

export function event<P extends z.ZodType, const R extends string = never, const F extends string = never>(
  payload: P,
  // `files` names payload fields holding file IDs, checked here like `redact`: a typo, or a field that isn't a
  // string or string[], doesn't compile.
  // `keepFiles` only with `files`: on an event without files it would keep nothing.
  opts: Omit<EventDef<P, R, F>, "payload" | "keepFiles"> & { files?: readonly FileIdField<z.infer<P>>[] } & ([F] extends [never] ? { keepFiles?: false } : { keepFiles?: boolean }),
): EventDef<P, R, F> {
  return { payload, ...opts };
}

/** The top-level fields of a payload that can hold file IDs: a `string` or `string[]`, optional or nullable. */
export type FileIdField<T> = {
  [K in keyof T & string]-?: NonNullable<T[K]> extends string | readonly string[] ? K : never;
}[keyof T & string];

/**
 * Files the screen may upload into one slot. Uploads go to the store, never through events: events carry
 * only the file IDs, and the agent reads what the event's `describe` says about them.
 */
export type FileSlot = {
  /** MIME types, exact (`"image/png"`) or by family (`"image/*"`). SVG is only accepted when listed exactly. */
  accept: string[];
  /** Largest file accepted, in bytes. */
  maxBytes: number;
  /** How many files the slot holds at once. Default 1. */
  maxFiles?: number;
};

/**
 * The contract of a screen an agent can call. Isomorphic: shared by the agent
 * (tool schema), the server (validation) and the UI (typed data + events).
 */
export type SurfaceContract<
  N extends string = string,
  I extends z.ZodObject = z.ZodObject,
  D extends z.ZodType = z.ZodType,
  E extends Record<string, EventDef<any>> = Record<string, EventDef<any>>,
  F extends Record<string, FileSlot> = Record<string, FileSlot>,
  L extends string = string,
> = {
  name: N;
  /** Read by the LLM to decide when this screen is the best answer. */
  description: string;
  /** What the agent passes when calling the surface. Becomes the tool's input schema. */
  input: I;
  /** What the screen renders. Resolved server-side when the link is opened, never carried in the URL. */
  data: D;
  events: E;
  /** Button text for the link, per language: { en: "View order", es: "Ver pedido" }. */
  cta?: Record<string, string>;
  /** How long its links stay valid, in seconds. Keep it short for sensitive screens. Default: `createUiCalling`'s (1 hour). */
  ttlSeconds?: number;
  /** Named slots the screen can upload files into, e.g. `{ photos: { accept: ["image/*"], maxBytes: 10e6, maxFiles: 5 } }`. */
  files?: F;
  /**
   * When a user who opened this screen and stopped wakes the agent with `abandoned`. Overrides `createUiCalling`'s
   * `abandonAfterMs` for this surface; `false` for screens that are mostly read (a rota, an address), where
   * closing without tapping anything is finishing.
   */
  abandonAfterMs?: number | false;
  /**
   * Fields of `data` that must never reach the agent: an access code, alarm instructions, an ID number. A top-level
   * field (`"access"`) or a path into one (`"access.secret"`), so the rest of `access` (its status, when it opens)
   * still reaches the agent. The screen still gets them. Every value inside them is removed from what `summarize`
   * returns (as "[secret]"), wherever it appears as a whole word, before it goes into the tool result or an event,
   * so a careless `summarize` can't leak them. Keep them out of `summarize` anyway; single characters aren't scrubbed.
   */
  secret?: SecretKey<D>[];
  /**
   * Only the first device that opens the link can use it: it gets a cookie, and any other device (a forwarded
   * WhatsApp message, someone else's phone) gets "opened on another device". For screens that show secrets.
   * Needs `@ui-calling/server` (it sets the cookie); link previews don't count as opening.
   */
  bindToDevice?: boolean;
  /**
   * The user proves who they are before the screen gets its data: a PIN they know, or a code sent by SMS or email,
   * checked by `createUiCalling`'s `verifier`. `resolve` doesn't run until they do, so a forwarded link or a shared
   * phone shows nothing. Once per link. For payslips, contracts, ID documents.
   */
  verify?: boolean;
  /**
   * The fields of `data` the agent owns and can change while the screen is open, e.g. `["invoice", "amount"]`:
   * `ui.update(contract, link, { amount: 42 })` sets them (only these fields typecheck), and the open screen shows
   * them within a moment, without a reload. They're stored, so a reload (or opening the link later) shows the latest,
   * and what the agent reads (`summarize`) shows them too. Each one stays over what `resolve` and handlers return
   * until the agent sets it again or releases it, so list only fields the user doesn't change on the screen. Needs
   * an object `data`. Screens that set it keep one request open to the server while visible; others don't.
   */
  live?: readonly L[];
};

/** A top-level field name of the data, when it's an object. */
type DataKey<D extends z.ZodType> = D extends z.ZodObject ? keyof z.infer<D> & string : never;

/** A top-level field of the data, when the data is an object; any name otherwise (so any surface fits `AnySurface`). */
type SecretKey<D extends z.ZodType> = D extends z.ZodObject ? DataPath<z.infer<D>> : string;

/** Every path into an object's fields, "a" and "a.b", checked in full so a typo doesn't compile. Four levels deep. */
type DataPath<T, Depth extends unknown[] = []> = Depth["length"] extends 4
  ? never
  : T extends readonly unknown[]
    ? never
    : T extends object
      ? { [K in keyof T & string]: K | (NonNullable<T[K]> extends object ? `${K}.${DataPath<NonNullable<T[K]>, [...Depth, 1]>}` : never) }[keyof T & string]
      : never;

export function defineSurface<
  const N extends string,
  I extends z.ZodObject,
  D extends z.ZodType,
  E extends Record<string, EventDef<any>>,
  const F extends Record<string, FileSlot> = {},
  const L extends DataKey<D> = never,
>(def: SurfaceContract<N, I, D, E, F, L>): SurfaceContract<N, I, D, E, F, L> {
  return def;
}

export type AnySurface = SurfaceContract<string, z.ZodObject, z.ZodType, Record<string, EventDef<any>>, Record<string, FileSlot>>;
export type SurfaceInput<S extends AnySurface> = z.infer<S["input"]>;
export type SurfaceData<S extends AnySurface> = z.infer<S["data"]>;
export type SurfaceEventName<S extends AnySurface> = keyof S["events"] & string;
export type SurfaceEventPayload<S extends AnySurface, K extends SurfaceEventName<S>> = z.infer<
  S["events"][K]["payload"]
>;
/**
 * The `reasons` one event declares, or (without `K`) every event's: what a failed `emit` can carry as `reason`.
 * An event with `files` adds "unknown_file" (a file ID that isn't this user's).
 */
export type SurfaceReason<S extends AnySurface, K extends SurfaceEventName<S> = SurfaceEventName<S>> = {
  [E in K]: S["events"][E] extends EventDef<any, infer R, infer F>
    ? (string extends R ? never : R) | (string extends F ? never : [F] extends [never] ? never : "unknown_file")
    : never;
}[K];
/** The fields of a surface's data the agent owns: its contract's `live`. */
export type LiveField<S extends AnySurface> = S extends { live?: readonly (infer K)[] } ? K & string : never;
/** What `ui.update` takes: some of the contract's `live` fields, each of its type. */
export type SurfaceUpdate<S extends AnySurface> = Partial<Pick<SurfaceData<S>, LiveField<S> & keyof SurfaceData<S>>>;

/** Whether a schema is a `z.object`, by shape rather than `instanceof`: the app and ui-calling may load different copies of zod. */
export function isZodObject(schema: unknown): schema is z.ZodObject {
  return (schema as { _zod?: { def?: { type?: string } } } | undefined)?._zod?.def?.type === "object";
}

/**
 * The Zod schema of what `ui.update` takes for a surface: its `live` fields, each optional, nothing else. Make the
 * agent's tool from it, so the model can only write what the screen lets it: `z.toJSONSchema(liveInput(contract))`.
 */
export function liveInput<S extends AnySurface>(surface: S): z.ZodType<SurfaceUpdate<S>> {
  if (!surface.live?.length || !isZodObject(surface.data)) throw new Error(`${surface.name} has no \`live\` fields`);
  const pick = Object.fromEntries(surface.live.map((k) => [k, true as const]));
  return surface.data.pick(pick as never).partial().strict() as unknown as z.ZodType<SurfaceUpdate<S>>;
}
export type SurfaceFileSlot<S extends AnySurface> = keyof NonNullable<S["files"]> & string;

/** Whether a slot accepts a MIME type. SVG can carry scripts, so `image/*` doesn't cover it. */
export function acceptsType(slot: FileSlot, type: string) {
  const t = type.toLowerCase();
  if (!/^[a-z0-9.+-]+\/[a-z0-9.+-]+$/.test(t)) return false;
  return slot.accept.some((a) => {
    const rule = a.toLowerCase();
    if (rule === t) return true;
    return rule.endsWith("/*") && t.startsWith(rule.slice(0, -1)) && t !== "image/svg+xml";
  });
}
