// SurfaceProvider's live poll in a DOM (happy-dom), with a mocked fetch and a fake clock: what the screen promises
// while the agent changes it (UIC-3), checked without a browser. Each case renders a fresh provider.
import assert from "node:assert/strict";
import { Window } from "happy-dom";
import { act, type RefObject } from "react";
import { z } from "zod";
import { defineSurface, event } from "@ui-calling/core";
import { SurfaceProvider, useSurface, type SurfaceActionError } from "@ui-calling/react";
import { Appointment } from "../packages/cli/registry/blocks/appointment/appointment";

// --- A DOM, set up before react-dom loads (it checks for one on import) ---
const win = new Window({ url: "https://screens.example.com/s/tok" });
const g = globalThis as Record<string, unknown>;
g.window = win;
g.document = win.document;
g.IS_REACT_ACT_ENVIRONMENT = true;
let visibility: "visible" | "hidden" = "visible";
Object.defineProperty(win.document, "visibilityState", { get: () => visibility, configurable: true });
Object.defineProperty(navigator, "sendBeacon", { value: () => true, configurable: true });
const { createRoot } = await import("react-dom/client");

// --- A fake clock: the provider's waits run only when a case moves time on ---
let now = 1_000_000;
let timers: { id: number; at: number; fn: () => void }[] = [];
let nextId = 1;
g.setTimeout = (fn: () => void, ms = 0) => {
  const id = nextId++;
  timers.push({ id, at: now + ms, fn });
  return id;
};
g.clearTimeout = (id: number | undefined) => void (timers = timers.filter((t) => t.id !== id));
Date.now = () => now;

/** Let promises, fetch answers and React renders settle (real macrotasks: the fake clock doesn't move). */
async function settle() {
  await act(async () => {
    for (let i = 0; i < 10; i++) await new Promise((r) => setImmediate(r));
  });
}
/** Move the clock on by `ms`, running every wait that falls due on the way. */
async function tick(ms: number) {
  const end = now + ms;
  for (;;) {
    const due = timers.filter((t) => t.at <= end).sort((a, b) => a.at - b.at)[0];
    if (!due) break;
    now = due.at;
    timers = timers.filter((t) => t !== due);
    await act(async () => due.fn());
    await settle();
  }
  now = end;
  await settle();
}

// --- A server: the first load and actions answer at once; each live request waits for the case to answer it ---
type Live = {
  url: URL;
  signal: AbortSignal;
  answer: (status: number, body: unknown) => Promise<void>;
  /** The connection drops (a proxy cutting it, a phone losing signal): fetch rejects. */
  cut: () => Promise<void>;
};
let session: Record<string, unknown>;
let reloads: unknown[] = [];
let lives: Live[] = [];
let calls: string[] = [];
/** Answers for the first load before `session` (status, body): a server that can't serve the link yet. */
let loadAnswers: [number, unknown][] = [];
/** The bodies of "send me a code" requests. */
let codeRequests: { firstLoad?: boolean }[] = [];
const json = (status: number, body: unknown) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
g.fetch = (input: string, init: RequestInit = {}) => {
  const url = new URL(input, "https://screens.example.com");
  calls.push(`${init.method ?? "GET"} ${url.pathname}`);
  if (url.pathname.endsWith("/events")) return Promise.resolve(json(200, {}));
  if (url.pathname.endsWith("/live")) {
    return new Promise<Response>((resolve, reject) => {
      const signal = init.signal!;
      const live: Live = {
        url,
        signal,
        answer: async (status, body) => {
          lives = lives.filter((l) => l !== live);
          resolve(json(status, body));
          await settle();
        },
        cut: async () => {
          lives = lives.filter((l) => l !== live);
          reject(new TypeError("fetch failed"));
          await settle();
        },
      };
      signal.addEventListener("abort", () => {
        lives = lives.filter((l) => l !== live);
        reject(new DOMException("aborted", "AbortError"));
      });
      lives.push(live);
    });
  }
  if (url.pathname.endsWith("/verify/send")) {
    codeRequests.push(JSON.parse(String(init.body ?? "{}")));
    return Promise.resolve(json(200, { hint: "SMS to •••• 42" }));
  }
  if (loadAnswers.length && !url.pathname.endsWith("/verify")) {
    const [status, early] = loadAnswers.shift()!;
    return Promise.resolve(json(status, early));
  }
  // The first load, then each reload.
  const body = calls.filter((c) => c === `GET ${url.pathname}`).length === 1 ? session : reloads.shift();
  assert.ok(body, `unexpected request ${url}`);
  return Promise.resolve(json(200, body));
};

