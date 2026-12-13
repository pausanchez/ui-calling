import {
  Component,
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
  type ErrorInfo,
  type ReactNode,
} from "react";
import type { AnySurface, SurfaceData, SurfaceEventName, SurfaceEventPayload, SurfaceFileSlot, UiFileRef } from "@ui-calling/core";

/**
 * `completed`: the user already finished on this screen, so its link no longer works.
 * `verify`: the surface sets `verify: true` and the user hasn't typed their PIN or code yet; `SurfaceProvider`
 * shows its own step for it (or your `verifyScreen`) instead of the screen.
 */
type Status = "loading" | "verify" | "ready" | "expired" | "completed" | "error";

/** What a `verify` surface asks before showing anything: a PIN the user knows, or a code sent to them. */
export type VerifyPrompt = { kind: "pin" | "code"; attemptsLeft: number };

/** What `verifyScreen` gets to draw your own verify step. */
export type VerifyStepProps = {
  prompt: VerifyPrompt;
  locale: string;
  /** Check what the user typed. Resolves when it's right (the screen then loads); rejects with a `SurfaceActionError`: `reason: "wrong_code"`, or `code: "verification_locked"`. */
  submit: (typed: string) => Promise<void>;
  /**
   * For `kind: "code"`: `sendCode()` sends a code ("send a new code"). On the step's first load, call
   * `sendCode({ firstLoad: true })`: it sends none while one sent in the last few minutes isn't used yet, so a reload
   * doesn't spend another. Resolves with the verifier's hint for the code, e.g. "SMS to •••• 42".
   */
  sendCode: (opts?: { firstLoad?: boolean }) => Promise<{ hint?: string }>;
};

type ContextValue = {
  status: Status;
  surface?: string;
  /** The session's language; the browser's until the session has loaded. */
  locale: string;
  data: unknown;
  error?: string;
  /** e.g. "upstream_error" when the data source failed (the agent already knows), "not_found" for a bad
   * link, or "network" when the server couldn't be reached. */
  errorCode?: string;
  /** For `errorCode === "upstream_error"` or `"refused"`: `resolve`'s `SurfaceError` code (e.g. "account_not_linked"). */
  errorReason?: string;
  emit: (type: string, payload?: unknown) => Promise<unknown>;
  reload: () => Promise<void>;
  reportError: (err: unknown, context?: string) => void;
  upload: (slot: string, file: File) => Promise<UiFileRef>;
  removeFile: (id: string) => Promise<void>;
  fileUrl: (id: string) => string;
  returnUrl?: string;
};

/**
 * Error thrown by `emit` and `reload`. For `code === "upstream_error"`, `reason` is the server's
 * `SurfaceError` code (e.g. "shift_full"): map it to a message in the user's language.
 * `retryable` says whether trying the same thing again can work; `code === "network"` always is.
 */
export class SurfaceActionError extends Error {
  constructor(
    message: string,
    public code?: string,
    public retryable = false,
    public reason?: string,
  ) {
    super(message);
    this.name = "SurfaceActionError";
  }
}

/** How many actions whose outcome the screen never learned keep their key for a retry. */
const MAX_UNSETTLED = 20;
/**
 * Lifecycle events (core's `LIFECYCLE_EVENTS` but `completed`) and `error`: each one is a moment of its own, so two
 * `opened` are two returns to the screen, and one whose answer was lost must not make a later one look like its
 * retry. Neither shared nor remembered. Listed here, not imported: the screen's bundle takes only types from core.
 */
const ONE_OFF = new Set(["opened", "returned", "left", "abandoned", "error"]);

/** A fresh idempotency key for one action. `randomUUID` needs a secure context, which a phone on the LAN in dev isn't. */
function eventKey() {
  if (typeof crypto.randomUUID === "function") return crypto.randomUUID();
  return Array.from(crypto.getRandomValues(new Uint8Array(16)), (b) => b.toString(16).padStart(2, "0")).join("");
}

const SurfaceContext = createContext<ContextValue | null>(null);

/** What the agent set on a live screen (`ui.update`): every field so far, at a revision. */
type LiveState = { revision: number; data: Record<string, unknown> };

/**
 * Loads the session behind `token` and tracks lifecycle automatically:
 * `opened` on load, `left` when the tab is hidden or closed, `opened` again on return
 * (recorded server-side as `returned`). After `complete()` the link is closed: a tab left open
 * switches to `status: "completed"` as soon as it's used again.
 */
/** A mouse, not a touch screen: the chat is in another tab of this browser, not an app to switch back to. */
function onComputer() {
  return typeof matchMedia === "function" && matchMedia("(hover: hover) and (pointer: fine)").matches;
}

