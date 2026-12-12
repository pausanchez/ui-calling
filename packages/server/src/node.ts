import type { IncomingMessage, ServerResponse } from "node:http";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import type { UiCalling } from "@ui-calling/core";
import { uiCallingHandler, type RouteOptions } from "./index";

/**
 * The same routes as a Node `(req, res)` handler, for Express, Fastify (`reply.raw`), Koa or `http.createServer`.
 * Its own entry point so the main one stays free of Node built-ins (Workers, Deno).
 *
 *   app.use("/api/ui", uiCallingNodeHandler(ui, { dev: process.env.NODE_ENV !== "production" })); // before express.json()
 *
 * Mount it before any body parser: it reads the raw body (events, file uploads). `basePath` is where you mount
 * it (default /api/ui); Express's `req.originalUrl` is used, so the mount path isn't lost.
 *
 * It always answers and never rejects: `http.createServer` doesn't wait for the promise, so a rejection there would
 * end the process.
 */
export function uiCallingNodeHandler(ui: UiCalling, opts: RouteOptions & { basePath?: string } = {}) {
  const handler = uiCallingHandler(ui, opts);
  return async (req: IncomingMessage & { originalUrl?: string }, res: ServerResponse) => {
    // A live screen's request waits for the next change: stop waiting when the browser goes away.
    // Our own flag: HTTP/2 responses say they finished when the browser cancels them.
    const gone = new AbortController();
    let answered = false;
    res.on("close", () => !answered && gone.abort());
    let request: Request;
    try {
      request = toRequest(req, gone.signal);
    } catch {
      return answer(res, 400, { error: "bad_request", message: "Malformed request" });
    }
    try {
      const response = await handler(request);
      // The browser left meanwhile, as it does when a tab with a live screen closes.
      if (gone.signal.aborted) return void (await response.body?.cancel());
      res.statusCode = response.status;
      // Answered before the body was read (a 404, a 413): HTTP/1.1 reads the next request on this connection only
      // after this one's body, so a proxy that reuses it would wait forever. The rest is read and dropped; past
      // DRAIN_LIMIT the connection is cut instead. (Closing it while the client still sends would reset it, and lose
      // this answer.) HTTP/2 streams don't wait on each other.
      if (req.httpVersionMajor === 1 && req.method !== "GET" && req.method !== "HEAD" && !req.complete) drain(req);
      response.headers.forEach((v, k) => {
        if (k !== "set-cookie") res.setHeader(k, v);
      });
      const cookies = response.headers.getSetCookie();
      if (cookies.length) res.setHeader("set-cookie", cookies);
      if (!response.body) {
        answered = true;
        return void res.end();
      }
      // Unlike pipe(), it also stops reading the body when the browser leaves, and cuts the answer if the body fails.
      await pipeline(Readable.fromWeb(response.body as import("node:stream/web").ReadableStream), res, { signal: gone.signal });
      answered = true;
    } catch (err) {
      if (LEFT.has((err as NodeJS.ErrnoException)?.code ?? "")) return; // nobody to answer, nothing went wrong here
      console.error("[ui-calling] request failed", err);
      if (res.headersSent) res.destroy();
      else if (!gone.signal.aborted) answer(res, 500, { error: "internal" });
    }
  };
}

/**
 * The most of an unread request body read and dropped to keep its connection usable. Past it the connection is cut,
 * which resets a client still sending and loses its answer: high enough that an upload over its slot's `maxBytes`
 * still hears its 413 (file_too_large), not a network error.
 */
const DRAIN_LIMIT = 32 * 1024 * 1024;

function drain(req: IncomingMessage) {
  let read = 0;
  // The handler is done with it: its web stream would pause the request again after every chunk it buffers.
  req.removeAllListeners("data").on("data", (chunk: Buffer) => {
    read += chunk.length;
    if (read > DRAIN_LIMIT) req.socket.destroy();
  });
  req.resume();
}

/** What a write fails with when the browser closed the connection. */
const LEFT = new Set(["ERR_STREAM_PREMATURE_CLOSE", "ERR_STREAM_UNABLE_TO_PIPE", "ABORT_ERR", "ECONNRESET", "EPIPE"]);

/** Throws when the request can't be one: a Host that isn't a host, a method fetch's Request refuses (TRACE). */
function toRequest(req: IncomingMessage & { originalUrl?: string }, signal: AbortSignal): Request {
  // HTTP/2 sends the host as ":authority", among other ":" headers that aren't real ones.
  const host = req.headers.host || (req.headers[":authority"] as string | undefined) || "localhost";
  // Only host[:port]: "user@localhost" or "localhost/x" would make a valid URL with another host or path than it
  // says. The URL itself refuses the rest.
  if (!/^(\[[\da-f:.]+\]|[^\s/?#@\\:[\]%]+)(:\d*)?$/i.test(host)) throw new Error("bad Host");
  const target = req.originalUrl ?? req.url ?? "/";
  // Joined, not resolved: "//other/x" is a path here, not another host. "GET http://host/x" (a proxy's form) keeps
  // its path and query, and the host still comes from the header.
  const path = target.startsWith("/") ? target : `/${target.replace(/^[a-z][a-z\d+.-]*:\/\/[^/?#]*\/?/i, "")}`;
  const headers = new Headers();
  for (const [k, v] of Object.entries(req.headers)) {
    if (v !== undefined && !k.startsWith(":")) for (const one of Array.isArray(v) ? v : [v]) headers.append(k, one);
  }
  const hasBody = req.method !== "GET" && req.method !== "HEAD";
  return new Request(new URL(`http://${host}${path}`), {
    method: req.method,
    headers,
    signal,
    body: hasBody ? (Readable.toWeb(req) as ReadableStream) : undefined,
    // Node's fetch needs this to send a streamed body; lib.dom's RequestInit doesn't list it.
    ...(hasBody ? { duplex: "half" } : {}),
  } as RequestInit);
}

function answer(res: ServerResponse, status: number, body: { error: string; message?: string }) {
  res.statusCode = status;
  res.setHeader("content-type", "application/json");
  res.setHeader("cache-control", "no-store");
  res.setHeader("referrer-policy", "no-referrer");
  res.end(JSON.stringify(body));
}
