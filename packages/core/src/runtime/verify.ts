import type { SessionCounter } from "../store";
import { UiCallingError, type ErrorSource, type UiEvent, type UiSession } from "../types";
import type { ErrorInfo } from "../runtime";
import type { HeldEvent, RuntimeContext } from "./context";
import { deviceSecret, limit, randomId, sha256, verifiedSecret, withoutNonce } from "./util";

/** Codes sent per link on `verify` surfaces: a script holding the link can't spend the SMS budget. */
const MAX_CODES_PER_LINK = 3;

/** What the verify module needs from the rest of the runtime, until those parts are modules of their own. */
export type VerifyDeps = {
  sessionFor(token: string): Promise<UiSession>;
  atSession(err: UiCallingError, session: UiSession): UiCallingError;
  count(session: UiSession, counter: SessionCounter, by: number, max?: number): Promise<number | undefined>;
  updateSession(id: string, patch: Partial<UiSession>): Promise<void>;
  recordError(session: UiSession, info: ErrorInfo, source: ErrorSource, action?: string, attempted?: string, held?: HeldEvent): Promise<UiEvent | undefined>;
  storeError(session: UiSession, info: ErrorInfo, source: ErrorSource, action?: string, attempted?: string, held?: HeldEvent): Promise<UiEvent>;
  toErrorInfo(err: unknown): ErrorInfo;
};

/**
 * Who may use a link: a PIN or code (`verify` surfaces), with a limited number of attempts and codes sent shared by
 * requests sent at once, and the browser a link is bound to (`bindToDevice`).
 */
