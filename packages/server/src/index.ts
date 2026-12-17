import { Hono, type Context, type Next } from "hono";
import { getCookie, setCookie } from "hono/cookie";
import { bodyLimit } from "hono/body-limit";
import { UiCallingError, formatEventsForAgent, type UiCalling, type UiCallingInternal } from "@ui-calling/core";
import { DEV_KEY_HEADER, hasDevKey } from "./dev-key";

/**
 * Routes the screen talks to (session, events, and files for surfaces that declare them). Mount them under any prefix:
 *   app.route("/api/ui", uiCallingRoutes(ui))
 *
 * Mounted this way, your app's router matches the paths: if something in front adds a trailing slash, create it
 * with `new Hono({ strict: false })`. `uiCallingHandler` (Next.js, React Router, Node) accepts one already.
 *
 * Link previews: WhatsApp and most crawlers fetch the page HTML but don't run its JavaScript, so they never hit
 * these routes. Some previewers do render the page (iMessage's, search renderers): these routes refuse known
 * previewer user agents (403 `link_preview`) before touching the session, so such a preview never reads the data,
 * claims a `bindToDevice` link or counts as "opened". The page's HTML, with its Open Graph tags, is still theirs.
 */
// Link previewers and crawlers, by user agent. Most only read the HTML and never get here; the ones that render the
// page do (iMessage's preview sends "... facebookexternalhit/1.1 Facebot Twitterbot/1.0", search renderers), and
// fetchers that read the HTML can change. Only names a person's browser never carries: in-app browsers (Facebook's
// FBAN/FBAV, Instagram's, LinkedInApp) are people. No "WhatsApp": its fetcher reads only the HTML, and the name could
// appear in a person's browser. Fixed on purpose: a previewer is refused the same everywhere.
const LINK_PREVIEW = /facebookexternalhit|Facebot|Twitterbot|Slackbot|Slack-ImgProxy|TelegramBot|Discordbot|LinkedInBot|SkypeUriPreview|BingPreview|Snap URL Preview|Googlebot|Google-InspectionTool|Google-PageRenderer|bingbot|YandexBot|Applebot|redditbot|Embedly|Pinterestbot|Iframely|vkShare|Mastodon\//i;
const DEVICE_COOKIE = "uic_device";
/** `verify` surfaces: the browser that typed the right PIN or code. */
const VERIFIED_COOKIE = "uic_verified";

/** A CLI from before the key shows this: `link` the message, `events` the whole answer. It says what to do. */
const DEV_KEY_HELP =
  "The dev routes answer only to this machine's key. Use a current CLI (npx ui-calling@latest link ...), which sends it. If the server runs in a container or as another user, set the same UI_CALLING_DEV_KEY (16 characters or more) for the server and the command.";