function CloseTabHint({ locale }: { locale: string }) {
  const text = locale.toLowerCase().startsWith("es")
    ? "Ya está. Cierra esta pestaña para volver al chat."
    : "All done. Close this tab to go back to the chat.";
  return (
    <p
      role="status"
      style={{
        position: "fixed",
        insetInline: 16,
        bottom: "calc(16px + env(safe-area-inset-bottom, 0px))",
        margin: "0 auto",
        maxWidth: 420,
        padding: "12px 16px",
        borderRadius: 8,
        background: "var(--foreground, #111)",
        color: "var(--background, #fff)",
        fontSize: 14,
        textAlign: "center",
        zIndex: 50,
      }}
    >
      {text}
    </p>
  );
}

/** How often the first load asks again for a link a server can't serve yet (UIC-134): 31 s in all. */
const LOAD_RETRIES = 5;

export function SurfaceProvider(props: {
  token: string;
  // `| undefined`: callers pass their own optional values on, also under `exactOptionalPropertyTypes`.
  endpoint?: string | undefined;
  returnUrl?: string | undefined;
  /** Your own verify step for `verify` surfaces. Without it, a plain one in the user's language (en/es) styled with your tokens. */
  verifyScreen?: (props: VerifyStepProps) => ReactNode;
  children: ReactNode;
}) {
  const base = `${props.endpoint ?? "/api/ui"}/sessions/${encodeURIComponent(props.token)}`;
  const [state, setState] = useState<{
    status: Status;
    surface?: string;
    locale?: string;
    data?: unknown;
    error?: string;
    errorCode?: string;
    errorReason?: string;
    verify?: VerifyPrompt;
    /** A `live` surface: the agent can change it while it's open. */
    live?: boolean;
  }>({ status: "loading" });
  const opened = useRef(false);
  // Live surfaces: every field the agent set so far (ui.update) and its revision. Applied over any data the screen
  // gets, so an action's answer computed before the agent's latest change can't roll that change back.
  const live = useRef<LiveState | undefined>(undefined);
  const withLive = useCallback((data: unknown) => {
    const set = live.current?.data;
    return set && data && typeof data === "object" && !Array.isArray(data) ? { ...data, ...set } : data;
  }, []);
  /**
   * Keep the newest of the agent's fields: answers to a poll, an action or a reload can arrive in any order, and an
   * older one must never roll the screen back. `reset`: the server's revision went down (a restored store): take it.
   * Returns the fields the agent released (handed back to `resolve`), which only a reload can show.
   */
  const takeLive = useCallback((next: LiveState | undefined, reset = false) => {
    const current = live.current;
    if (!next || (!reset && current && next.revision <= current.revision)) return undefined;
    live.current = next;
    return Object.keys(current?.data ?? {}).filter((k) => !(k in next.data));
  }, []);

  /** Every request after the first load: turns failures into `SurfaceActionError`s, and notices a closed link. */
  const send = useCallback(async (url: string, init: RequestInit) => {
    const res = await fetch(url, init).catch(() => {
      throw new SurfaceActionError("Couldn't reach the server", "network", true);
    });
    const json = await res.json().catch(() => ({}));
    if (!res.ok) {
      if (json.error === "completed") setState((s) => ({ status: "completed", locale: s.locale }));
      throw new SurfaceActionError(json.message ?? json.error ?? res.statusText, json.error, json.retryable, json.reason);
    }
    return json;
  }, []);

  // An action whose outcome the screen never learned (the connection dropped, the server was still on it or failed
  // midway) keeps its key: retrying it, or the user tapping again with the same choices, sends the same key, and the
  // server answers with what the first try did instead of doing it twice. One key per action and choices, so another
  // action in between doesn't make the first one's retry a new action.
  const unsettled = useRef(new Map<string, string>());
  // An action still on its way: the same one again (a double tap) gets its answer instead of being sent twice. Once
  // it answers, the same action again is a new one (adding one more unit), with a new key.
  const inFlight = useRef(new Map<string, Promise<unknown>>());
  const sendAction = useCallback(
    async (type: string, payload: unknown, sig: string | undefined) => {
      const key = (sig && unsettled.current.get(sig)) ?? eventKey();
      let json: { data?: unknown; live?: LiveState };
      for (let attempt = 0; ; attempt++) {
        try {
          json = await send(`${base}/events`, {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ type, payload, key }),
            // `complete()` usually runs as the user follows "Back to chat": let it finish after the page goes.
            keepalive: true,
          });
          if (sig) unsettled.current.delete(sig);
          break;
        } catch (err) {
          const code = (err as SurfaceActionError).code;
          // Any other answer is final: the action was refused or failed, and the server already freed the key.
          if (code !== "network" && code !== "in_progress" && code !== "internal") {
            if (sig) unsettled.current.delete(sig);
            throw err;
          }
          if (sig) {
            // Moved to the end: a screen that tried many different actions, each failing midway, keeps the latest ones'.
            unsettled.current.delete(sig);
            unsettled.current.set(sig, key);
            if (unsettled.current.size > MAX_UNSETTLED) unsettled.current.delete(unsettled.current.keys().next().value!);
          }
          if (code === "internal" || attempt === 2) throw err;
          await new Promise((r) => setTimeout(r, attempt ? 1500 : 500));
        }
      }
      // The link is closed now: show the "done" screen if the user is still here.
      if (type === "completed") {
        setState((s) => ({ status: "completed", locale: s.locale }));
        return undefined;
      }
      // The answer was made with the agent's fields at `json.live`: keep whichever is newer, this or what the poll got.
      takeLive(json.live);
      if (json.data !== undefined && json.data !== null) setState((s) => ({ ...s, data: withLive(json.data) }));
      // Also returned, so the caller can show the outcome of *this* action (a new ticket number) right away.
      return json.data ?? undefined;
    },
    [base, send, withLive, takeLive],
  );
  const emit = useCallback(
    (type: string, payload: unknown = {}): Promise<unknown> => {
      if (ONE_OFF.has(type)) return sendAction(type, payload, undefined);
      let sig: string;
      try {
        sig = JSON.stringify([type, payload]);
      } catch (err) {
        return Promise.reject(err); // a payload JSON can't carry (a BigInt, a cycle): rejected, like the send would be
      }
      const running = inFlight.current.get(sig);
      if (running) return running;
      const sending = sendAction(type, payload, sig).finally(() => {
        if (inFlight.current.get(sig) === sending) inFlight.current.delete(sig);
      });
      inFlight.current.set(sig, sending);
      return sending;
    },
    [sendAction],
  );

  // Each file keeps its retry key until the server answers for it, like an action's: retrying it, here or by
  // calling upload() again with the same File, stores it once even if a response was lost.
  const uploadKeys = useRef(new WeakMap<File, Map<string, string>>());
  /** Upload into one of the contract's file slots. Rejections are `invalid_file`, with `reason` e.g. "file_too_large". */
  const upload = useCallback(
    async (slot: string, file: File) => {
      const keys = uploadKeys.current.get(file) ?? new Map<string, string>();
      uploadKeys.current.set(file, keys);
      const key = keys.get(slot) ?? eventKey();
      keys.set(slot, key);
      for (let attempt = 0; ; attempt++) {
        const body = new FormData();
        body.append("file", file);
        body.append("key", key);
        try {
          const json = await send(`${base}/files/${encodeURIComponent(slot)}`, { method: "POST", body });
          keys.delete(slot);
          return json.file as UiFileRef;
        } catch (err) {
          const code = (err as SurfaceActionError).code;
          // Any other answer is final: the file was refused, and the server freed the key.
          if (code !== "network" && code !== "in_progress" && code !== "internal") {
            keys.delete(slot);
            throw err;
          }
          if (code === "internal" || attempt === 2) throw err;
          await new Promise((r) => setTimeout(r, attempt ? 1500 : 500));
        }
      }
    },
    [base, send],
  );
  const removeFile = useCallback(
    async (id: string) => void (await send(`${base}/files/${encodeURIComponent(id)}`, { method: "DELETE" })),
    [base, send],
  );
  /** Where to show an uploaded file, e.g. as an <img> src. Only works through this link. */
  const fileUrl = useCallback((id: string) => `${base}/files/${encodeURIComponent(id)}`, [base]);

  /** Fetch fresh data, e.g. after a failed action when what's on screen may be stale. */
  const reload = useCallback(async () => {
    const json = await send(base, {});
    takeLive(json.live);
    setState((s) => ({ ...s, data: withLive(json.data) }));
  }, [base, send, withLive, takeLive]);

  /**
   * Tell the agent something failed on the screen, e.g. a third-party API called from the browser.
   * Server-side failures (in `resolve` or event handlers) are reported automatically.
   */
  const reportError = useCallback(
    (err: unknown, context?: string, source: "client" | "render" = "client") => {
      const e = err as { name?: string; code?: unknown; message?: unknown; retryable?: unknown };
      const payload = {
        source,
        code: String(typeof e?.code === "string" ? e.code : (e?.name ?? "client_error")).slice(0, 60),
        message: String(e?.message ?? err).slice(0, 500),
        retryable: e?.retryable === true,
        context: context?.slice(0, 200),
      };
      void emit("error", payload).catch(() => {});
    },
    [emit],
  );

  /** The data is in: show the screen, and record `opened` once (a verify surface only gets here after the PIN). */
  const ready = useCallback(
    (json: { surface: string; locale: string; data: unknown; live?: LiveState }) => {
      takeLive(json.live);
      setState({ status: "ready", surface: json.surface, locale: json.locale, data: json.data, live: Boolean(json.live) });
      if (!opened.current) {
        opened.current = true;
        void emit("opened").catch(() => {});
      }
    },
    [emit],
  );

  const submitVerify = useCallback(
    async (typed: string) => {
      try {
        ready(await send(`${base}/verify`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ code: typed }) }));
      } catch (err) {
        if (err instanceof SurfaceActionError && err.reason === "wrong_code") {
          setState((s) => (s.verify ? { ...s, verify: { ...s.verify, attemptsLeft: Math.max(0, s.verify.attemptsLeft - 1) } } : s));
        }
        throw err;
      }
    },
    [base, send, ready],
  );
  const sendCode = useCallback(
    async (opts?: { firstLoad?: boolean }) =>
      (await send(`${base}/verify/send`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ firstLoad: opts?.firstLoad === true }) })) as { hint?: string },
    [base, send],
  );

  useEffect(() => {
    let cancelled = false;
    let retry: ReturnType<typeof setTimeout> | undefined;
    const load = (tries: number): void =>
      void fetch(base)
      .then(async (res) => {
        // A proxy or host error page isn't JSON: treat it like an unreachable server.
        const json = await res.json().catch(() => ({ error: "network" }));
        if (cancelled) return;
        // A new link this server doesn't have the surface for yet: a deploy is rolling out, and another try may reach
        // a server that has it. Asked again after 1, 2, 4, 8 and 16 s, still loading.
        if (json.reason === "surface_unavailable" && json.retryable && tries < LOAD_RETRIES) {
          retry = setTimeout(() => load(tries + 1), 1000 * 2 ** tries);
          return;
        }
        // Errors for a known link carry its surface and language, so the screen can explain in the user's words.
        const { locale } = json;
        if (json.error === "completed") return setState({ status: "completed", locale });
        // A link previewer that renders the page (iMessage's): the routes refused it before reading the session. Its
        // card may be a snapshot of the page, so every screen keeps its loading placeholder, not "couldn't load".
        if (json.error === "link_preview") return;
        if (res.status === 410) return setState({ status: "expired", locale, error: json.message });
        if (!res.ok) {
          const errorCode = res.status >= 500 && !json.surface ? "network" : (json.error ?? "network");
          return setState({ status: "error", surface: json.surface, locale, error: json.message ?? json.error, errorCode, errorReason: json.reason });
        }
        if (json.verify) return setState({ status: "verify", surface: json.surface, locale: json.locale, verify: json.verify });
        ready(json);
      })
      .catch((e) => !cancelled && setState({ status: "error", error: String(e), errorCode: "network" }));
    load(0);
    return () => {
      cancelled = true;
      clearTimeout(retry);
    };
  }, [base, ready]);

  // Live surfaces: wait for the agent's next change while the screen is visible (the server holds each request until
  // there is one, or about 25 s), and apply it as soon as it comes. Hidden, the request is dropped; back (or back
  // online), it starts again at once, even from a pause after errors, and catches up on every change made meanwhile.
  useEffect(() => {
    if (state.status !== "ready" || !state.live) return;
    let stopped = false;
    let request: AbortController | undefined;
    let wake: (() => void) | undefined;
    const hidden = () => document.visibilityState === "hidden";
    /** Wait `ms` (forever when undefined), or until the tab comes back or the phone gets its connection back. */
    const nap = (ms?: number) =>
      new Promise<void>((r) => {
        const t = ms === undefined ? undefined : setTimeout(() => r(), ms);
        wake = () => {
          clearTimeout(t);
          r();
        };
      });
    let failures = 0;
    const onVisibility = () => {
      if (hidden()) return request?.abort();
      failures = 0;
      wake?.();
    };
    const onOnline = () => {
      failures = 0;
      wake?.();
    };
    document.addEventListener("visibilitychange", onVisibility);
    window.addEventListener("online", onOnline);
    // Set once a host is seen cutting held requests: ask the server to answer before that. Only on a gateway's answer
    // (502/503/504 after a long hold) or two network cuts at about the same duration: a flaky phone network or a
    // deploy restart isn't a host limit. Doubled back after clean holds, so a one-off doesn't stick for the page's life.
    let waitMs: number | undefined;
    let lastCut: number | undefined;
    // How long the host let the last cut request run: a wait growing back stays under it, or it would cut again.
    let cutAt: number | undefined;
    let clean = 0;
    const shorten = (held: number) => {
      cutAt = held;
      const shorter = Math.max(2000, Math.floor(held * 0.6));
      if (waitMs === undefined) {
        console.warn(`[ui-calling] A live screen's request was cut after ${Math.round(held / 1000)} s: asking for ${Math.round(shorter / 1000)} s waits. Set \`liveWaitMs\` (uiCallingRoutes, uiCallingHandler) below your host's request timeout.`);
      }
      waitMs = Math.min(waitMs ?? Infinity, shorter);
      clean = 0;
      lastCut = undefined;
    };
    void (async () => {
      while (!stopped) {
        if (hidden()) {
          await nap();
          continue;
        }
        const from = live.current?.revision ?? 0;
        const started = Date.now();
        request = new AbortController();
        const url = `${base}/live?after=${from}${waitMs === undefined ? "" : `&wait=${waitMs}`}`;
        const res = await fetch(url, { signal: request.signal }).catch(() => undefined);
        if (stopped) return;
        const held = Date.now() - started;
        const json = res ? await res.json().catch(() => ({})) : {};
        if (res?.ok) {
          failures = 0;
          lastCut = undefined;
          if (json.data) {
            const released = takeLive({ revision: json.revision, data: json.data }, json.revision < from);
            if (released?.length) await reload().catch(() => {}); // what resolve says for them: only the server knows
            else if (released) setState((st) => (st.status === "ready" ? { ...st, data: withLive(st.data) } : st));
          }
          // Held the whole wait: the host let it through. A few of those and the wait doubles back toward the server's.
          else if (waitMs !== undefined && held >= waitMs - 500 && ++clean >= 3) {
            const ceiling = Math.floor((cutAt ?? Infinity) * 0.9);
            const next = Math.min(waitMs * 2, ceiling);
            if (next >= 25_000) waitMs = undefined; // the host lets the server's own wait through
            else if (next > waitMs) waitMs = next;
            clean = 0;
          }
          // A server that doesn't hold the request (liveWaitMs: 0) answers at once: ask every few seconds instead.
          if (!json.data && held < 1000) await nap(3000);
          continue;
        }
        if (!res && hidden()) continue; // dropped on purpose
        const code = json.error as string | undefined;
        // An answer about the link itself is final.
        if (code === "completed") return setState((st) => ({ status: "completed", locale: st.locale }));
        if (code === "expired") return setState((st) => ({ status: "expired", locale: st.locale }));
        if (code && ["not_found", "other_device", "verification_required"].includes(code)) return;
        if (held >= 5000) {
          // A gateway timing out the held request, or a cut at the same length as the last one: a host limit.
          if (res && [502, 503, 504].includes(res.status)) {
            shorten(held);
            continue;
          }
          if (!res && lastCut !== undefined && Math.abs(held - lastCut) <= Math.max(1000, lastCut * 0.2)) {
            shorten(held);
            continue;
          }
          if (!res) lastCut = held;
        }
        // A restart, a dropped connection: try again, waiting longer each time.
        failures++;
        await nap(Math.min(30_000, 1000 * 2 ** failures));
      }
    })();
    return () => {
      stopped = true;
      request?.abort();
      wake?.();
      document.removeEventListener("visibilitychange", onVisibility);
      window.removeEventListener("online", onOnline);
    };
  }, [state.status, state.live, base, withLive, takeLive, reload]);

  useEffect(() => {
    if (state.status !== "ready") return;
    const onVisibility = () => {
      if (document.visibilityState === "hidden") {
        // sendBeacon survives the tab closing; fetch might not.
        const blob = new Blob([JSON.stringify({ type: "left", payload: {} })], { type: "application/json" });
        navigator.sendBeacon(`${base}/events`, blob);
      } else {
        // Fails once the session is completed; emit has already switched the screen.
        void emit("opened").catch(() => {});
      }
    };
    document.addEventListener("visibilitychange", onVisibility);
    return () => document.removeEventListener("visibilitychange", onVisibility);
  }, [state.status, base, emit]);

  const locale = state.locale ?? (typeof navigator === "undefined" ? "en" : navigator.language);
  useEffect(() => {
    document.documentElement.lang = locale;
  }, [locale]);

  // "Back to chat" on a computer, when the screen opened in a tab of its own: the chat (WhatsApp Web, a web chat)
  // is still open in the tab it came from, and following a wa.me link there lands on WhatsApp's "open the app"
  // page. So close this tab instead, whichever link points at returnUrl. A screen opened in the chat's own tab
  // follows the link back, as phones do. A new tab starts with one history entry; read it before steps add more.
  const [ownTab] = useState(() => typeof window !== "undefined" && (window.history.length <= 1 || Boolean(window.opener)));
  const [closeHint, setCloseHint] = useState(false);
  useEffect(() => {
    const target = props.returnUrl;
    if (!target || !ownTab) return;
    const onClick = (e: MouseEvent) => {
      const link = (e.target as Element | null)?.closest?.("a");
      if (!link || link.getAttribute("href") !== target || !onComputer()) return;
      e.preventDefault(); // the link's own onClick (e.g. complete()) still runs
      window.close();
      // Browsers only let a script close a tab with a single history entry (screens with steps add more).
      setTimeout(() => !window.closed && setCloseHint(true), 300);
    };
    document.addEventListener("click", onClick, true);
    return () => document.removeEventListener("click", onClick, true);
  }, [props.returnUrl, ownTab]);

  const value = useMemo<ContextValue>(
    () => ({ ...state, locale, data: state.data, emit, reload, reportError, upload, removeFile, fileUrl, returnUrl: props.returnUrl }),
    [state, locale, emit, reload, reportError, upload, removeFile, fileUrl, props.returnUrl],
  );
  return (
    <SurfaceContext.Provider value={value}>
      <SurfaceErrorBoundary report={(err, info) => reportError(err, info, "render")} locale={locale} returnUrl={props.returnUrl}>
        {state.status === "verify" && state.verify
          ? (props.verifyScreen ?? ((p: VerifyStepProps) => <VerifyStep {...p} />))({ prompt: state.verify, locale, submit: submitVerify, sendCode })
          : props.children}
        {closeHint && <CloseTabHint locale={locale} />}
      </SurfaceErrorBoundary>
    </SurfaceContext.Provider>
  );
}