const board = defineSurface({
  name: "board",
  description: "A screen the agent changes while it's open.",
  input: z.object({}),
  data: z.object({ note: z.string().optional(), extra: z.number().optional() }),
  events: {
    touched: event(z.object({}), { describe: () => "Touched" }),
    picked: event(z.object({ n: z.number() }), { describe: (p) => `Picked ${p.n}` }),
  },
  live: ["note"],
});
type Screen = ReturnType<typeof useSurface<typeof board>>;

function Probe({ into }: { into: RefObject<Screen | null> }) {
  into.current = useSurface(board);
  return null;
}

const warnings: string[] = [];
console.warn = (...args: unknown[]) => void warnings.push(args.join(" "));

/** Render a provider on a live screen at `revision`, and return what it shows and its one live request. */
async function open(data: Record<string, unknown> = { note: "a" }, revision = 1) {
  now = 1_000_000;
  timers = [];
  lives = [];
  calls = [];
  reloads = [];
  warnings.length = 0;
  visibility = "visible";
  session = { surface: "board", locale: "en", data, live: { revision, data: { note: data.note } } };
  const screen: RefObject<Screen | null> = { current: null };
  const host = win.document.createElement("div");
  const root = createRoot(host as unknown as HTMLElement);
  await act(async () => root.render(<SurfaceProvider token="tok" endpoint="/api/ui"><Probe into={screen} /></SurfaceProvider>));
  await settle();
  assert.equal(screen.current?.status, "ready");
  const close = async () => {
    await act(async () => root.unmount());
    await settle();
  };
  return { screen, close };
}
/** The one live request in flight (fails when there's none, or more than one). */
function pending(): Live {
  assert.equal(lives.length, 1, `expected one live request in flight, got ${lives.length}`);
  return lives[0]!;
}
const wait = (l: Live) => l.url.searchParams.get("wait");

async function check(name: string, run: () => Promise<void>) {
  try {
    await run();
    console.log(`ok         ${name}`);
  } catch (err) {
    console.error(`FAIL       ${name}`);
    throw err;
  }
}

// --- Revisions ---
await check("live: the agent's change reaches the screen, and the next wait asks after it", async () => {
  const { screen, close } = await open({ note: "a", extra: 1 });
  const first = pending();
  assert.equal(first.url.pathname, "/api/ui/sessions/tok/live");
  assert.equal(first.url.searchParams.get("after"), "1");
  assert.equal(wait(first), null, "the server's own wait until a host is seen cutting");
  await tick(4000);
  await first.answer(200, { revision: 2, data: { note: "b" } });
  assert.deepEqual(screen.current?.data, { note: "b", extra: 1 }, "the agent's field over the screen's own data");
  assert.equal(pending().url.searchParams.get("after"), "2");
  await close();
});