export function createVerify({ opts, store, impls }: RuntimeContext, { sessionFor, atSession, count, updateSession, recordError, storeError, toErrorInfo }: VerifyDeps) {
  const maxVerifyAttempts = limit(opts.maxVerifyAttempts, 5);
  // bindToDevice: the secret issued on a link's first open, kept for a few seconds so parallel first requests agree.
  const claims = new Map<string, { secret: string; until: number }>();
  // No limit is 0, as anything a timer can't hold: setTimeout fires at once for those.
  const timeoutMs = opts.verifyTimeoutMs ?? 30_000;
  const verifyTimeoutMs = timeoutMs > 0 && timeoutMs < 2 ** 31 ? timeoutMs : 0;
  // When an attempt without an answer is lost: past any check's limit, and past the difference between two servers' clocks.
  const lostAfterMs = verifyTimeoutMs ? Math.max(2 * verifyTimeoutMs, 60_000) : Infinity;
  const needsVerify = (session: UiSession) => Boolean(impls.get(session.surface)?.surface.verify && !session.verifiedAt);
  /** A session the user may act on: verified, when its surface asks for it. */
  async function verifiedSession(token: string) {
    const session = await sessionFor(token);
    if (needsVerify(session)) throw atSession(new UiCallingError("verification_required", "Verify first"), session);
    return session;
  }
  // When this runtime started: a `verify` link created since then without its nonce lost it in the store.
  const startedAt = new Date().toISOString();
  let warnedNoNonce = false;
  /**
   * Whether this browser carries the cookie of a `verify` link, the one given for typing the right PIN or code. It
   * doesn't depend on whether the link is verified yet, which can change while a request is on its way: the cookie
   * can only have come from the right answer. True for other surfaces, and for links created before `deviceNonce`
   * existed, which stay verified for whoever holds them.
   */
  async function browserVerified(token: string, presented?: string): Promise<boolean> {
    const session = await sessionFor(token);
    if (!impls.get(session.surface)?.surface.verify) return true;
    if (!session.deviceNonce) {
      if (!warnedNoNonce && session.createdAt >= startedAt) {
        warnedNoNonce = true;
        console.warn("[ui-calling] a verify link came back from the store without deviceNonce: it's verified for anyone holding it, not per browser. Keep every UiSession field your store is given.");
      }
      return true;
    }
    if (!presented) return false;
    // Compared as hashes: the time it takes says nothing about the secret.
    return (await sha256(presented)) === (await sha256(await verifiedSecret(token, session.deviceNonce)));
  }
  /** What `open` answers a browser that hasn't verified a link another one has: the PIN step, no data. */
  async function promptFor(token: string) {
    const session = await sessionFor(token);
    return { surface: session.surface, locale: session.locale, data: undefined, expiresAt: session.expiresAt, verify: verifyPrompt(session), live: undefined };
  }
  const tooManyAttempts = (session: UiSession) => atSession(new UiCallingError("verification_locked", "Too many wrong attempts on this link"), session);

  /**
   * Take one of the link's attempts before checking what was typed, so requests sent at once share them. Taken ones
   * (`verifyChecks`) and wrong ones (`verifyFailures`) are counted apart: only wrong ones lock the link or show on the
   * screen, so someone reloading while their PIN is checked isn't told they're out of tries. Throws when none is free;
   * false when the link was verified meanwhile.
   */
  async function takeAttempt(session: UiSession, again: boolean): Promise<boolean> {
    if ((session.verifyFailures ?? 0) >= maxVerifyAttempts) throw tooManyAttempts(session);
    let taken = session.verifyChecks ?? 0;
    // A version before `verifyChecks` took the ones already answered: count them in. `max` is what they come to, so of
    // two requests at once only one does.
    const uncounted = (session.verifyFailures ?? 0) - taken;
    if (uncounted > 0) {
      await count(session, "verifyChecks", uncounted, taken + uncounted);
      taken += uncounted;
    }
    if (taken < maxVerifyAttempts) {
      // Before taking it: whoever finds none free must see that one was just taken.
      await updateSession(session.id, { verifyTriedAt: new Date().toISOString() });
      if ((await count(session, "verifyChecks", 1, maxVerifyAttempts)) !== undefined) return true;
    }
    const now = await store.getSession(session.id);
    if (!now) throw new UiCallingError("not_found", "Unknown link");
    if (!again && !needsVerify(now)) return false;
    // Nothing has been checked for longer than a check can take, so the ones not answered died with their instance.
    // They count as wrong: otherwise the link would neither open nor lock.
    if ((now.verifyChecks ?? 0) >= maxVerifyAttempts && Date.now() - Date.parse(now.verifyTriedAt ?? now.createdAt) > lostAfterMs) {
      while (!(await wrongAttempt(now)));
      throw tooManyAttempts(session);
    }
    if ((now.verifyFailures ?? 0) >= maxVerifyAttempts) throw tooManyAttempts(session);
    throw atSession(new UiCallingError("in_progress", "Another attempt is still being checked", 409, true), session);
  }

  /** Count a wrong attempt. True when the link is locked; only the one that locks it tells the agent. */
  async function wrongAttempt(session: UiSession): Promise<boolean> {
    const wrong = await count(session, "verifyFailures", 1, maxVerifyAttempts);
    if (wrong === undefined) return true;
    const locked = wrong === maxVerifyAttempts;
    // The link locks once, and the agent has to know: it's recorded even past `maxEventsPerSession`.
    await (locked ? storeError : recordError)(
      session,
      locked
        ? session.verifiedAt
          ? // Typed in another browser the link reached: the one that verified keeps working.
            { code: "verification_locked", message: "Too many wrong PINs or codes in another browser; this link takes no more, but the browser that verified it still opens it", retryable: false }
          : { code: "verification_locked", message: "Too many wrong PINs or codes; this link is locked", retryable: false }
        : { code: "wrong_code", message: "Wrong PIN or code", retryable: true, refused: true },
      "action",
      "verify",
      "verify their identity",
    );
    return locked;
  }

  /** The verifier's answer, or an error after `verifyTimeoutMs`: one that hangs must not keep the user's attempts. */
  async function checkTyped(session: UiSession, typed: string): Promise<boolean> {
    if (!verifyTimeoutMs) return opts.verifier!.check(withoutNonce(session) as UiSession, typed);
    let timer: ReturnType<typeof setTimeout> | undefined;
    const late = new Promise<never>((_, fail) => {
      timer = setTimeout(() => fail(atSession(new UiCallingError("upstream_error", "The PIN or code couldn't be checked in time", 502, true, "verifier_timeout"), session)), verifyTimeoutMs);
    });
    try {
      return await Promise.race([opts.verifier!.check(withoutNonce(session) as UiSession, typed), late]);
    } finally {
      clearTimeout(timer);
    }
  }

  const verifyPrompt = (session: UiSession) => ({ kind: opts.verifier!.kind, attemptsLeft: Math.max(0, maxVerifyAttempts - (session.verifyFailures ?? 0)) });

  /** `ui.sendCode`. `again`: for a browser that hasn't verified a link another one has. */
  async function sendCode(token: string, again = false): Promise<{ hint?: string }> {
    const session = await sessionFor(token);
    if (!(again || needsVerify(session)) || !opts.verifier?.send) return {};
    if ((session.verifyFailures ?? 0) >= maxVerifyAttempts) throw tooManyAttempts(session);
    // Counted before sending, so requests at once can't send more. One that fails stays counted: it may have gone out.
    if ((await count(session, "verifySends", 1, MAX_CODES_PER_LINK)) === undefined) {
      throw atSession(new UiCallingError("refused", "No more codes for this link", 422, false, "too_many_codes"), session);
    }
    try {
      return (await opts.verifier.send(withoutNonce(session) as UiSession, session.locale)) ?? {};
    } catch (err) {
      const info = toErrorInfo(err);
      await recordError(session, info, "action", "verify", "send the user a verification code");
      throw atSession(
        info.refused
          ? new UiCallingError("refused", "No code could be sent", 422, info.retryable, info.code)
          : new UiCallingError("upstream_error", "The code couldn't be sent right now", 502, info.retryable, info.code),
        session,
      );
    }
  }

  /**
   * `ui.verify`, all but opening the screen: returns once the link may be opened, throws otherwise. `again`: for a
   * browser that hasn't verified a link another one has. `issue`: the cookie for the browser that typed it right.
   */
  async function verify(token: string, typed: string, again = false): Promise<{ issue?: string }> {
    const session = await sessionFor(token);
    if (!again && !needsVerify(session)) return {};
    if (!(await takeAttempt(session, again))) return {};
    let ok: boolean;
    try {
      // What the user typed goes to the verifier only: bounded, never stored or shown to the agent.
      ok = typed.length > 0 && typed.length <= 64 && (await checkTyped(session, typed.trim()));
      if (ok && !session.verifiedAt) await updateSession(session.id, { verifiedAt: new Date().toISOString() });
    } catch (err) {
      // The verifier couldn't tell, or the right answer couldn't be stored: not the user's mistake, so the attempt
      // is theirs again.
      await count(session, "verifyChecks", -1).catch((e) => console.error("[ui-calling] couldn't give back a PIN attempt", e));
      throw err;
    }
    if (ok) {
      // Only wrong ones count against the link: a right one gives its attempt back, or each browser the link is
      // verified in would use one up.
      await count(session, "verifyChecks", -1).catch((e) => console.error("[ui-calling] couldn't give back a PIN attempt", e));
      return session.deviceNonce ? { issue: await verifiedSecret(token, session.deviceNonce) } : {};
    }
    if (await wrongAttempt(session)) throw tooManyAttempts(session);
    throw atSession(new UiCallingError("refused", "Wrong PIN or code", 422, true, "wrong_code"), session);
  }

  /** `ui.device`. */
  async function device(token: string, presented?: string): Promise<{ issue?: string }> {
    const session = await sessionFor(token);
    if (!impls.get(session.surface)?.surface.bindToDevice) return {};
    if (session.deviceHash && presented && (await sha256(presented)) === session.deviceHash) return {};
    // A page often loads twice at once (React's dev mode, a quick reload): requests sent before the browser stored
    // the cookie get the same secret again, for a few seconds after the first open.
    const recent = claims.get(session.id);
    if (recent && recent.until > Date.now()) return { issue: recent.secret };
    if (recent) claims.delete(session.id);
    if (!session.deviceHash) {
      // Derived, not drawn: two instances answering first loads at once write the same hash, so neither cookie is lost.
      // Links created before `deviceNonce` existed draw one, as they always did.
      const secret = session.deviceNonce ? await deviceSecret(token, session.deviceNonce) : randomId(24);
      claims.set(session.id, { secret, until: Date.now() + (opts.deviceClaimGraceMs ?? 5_000) });
      await updateSession(session.id, { deviceHash: await sha256(secret) });
      return { issue: secret };
    }
    throw atSession(new UiCallingError("other_device", "This link was already opened on another device"), session);
  }

  return { needsVerify, verifiedSession, verifyPrompt, sendCode, verify, device, browserVerified, promptFor };
}