const VERIFY_TEXT = {
  en: {
    pinTitle: "Enter your PIN",
    pinHelp: "This screen has personal details. Enter your PIN to see them.",
    codeTitle: "Enter the code we sent you",
    codeHelp: "This screen has personal details. We've sent you a code to check it's you.",
    label: "PIN or code",
    submit: "Continue",
    resend: "Send a new code",
    wrong: (n: number) => (n === 1 ? "That's not right. You have 1 try left." : `That's not right. You have ${n} tries left.`),
    locked: "Too many wrong tries. Go back to the chat to ask for help.",
    noCode: "We couldn't send a code. Go back to the chat to ask for help.",
    checking: "We're still checking your last try. Wait a minute and try again.",
    failed: "Something went wrong. Check your connection and try again.",
  },
  es: {
    pinTitle: "Introduce tu PIN",
    pinHelp: "Esta pantalla tiene datos personales. Introduce tu PIN para verlos.",
    codeTitle: "Introduce el código que te hemos enviado",
    codeHelp: "Esta pantalla tiene datos personales. Te hemos enviado un código para comprobar que eres tú.",
    label: "PIN o código",
    submit: "Continuar",
    resend: "Enviar otro código",
    wrong: (n: number) => (n === 1 ? "No es correcto. Te queda 1 intento." : `No es correcto. Te quedan ${n} intentos.`),
    locked: "Demasiados intentos. Vuelve al chat para pedir ayuda.",
    noCode: "No hemos podido enviarte un código. Vuelve al chat para pedir ayuda.",
    checking: "Aún estamos comprobando tu último intento. Espera un minuto y vuelve a probar.",
    failed: "Algo ha fallado. Comprueba tu conexión e inténtalo de nuevo.",
  },
};