await check("live: an older revision never rolls the screen back, from an action's answer or a poll", async () => {
  const { screen, close } = await open();
  await pending().answer(200, { revision: 3, data: { note: "c" } });
  // An action answered with what the agent had set at revision 2: its data loses to the poll's newer field.
  const send = g.fetch as typeof fetch;
  g.fetch = (input: string, init?: RequestInit) =>
    String(input).endsWith("/events") && init?.method === "POST" ? Promise.resolve(json(200, { data: { note: "b", extra: 7 }, live: { revision: 2, data: { note: "b" } } })) : send(input, init);
  await act(async () => void (await screen.current!.emit("touched", {})));
  g.fetch = send;
  assert.deepEqual(screen.current?.data, { note: "c", extra: 7 });
  // A reload answered with the agent's fields at revision 2: the screen's own data is fresh, the agent's field stays at 3.
  reloads.push({ surface: "board", locale: "en", data: { note: "b", extra: 9 }, live: { revision: 2, data: { note: "b" } } });
  await act(async () => void (await screen.current!.reload()));
  assert.deepEqual(screen.current?.data, { note: "c", extra: 9 }, "the reload's revision 2 is older than the poll's 3");
  assert.equal(pending().url.searchParams.get("after"), "3");
  // An action answered at a newer revision than the poll has seen wins, and the next poll asks after it.
  g.fetch = (input: string, init?: RequestInit) =>
    String(input).endsWith("/events") && init?.method === "POST" ? Promise.resolve(json(200, { data: { extra: 8 }, live: { revision: 5, data: { note: "e" } } })) : send(input, init);
  await act(async () => void (await screen.current!.emit("touched", {})));
  g.fetch = send;
  assert.deepEqual(screen.current?.data, { extra: 8, note: "e" });
  await pending().answer(200, { revision: 4, data: { note: "d" } });
  assert.deepEqual(screen.current?.data, { extra: 8, note: "e" }, "the poll's revision 4 is older than the action's 5");
  await close();
});

await check("live: a released field reloads the screen, and a lower revision (restored store) is taken", async () => {
  const { screen, close } = await open({ note: "a", extra: 1 });
  reloads.push({ surface: "board", locale: "en", data: { note: "from resolve", extra: 2 }, live: { revision: 2, data: {} } });
  await pending().answer(200, { revision: 2, data: {} });
  assert.equal(calls.filter((c) => c === "GET /api/ui/sessions/tok").length, 2, "reloaded: only the server knows what resolve says");
  assert.deepEqual(screen.current?.data, { note: "from resolve", extra: 2 });
  // The store went back to revision 0 and the agent set a field again: the screen takes it.
  const next = pending();
  assert.equal(next.url.searchParams.get("after"), "2");
  await next.answer(200, { revision: 1, data: { note: "after restore" } });
  assert.equal(screen.current?.data?.note, "after restore");
  assert.equal(pending().url.searchParams.get("after"), "1");
  await close();
});

// --- Backoff ---
await check("first load: a link this server can't serve yet (a deploy rolling out) is asked for again, then shown; a removed one isn't", async () => {
  now = 1_000_000;
  timers = [];
  calls = [];
  session = { surface: "board", locale: "en", data: { note: "a" } };
  const unavailable = { error: "upstream_error", reason: "surface_unavailable", retryable: true, surface: "board", locale: "en" };
  loadAnswers = [[502, unavailable], [502, unavailable]];
  reloads = [session]; // the mock answers a path's later loads from reloads
  const screen: RefObject<Screen | null> = { current: null };
  const root = createRoot(win.document.createElement("div") as unknown as HTMLElement);
  await act(async () => root.render(<SurfaceProvider token="tok" endpoint="/api/ui"><Probe into={screen} /></SurfaceProvider>));
  await settle();
  assert.equal(screen.current?.status, "loading", "still loading, not an error");
  await tick(1000);
  assert.equal(screen.current?.status, "loading");
  await tick(2000);
  assert.equal(screen.current?.status, "ready", "the third try reaches a server that has it");
  assert.equal(calls.filter((c) => c === "GET /api/ui/sessions/tok").length, 3);
  await act(async () => root.unmount());
  // Past the tries, or for any other error, it's the error it always was.
  loadAnswers = Array.from({ length: 6 }, () => [502, unavailable] as [number, unknown]);
  const again = createRoot(win.document.createElement("div") as unknown as HTMLElement);
  await act(async () => again.render(<SurfaceProvider token="tok2" endpoint="/api/ui"><Probe into={screen} /></SurfaceProvider>));
  await settle();
  for (const ms of [1000, 2000, 4000, 8000, 16_000]) await tick(ms);
  assert.equal(screen.current?.status, "error");
  assert.equal(screen.current?.errorReason, "surface_unavailable");
  await tick(60_000);
  assert.equal(calls.filter((c) => c === "GET /api/ui/sessions/tok2").length, 6, "five tries after the first, then it stops");
  assert.equal(loadAnswers.length, 0);
  await act(async () => again.unmount());
  // A surface that was removed: expired at once, no tries.
  loadAnswers = [[410, { error: "expired", reason: "surface_removed", retryable: false, surface: "board", locale: "en" }]];
  const removed = createRoot(win.document.createElement("div") as unknown as HTMLElement);
  await act(async () => removed.render(<SurfaceProvider token="tok3" endpoint="/api/ui"><Probe into={screen} /></SurfaceProvider>));
  await settle();
  assert.equal(screen.current?.status, "expired");
  await tick(60_000);
  assert.equal(calls.filter((c) => c === "GET /api/ui/sessions/tok3").length, 1);
  await act(async () => removed.unmount());
  loadAnswers = [];
});

