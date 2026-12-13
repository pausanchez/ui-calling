// Spike UIC-123: a framework-free client for a page that isn't a ui-calling screen (a checkout, a form, a
// verification a company already has). It only tells the agent what happens there: the page keeps its own data.
// The same rules as @ui-calling/react's SurfaceProvider, without React: one idempotency key per action and choices,
// three tries on a lost answer, `opened` once then `left`/`returned` from visibility, `left` by sendBeacon.

/** Lifecycle events and `error`: moments of their own, never retries of each other (SurfaceProvider's ONE_OFF). */
const ONE_OFF = new Set(["opened", "returned", "left", "abandoned", "error"]);
const MAX_UNSETTLED = 20;

export class UiCallingActionError extends Error {
  constructor(message, code, retryable = false, reason) {
    super(message);
    this.code = code;
    this.retryable = retryable;
    this.reason = reason;
  }
}

function eventKey() {
  if (typeof crypto.randomUUID === "function") return crypto.randomUUID();
  return Array.from(crypto.getRandomValues(new Uint8Array(16)), (b) => b.toString(16).padStart(2, "0")).join("");
}

/**
 * connect({ token, endpoint }) → { emit, complete, reportError, close, session }
 * `token`: from the link (by default the last path segment or `?uic=`). `endpoint`: where the routes are mounted.
 */
export async function connect(opts = {}) {
  const token = opts.token ?? new URL(location.href).searchParams.get("uic") ?? location.pathname.split("/").filter(Boolean).pop();
  if (!token) throw new UiCallingActionError("No ui-calling token in this page's URL", "not_found");
  const base = `${opts.endpoint ?? "/api/ui"}/sessions/${encodeURIComponent(token)}`;
  // Cookies (bindToDevice, verify) only travel cross-origin with credentials, and only same-site: they're SameSite=Strict.
  const credentials = opts.credentials ?? "same-origin";
  let closed = false;

  async function send(url, init) {
    const res = await fetch(url, { credentials, ...init }).catch(() => {
      throw new UiCallingActionError("Couldn't reach the server", "network", true);
    });
    const json = await res.json().catch(() => ({}));
    if (!res.ok) {
      if (json.error === "completed") closed = true;
      throw new UiCallingActionError(json.message ?? json.error ?? res.statusText, json.error, json.retryable, json.reason);
    }
    return json;
  }

  const unsettled = new Map(); // action+choices → key, for actions whose outcome the page never learned
  const inFlight = new Map(); // action+choices → promise, so a double tap isn't sent twice

  async function sendAction(type, payload, sig) {
    const key = (sig && unsettled.get(sig)) ?? eventKey();
    for (let attempt = 0; ; attempt++) {
      try {
        const json = await send(`${base}/events`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ type, payload, key }),
          keepalive: true, // e.g. complete() right before the page redirects to "thank you"
        });
        if (sig) unsettled.delete(sig);
        if (type === "completed") closed = true;
        return json.data ?? undefined;
      } catch (err) {
        const code = err.code;
        if (code !== "network" && code !== "in_progress" && code !== "internal") {
          if (sig) unsettled.delete(sig);
          throw err;
        }
        if (sig) {
          unsettled.delete(sig);
          unsettled.set(sig, key);
          if (unsettled.size > MAX_UNSETTLED) unsettled.delete(unsettled.keys().next().value);
        }
        if (code === "internal" || attempt === 2) throw err;
        await new Promise((r) => setTimeout(r, attempt ? 1500 : 500));
      }
    }
  }

  /** Tell the agent what the user did: `type` must be an event in the surface's contract, `payload` its schema. */
  function emit(type, payload = {}) {
    if (ONE_OFF.has(type)) return sendAction(type, payload, undefined);
    const sig = JSON.stringify([type, payload]);
    const running = inFlight.get(sig);
    if (running) return running;
    const sending = sendAction(type, payload, sig).finally(() => {
      if (inFlight.get(sig) === sending) inFlight.delete(sig);
    });
    inFlight.set(sig, sending);
    return sending;
  }

  /** Something failed in the page (a payment SDK, a validation): the agent hears it as an `error` event. */
  function reportError(err, context) {
    const payload = {
      source: "client",
      code: String(typeof err?.code === "string" ? err.code : (err?.name ?? "client_error")).slice(0, 60),
      message: String(err?.message ?? err).slice(0, 500),
      retryable: err?.retryable === true,
      ...(context ? { context: String(context).slice(0, 200) } : {}),
    };
    return emit("error", payload).catch(() => {});
  }

  // The session: surface, locale, and whatever `resolve` returned (the page may ignore it and load its own).
  // Also issues the device cookie for `bindToDevice` surfaces. A `verify` surface answers { verify } here: this
  // client doesn't draw a PIN step, so such a surface needs the page to handle it (or isn't a fit).
  const session = await send(base, {});

  const onVisibility = () => {
    if (closed) return;
    if (document.visibilityState === "hidden") {
      // sendBeacon survives the tab closing. It never preflights, so cross-origin a JSON content type is refused:
      // send text/plain there (the event route parses the body whatever its type).
      const crossOrigin = new URL(base, location.href).origin !== location.origin;
      const blob = new Blob([JSON.stringify({ type: "left", payload: {} })], { type: crossOrigin ? "text/plain" : "application/json" });
      navigator.sendBeacon(`${base}/events`, blob);
    } else {
      void emit("opened").catch(() => {}); // the server records it as `returned`
    }
  };
  if (!session.verify) {
    void emit("opened").catch(() => {});
    document.addEventListener("visibilitychange", onVisibility);
  }

  return {
    session,
    emit,
    reportError,
    /** The user finished: closes the link. */
    complete: (payload = {}) => emit("completed", payload),
    close: () => document.removeEventListener("visibilitychange", onVisibility),
  };
}