/** The built-in verify step: one field, big enough to tap, in the user's language. Wrap it in your `verifyScreen` to add to it. */
export function VerifyStep({ prompt, locale, submit, sendCode, note }: VerifyStepProps & { note?: ReactNode }) {
  const t = VERIFY_TEXT[locale.toLowerCase().startsWith("es") ? "es" : "en"];
  const [typed, setTyped] = useState("");
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState<string | undefined>(prompt.attemptsLeft <= 0 ? t.locked : undefined);
  const [hint, setHint] = useState<string>();
  const [locked, setLocked] = useState(prompt.attemptsLeft <= 0);
  const sent = useRef(false);
  const requestCode = useCallback((firstLoad: boolean) => {
    sendCode({ firstLoad }).then(
      (r) => setHint(r.hint),
      (err: SurfaceActionError) => setMessage(err.code === "network" ? t.failed : t.noCode),
    );
  }, [sendCode, t]);
  // A code is asked for when the step first shows. The server sends none if a recent one isn't used yet, so a reload
  // doesn't spend another of the link's 3; "send a new code" does.
  useEffect(() => {
    if (prompt.kind === "code" && !sent.current && prompt.attemptsLeft > 0) {
      sent.current = true;
      requestCode(true);
    }
  }, [prompt.kind, requestCode]);

  const onSubmit = async (e: { preventDefault(): void }) => {
    e.preventDefault();
    if (!typed.trim() || busy) return;
    setBusy(true);
    setMessage(undefined);
    try {
      await submit(typed);
    } catch (err) {
      const a = err as SurfaceActionError;
      if (a.code === "verification_locked") {
        setLocked(true);
        setMessage(t.locked);
      } else setMessage(a.reason === "wrong_code" ? t.wrong(Math.max(0, prompt.attemptsLeft - 1)) : a.code === "in_progress" ? t.checking : t.failed);
      setTyped("");
    } finally {
      setBusy(false);
    }
  };

  const field = { width: "100%", boxSizing: "border-box", minHeight: 48, padding: "10px 12px", fontSize: 20, letterSpacing: 4, textAlign: "center", borderRadius: 8, border: "1px solid var(--border, #ccc)", background: "var(--background, #fff)", color: "var(--foreground, #111)" } as const;
  return (
    <main style={{ minHeight: "100dvh", maxWidth: 420, margin: "0 auto", padding: "32px 16px", fontFamily: "inherit", color: "var(--foreground, #111)" }}>
      <form onSubmit={onSubmit} style={{ display: "grid", gap: 12 }}>
        <h1 style={{ fontSize: 20, fontWeight: 600, margin: 0 }}>{prompt.kind === "pin" ? t.pinTitle : t.codeTitle}</h1>
        <p style={{ margin: 0, color: "var(--muted-foreground, #555)" }}>
          {prompt.kind === "pin" ? t.pinHelp : t.codeHelp}
          {hint && <> ({hint})</>}
        </p>
        <input
          aria-label={t.label}
          value={typed}
          onChange={(e) => setTyped(e.target.value)}
          inputMode="numeric"
          autoComplete={prompt.kind === "code" ? "one-time-code" : "off"}
          type={prompt.kind === "pin" ? "password" : "text"}
          maxLength={12}
          autoFocus
          disabled={locked}
          style={field}
        />
        {message && (
          <p role="alert" style={{ margin: 0, color: "var(--destructive, #b42318)" }}>
            {message}
          </p>
        )}
        <button
          type="submit"
          disabled={busy || locked || !typed.trim()}
          style={{ minHeight: 48, borderRadius: 8, border: 0, fontSize: 16, fontWeight: 600, background: "var(--primary, #111)", color: "var(--primary-foreground, #fff)", opacity: busy || locked || !typed.trim() ? 0.6 : 1 }}
        >
          {t.submit}
        </button>
        {prompt.kind === "code" && !locked && (
          <button type="button" onClick={() => requestCode(false)} style={{ minHeight: 44, border: 0, background: "none", color: "var(--primary, #111)", fontSize: 15, textDecoration: "underline" }}>
            {t.resend}
          </button>
        )}
        {note}
      </form>
    </main>
  );
}