await check("first load: a link previewer (403 link_preview) gets the loading placeholder, no error and no other request", async () => {
  now = 1_000_000;
  timers = [];
  calls = [];
  loadAnswers = [[403, { error: "link_preview", message: "Link previews don't open the screen", retryable: false }]];
  const screen: RefObject<Screen | null> = { current: null };
  const root = createRoot(win.document.createElement("div") as unknown as HTMLElement);
  await act(async () => root.render(<SurfaceProvider token="tok-preview" endpoint="/api/ui"><Probe into={screen} /></SurfaceProvider>));
  await settle();
  // Its card may be a snapshot of the page: every screen's skeleton, not "couldn't load".
  assert.equal(screen.current?.status, "loading");
  await tick(60_000);
  assert.deepEqual(calls, ["GET /api/ui/sessions/tok-preview"], "asked once: no retry, no opened");
  await act(async () => root.unmount());
  loadAnswers = [];
});

await check("backoff: 2 s, 4 s, 8 s after errors; `online` ends the pause and starts over", async () => {
  const { close } = await open();
  for (const pause of [2000, 4000, 8000]) {
    await pending().answer(500, { error: "internal" });
    assert.equal(lives.length, 0);
    await tick(pause - 1);
    assert.equal(lives.length, 0, `still waiting before ${pause} ms`);
    await tick(1);
  }
  await pending().cut();
  await tick(5000);
  assert.equal(lives.length, 0, "16 s pause after a fourth failure");
  await act(async () => void win.dispatchEvent(new win.Event("online")));
  await settle();
  // Back online: asks at once, and the count starts over.
  await pending().answer(503, {});
  await tick(2000);
  pending();
  await close();
});

await check("backoff: the tab coming back ends the pause too; the wait caps at 30 s", async () => {
  const { close } = await open();
  for (const pause of [2000, 4000, 8000, 16_000, 30_000, 30_000]) {
    await pending().answer(502, {});
    await tick(pause - 1);
    assert.equal(lives.length, 0);
    await tick(1);
  }
  await pending().answer(500, {});
  visibility = "hidden";
  await act(async () => void win.document.dispatchEvent(new win.Event("visibilitychange")));
  visibility = "visible";
  await act(async () => void win.document.dispatchEvent(new win.Event("visibilitychange")));
  await settle();
  // Back: asks at once, and the count starts over: the next failure waits 2 s, not 30.
  await pending().answer(500, {});
  await tick(1999);
  assert.equal(lives.length, 0);
  await tick(1);
  pending();
  await close();
});

// --- Host cuts ---
await check("host cuts: a gateway timeout after a long hold shortens the wait, with one warning", async () => {
  const { close } = await open();
  await tick(10_000);
  await pending().answer(504, {});
  assert.equal(wait(pending()), "6000", "60% of how long the host let it run");
  assert.equal(warnings.length, 1);
  assert.match(warnings[0]!, /cut after 10 s: asking for 6 s waits.*liveWaitMs/);
  // Cut again, sooner: shorter still, no second warning.
  await tick(8000);
  await pending().answer(504, {});
  assert.equal(wait(pending()), "4800");
  assert.equal(warnings.length, 1);
  await close();
});

await check("host cuts: a 5xx under 5 s, or a single network cut, is a restart: back off, keep the wait", async () => {
  const { close } = await open();
  await tick(4999);
  await pending().answer(503, {});
  await tick(2000);
  assert.equal(wait(pending()), null);
  await tick(20_000);
  await pending().cut();
  await tick(4000);
  assert.equal(wait(pending()), null, "one cut at 20 s");
  // A second cut, at a very different length: still not a host limit.
  await tick(40_000);
  await pending().cut();
  await tick(8000);
  assert.equal(wait(pending()), null);
  assert.equal(warnings.length, 0);
  await close();
});