export function uiCallingRoutes(ui: UiCalling, opts: RouteOptions = {}) {
  // strict: false: a trailing slash (Next.js's trailingSlash adds one) reaches the same route.
  const app = new Hono({ strict: false });

  app.use("*", async (c, next) => {
    await next();
    // The token lives in the page URL: never cache responses or send it on as a Referer.
    c.header("Cache-Control", "no-store");
    c.header("Referrer-Policy", "no-referrer");
  });

  // The runtime's internal side (not on the UiCalling type, so it can change with the screen transport).
  const internal = (ui as unknown as Record<symbol, UiCallingInternal | undefined>)[Symbol.for("ui-calling.internal")];

  // Surfaces with `bindToDevice`: the first browser to open the link gets a cookie scoped to this link's routes,
  // and every later request must carry it. Other surfaces pass straight through.
  // Secure when links are https (`baseUrl`): behind a proxy that ends TLS the request arrives as plain HTTP, and the
  // Node adapter always sees http. `x-forwarded-proto` isn't trusted: any client can send it. Development over http
  // gets no Secure, or the browser wouldn't send the cookie back.
  const secure = (c: Context) => new URL(c.req.url).protocol === "https:" || /^https:/i.test(internal?.baseUrl ?? "");
  // Both cookies are scoped to this link's routes.
  const give = (c: Context, name: string, token: string, value: string) => {
    const path = c.req.path.slice(0, c.req.path.indexOf(`/sessions/${token}`) + `/sessions/${token}`.length);
    setCookie(c, name, value, { path, httpOnly: true, sameSite: "Strict", secure: secure(c) });
  };
  // Whether this browser lacks the link's verified cookie. Not whether the link is verified: that can change while a
  // request is on its way, and a browser without the cookie would get in on the user's PIN. Each route asks itself:
  // nothing carried from the gate can get lost. A core from before per-browser verification: every browser may.
  const verifyAgain = async (c: Context, token: string) =>
    typeof internal?.browserVerified === "function" && !(await internal.browserVerified(token, getCookie(c, VERIFIED_COOKIE)));
  // Surfaces with `verify`: only a browser with the cookie the right PIN gave it gets past the PIN step. Any other
  // (before anyone verified, or the link was forwarded) gets that step on open, and nothing else but typing the PIN
  // or asking for a code, which are always checked as its own.
  const gate = async (c: Context, next: Next) => {
    // Before anything reads the session: a preview must not resolve the data, claim the link or record an event.
    if (LINK_PREVIEW.test(c.req.header("user-agent") ?? "")) {
      return c.json({ error: "link_preview", message: "Link previews don't open the screen", retryable: false }, 403);
    }
    const token = c.req.param("token")!;
    const { issue } = await ui.device(token, getCookie(c, DEVICE_COOKIE));
    if (issue) give(c, DEVICE_COOKIE, token, issue);
    if (await verifyAgain(c, token)) {
      // Without a trailing slash, which some hosts add (Next.js's trailingSlash).
      const rest = c.req.path.slice(c.req.path.indexOf(`/sessions/${token}`) + `/sessions/${token}`.length).replace(/\/+$/, "");
      if (rest === "") return c.json(await internal!.promptFor(token));
      if (rest !== "/verify" && rest !== "/verify/send") throw new UiCallingError("verification_required", "Verify first");
    }
    await next();
  };
  // One registration: in Hono "/sessions/:token/*" also matches "/sessions/:token", and a second pass would refuse
  // the cookie the first one just issued (the browser hasn't sent it yet).
  app.use("/sessions/:token/*", gate);

  app.get("/sessions/:token", async (c) => c.json(await ui.open(c.req.param("token"))));

  // Live surfaces: the screen asks for the agent's changes (ui.update) after the revision it has, and the request
  // waits for the next one (long polling). Plain JSON, so it passes tunnels and proxies that buffer streams, and
  // each request ends before serverless time limits; any instance answers it, since it reads the store.
  const liveWaitMs = opts.liveWaitMs ?? 25_000;
  app.get("/sessions/:token/live", async (c) => {
    const after = Number(c.req.query("after") ?? 0);
    if (!Number.isSafeInteger(after) || after < 0) return c.json({ error: "invalid_payload", message: "after must be a revision number" }, 400);
    // A screen whose requests were cut early by the host (a gateway timeout) asks for shorter waits: never longer.
    const asked = c.req.query("wait") === undefined ? undefined : Number(c.req.query("wait"));
    if (asked !== undefined && !(Number.isSafeInteger(asked) && asked >= 0)) return c.json({ error: "invalid_payload", message: "wait must be milliseconds" }, 400);
    const waitMs = Math.min(liveWaitMs, asked ?? Infinity);
    return c.json(await internal!.waitForUpdate(c.req.param("token"), after, { waitMs, signal: c.req.raw.signal }));
  });

  // Development only: open a screen for a test user without an agent, and see what the agent would read.
  // `npx ui-calling link` and `npx ui-calling events` call these. Never mounted in production.
  if (opts.dev && process.env.NODE_ENV !== "production") {
    // They open any user's screens with no login, so a dev server reachable from outside (a tunnel, `vite --host`, a
    // deploy with NODE_ENV=development) must not expose them. On any host but localhost they don't exist, and since
    // a proxy can make every request look like localhost, they also need the key only this machine has.
    console.warn("[ui-calling] dev routes are on (/dev/links, /dev/events): for the CLI on this machine, never in production");
    app.use("/dev/*", async (c, next) => {
      const host = new URL(c.req.url).hostname;
      if (!["localhost", "127.0.0.1", "[::1]", "::1"].includes(host)) return c.json({ error: "not_found" }, 404);
      if (!hasDevKey(c.req.header(DEV_KEY_HEADER))) {
        return c.json({ error: "dev_key_required", message: DEV_KEY_HELP }, 403);
      }
      await next();
    });
    app.post("/dev/links", async (c) => {
      type Fail = { event?: string; reason: string; retryable?: boolean; refused?: boolean };
      const body = await c.req.json<{ surface?: string; input?: Record<string, unknown>; subject?: string; conversationId?: string; locale?: string; state?: "expired" | "completed"; fail?: Fail }>();
      const spec = ui.tools().find((t) => t.name === body.surface || t.name.endsWith(`_${body.surface}`));
      if (!spec) return c.json({ error: "unknown_surface", message: `No surface "${body.surface}". Surfaces: ${ui.tools().map((t) => t.name).join(", ")}` }, 404);
      // `link --state` and `--fail` (UIC-165): checked against the contract before a link is made.
      // A null from a raw call is no force at all.
      const force = { state: body.state ?? undefined, fail: body.fail ?? undefined };
      const forced = force.state !== undefined || force.fail !== undefined;
      if (forced) {
        // A core from before UIC-165 under this server: say so before a link is made.
        if (typeof internal?.devProblem !== "function" || typeof internal.devForce !== "function") {
          return c.json({ error: "not_supported", message: "This @ui-calling/core can't force a state or a failure. Update @ui-calling/core to the version of @ui-calling/server." }, 501);
        }
        const problem = internal.devProblem(spec.name, force);
        if (problem) return c.json({ error: "invalid_force", message: problem }, 400);
      }
      const subject = body.subject ?? "dev-user";
      const conversationId = body.conversationId ?? `dev:${subject}`;
      // The CLI reads id=1 as a number: where the contract wants a string, give it one.
      const props = (spec.input_schema.properties ?? {}) as Record<string, { type?: unknown }>;
      const input = Object.fromEntries(
        Object.entries(body.input ?? {}).map(([k, v]) => [k, props[k]?.type === "string" && (typeof v === "number" || typeof v === "boolean") ? String(v) : v]),
      );
      const run = await ui.runTool(spec.name, { ...input, ...(body.locale ? { locale: body.locale } : {}) }, { conversationId, subject });
      // A refusal from resolve (e.g. the test user isn't linked) is 422 with its code; bad input stays 400 and says
      // what the contract takes; anything else (a store that's down, resolve throwing) is 500.
      if (!run.ok) {
        const code = run.error.code;
        if (code === "invalid_payload") {
          const required = (spec.input_schema.required ?? []) as string[];
          const fields = Object.entries(props).filter(([k]) => k !== "locale").map(([k, p]) => ({ name: k, type: typeof p.type === "string" ? p.type : "json", required: required.includes(k) }));
          return c.json({ error: code, message: run.error.message, fields }, 400);
        }
        return c.json({ error: code, message: run.error.message }, code === "unknown_surface" ? 400 : code === "unexpected" ? 500 : 422);
      }
      if (forced && !run.silent) await internal!.devForce(run.link.sessionId, force);
      // locale: the one the screen opens in, so the CLI can say it (the runtime's defaultLocale when none was passed).
      return c.json({ url: run.silent ? undefined : run.link.url, locale: run.silent ? undefined : run.link.locale, conversationId, toolResult: run.content, ...(forced && !run.silent ? { forced: true } : {}) });
    });
    app.get("/dev/events/:conversationId", async (c) => {
      // The runtime's zone unless asked for another: the same clock the agent reads.
      const timeZone = c.req.query("timeZone") ?? ui.timeZone;
      // ?hide=left,returned leaves out event types, as an agent usually does with tab switches.
      const hide = new Set((c.req.query("hide") ?? "").split(",").filter(Boolean));
      const events = (await ui.events(c.req.param("conversationId"))).filter((e) => !hide.has(e.type));
      return c.text(formatEventsForAgent(events, { timeZone }) || "(no events yet)");
    });
  }

  // Surfaces with `verify`: the PIN or code the user typed, and "send me a code". Tiny bodies, like events.
  const smallBody = bodyLimit({ maxSize: 4 * 1024, onError: (c) => c.json({ error: "payload_too_large", message: "Too large" }, 413) });
  app.post("/sessions/:token/verify", smallBody, async (c) => {
    // `?? {}`: a body of JSON `null` parses, and reading a field of it would answer 500.
    const body = ((await c.req.json<{ code?: unknown } | null>().catch(() => null)) ?? {}) as { code?: unknown };
    if (typeof body.code !== "string") return c.json({ error: "invalid_payload", message: "Missing code" }, 400);
    const token = c.req.param("token");
    if (typeof internal?.verifyBrowser !== "function") return c.json(await ui.verify(token, body.code));
    const { issue, screen } = await internal.verifyBrowser(token, body.code, await verifyAgain(c, token));
    if (issue) give(c, VERIFIED_COOKIE, token, issue);
    return c.json(screen);
  });
  app.post("/sessions/:token/verify/send", smallBody, async (c) => {
    const token = c.req.param("token");
    // `{ firstLoad: true }` (the step's first load): a recent code isn't sent again (UIC-105). Anything else, no body
    // included (a screen from before that, or "send a new code"), sends one.
    const text = await c.req.text().catch(() => "");
    let parsed: unknown;
    try {
      parsed = text ? JSON.parse(text) : undefined;
    } catch {}
    const firstLoad = (parsed as { firstLoad?: unknown } | null | undefined)?.firstLoad === true;
    return c.json(await ((await verifyAgain(c, token)) ? internal!.sendCodeAgain(token, firstLoad) : ui.sendCode(token, { firstLoad })));
  });

  app.post(
    "/sessions/:token/events",
    // Events are small: an ID and the user's choices. Anything bigger is a mistake or abuse.
    bodyLimit({ maxSize: 64 * 1024, onError: (c) => c.json({ error: "payload_too_large", message: "Event too large" }, 413) }),
    async (c) => {
    type Body = { type?: unknown; payload?: unknown; key?: unknown };
    const body = ((await c.req.json<Body | null>().catch(() => null)) ?? {}) as Body;
    if (typeof body.type !== "string" || !body.type) return c.json({ error: "invalid_payload", message: "The event type must be a non-empty string" }, 400);
    if (body.key !== undefined && typeof body.key !== "string") return c.json({ error: "invalid_payload", message: "The event key must be a string" }, 400);
    const result = await ui.emit(c.req.param("token"), body.type, body.payload, { key: body.key });
    const { event, data, live } = result;
    // No event when the handler returned ctx.unchanged(): a repeat that changed nothing.
    // `repeat`: this key already ran, so nothing ran now; `event` is the one the first try recorded.
    // `live`: the agent's fields at the revision `data` was made with, so the screen never takes older ones over newer.
    return c.json({ event: event ? { id: event.id, type: event.type } : null, data, ...(live ? { live } : {}), ...("repeat" in result ? { repeat: true } : {}) });
    },
  );

  // Uploads are multipart, with the file in a field named "file" and an optional retry "key". The exact limit is per slot (checked by
  // the runtime); this cap only stops bodies bigger than any slot accepts before they're read.
  app.post(
    "/sessions/:token/files/:slot",
    bodyLimit({
      maxSize: ui.maxUploadBytes + 64 * 1024,
      onError: (c) => c.json({ error: "invalid_file", reason: "file_too_large", message: "File too large" }, 413),
    }),
    async (c) => {
      const body = await c.req.parseBody().catch(() => ({}) as Record<string, unknown>);
      const file = body.file;
      if (!(file instanceof File)) return c.json({ error: "invalid_file", reason: "no_file", message: "Send the file in a multipart field named \"file\"" }, 400);
      // The screen's retry key for this file: the same upload sent twice is stored once.
      if (body.key !== undefined && typeof body.key !== "string") return c.json({ error: "invalid_payload", message: "The upload key must be a string" }, 400);
      const ref = await ui.upload(c.req.param("token"), c.req.param("slot"), {
        name: file.name,
        type: file.type,
        bytes: new Uint8Array(await file.arrayBuffer()),
        ...(body.key !== undefined ? { key: body.key } : {}),
      });
      return c.json({ file: ref });
    },
  );

  app.get("/sessions/:token/files/:id", async (c) => {
    const { file, bytes } = await ui.file(c.req.param("token"), c.req.param("id"));
    return c.body(bytes as Uint8Array<ArrayBuffer>, 200, {
      "Content-Type": file.type,
      // Images and PDFs show in the page; anything else downloads instead of rendering on this origin.
      "Content-Disposition": `${/^image\/|^application\/pdf$/.test(file.type) ? "inline" : "attachment"}; filename*=UTF-8''${encodeURIComponent(file.name)}`,
      // Uploaded bytes are untrusted: never let the browser guess a type or run anything in them.
      "X-Content-Type-Options": "nosniff",
      "Content-Security-Policy": "default-src 'none'; sandbox",
    });
  });

  app.delete("/sessions/:token/files/:id", async (c) => {
    await ui.deleteFile(c.req.param("token"), c.req.param("id"));
    return c.json({ ok: true });
  });

  app.onError((err, c) => {
    if (err instanceof UiCallingError) {
      const { code, message, retryable, reason, surface, locale } = err;
      return c.json({ error: code, message, retryable, reason, surface, locale }, err.status);
    }
    console.error(err);
    return c.json({ error: "internal" }, 500);
  });

  return app;
}