const CRASH_TEXT: Record<string, [string, string]> = {
  en: ["Something went wrong on this page", "Your assistant has been notified. You can go back to the chat."],
  es: ["Algo ha fallado en esta página", "Tu asistente ya lo sabe. Puedes volver al chat."],
};

/** Reports render crashes to the agent and shows a minimal fallback instead of a blank page. */
class SurfaceErrorBoundary extends Component<
  { children: ReactNode; report: (err: unknown, where?: string) => void; locale: string; returnUrl?: string },
  { crashed: boolean }
> {
  state = { crashed: false };

  static getDerivedStateFromError() {
    return { crashed: true };
  }

  componentDidCatch(error: unknown, info: ErrorInfo) {
    const where = info.componentStack?.trim().split("\n")[0]?.trim();
    this.props.report(error, where ? `rendering ${where}` : "rendering the screen");
  }

  render() {
    if (!this.state.crashed) return this.props.children;
    const [title, body] = CRASH_TEXT[this.props.locale.split("-")[0]] ?? CRASH_TEXT.en;
    return (
      <div role="alert" style={{ padding: 24, maxWidth: 420, margin: "0 auto", fontFamily: "system-ui, sans-serif" }}>
        <p style={{ fontWeight: 600, margin: 0 }}>{title}</p>
        <p style={{ margin: "6px 0 0", opacity: 0.7 }}>{body}</p>
        {this.props.returnUrl && (
          <a href={this.props.returnUrl} style={{ display: "inline-block", marginTop: 12 }}>
            ←
          </a>
        )}
      </div>
    );
  }
}