await check("host cuts: two network cuts at about the same length are a host limit", async () => {
  const { close } = await open();
  await tick(30_000);
  await pending().cut();
  await tick(2000);
  await tick(31_000);
  await pending().cut();
  assert.equal(wait(pending()), "18600", "asks again at once, 60% of the second cut");
  assert.equal(warnings.length, 1);
  await close();
});

await check("host cuts: after 3 full holds the wait doubles back, up to 90% of the cut, then the server's own", async () => {
  const { close } = await open();
  await tick(10_000);
  await pending().answer(504, {});
  let revision = 1;
  const hold = async (ms: number, change = false) => {
    const l = pending();
    await tick(ms);
    await l.answer(200, change ? { revision: ++revision, data: { note: `n${revision}` } } : {});
  };
  // Two full holds aren't enough, and an answer with a change after the whole wait doesn't count as a third.
  await hold(6000);
  await hold(6000);
  await hold(6000, true);
  assert.equal(wait(pending()), "6000");
  await hold(6000);
  assert.equal(wait(pending()), "9000", "doubled, under 90% of the 10 s cut");
  for (let i = 0; i < 3; i++) await hold(9000);
  assert.equal(wait(pending()), "9000", "never past the ceiling");
  await close();

  // A host that cut at 30 s: the wait grows back past 25 s, so the param goes and the server's own wait applies.
  const again = await open();
  await tick(30_000);
  await pending().answer(502, {});
  assert.equal(wait(pending()), "18000");
  for (let i = 0; i < 3; i++) await hold(18_000);
  assert.equal(wait(pending()), null);
  assert.equal(warnings.length, 1);
  await again.close();
});

await check("host cuts: a short answer with no change (a server that doesn't hold) is asked again after 3 s", async () => {
  const { close } = await open();
  await tick(200);
  await pending().answer(200, {});
  await tick(2999);
  assert.equal(lives.length, 0);
  await tick(1);
  pending();
  await close();
});

// --- Visibility ---
await check("visibility: a hidden tab drops the request; back, it asks again at once", async () => {
  const { screen, close } = await open();
  const first = pending();
  visibility = "hidden";
  await act(async () => void win.document.dispatchEvent(new win.Event("visibilitychange")));
  await settle();
  assert.ok(first.signal.aborted, "the held request is dropped");
  assert.equal(lives.length, 0);
  await tick(120_000);
  assert.equal(lives.length, 0, "nothing while hidden");
  visibility = "visible";
  await act(async () => void win.document.dispatchEvent(new win.Event("visibilitychange")));
  await settle();
  const back = pending();
  assert.equal(back.url.searchParams.get("after"), "1", "catches up on every change made meanwhile");
  await back.answer(200, { revision: 4, data: { note: "while away" } });
  assert.equal(screen.current?.data?.note, "while away");
  await close();
});

await check("visibility: unmounting stops the loop", async () => {
  const { close } = await open();
  const first = pending();
  await close();
  assert.ok(first.signal.aborted);
  await tick(60_000);
  assert.equal(lives.length, 0);
});

// --- Actions: one tap, one action ---
/** Holds each action until the case answers it, and keeps what each one sent. */
function holdActions() {
  const send = g.fetch as typeof fetch;
  const sent: { type: string; payload: unknown; key: string; answer: (status: number, body: unknown) => Promise<void> }[] = [];
  g.fetch = (input: string, init?: RequestInit) => {
    if (!(String(input).endsWith("/events") && init?.method === "POST")) return send(input, init);
    const body = JSON.parse(String(init.body));
    return new Promise<Response>((resolve) => {
      sent.push({ ...body, answer: async (status, b) => (resolve(json(status, b)), await settle()) });
    });
  };
  return { sent, restore: () => void (g.fetch = send) };
}

