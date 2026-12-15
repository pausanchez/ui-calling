import { z } from "zod";
import { UiCallingError, type UiSession } from "../types";
import type { SurfaceImpl, Who } from "../runtime";
import type { createAbandon } from "./abandon";
import { eventFinder, type RuntimeContext } from "./context";
import { throwForced } from "./dev";
import type { createEmit } from "./emit";
import type { createEvents } from "./events";
import type { createLive } from "./live";
import { safeSummary } from "./summary";
import { LOCALE } from "./tools";
import { pickLocalized, randomId, sha256 } from "./util";
import type { createVerify } from "./verify";

/** What the links module needs from the rest of the runtime, until those parts are modules of their own. */
export type LinksDeps = Pick<ReturnType<typeof createEvents>, "captureTrace" | "toErrorInfo" | "recordError"> &
  Pick<ReturnType<typeof createLive>, "shown" | "liveForScreen"> &
  Pick<ReturnType<typeof createVerify>, "needsVerify" | "verifyPrompt"> &
  Pick<ReturnType<typeof createEmit>, "ctxOf"> &
  Pick<ReturnType<typeof createAbandon>, "restore"> & {
    byTool: Map<string, SurfaceImpl<any>>;
    ttl: number;
    pathPrefix: string;
    defaultLocale: string;
    sessionFor(token: string): Promise<UiSession>;
    atSession(err: UiCallingError, session: UiSession): UiCallingError;
  };

/** What `ui.call` returns: what `runTool` turns into the model's tool result. */
export type Called = {
  url: string;
  sessionId: string;
  surface: string;
  locale: string;
  /** Button text in the session's language, for channels that send the link as a button. */
  ctaLabel: string;
  expiresAt: string;
  summary: string | undefined;
};

/** A link's two ends: the agent creating it (`ui.call`), and the screen loading it (`ui.open`). */
export function createLinks(
  { opts, store, impls, time, trace }: RuntimeContext,
  { byTool, ttl, pathPrefix, defaultLocale, restore, sessionFor, captureTrace, ctxOf, needsVerify, verifyPrompt, toErrorInfo, recordError, atSession, shown, liveForScreen }: LinksDeps,
) {
  /** `ui.call`. */
  async function call(toolName: string, rawInput: unknown, who: Who): Promise<Called> {
    void restore();
    // Only the tool names the model was given: a bare surface name isn't a tool.
    const impl = byTool.get(toolName);
    if (!impl) throw new UiCallingError("unknown_surface", `No surface for tool ${toolName}`);
    const parsed = impl.surface.input.extend({ locale: LOCALE.optional() }).safeParse(rawInput);
    if (!parsed.success) throw new UiCallingError("invalid_payload", z.prettifyError(parsed.error));
    const { locale = defaultLocale, ...input } = parsed.data as { locale?: string } & Record<string, unknown>;

    const token = randomId(24);
    const now = new Date();
    const session: UiSession = {
      id: randomId(10),
      conversationId: who.conversationId,
      subject: who.subject,
      surface: impl.surface.name,
      input,
      locale,
      status: "sent",
      createdAt: now.toISOString(),
      expiresAt: new Date(now.getTime() + (impl.surface.ttlSeconds ?? ttl) * 1000).toISOString(),
    };
    // bindToDevice and verify: with the token, which the store doesn't keep, every instance derives the same cookie.
    if (impl.surface.bindToDevice || impl.surface.verify) session.deviceNonce = randomId(24);
    const traceparent = captureTrace();
    if (traceparent) session.traceparent = traceparent;
    // Resolve once now so the agent knows what the user will see (and bad input fails early).
    const data = await impl.resolve(input as never, ctxOf(session, undefined, false));
    const summary = safeSummary(impl, data, { time });
    await store.createSession(session, await sha256(token));
    trace(session, { step: "link.created" });
    return {
      url: `${opts.baseUrl}${pathPrefix}${token}`,
      sessionId: session.id,
      surface: impl.surface.name,
      locale,
      /** Button text in the session's language, for channels that send the link as a button. */
      ctaLabel: pickLocalized<string>(impl.surface.cta, locale) ?? "Open",
      expiresAt: session.expiresAt,
      summary,
    };
  }

  /** `ui.open`. */
  async function open(token: string) {
    const session = await sessionFor(token);
    // Nothing about the user before they prove who they are: not the data, not even whether resolve would work.
    if (needsVerify(session)) {
      return { surface: session.surface, locale: session.locale, data: undefined, expiresAt: session.expiresAt, verify: verifyPrompt(session), live: undefined };
    }
    const impl = impls.get(session.surface)!;
    let data;
    try {
      throwForced(session);
      data = await impl.resolve(session.input as never, ctxOf(session));
    } catch (err) {
      const info = toErrorInfo(err);
      // Reloading a screen whose data is down fails the same way each time: while this code's last load error is the
      // newest thing the agent has, another copy tells it nothing, and each would take one of the link's events, until
      // the user's actions are refused (UIC-109). After anything newer (it loaded, they acted), it's recorded again.
      const find = eventFinder(store, session.id);
      const last = await find({ kind: "error", payload: { source: "load", code: info.code }, last: true });
      const told = last && !(await find({ after: last.id }));
      if (told) console.warn(`[ui-calling] ${session.surface} load error ${info.code} again, not recorded twice: ${info.message}`);
      else await recordError(session, info, "load");
      throw atSession(
        info.refused
          ? new UiCallingError("refused", "This screen can't be shown", 422, info.retryable, info.code)
          : new UiCallingError("upstream_error", "This screen couldn't load right now", 502, info.retryable, info.code),
        session,
      );
    }
    // Live screens get what the agent set so far, and where to wait from for the next change (waitForUpdate).
    const live = impl.surface.live ? (session.live ?? { revision: 0, data: {}, at: session.createdAt }) : undefined;
    data = shown(session, data, live);
    return { surface: session.surface, locale: session.locale, data, expiresAt: session.expiresAt, live: liveForScreen(live) };
  }

  return { call, open };
}