/** Typed access to a surface's data and events. */
export function useSurface<S extends AnySurface>(surface: S) {
  const ctx = useContext(SurfaceContext);
  if (!ctx) throw new Error("useSurface must be used inside <SurfaceProvider>");
  if (ctx.surface && ctx.surface !== surface.name) {
    throw new Error(`This link is for "${ctx.surface}", not "${surface.name}"`);
  }
  return {
    status: ctx.status,
    error: ctx.error,
    errorCode: ctx.errorCode,
    errorReason: ctx.errorReason,
    reload: ctx.reload,
    reportError: ctx.reportError,
    locale: ctx.locale,
    data: ctx.data as SurfaceData<S> | undefined,
    returnUrl: ctx.returnUrl,
    /** Report an event. Resolves with the screen's fresh data when the handler returned some (else undefined). */
    emit: ctx.emit as <K extends SurfaceEventName<S>>(type: K, payload: SurfaceEventPayload<S, K>) => Promise<SurfaceData<S> | undefined>,
    complete: () => ctx.emit("completed").then(() => undefined),
    upload: ctx.upload as (slot: SurfaceFileSlot<S>, file: File) => Promise<UiFileRef>,
    removeFile: ctx.removeFile,
    fileUrl: ctx.fileUrl,
  };
}