await check("verify: the code step's first load asks with `firstLoad` (a reload doesn't spend a code); \"send a new code\" asks without it", async () => {
  now = 1_000_000;
  timers = [];
  calls = [];
  codeRequests = [];
  session = { surface: "board", locale: "en", verify: { kind: "code", attemptsLeft: 5 } };
  const host = win.document.createElement("div");
  const root = createRoot(host as unknown as HTMLElement);
  try {
    await act(async () => root.render(<SurfaceProvider token="tok" endpoint="/api/ui"><Probe into={{ current: null }} /></SurfaceProvider>));
    await settle();
    assert.deepEqual(codeRequests, [{ firstLoad: true }], "one request on load, which may not send");
    assert.match(host.textContent ?? "", /SMS to •••• 42/, "the step shows where the code went");
    const again = [...host.querySelectorAll("button")].find((b) => b.textContent === "Send a new code");
    assert.ok(again, "the button");
    await act(async () => (again as unknown as HTMLElement).click());
    await settle();
    assert.deepEqual(codeRequests, [{ firstLoad: true }, { firstLoad: false }]);
  } finally {
    await act(async () => root.unmount());
    await settle();
  }
});

await check("actions: a double tap sends the action once, and both taps get its answer", async () => {
  const { screen, close } = await open();
  const held = holdActions();
  try {
    let first!: Promise<unknown>, second!: Promise<unknown>;
    await act(async () => {
      first = screen.current!.emit("picked", { n: 1 });
      second = screen.current!.emit("picked", { n: 1 });
    });
    await settle();
    assert.equal(held.sent.length, 1, "one request for two taps");
    await held.sent[0]!.answer(200, { data: { extra: 1 } });
    assert.deepEqual([await first, await second], [{ extra: 1 }, { extra: 1 }]);
    // Once it answered, the same action again is a new one (adding one unit twice), with a new key.
    let third!: Promise<unknown>;
    await act(async () => void (third = screen.current!.emit("picked", { n: 1 })));
    await settle();
    assert.equal(held.sent.length, 2);
    assert.notEqual(held.sent[1]!.key, held.sent[0]!.key);
    await held.sent[1]!.answer(200, { data: { extra: 2 } });
    assert.deepEqual(await third, { extra: 2 });
  } finally {
    held.restore();
    await close();
  }
});

await check("actions: A fails, B fails, A again: A is retried with its own key", async () => {
  const { screen, close } = await open();
  const held = holdActions();
  try {
    /** Taps, and waits until the request is out (not for its answer). */
    const tap = async (n: number) => {
      let p!: Promise<unknown>;
      await act(async () => void (p = screen.current!.emit("picked", { n }).catch((e) => e)));
      await settle();
      return { p };
    };
    // The server failed midway each time: neither outcome is known, so each keeps its key.
    const a = await tap(1);
    await held.sent.at(-1)!.answer(500, { error: "internal" });
    await a.p;
    const b = await tap(2);
    await held.sent.at(-1)!.answer(500, { error: "internal" });
    await b.p;
    const again = await tap(1);
    await held.sent.at(-1)!.answer(200, { data: { extra: 1 } });
    await again.p;
    assert.equal(held.sent.length, 3);
    assert.equal(held.sent[2]!.key, held.sent[0]!.key, "A's retry carries A's key: the server answers with what A did");
    assert.notEqual(held.sent[1]!.key, held.sent[0]!.key);
  } finally {
    held.restore();
    await close();
  }
});

await check("actions: a double tap that fails fails for both taps; a payload JSON can't carry is a rejection, not a throw", async () => {
  const { screen, close } = await open();
  const held = holdActions();
  try {
    let first!: Promise<unknown>, second!: Promise<unknown>;
    await act(async () => {
      first = screen.current!.emit("picked", { n: 5 }).catch((e) => e);
      second = screen.current!.emit("picked", { n: 5 }).catch((e) => e);
    });
    await settle();
    assert.equal(held.sent.length, 1);
    await held.sent[0]!.answer(422, { error: "refused", reason: "sold_out" });
    const [e1, e2] = [await first, await second];
    assert.equal((e1 as SurfaceActionError).reason, "sold_out");
    assert.equal(e2, e1, "the same answer for both taps");
    let thrown: unknown;
    let rejected: unknown;
    try {
      rejected = await (screen.current!.emit as (t: string, p: unknown) => Promise<unknown>)("picked", { n: 1n }).catch((e) => e);
    } catch (e) {
      thrown = e;
    }
    assert.equal(thrown, undefined, "not thrown out of the click handler");
    assert.ok(rejected instanceof TypeError);
  } finally {
    held.restore();
    await close();
  }
});

