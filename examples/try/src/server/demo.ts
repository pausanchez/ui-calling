import { TurnBusyError, createUiCalling } from "@ui-calling/core";
import { postgresStore } from "@ui-calling/postgres";
import { uiCallingHandler } from "@ui-calling/server";
import { orderStatusImpl } from "../ui-calling/order-status.server";
import { TooFastError, scriptedAgent } from "./agent";
import type { Db } from "./db";
import { KEEP_HOURS, MAX_TEXT, conversationOf, isVisitorId, newVisitorId, visitors as visitorsTable } from "./visitors";

export const VISITOR_COOKIE = "uic_try";

type Options = {
  db: Db;
  /** Public origin of the app: links are `${baseUrl}/s/<token>`. */
  baseUrl: string;
  /** Keeps a serverless function alive for work that outlives the response (Vercel's `waitUntil`). */
  keepAlive?: (work: Promise<unknown>) => void;
  /** The secret the cleanup cron sends as `Authorization: Bearer …`. Without it, cleanup refuses every call. */
  cronSecret?: string;
};

/**
 * The whole demo as plain `(Request) => Response` handlers: Next.js routes call them, and so do the tests, on
 * PGlite, with no server. Nothing here reads `process.env`.
 */
export function createDemo({ db, baseUrl, keepAlive = () => {}, cronSecret }: Options) {
  const visitors = visitorsTable(db);
  const ui = createUiCalling({
    baseUrl,
    surfaces: [
      orderStatusImpl(visitors),
      /* ui-calling:surfaces */
    ],
    // Shared by every serverless instance: a link opened on one and a chat message on another see the same events,
    // and ui.turn keeps their turns apart.
    store: postgresStore(db),
    deliverLinks: "button",
    timeZone: "Europe/Madrid",
    // A visitor plays for a minute or two: links needn't last longer.
    ttlSeconds: 30 * 60,
    // No abandon timers: serverless functions don't stay up for them, and the demo doesn't nudge.
    abandonTimers: false,
    // A person tries a few things; a script holding a link shouldn't write 500 events into a public database.
    maxEventsPerSession: 50,
  });
  const agent = scriptedAgent(ui, visitors);
  const inFlight = new Set<string>();

  // A screen woke the agent (the user moved the delivery, or it failed): answer in the chat. The screen's request
  // has already been answered, so the function must stay alive until the turn is done.
  ui.onEvent((e) => {
    if (!e.wake) return;
    const id = e.conversationId.startsWith("try:") ? e.conversationId.slice(4) : undefined;
    if (id && isVisitorId(id)) keepAlive(agent.runTurn(id).catch((err) => console.error("[try] woken turn failed", err)));
  });

  // The screens' API. Never the dev routes: they open any user's screen, and this app is public.
  const screens = uiCallingHandler(ui, { basePath: "/api/ui", dev: false });

  /** `GET /api/chat`, `POST /api/chat` with `{ text, locale }`, `POST /api/chat/reset`, `POST /api/chat/carrier` with `{ down }`. */
  async function chat(req: Request): Promise<Response> {
    const action = new URL(req.url).pathname.replace(/^\/api\/chat\/?/, "");
    const cookie = readCookie(req, VISITOR_COOKIE);
    const id = isVisitorId(cookie) ? cookie : newVisitorId();
    // Secure when the public address is https, even if the proxy in front hands the request over as http.
    const secure = baseUrl.startsWith("https:") || new URL(req.url).protocol === "https:";
    const setCookie = id === cookie ? undefined : visitorCookie(id, secure);
    const answer = (status: number, body: unknown) =>
      new Response(JSON.stringify(body), {
        status,
        headers: { "Content-Type": "application/json", "Cache-Control": "no-store", ...(setCookie ? { "Set-Cookie": setCookie } : {}) },
      });

    if (req.method === "GET" && action === "") {
      // Reading makes no row: a crawler without cookies would make one per request. The first message does.
      const v = await visitors.get(id);
      // The chat asks every few seconds: when nothing changed since the message it has, a few bytes do.
      const last = new URL(req.url).searchParams.get("last");
      if (last && v?.messages.at(-1)?.id === last) return answer(200, { unchanged: true, carrierDown: v.carrierDown });
      return answer(200, { messages: v?.messages ?? [], carrierDown: v?.carrierDown ?? false, locale: v?.locale ?? null });
    }
    if (req.method !== "POST") return answer(405, { error: "method_not_allowed" });
    // A JSON body only: a form on another site can't send one without the browser asking this server first.
    if (!req.headers.get("content-type")?.startsWith("application/json")) return answer(415, { error: "json_only" });
    const body = (await req.json().catch(() => ({}))) as Record<string, unknown>;
    const locale = body.locale === "es" ? "es" : body.locale === "en" ? "en" : undefined;

    if (action === "") {
      const text = typeof body.text === "string" ? clean(body.text).slice(0, MAX_TEXT) : "";
      if (!text) return answer(400, { error: "empty_message" });
      // One message at a time per visitor on this instance: a burst gets 429 at once instead of queueing.
      if (inFlight.has(id)) return answer(429, { error: "busy" });
      inFlight.add(id);
      try {
        const v = await agent.runTurn(id, { text, ...(locale ? { locale } : {}) });
        return answer(200, { messages: v.messages, carrierDown: v.carrierDown, locale: v.locale });
      } catch (err) {
        // Another turn holds this conversation (a burst of messages): say so soon instead of holding a function.
        if (err instanceof TurnBusyError) return answer(429, { error: "busy" });
        if (err instanceof TooFastError) return answer(429, { error: "slow_down" });
        console.error("[try] turn failed", err);
        return answer(503, { error: "agent_unavailable" });
      } finally {
        inFlight.delete(id);
      }
    }
    if (action === "reset") {
      // This visitor's screens, events and chat: nobody else's. As a turn, so one running now can't write the old
      // chat back afterwards. It only clears: a reset without a visitor makes no row.
      try {
        await ui.turn(conversationOf(id), async () => {
          await ui.forget({ conversationId: conversationOf(id) });
          await visitors.clear(id, locale);
        }, { waitMs: 10_000 });
      } catch (err) {
        if (err instanceof TurnBusyError) return answer(429, { error: "busy" });
        throw err;
      }
      return answer(200, { messages: [], carrierDown: false, locale: locale ?? null });
    }
    if (action === "carrier") {
      // A visitor who hasn't written yet gets their row here, but only with the cookie the chat's first load set.
      if (id === cookie) await visitors.getOrCreate(id);
      await visitors.setCarrierDown(id, body.down === true);
      return answer(200, { carrierDown: body.down === true });
    }
    return answer(404, { error: "not_found" });
  }

  /**
   * `GET /api/cron/cleanup`, from a daily cron: deletes every link that expired over an hour ago (links last 30
   * minutes, so an idle visitor's are among them), with its events, then visitors idle for a day. Two statements,
   * however many visitors there were: the database doesn't grow with every visitor.
   */
  async function cleanup(req: Request): Promise<Response> {
    if (!cronSecret || req.headers.get("authorization") !== `Bearer ${cronSecret}`) return new Response(null, { status: 401 });
    const { sessions } = await ui.forget({ expiredBefore: new Date(Date.now() - 3_600_000).toISOString() });
    const removed = await visitors.removeIdle(KEEP_HOURS);
    // An action that was already running when its link was reset can append an event after the reset deleted the
    // session: nothing else would ever delete it.
    await db.query("DELETE FROM ui_events e WHERE NOT EXISTS (SELECT 1 FROM ui_sessions s WHERE s.id = e.session_id)");
    return Response.json({ visitors: removed, sessions });
  }


  return { ui, visitors, agent, screens, chat, cleanup };
}

export type Demo = ReturnType<typeof createDemo>;

/** The text without NULs and broken surrogate pairs, which Postgres refuses in jsonb. */
const clean = (text: string) => text.replaceAll("\0", "").toWellFormed().trim();

function readCookie(req: Request, name: string) {
  for (const part of (req.headers.get("cookie") ?? "").split(";")) {
    const [k, ...v] = part.trim().split("=");
    if (k === name) return v.join("=");
  }
  return undefined;
}

function visitorCookie(id: string, secure: boolean) {
  return `${VISITOR_COOKIE}=${id}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${7 * 86_400}${secure ? "; Secure" : ""}`;
}