/** The link's state (status, surface, locale, errorCode, errorReason, returnUrl), before you know which screen it is: for routing between surfaces on one page. */
export function useSurfaceSession() {
  const ctx = useContext(SurfaceContext);
  return {
    status: ctx?.status ?? "loading",
    surface: ctx?.surface,
    locale: ctx?.locale,
    error: ctx?.error,
    errorCode: ctx?.errorCode,
    errorReason: ctx?.errorReason,
    returnUrl: ctx?.returnUrl,
  };
}

/** @deprecated Renamed to `useSurfaceSession`: it returns the link's whole state, not just a name. */
export const useSurfaceName = useSurfaceSession;

/**
 * The steps of a screen with several steps, kept in the browser's history so the phone's back button
 * goes to the previous step instead of closing the screen.
 *
 * - `steps` is the path the user will see now (leave out steps that don't apply). If the current step
 *   drops out of it, the step that took its place is shown. It must not be empty: that throws, and
 *   `SurfaceProvider`'s error boundary shows the user its generic error screen and sends the agent an
 *   `error` event with `source: "render"`.
 * - `initial` is where to start, usually the furthest step saved in your draft (`data.draft.step`).
 * - After a reload the step comes back from history. Opened fresh on a later step, the earlier steps are
 *   added behind it, so Back goes to them.
 *
 *   const { step, index, count, go, next, back } = useSurfaceSteps(path, { initial: data.draft.step });
 */