await check("actions: events the screen sends on its own (opened, error) are each sent, never merged or taken for a retry", async () => {
  const { screen, close } = await open();
  const held = holdActions();
  try {
    const emit = screen.current!.emit as (t: string, p?: unknown) => Promise<unknown>;
    let one!: Promise<unknown>, two!: Promise<unknown>;
    await act(async () => {
      one = emit("opened").catch((e) => e);
      two = emit("opened").catch((e) => e);
    });
    await settle();
    assert.equal(held.sent.length, 2, "two returns to the screen are two events");
    assert.notEqual(held.sent[0]!.key, held.sent[1]!.key);
    // The first one's answer is lost: the next "opened" is a new return, not its retry.
    await held.sent[0]!.answer(500, { error: "internal" });
    await held.sent[1]!.answer(200, {});
    await Promise.all([one, two]);
    let three!: Promise<unknown>;
    await act(async () => void (three = emit("opened").catch((e) => e)));
    await settle();
    assert.equal(held.sent.length, 3);
    assert.ok(![held.sent[0]!.key, held.sent[1]!.key].includes(held.sent[2]!.key));
    await held.sent[2]!.answer(200, {});
    await three;
  } finally {
    held.restore();
    await close();
  }
});

// --- Final answers ---
for (const [error, status, shows] of [
  ["completed", 409, "completed"],
  ["expired", 410, "expired"],
  ["not_found", 404, "ready"],
  ["other_device", 403, "ready"],
  ["verification_required", 401, "ready"],
] as const) {
  await check(`final: \`${error}\` stops the loop${shows === "ready" ? "" : ` and shows "${shows}"`}`, async () => {
    const { screen, close } = await open();
    await tick(1000);
    await pending().answer(status, { error });
    await tick(120_000);
    assert.equal(lives.length, 0, "no more requests");
    assert.equal(screen.current?.status, shows);
    await close();
  });
}