export type RouteOptions = {
  /**
   * Add development routes: `POST /dev/links` opens a screen for a test user, `GET /dev/events/:conversationId`
   * shows what the agent would read. Ignored when NODE_ENV is "production". They answer on localhost, and only to this
   * machine's dev key (UI_CALLING_DEV_KEY, else the project's `.ui-calling/dev-key`, else `~/.ui-calling/dev-key`),
   * which the CLI creates and sends.
   */
  dev?: boolean;
  /**
   * How long a live screen's request waits for the agent's next change before answering "nothing new" (the screen
   * asks again at once). Default 25 s: under the timeouts of tunnels, proxies and most serverless platforms. Lower it
   * where requests are cut sooner; 0 makes it plain polling (the screen asks every few seconds).
   */
  liveWaitMs?: number;
};

/**
 * The same routes as a plain `(Request) => Response` handler, for frameworks that take one:
 * Next.js route handlers, Remix/React Router actions, Bun.serve, Deno, Workers…
 *
 *   // app/api/ui/[...path]/route.ts
 *   const handler = uiCallingHandler(ui);
 *   export { handler as GET, handler as POST, handler as DELETE }; // DELETE: removing an uploaded file
 */
export function uiCallingHandler(ui: UiCalling, opts: RouteOptions & { basePath?: string } = {}) {
  const app = new Hono({ strict: false }).basePath(opts.basePath ?? "/api/ui");
  app.route("/", uiCallingRoutes(ui, opts));
  return (request: Request) => app.fetch(request);
}