export function useSurfaceSteps<S extends string>(steps: readonly S[], options: { initial: S; key?: string }) {
  // A screen with no steps is a bug: say so here rather than render `step` as undefined.
  if (steps.length === 0) throw new Error("useSurfaceSteps: the path is empty; pass at least one step");
  const key = options.key ?? "uiCallingStep";
  // The step, and where it sat in the path: if the step drops out of the path, its place is shown instead.
  const [pos, setPos] = useState(() => {
    const restored = typeof window === "undefined" ? undefined : historyStep<S>(key);
    const step = restored ?? options.initial;
    return { step, index: Math.max(0, steps.indexOf(step)) };
  });
  const found = steps.indexOf(pos.step);
  const index = found === -1 ? Math.min(pos.index, steps.length - 1) : found;
  // Never undefined: the path isn't empty (checked above), and index is within it. `as S` for `noUncheckedIndexedAccess`.
  const step = steps[index] as S;

  const path = useRef(steps);
  useEffect(() => {
    path.current = steps;
  });
  // Where the screen opened, for the mount effect below (only read there).
  const opened = useRef(index);
  useEffect(() => {
    if (!historyStep(key)) {
      const at = opened.current;
      window.history.replaceState({ ...window.history.state, [key]: path.current[0] }, "");
      for (const s of path.current.slice(1, at + 1)) window.history.pushState({ ...window.history.state, [key]: s }, "");
    }
    const onPop = () => {
      const s = historyStep<S>(key);
      if (!s) return;
      // A step that no longer applies (say, photos after the reason changed) gives way to the one before it.
      const found = path.current.indexOf(s);
      setPos((prev) => ({ step: s, index: found === -1 ? Math.max(0, prev.index - 1) : found }));
    };
    window.addEventListener("popstate", onPop);
    return () => window.removeEventListener("popstate", onPop);
  }, [key]);

  const go = useCallback(
    (to: S) => {
      setPos({ step: to, index: Math.max(0, path.current.indexOf(to)) });
      window.history.pushState({ ...window.history.state, [key]: to }, "");
    },
    [key],
  );

  return {
    step,
    index,
    count: steps.length,
    isFirst: index === 0,
    isLast: index === steps.length - 1,
    /** Show a step and add it to history. */
    go,
    next: () => {
      if (index < steps.length - 1) go(steps[index + 1]);
    },
    /** Like the phone's back button: the previous step in history. */
    back: () => {
      if (index > 0) window.history.back();
    },
  };
}

function historyStep<S extends string>(key: string) {
  return (window.history.state as Record<string, unknown> | null)?.[key] as S | undefined;
}