// --- The appointment block's sample note (UIC-192): the server's data decides it, not the screen ---
async function appointmentText(locale: string, extra: Record<string, unknown>, booked = false) {
  calls = [];
  reloads = [];
  const booking = booked ? { reference: "APT-ABC234", slotId: "2030-01-07T09:00", date: "2030-01-07", time: "09:00" } : null;
  const data = { service: "Consultation", location: "Acme Clinic, 1 Example Street", durationMinutes: 30, timeZone: "Europe/Madrid", days: [{ date: "2030-01-07", slots: [{ id: "2030-01-07T09:00", time: "09:00" }] }], booking, ...extra };
  session = { surface: "appointment", locale, data };
  const host = win.document.createElement("div");
  const root = createRoot(host as unknown as HTMLElement);
  await act(async () => root.render(<SurfaceProvider token="tok" endpoint="/api/ui"><Appointment /></SurfaceProvider>));
  await settle();
  const text = host.textContent ?? "";
  await act(async () => root.unmount());
  await settle();
  assert.match(text, booked ? /APT-ABC234/ : /09:00/, "the screen rendered");
  return text;
}
await check("appointment block: `sample: true` shows the sample note in en and es, while picking and once booked", async () => {
  for (const booked of [false, true]) {
    assert.match(await appointmentText("en", { sample: true }, booked), /Sample data: bookings here aren't saved in any calendar/);
    assert.match(await appointmentText("es", { sample: true }, booked), /Datos de ejemplo: las reservas no se guardan en ninguna agenda/);
  }
});
await check("appointment block: without `sample` (a real calendar), no note", async () => {
  for (const booked of [false, true]) {
    for (const locale of ["en", "es"]) assert.doesNotMatch(await appointmentText(locale, {}, booked), /Sample data|Datos de ejemplo/);
    assert.doesNotMatch(await appointmentText("en", { sample: false }, booked), /Sample data/);
  }
});

// --- The appointment block's other states (UIC-193): what each forced or failed answer shows ---
const apptData = { service: "Consultation", location: "Acme Clinic, 1 Example Street", durationMinutes: 30, timeZone: "Europe/Madrid", days: [{ date: "2030-01-07", slots: [{ id: "2030-01-07T09:00", time: "09:00" }, { id: "2030-01-07T09:30", time: "09:30" }] }], booking: null, sample: true };
/** Render the block on a link whose first load answers `first` (or the data above), and give back its text and a way to tap. */
async function appointmentScreen(locale: string, first?: readonly [number, Readonly<Record<string, unknown>>]) {
  calls = [];
  reloads = [];
  // An error answer names the link's language too, as the server's does.
  loadAnswers = first ? [[first[0], { ...first[1], surface: "appointment", locale }]] : [];
  session = { surface: "appointment", locale, data: apptData };
  const host = win.document.createElement("div");
  const root = createRoot(host as unknown as HTMLElement);
  await act(async () => root.render(<SurfaceProvider token="tok" endpoint="/api/ui"><Appointment /></SurfaceProvider>));
  await settle();
  const tap = async (label: string) => {
    const button = [...host.querySelectorAll("button")].find((b) => b.textContent?.trim() === label || b.textContent?.startsWith(label));
    assert.ok(button, `a button "${label}" in: ${host.textContent}`);
    await act(async () => void (button as unknown as HTMLElement).click());
    await settle();
  };
  const close = async () => {
    await act(async () => root.unmount());
    await settle();
  };
  return { text: () => host.textContent ?? "", tap, close };
}
/** Answer the screen's `book` with `status` and `body` (every other event: 200). */
async function answeringBook<T>(status: number, body: unknown, run: () => Promise<T>) {
  const send = g.fetch as typeof fetch;
  g.fetch = (input: string, init?: RequestInit) =>
    String(input).endsWith("/events") && String(init?.body).includes('"type":"book"') ? Promise.resolve(json(status, body)) : send(input, init);
  try {
    return await run();
  } finally {
    g.fetch = send;
  }
}
await check("appointment block: an expired link, a link already done and a refused one each say so, in en and es", async () => {
  for (const [locale, expired, done, refused] of [
    ["en", /This link has expired/, /You're done here/, /We couldn't load this page/],
    ["es", /Este enlace ha caducado/, /Ya has terminado aquí/, /No hemos podido cargar esta página/],
  ] as const) {
    for (const [answer, shows] of [
      [[410, { error: "expired" }], expired],
      [[410, { error: "completed" }], done],
      [[422, { error: "refused", reason: "slot_unavailable" }], refused],
    ] as const) {
      const screen = await appointmentScreen(locale, answer);
      assert.match(screen.text(), shows);
      await screen.close();
    }
  }
});
await check("appointment block: the calendar down says so and offers to try again; a taken time reloads the free times", async () => {
  for (const [locale, down, again, taken] of [
    ["en", /The calendar isn't answering right now/, "Try again", /That time isn't free any more/],
    ["es", /La agenda no responde ahora mismo/, "Reintentar", /Esa hora ya no está libre/],
  ] as const) {
    const screen = await appointmentScreen(locale);
    await screen.tap("09:00");
    await answeringBook(502, { error: "upstream_error", retryable: true, reason: "calendar_unavailable" }, () => screen.tap(locale === "en" ? "Book" : "Reservar"));
    assert.match(screen.text(), down);
    // Tried again, and the time was taken meanwhile: the screen says so and asks the server for the free times again.
    reloads.push({ surface: "appointment", locale, data: { ...apptData, days: [{ date: "2030-01-07", slots: [{ id: "2030-01-07T09:30", time: "09:30" }] }] } });
    await answeringBook(422, { error: "refused", reason: "slot_unavailable" }, () => screen.tap(again));
    assert.match(screen.text(), taken);
    assert.equal(reloads.length, 0, "the free times were loaded again");
    assert.doesNotMatch(screen.text(), /09:00/, "the taken time is gone from the screen");
    await screen.close();
  }
});

await win.happyDOM.close();
