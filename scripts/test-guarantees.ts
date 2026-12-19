// What ui-calling promises when things go wrong: retries, crashes, failing storage, stale links and drafts. Each
// scenario runs on every store, over HTTP where the screen would see the difference.
// Run: npx tsx -C ui-calling-source scripts/test-guarantees.ts
import assert from "node:assert/strict";
import { fork } from "node:child_process";
import { mkdtempSync } from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { mock } from "node:test";
import { fileURLToPath } from "node:url";
import { z } from "zod";
import { MemoryStore, objectStorageFiles, SurfaceError, TurnAbortedError, TurnBusyError, createUiCalling, defineSurface, event, formatEventsForAgent, implement, type SurfaceContext, type TraceStep, type UiCallingInternal, type UiCallingOptions, type UiStore } from "@ui-calling/core";
import { s3Bucket } from "@ui-calling/s3";
import { fakeS3 } from "./fake-s3";
import { uiCallingHandler } from "@ui-calling/server";
import { uiCallingNodeHandler } from "@ui-calling/server/node";
import { sqliteIdentity, sqliteStore, type VerifyResult } from "@ui-calling/sqlite";
import { postgresStore } from "@ui-calling/postgres";
import { PGlite } from "@electric-sql/pglite";
import { burst, readThenWrite, slow, uneven, without, withoutHolders, mortal } from "./latency";
import { pgServer, testDatabaseUrl } from "./pg-server";

// The other process of "sqlite: two processes on one file": update one screen's agent fields n times, then exit.
if (process.argv[2] === "--live-writer") {
  const [, , , path, sessionId, count] = process.argv;
  const store = sqliteStore(path);
  await store.getSession(sessionId!); // open the file before the start signal, so both write at the same time
  process.send!("ready");
  await new Promise((r) => process.once("message", r));
  for (let i = 0; i < Number(count); i++) {
    await store.mergeLive!(sessionId!, { request: `r${i}` }, new Date().toISOString());
    await store.addToSession!(sessionId!, "verifySends", 1);
  }
  process.exit(0);
}

// Holds the SQLite file's write lock for a while, as a process that keeps writing (or a stalled one) does.
if (process.argv[2] === "--lock-holder") {
  const [, , , path, ms] = process.argv;
  const { DatabaseSync } = await import("node:sqlite");
  const db = new DatabaseSync(path!);
  db.exec("PRAGMA busy_timeout = 10000");
  db.exec("BEGIN IMMEDIATE");
  process.send!("locked");
  await new Promise((r) => setTimeout(r, Number(ms)));
  db.exec("COMMIT");
  process.exit(0);
}

// One of the processes of "sqlite: two processes guessing one PIN": guess when told, then report each answer.
if (process.argv[2] === "--pin-guesser") {
  const [, , , path, count, maxAttempts] = process.argv;
  const identity = sqliteIdentity(sqliteStore(path), { maxAttempts: Number(maxAttempts) });
  identity.customerFor("wa:1"); // open the file before the start signal, so both guess at the same time
  process.once("message", () => {
    const answers = Array.from({ length: Number(count) }, () => identity.checkPin("wa:1", "0000"));
    process.send!(answers, () => process.exit(0));
  });
  process.send!("ready");
  await new Promise(() => {});
}

// The steps template keeps drafts in init's store: point it at memory before it's imported.
process.env.UI_CALLING_DB = ":memory:";

let passed = 0;
// To chase a flaky check: GUARANTEES_CHECK=<part of its name> runs only the checks that match, GUARANTEES_REPEAT=<n>
// times each.
const only = process.env.GUARANTEES_CHECK;
const repeat = Number(process.env.GUARANTEES_REPEAT ?? 1);
if (!Number.isInteger(repeat) || repeat < 1) throw new Error(`GUARANTEES_REPEAT must be a whole number above 0, got ${process.env.GUARANTEES_REPEAT}`);
async function check(name: string, fn: () => Promise<void>) {
  if (only && !name.includes(only)) return;
  for (let i = 0; i < repeat; i++) {
    // One that waits for something that never comes fails by name: with nothing else to do, Node would just exit.
    let timer: ReturnType<typeof setTimeout> | undefined;
    const stuck = new Promise<never>((_, reject) => (timer = setTimeout(() => reject(new Error(`stuck: ${name}`)), 90_000)));
    await Promise.race([fn(), stuck]).finally(() => clearTimeout(timer));
  }
  passed++;
  console.log(`ok  ${name}${repeat > 1 ? ` (×${repeat})` : ""}`);
}
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const who = { conversationId: "c1", subject: "user-1" };

/** A booking screen whose handler counts its runs and can be made to fail or hang. */
const booking = defineSurface({
  name: "booking",
  description: "Books a seat.",
  input: z.object({ slot: z.string() }),
  data: z.object({ slot: z.string(), booked: z.number() }),
  events: {
    booked: event(z.object({ seats: z.number().int().min(1).max(4) }), { describe: (p) => `Booked ${p.seats} seats`, wake: true }),
  },
});

function boot(store: UiStore, more: Partial<UiCallingOptions> = {}) {
  const runs: (string | undefined)[] = [];
  let booked = 0;
  const behave = { fail: false, hang: undefined as Promise<void> | undefined };
  const ui = createUiCalling({
    baseUrl: "https://ui.example.com",
    store,
    surfaces: [
      implement(booking, {
        resolve: async ({ slot }) => ({ slot, booked }),
        summarize: (d) => `${d.booked} seats booked at ${d.slot}.`,
        on: {
          booked: async ({ seats }, ctx) => {
            runs.push(ctx.eventKey);
            if (behave.hang) await behave.hang;
            if (behave.fail) throw new SurfaceError("seats_api_down", "The seats API timed out", { retryable: true });
            booked += seats;
            return ctx.resolve();
          },
        },
      }),
    ],
    ...more,
  });
  const handler = uiCallingHandler(ui);
  const post = async (t: string, body: unknown) => {
    const res = await handler(
      new Request(`https://ui.example.com/api/ui/sessions/${t}/events`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) }),
    );
    return { status: res.status, json: (await res.json()) as any };
  };
  const open = async () => {
    const run = await ui.runTool("show_booking", { slot: "10:00", locale: "en" }, who);
    assert.ok(run.ok && !run.silent);
    const t = run.link.url.split("/s/")[1];
    await post(t, { type: "opened" });
    return t;
  };
  const domain = async () => (await ui.events("c1")).filter((e) => e.kind === "domain");
  return { ui, post, open, runs, behave, domain, booked: () => booked };
}

/** A store whose event writes fail while `broken` is on: storage down right after the handler ran. */
function breakable(inner: UiStore) {
  const state = { broken: false };
  const store = new Proxy(inner, {
    get(target, prop, receiver) {
      if (prop === "appendEvent") {
        return async (e: Parameters<UiStore["appendEvent"]>[0]) => {
          if (state.broken && e.kind === "domain") throw new Error("connection reset");
          return target.appendEvent(e);
        };
      }
      const v = Reflect.get(target, prop, receiver);
      return typeof v === "function" ? v.bind(target) : v;
    },
  });
  return { store, state };
}

/**
 * A store that fails around a link's first `opened`: its write fails (`fail`), the whole store goes down with it
 * (`down`), it's stored but answers an error (`commit`), or it waits for `gate` and then fails (`slow`), or never
 * answers (`hang`, the instance died). Then back to normal, unless `down` stays on.
 */
function openFailing(inner: UiStore) {
  const st = { opened: "ok" as "ok" | "fail" | "down" | "commit" | "slow" | "hang", down: false, gate: Promise.resolve() };
  const store = new Proxy(inner, {
    get(target, prop, receiver) {
      const v = Reflect.get(target, prop, receiver);
      if (typeof v !== "function") return v;
      return async (...args: unknown[]) => {
        if (st.down) throw new Error("connection refused");
        const e = args[0] as { type?: string };
        if (prop === "appendEvent" && e.type === "opened" && st.opened !== "ok") {
          const mode = st.opened;
          st.opened = "ok";
          if (mode === "hang") return new Promise(() => {});
          if (mode === "slow") await st.gate;
          if (mode === "commit") await target.appendEvent(e as never);
          if (mode === "down") st.down = true;
          throw new Error("connection reset");
        }
        return v.apply(target, args);
      };
    },
  });
  return { store, st };
}

/** A case the agent fills in while the person talks (ui.update), and the screen they confirm or correct it on. */
const caseFile = defineSurface({
  name: "case_file",
  description: "Shows the case the agent is writing down.",
  input: z.object({ caseId: z.string() }),
  data: z.object({
    caseId: z.string(),
    invoice: z.string().nullable(),
    amount: z.number().nullable(),
    request: z.string().nullable(),
    priority: z.enum(["normal", "urgent"]).default("normal"),
    confirmed: z.boolean(),
  }),
  events: {
    confirmed: event(z.object({}), { describe: () => "Confirmed the case", wake: true }),
    amount_corrected: event(z.object({ amount: z.number() }), { describe: (p) => `Corrected the amount to ${p.amount}` }),
  },
  // The agent owns these; `confirmed` is the user's, so nothing the agent does can hide a confirmation.
  live: ["invoice", "amount", "request", "priority"],
});

// Typed: only the contract's `live` fields, each of its type. Checked by `npm run typecheck`.
function typedUpdates(ui: ReturnType<typeof bootLive>["ui"]) {
  void ui.update(caseFile, "id", { invoice: "F-1", amount: 12.5 }, { release: ["request"] });
  void ui.update(caseFile, { conversationId: "c1" }, { request: "refund" });
  // @ts-expect-error amount is a number
  void ui.update(caseFile, "id", { amount: "12" });
  // @ts-expect-error no such field
  void ui.update(caseFile, "id", { invoce: "F-1" });
  // @ts-expect-error confirmed is the user's, not in `live`
  void ui.update(caseFile, "id", { confirmed: false });
  // @ts-expect-error only `live` fields can be released
  void ui.update(caseFile, "id", {}, { release: ["confirmed"] });
  // @ts-expect-error booking isn't live
  void ui.update(booking, "id", { booked: 1 });
  // @ts-expect-error a typo in the contract's `live` doesn't compile
  defineSurface({ name: "x", description: "", input: z.object({}), data: z.object({ a: z.string() }), events: {}, live: ["b"] });
}
void typedUpdates;

function bootLive(store: UiStore, more: Partial<UiCallingOptions> = {}, liveWaitMs = 2000) {
  const confirmed = new Set<string>();
  const corrected = new Map<string, number>();
  const behave = { hang: undefined as Promise<void> | undefined };
  const ui = createUiCalling({
    baseUrl: "https://ui.example.com",
    store,
    abandonTimers: false,
    surfaces: [
      implement(caseFile, {
        // What the business already knows; the agent's fields go over it.
        resolve: async ({ caseId }) => ({
          caseId,
          invoice: null,
          amount: corrected.get(caseId) ?? null,
          request: null,
          priority: "normal",
          confirmed: confirmed.has(caseId),
        }),
        summarize: (d) => `Case ${d.caseId}: invoice ${d.invoice ?? "?"}, amount ${d.amount ?? "?"}, request ${d.request ?? "?"}${d.confirmed ? ", confirmed" : ""}.`,
        on: {
          confirmed: async (_, ctx) => {
            if (behave.hang) await behave.hang;
            confirmed.add(ctx.input.caseId);
            return ctx.resolve(); // knows nothing of the agent's fields: the runtime keeps them on screen
          },
          // The user fixes the agent's amount: saved as theirs, and handed back from the agent.
          amount_corrected: async ({ amount }, ctx) => {
            corrected.set(ctx.input.caseId, amount);
            await ctx.release("amount");
            return ctx.resolve();
          },
        },
      }),
    ],
    ...more,
  });
  const handler = uiCallingHandler(ui, { liveWaitMs });
  const call = async (method: string, path: string, body?: unknown, signal?: AbortSignal) => {
    const res = await handler(
      new Request(`https://ui.example.com/api/ui/sessions/${path}`, {
        method,
        signal,
        ...(body ? { headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) } : {}),
      }),
    );
    return { status: res.status, json: (await res.json()) as any };
  };
  const link = async (conversationId = "c1") => {
    const run = await ui.runTool("show_case_file", { caseId: "K-1", locale: "en" }, { ...who, conversationId });
    assert.ok(run.ok && !run.silent);
    return { token: run.link.url.split("/s/")[1], sessionId: run.link.sessionId, expiresAt: run.link.expiresAt };
  };
  return { ui, call, link, behave };
}
const waitersOf = (ui: object) => (ui as Record<symbol, UiCallingInternal>)[Symbol.for("ui-calling.internal")]!.liveWaiters;

/** A store, and how to reach the same data as another instance would: SQLite opens a second connection to the file. */
type Fresh = () => Promise<{ store: UiStore; another: () => UiStore }>;

async function liveScenarios(name: string, fresh: Fresh) {
  await check(`${name}: updates made before the screen opens are kept; opening, reloading and another instance show the latest`, async () => {
    const { store, another } = await fresh();
    const s = bootLive(store);
    const { token, sessionId } = await s.link();
    assert.deepEqual(await s.ui.update(caseFile, sessionId, { invoice: "F-2231" }), { revision: 1 });
    assert.deepEqual(await s.ui.update(caseFile, sessionId, { amount: 89.9, invoice: "F-2232" }), { revision: 2 });
    const opened = await s.call("GET", token);
    assert.equal(opened.status, 200);
    assert.deepEqual(opened.json.data, { caseId: "K-1", invoice: "F-2232", amount: 89.9, request: null, priority: "normal", confirmed: false });
    assert.deepEqual(opened.json.live, { revision: 2, data: { invoice: "F-2232", amount: 89.9 } });
    // A restart, or a second instance on the same database, shows the same.
    const other = bootLive(another());
    assert.deepEqual((await other.call("GET", token)).json.data, opened.json.data);
    // What the agent reads on `opened` is what the user sees, the agent's fields included.
    await s.call("POST", `${token}/events`, { type: "opened" });
    const openedEvent = (await s.ui.events("c1")).find((e) => e.type === "opened");
    assert.match(openedEvent?.state ?? "", /invoice F-2232, amount 89.9/);
  });

  await check(`${name}: a screen waiting for changes gets the update at once, on this instance or another one`, async () => {
    const { store, another } = await fresh();
    const s = bootLive(store);
    const other = bootLive(another());
    const { token, sessionId } = await s.link();
    // Nothing new: the request is held, then answers with the same revision and no data.
    const t0 = Date.now();
    const idle = bootLive(store, {}, 150);
    assert.deepEqual((await idle.call("GET", `${token}/live?after=0`)).json, { revision: 0 });
    assert.ok(Date.now() - t0 >= 140, "held until liveWaitMs");
    // The screen can ask for shorter waits (its host cuts requests sooner), never longer.
    const t1 = Date.now();
    assert.deepEqual((await s.call("GET", `${token}/live?after=0&wait=80`)).json, { revision: 0 });
    assert.ok(Date.now() - t1 < 1000, "the shorter wait was used");
    // Same instance: woken by the update itself.
    let started = Date.now();
    const waiting = s.call("GET", `${token}/live?after=0`);
    await sleep(30);
    await s.ui.update(caseFile, sessionId, { request: "refund" });
    const got = await waiting;
    assert.deepEqual(got.json, { revision: 1, data: { request: "refund" } });
    assert.ok(Date.now() - started < 500, `same instance answered in ${Date.now() - started} ms`);
    // Another instance (another connection): found by reading the store again.
    started = Date.now();
    const elsewhere = other.call("GET", `${token}/live?after=1`);
    await sleep(30);
    await s.ui.update(caseFile, sessionId, { amount: 10 });
    assert.deepEqual((await elsewhere).json, { revision: 2, data: { request: "refund", amount: 10 } });
    assert.ok(Date.now() - started < 1800, `other instance answered in ${Date.now() - started} ms`);
    // A screen that was away catches up at once, with every field set so far.
    assert.deepEqual((await s.call("GET", `${token}/live?after=0`)).json.data, { request: "refund", amount: 10 });
  });

  // Without mergeLive, the runtime serializes a session's updates itself: within one instance only (see UiStore).
  for (const [how, wrap, instances] of [["two instances", (st: UiStore) => st, 2], ["one instance, store without mergeLive", (st: UiStore) => without(st, "mergeLive"), 1]] as const) {
    await check(`${name}: concurrent updates (${how}) all land, each field with its latest value`, async () => {
      const { store, another } = await fresh();
      const a = bootLive(wrap(store));
      const b = instances === 2 ? bootLive(wrap(another())) : a;
      const { token, sessionId } = await a.link();
      const updates = Array.from({ length: 12 }, (_, i) => (i % 2 ? { amount: i } : { invoice: `F-${i}` }));
      // One after another per field, all at once across fields and instances: every update counts, none is lost.
      await Promise.all([
        (async () => {
          for (const u of updates.filter((u) => "amount" in u)) await a.ui.update(caseFile, sessionId, u);
        })(),
        (async () => {
          for (const u of updates.filter((u) => "invoice" in u)) await b.ui.update(caseFile, sessionId, u);
        })(),
        a.ui.update(caseFile, sessionId, { request: "duplicate charge" }),
        // Status moves and verify bookkeeping write the same session meanwhile: they must not lose an update.
        a.call("POST", `${token}/events`, { type: "opened" }),
        store.updateSession(sessionId, { verifyFailures: 0 }),
      ]);
      const { json } = await a.call("GET", token);
      assert.equal(json.live.revision, 13);
      assert.equal(json.data.amount, 11);
      assert.equal(json.data.invoice, "F-10");
      assert.equal(json.data.request, "duplicate charge");
    });
  }

  await check(`${name}: the user's actions can't be hidden: a confirmation shows, a correction takes the field back`, async () => {
    const s = bootLive((await fresh()).store);
    const { token, sessionId } = await s.link();
    await s.call("POST", `${token}/events`, { type: "opened" });
    await s.ui.update(caseFile, sessionId, { invoice: "F-7", priority: "urgent", amount: 10 });
    // The agent can't touch `confirmed`, typed or not.
    await assert.rejects(s.ui.update(caseFile, sessionId, { confirmed: false } as never), { code: "invalid_payload" });
    const res = await s.call("POST", `${token}/events`, { type: "confirmed", payload: {}, key: "tap-live-001" });
    assert.equal(res.status, 200);
    assert.equal(res.json.data.confirmed, true);
    assert.equal(res.json.data.invoice, "F-7", "the agent's fields stay over the handler's answer");
    assert.equal(res.json.data.priority, "urgent");
    assert.deepEqual(res.json.live, { revision: 1, data: { invoice: "F-7", priority: "urgent", amount: 10 } }, "with the revision it was made with");
    const event = (await s.ui.events("c1")).find((e) => e.type === "confirmed");
    assert.match(event?.state ?? "", /invoice F-7.*confirmed/);
    // The user corrects the amount: their value shows, and the agent's is released.
    const fixed = await s.call("POST", `${token}/events`, { type: "amount_corrected", payload: { amount: 12 }, key: "tap-live-002" });
    assert.equal(fixed.json.data.amount, 12);
    assert.equal(fixed.json.live.revision, 2);
    assert.equal("amount" in fixed.json.live.data, false);
    assert.match((await s.ui.events("c1")).at(-1)?.state ?? "", /amount 12/, "the agent reads the user's amount");
    // The agent can take it again (it heard a new figure), and give it back explicitly.
    await s.ui.update(caseFile, sessionId, { amount: 15 });
    assert.equal((await s.call("GET", token)).json.data.amount, 15);
    assert.deepEqual(await s.ui.update(caseFile, sessionId, {}, { release: ["amount", "invoice"] }), { revision: 4 });
    const after = (await s.call("GET", token)).json;
    assert.equal(after.data.amount, 12, "resolve's value again");
    assert.equal(after.data.invoice, null);
    assert.deepEqual(after.live.data, { priority: "urgent" });
    await assert.rejects(s.ui.update(caseFile, sessionId, {}, { release: ["confirmed"] } as never), { code: "invalid_payload" });
  });

  await check(`${name}: an update landing while a handler runs reaches the action's answer and what the agent reads`, async () => {
    const s = bootLive((await fresh()).store);
    const { token, sessionId } = await s.link();
    await s.ui.update(caseFile, sessionId, { invoice: "F-old" });
    let finish!: () => void;
    s.behave.hang = new Promise((r) => (finish = r));
    const tap = s.call("POST", `${token}/events`, { type: "confirmed", payload: {}, key: "tap-race-001" });
    await sleep(20);
    await s.ui.update(caseFile, sessionId, { invoice: "F-new" });
    finish();
    const res = await tap;
    assert.equal(res.json.data.invoice, "F-new");
    assert.equal(res.json.live.revision, 2);
    assert.match((await s.ui.events("c1")).find((e) => e.type === "confirmed")?.state ?? "", /invoice F-new/);
  });

  await check(`${name}: { conversationId } changes every open link to the surface in that conversation, and says which`, async () => {
    const s = bootLive((await fresh()).store);
    await assert.rejects(s.ui.update(caseFile, { conversationId: "c-none" }, { invoice: "F-1" }), { code: "not_found" });
    // The model called show_case_file twice (it sent the link again): the user may be on either.
    const first = await s.link("c-conv");
    const second = await s.link("c-conv");
    await s.link("c-other"); // another conversation: untouched
    const waiting = s.call("GET", `${first.token}/live?after=0`);
    const { updated } = await s.ui.update(caseFile, { conversationId: "c-conv" }, { invoice: "F-9" });
    assert.deepEqual(updated.map((u) => u.sessionId).sort(), [first.sessionId, second.sessionId].sort());
    assert.ok(updated.every((u) => u.revision === 1));
    assert.deepEqual((await waiting).json, { revision: 1, data: { invoice: "F-9" } }, "the older link, open on the phone, got it");
    assert.equal((await s.call("GET", second.token)).json.data.invoice, "F-9");
    // A finished link is left out; the others still change.
    await s.call("POST", `${first.token}/events`, { type: "completed" });
    const next = await s.ui.update(caseFile, { conversationId: "c-conv" }, { invoice: "F-10" });
    assert.deepEqual(next.updated, [{ sessionId: second.sessionId, revision: 2 }]);
    // None left: the agent hears why (the newest finished), instead of saying it's on a screen nobody has.
    await s.call("POST", `${second.token}/events`, { type: "completed" });
    await assert.rejects(s.ui.update(caseFile, { conversationId: "c-conv" }, { invoice: "F-11" }), { code: "completed" });
  });

  await check(`${name}: bad updates change nothing; stale and finished links refuse them, and stop a waiting screen`, async () => {
    const { store } = await fresh();
    const s = bootLive(store);
    const { token, sessionId } = await s.link();
    const refused = async (fn: () => Promise<unknown>, code: string) => assert.equal(await fn().then(() => "ok", (e) => e.code), code);
    await refused(() => s.ui.update(caseFile, sessionId, { amount: "lots" } as never), "invalid_payload");
    await refused(() => s.ui.update(caseFile, sessionId, { invoce: "F-1" } as never), "invalid_payload");
    await refused(() => s.ui.update(caseFile, "no-such-session", { invoice: "F-1" }), "not_found");
    assert.equal((await s.call("GET", token)).json.live.revision, 0, "nothing stored");
    // Nothing to set: no revision used up.
    assert.deepEqual(await s.ui.update(caseFile, sessionId, { invoice: undefined }), { revision: 0 });
    // A screen waiting when the user finishes in another tab: the wait ends with `completed`.
    const waiting = s.call("GET", `${token}/live?after=0`);
    await sleep(30);
    await s.call("POST", `${token}/events`, { type: "completed" });
    await s.ui.update(caseFile, sessionId, { invoice: "F-late" }).catch(() => {});
    const ended = await waiting;
    assert.equal(ended.status, 410);
    assert.equal(ended.json.error, "completed");
    await refused(() => s.ui.update(caseFile, sessionId, { invoice: "F-late" }), "completed");
    // An expired link: the agent hears it, the screen too.
    const second = await s.link();
    await store.updateSession(second.sessionId, { expiresAt: new Date(Date.now() - 1000).toISOString() });
    await refused(() => s.ui.update(caseFile, second.sessionId, { invoice: "F-1" }), "expired");
    const late = await s.call("GET", `${second.token}/live?after=0`);
    assert.equal(late.status, 410);
    assert.equal(late.json.error, "expired");
  });

  await check(`${name}: a screen the agent keeps changing isn't abandoned while it does`, async () => {
    // Opened at 0, changed at 1.7 s, swept at 2.1 s: past the abandon time since the open, so a runtime that ignores the
    // change fails it, and a stall has to last ~1.6 s at once to (UIC-132; with 1 s and 600 ms gaps, ~0.4 s did).
    const s = bootLive((await fresh()).store, { abandonAfterMs: 2000 });
    const { token, sessionId } = await s.link();
    await s.call("POST", `${token}/events`, { type: "opened" });
    await sleep(1700);
    await s.ui.update(caseFile, sessionId, { request: "refund" });
    await sleep(400);
    assert.equal((await s.ui.sweep()).abandoned, 0, "the user is watching the case take shape");
    await sleep(1700);
    assert.equal((await s.ui.sweep()).abandoned, 1, "quiet for the abandon time since the change");
  });
}

// Store-independent: what the /live route refuses, and a screen that goes away mid-wait.
/** A payslip behind a code: counts what reaches the verifier (checks, codes sent) and the agent (wakes). */
const payslip = defineSurface({
  name: "payslip",
  description: "A payslip.",
  input: z.object({}),
  data: z.object({ net: z.number() }),
  events: {},
  verify: true,
});

const RIGHT = "424242";
const down = () => Promise.reject(new Error("directory timed out"));

/** Runtimes on one database, one per store, sharing one verifier: `check` answers what's typed, 5 ms later unless given. */
function bootVerify(stores: UiStore[], more: Partial<UiCallingOptions> = {}) {
  const seen = { checks: 0, sends: 0, wakes: [] as string[] };
  const rightAnswer = async (typed: string) => {
    await sleep(5);
    return typed === RIGHT;
  };
  const behave = { check: rightAnswer, sendDown: false, sendGate: undefined as undefined | (() => Promise<void>), reset: () => void (behave.check = rightAnswer) };
  const instances = stores.map((store) => {
    const ui = createUiCalling({
      baseUrl: "https://ui.example.com",
      store,
      surfaces: [implement(payslip, { resolve: async () => ({ net: 1820 }), summarize: (d) => `Net pay ${d.net}.` })],
      onEvent: (e) => void (e.wake && seen.wakes.push((e.payload as { code: string }).code)),
      verifier: {
        kind: "code",
        send: async () => {
          const n = ++seen.sends;
          await sleep(5);
          await behave.sendGate?.();
          if (behave.sendDown) throw new Error("SMS gateway timed out");
          return { hint: `SMS ${n} to •••• 42` };
        },
        check: async (_who, typed) => {
          seen.checks++;
          return behave.check(typed);
        },
      },
      ...more,
    });
    return { ui, handler: uiCallingHandler(ui) };
  });
  // One browser, with the cookies it's given for each link (they're scoped to the link): a link verified in it stays
  // verified for it (UIC-103).
  const jars = new Map<string, Map<string, string>>();
  /** A screen's request to instance `i` (they take turns): its outcome, `ok` or the error's reason or code. */
  const post = async (i: number, t: string, path: string, body?: unknown) => {
    const jar = jars.get(t) ?? jars.set(t, new Map()).get(t)!;
    const cookie = [...jar].map(([k, v]) => `${k}=${v}`).join("; ");
    const res = await instances[i % instances.length]!.handler(
      new Request(`https://ui.example.com/api/ui/sessions/${t}/${path}`, {
        method: "POST",
        headers: { "Content-Type": "application/json", ...(cookie ? { cookie } : {}) },
        body: JSON.stringify(body ?? {}),
      }),
    );
    for (const c of res.headers.getSetCookie()) {
      const [k, v] = c.split(";")[0]!.split("=");
      jar.set(k!, v!);
    }
    const json = (await res.json()) as { error?: string; reason?: string };
    return res.ok ? "ok" : (json.reason ?? json.error ?? String(res.status));
  };
  const { ui } = instances[0]!;
  return {
    ui,
    seen,
    behave,
    type: (t: string, code: string, i = 0) => post(i, t, "verify", { code }),
    /** "Send a new code": sends one, up to the link's 3. */
    send: (t: string, i = 0) => post(i, t, "verify/send"),
    /** The verify step's first load: sends a code only if there's no recent unused one (UIC-105). */
    load: (t: string, i = 0) => post(i, t, "verify/send", { firstLoad: true }),
    link: async () => {
      const run = await ui.runTool("show_payslip", { locale: "en" }, who);
      assert.ok(run.ok && !run.silent);
      const t = run.link.url.split("/s/")[1]!;
      // Every instance has used its connection before the requests go out at once: none starts late.
      for (const i of instances) await i.ui.open(t);
      return t;
    },
    /** Wait until `n` checks have reached the verifier. */
    checking: async (n: number) => {
      for (const until = Date.now() + 10_000; seen.checks < n; await sleep(1)) assert.ok(Date.now() < until, `${seen.checks} checks reached the verifier, not ${n}`);
    },
    left: async (t: string) => (await ui.open(t)).verify?.attemptsLeft,
    handler: (i: number) => instances[i % instances.length]!.handler,
    /** A browser's request to instance `i`, with its cookies: the status, the JSON and the cookies it was given. */
    /** A request as it is, to instance `i`. */
    raw: (i: number, req: Request) => instances[i % instances.length]!.handler(req),
    browser: async (i: number, t: string, path: string, opts: { body?: unknown; cookie?: string } = {}) => {
      const res = await instances[i % instances.length]!.handler(
        new Request(`https://ui.example.com/api/ui/sessions/${t}${path}`, {
          method: opts.body === undefined ? "GET" : "POST",
          headers: { "Content-Type": "application/json", ...(opts.cookie ? { cookie: opts.cookie } : {}) },
          ...(opts.body === undefined ? {} : { body: JSON.stringify(opts.body) }),
        }),
      );
      const json = (await res.json()) as any;
      const cookies = res.headers.getSetCookie().map((c) => c.split(";")[0]!);
      return { status: res.status, json, cookie: cookies.join("; ") || undefined };
    },
  };
}
/** Sends a retry until its claim is stale (409 until then), however slow the runner: stalls only make it wait longer. */
async function staleRetry(s: { post: (t: string, body: unknown) => Promise<{ status: number; json: any }> }, t: string, body: unknown) {
  for (const end = Date.now() + 10_000; ; await sleep(50)) {
    const res = await s.post(t, body);
    if (res.status !== 409 || Date.now() > end) return res;
  }
}

/** Wait for something another request does, instead of guessing how long it takes. */
async function until(done: () => boolean | Promise<boolean>) {
  for (const end = Date.now() + 10_000; !(await done()); await sleep(1)) assert.ok(Date.now() < end, "still waiting after 10 s");
}
/** A promise, and the function that settles it. */
function gate() {
  let open!: () => void;
  return { opened: new Promise<void>((r) => (open = r)), open: () => open() };
}

/** A link verified with a PIN is verified for that browser, not for whoever the link reaches next (UIC-103). */
async function verifyPerBrowser(name: string, fresh: Fresh) {
  await check(`${name}: a verified link forwarded to another browser asks for the PIN again; the browser that typed it doesn't`, async () => {
    const { store, another } = await fresh();
    const s = bootVerify([store, another()]);
    const t = await s.link();
    const typed = await s.browser(0, t, "/verify", { body: { code: RIGHT } });
    assert.equal(typed.status, 200);
    assert.equal(typed.json.data?.net, 1820, "the right PIN shows the screen");
    assert.ok(typed.cookie, "and leaves this browser a cookie");
    // The same browser reloads, on either instance: no PIN, the data.
    for (const i of [0, 1]) {
      const again = await s.browser(i, t, "", { cookie: typed.cookie });
      assert.equal(again.json.data?.net, 1820, `reload on instance ${i}`);
      assert.equal(again.json.verify, undefined);
    }
    // The link reaches another phone: the PIN step, no data, and its requests are refused.
    const elsewhere = await s.browser(1, t, "");
    assert.equal(elsewhere.status, 200);
    assert.equal(elsewhere.json.data, undefined, "another browser gets no data");
    assert.equal(elsewhere.json.verify?.kind, "code");
    const tapped = await s.browser(0, t, "/events", { body: { type: "opened" } });
    assert.equal(tapped.status, 403);
    assert.equal(tapped.json.error, "verification_required");
    const polled = await s.browser(1, t, "/live?after=0");
    assert.equal(polled.status, 403, "nor does it read the screen's updates");
    // A wrong PIN there counts against the link's attempts, shared with the first browser's.
    const wrong = await s.browser(1, t, "/verify", { body: { code: "000000" } });
    assert.equal(wrong.json.reason, "wrong_code");
    assert.equal((await s.browser(0, t, "")).json.verify?.attemptsLeft, 4);
    // The right one lets that browser in too.
    const right = await s.browser(1, t, "/verify", { body: { code: RIGHT } });
    assert.equal(right.json.data?.net, 1820);
    assert.equal((await s.browser(0, t, "", { cookie: right.cookie })).json.data?.net, 1820);
  });

  await check(`${name}: a request from a browser without the cookie, still arriving when the user types the right PIN, is refused`, async () => {
    const { store, another } = await fresh();
    const s = bootVerify([store, another()]);
    const t = await s.link();
    // Whoever got the link first starts an action and sends its body slowly; the user verifies meanwhile.
    const body = gate();
    const enc = new TextEncoder();
    const stream = new ReadableStream<Uint8Array>({
      async start(c) {
        c.enqueue(enc.encode('{"type":"opened"'));
        await body.opened;
        c.enqueue(enc.encode("}"));
        c.close();
      },
    });
    const slow = s.handler(1)(
      new Request(`https://ui.example.com/api/ui/sessions/${t}/events`, { method: "POST", headers: { "Content-Type": "application/json" }, body: stream, duplex: "half" } as RequestInit),
    );
    await sleep(20);
    assert.equal((await s.browser(0, t, "/verify", { body: { code: RIGHT } })).status, 200);
    body.open();
    const res = await slow;
    assert.equal(res.status, 403, "the user's PIN doesn't let in a browser without its cookie");
    // And a wrong PIN from that browser, typed as the user verifies, is checked: never the data.
    const wrong = await s.browser(1, t, "/verify", { body: { code: "000000" } });
    assert.equal(wrong.json.data, undefined);
    assert.equal(wrong.json.reason, "wrong_code");
  });

  await check(`${name}: a browser that verifies again and again doesn't use up the link's attempts`, async () => {
    const { store } = await fresh();
    const s = bootVerify([store], { maxVerifyAttempts: 3 });
    const t = await s.link();
    for (let i = 0; i < 6; i++) {
      const r = await s.browser(0, t, "/verify", { body: { code: RIGHT } });
      assert.equal(r.json.data?.net, 1820, `verification ${i + 1}: only wrong PINs count`);
    }
  });
}

/** Whoever holds a link can send requests at once: the limits on guesses and on codes hold anyway (UIC-95). */
async function verifyScenarios(name: string, fresh: Fresh) {
  const setups = [
    ["two instances", async () => { const { store, another } = await fresh(); return [slow(store), slow(another())]; }],
    // A custom store without the atomic count: the runtime counts one request at a time, within one instance.
    ["one instance, store without addToSession", async () => [slow(without((await fresh()).store, "addToSession"))]],
    // And one whose updates aren't atomic either: the runtime has to keep its own writes to a session apart.
    ["one instance, store that reads then writes", async () => [slow(without(readThenWrite((await fresh()).store), "addToSession", "mergeLive"))]],
  ] as const;
  const warn = console.warn;
  console.warn = () => {}; // 50 wrong codes are 50 lines
  const error = console.error;
  const hidden: unknown[] = []; // and a verifier that's down, its stack: shown only if a test fails
  console.error = (...args: unknown[]) => void hidden.push(...args);
  try {
    for (const [how, stores] of setups) {
      await check(`${name}: 50 codes typed at once get 5 checks, then the link locks and wakes the agent once (${how})`, async () => {
        const s = bootVerify(await stores());
        const t = await s.link();
        const ended = await burst(50, (i) => s.type(t, String(100000 + i), i));
        assert.equal(s.seen.checks, 5, "guesses that reached the verifier");
        const { wrong_code, verification_locked, in_progress = 0, ...other } = ended;
        assert.deepEqual([wrong_code, verification_locked! + in_progress, other], [4, 46, {}], "the rest find none free, or the link locked");
        assert.deepEqual(s.seen.wakes, ["verification_locked"]);
        assert.equal(await s.type(t, RIGHT), "verification_locked", "even the right one, once locked");
        assert.equal(s.seen.checks, 5);
        assert.equal((await s.ui.open(t)).verify?.attemptsLeft, 0);
      });

      await check(`${name}: codes typed and asked for over a while, mixed, get 5 checks and 3 sends (${how})`, async () => {
        const s = bootVerify(await stores());
        const t = await s.link();
        s.behave.check = async () => (await sleep(20), false);
        await burst(90, (i) => (i % 3 === 0 ? s.send(t, i) : s.type(t, "000000", i)), 2);
        assert.deepEqual([s.seen.checks, s.seen.sends], [5, 3]);
        assert.deepEqual(s.seen.wakes, ["verification_locked"]);
      });

      await check(`${name}: 50 requests for a code at once send 3 (${how})`, async () => {
        const s = bootVerify(await stores());
        const t = await s.link();
        const ended = await burst(50, (i) => s.send(t, i));
        assert.equal(s.seen.sends, 3);
        assert.deepEqual(ended, { ok: 3, too_many_codes: 47 });
        assert.equal((await s.ui.open(t)).verify?.attemptsLeft, 5, "codes sent aren't wrong guesses");
      });

      await check(`${name}: without firstLoad, a request for a code sends one right after another, as before UIC-105: an empty body, {} and ui.sendCode(token) (${how})`, async () => {
        const s = bootVerify(await stores());
        const t = await s.link();
        // A screen bundle from before, or a product's own "send a new code" button: it POSTs no body at all.
        const empty = (i: number) => s.raw(i, new Request(`https://ui.example.com/api/ui/sessions/${t}/verify/send`, { method: "POST" }));
        assert.equal((await empty(0)).status, 200);
        assert.equal(s.seen.sends, 1);
        assert.equal((await empty(1)).status, 200);
        assert.equal(s.seen.sends, 2, "an empty body sends again at once");
        assert.equal((await s.browser(0, t, "/verify/send", { body: {} })).status, 200);
        assert.equal(s.seen.sends, 3, "{} sends again at once");
        const u = await s.link();
        await s.ui.sendCode(u);
        await s.ui.sendCode(u);
        assert.equal(s.seen.sends, 5, "ui.sendCode(token) sends again at once");
      });

      await check(`${name}: reloading the code step five times sends one code and shows where it went; "send a new code" still sends up to 3 (${how})`, async () => {
        const s = bootVerify(await stores());
        const t = await s.link();
        for (let i = 0; i < 5; i++) {
          const r = await s.browser(i, t, "/verify/send", { body: { firstLoad: true } });
          assert.equal(r.status, 200, `load ${i + 1}`);
          assert.equal(r.json.hint, "SMS 1 to •••• 42", `load ${i + 1} shows where the code went`);
        }
        assert.equal(s.seen.sends, 1, "one SMS for five loads");
        assert.equal(await s.send(t), "ok");
        assert.equal(await s.send(t, 1), "ok");
        assert.equal(s.seen.sends, 3);
        assert.equal((await s.browser(0, t, "/verify/send", { body: { firstLoad: true } })).json.hint, "SMS 3 to •••• 42", "a reload shows the latest");
        assert.equal(await s.send(t), "too_many_codes");
        const before = Date.now();
        assert.equal((await s.browser(1, t, "/verify/send", { body: { firstLoad: true } })).json.hint, "SMS 3 to •••• 42", "a reload past the limit still shows the step");
        assert.ok(Date.now() - before < 1_000, "a refused one leaves nothing to wait for");
        assert.equal(s.seen.sends, 3);
      });

      await check(`${name}: a first load sends a new code once the last one is old, or was used in another browser (${how})`, async () => {
        const made = await stores();
        const s = bootVerify(made);
        const t = await s.link();
        assert.equal(await s.load(t), "ok");
        const [session] = await made[0]!.listSessions!({ conversationId: who.conversationId });
        await made[0]!.updateSession(session!.id, { verifyCode: { ...session!.verifyCode!, at: new Date(Date.now() - 11 * 60_000).toISOString() } });
        assert.equal(await s.load(t, 1), "ok");
        assert.equal(s.seen.sends, 2, "the old one may have expired");
        assert.equal(await s.type(t, RIGHT), "ok");
        // Another browser, with no cookie: the code was used, so it gets its own, once.
        for (let i = 0; i < 3; i++) assert.equal((await s.browser(i, t, "/verify/send", { body: { firstLoad: true } })).json.hint, "SMS 3 to •••• 42");
        assert.equal(s.seen.sends, 3);
      });

      await check(`${name}: a third browser on a link two others verified gets its own code, not the second one's (${how})`, async () => {
        const s = bootVerify(await stores());
        const t = await s.link();
        assert.equal(await s.load(t), "ok");
        assert.equal(await s.type(t, RIGHT), "ok");
        const b = await s.browser(1, t, "/verify/send", { body: { firstLoad: true } });
        assert.equal(b.json.hint, "SMS 2 to •••• 42");
        assert.equal((await s.browser(1, t, "/verify", { body: { code: RIGHT } })).status, 200);
        assert.equal((await s.browser(0, t, "/verify/send", { body: { firstLoad: true } })).json.hint, "SMS 3 to •••• 42");
        assert.equal(s.seen.sends, 3);
      });

      await check(`${name}: a quick second reload waits for the code the first is sending: it shows where it went, or sends one if that failed (${how})`, async () => {
        for (const fails of [false, true]) {
          const s = bootVerify(await stores());
          const t = await s.link();
          const out = gate();
          // Only the first send waits, and fails if asked to.
          s.behave.sendGate = async () => {
            s.behave.sendGate = undefined;
            await out.opened;
            if (fails) throw new Error("SMS gateway timed out");
          };
          const first = s.browser(0, t, "/verify/send", { body: { firstLoad: true } });
          for (const until = Date.now() + 5_000; s.seen.sends < 1; await sleep(1)) assert.ok(Date.now() < until);
          const second = s.browser(1, t, "/verify/send", { body: { firstLoad: true } });
          await sleep(30);
          out.open();
          assert.equal((await first).status, fails ? 502 : 200);
          assert.equal((await second).json.hint, fails ? "SMS 2 to •••• 42" : "SMS 1 to •••• 42", fails ? "the failed one is sent again" : "the page the user sees says where the code went");
          assert.equal(s.seen.sends, fails ? 2 : 1);
        }
      });

      await check(`${name}: 50 first loads at once send one code; loads and "send a new code" at once send 3 (${how})`, async () => {
        const s = bootVerify(await stores());
        const t = await s.link();
        assert.deepEqual(await burst(50, (i) => s.load(t, i)), { ok: 50 });
        assert.equal(s.seen.sends, 1);
        const u = await s.link();
        await burst(60, (i) => (i % 2 ? s.send(u, i) : s.load(u, i)));
        assert.equal(s.seen.sends, 4, "one on the first link, 3 on the second");
      });

      await check(`${name}: the right code among wrong ones at once opens the screen, first or last, and nobody hears it locked (${how})`, async () => {
        for (const rightFirst of [true, false]) {
          const s = bootVerify(await stores());
          const t = await s.link();
          const firstDone = gate();
          s.behave.check = async (typed) => {
            await s.checking(5);
            if ((typed === RIGHT) !== rightFirst) await firstDone.opened;
            return typed === RIGHT;
          };
          let wrong = 0;
          const ended = await burst(5, async (i) => {
            const o = await s.type(t, i === 2 ? RIGHT : "000000", i);
            if (o === "ok" ? rightFirst : ++wrong === 4) firstDone.open();
            return o;
          });
          assert.deepEqual(ended, { ok: 1, wrong_code: 4 });
          assert.deepEqual(s.seen.wakes, []);
          assert.deepEqual((await s.ui.open(t)).data, { net: 1820 });
        }
      });

      await check(`${name}: someone reloading or tapping again while their last attempt is checked isn't told it's locked (${how})`, async () => {
        const made = await stores();
        const s = bootVerify(made);
        const t = await s.link();
        for (let i = 0; i < 4; i++) assert.equal(await s.type(t, "000000", i), "wrong_code");
        // The link and the earlier tries are old: only the one just taken says a check may be running.
        const [session] = await made[0]!.listSessions!({ conversationId: who.conversationId });
        const old = new Date(Date.now() - 600_000).toISOString();
        await made[0]!.updateSession(session!.id, { createdAt: old, verifyTriedAt: old });
        const answered = gate();
        s.behave.check = async (typed) => (await answered.opened, typed === RIGHT);
        const fifth = s.type(t, RIGHT);
        await s.checking(5);
        assert.equal(await s.left(t), 1);
        assert.equal(await s.type(t, RIGHT, 1), "in_progress");
        answered.open();
        assert.equal(await fifth, "ok");
        assert.equal(await s.type(t, RIGHT, 1), "ok", "already verified");
        assert.equal(s.seen.checks, 5);
        assert.deepEqual(s.seen.wakes, []);
      });

      await check(`${name}: a verifier that's down or hangs uses up no attempts; a code that couldn't be sent counts (${how})`, async () => {
        const s = bootVerify(await stores(), { verifyTimeoutMs: 60 });
        const t = await s.link();
        s.behave.check = down;
        for (let round = 0; round < 3; round++) assert.deepEqual(await burst(5, (i) => s.type(t, "000000", i)), { internal: 5 });
        s.behave.check = () => new Promise(() => {});
        assert.deepEqual(await burst(5, (i) => s.type(t, "000000", i)), { verifier_timeout: 5 });
        assert.equal(await s.left(t), 5);
        // The SMS may have gone out before the error, so it counts: a failing gateway can't be made to send for ever.
        s.behave.sendDown = true;
        for (let i = 0; i < 3; i++) assert.notEqual(await s.send(t, i), "too_many_codes");
        assert.equal(await s.send(t), "too_many_codes");
        assert.equal(s.seen.sends, 3);
        s.behave.reset();
        for (let i = 0; i < 4; i++) assert.equal(await s.type(t, "000000", i), "wrong_code");
        assert.deepEqual(s.seen.wakes, ["unexpected"], "the SMS gateway failing, not a lock");
        assert.equal(await s.type(t, RIGHT), "ok");
      });

      await check(`${name}: attempts lost with their instance count as wrong once no check can be running, and the agent hears (${how})`, async () => {
        const made = await stores();
        const dead = bootVerify(made);
        const t = await dead.link();
        for (let i = 0; i < 3; i++) assert.equal(await dead.type(t, "000000", i), "wrong_code");
        const never = gate(); // two checks that don't answer: their instance is gone
        dead.behave.check = () => never.opened.then(down);
        const lost = [dead.type(t, RIGHT), dead.type(t, RIGHT, 1)];
        await dead.checking(5);
        const s = bootVerify(made);
        assert.equal(await s.type(t, RIGHT), "in_progress", "they could still be running");
        // Later, without waiting for it: within a minute they could be running (twice the verifier's limit), then no.
        const [session] = await made[0]!.listSessions!({ conversationId: who.conversationId });
        const triedAgo = (ms: number) => made[0]!.updateSession(session!.id, { verifyTriedAt: new Date(Date.now() - ms).toISOString() });
        await triedAgo(45_000);
        assert.equal(await s.type(t, RIGHT), "in_progress");
        await triedAgo(61_000);
        const ended = await burst(5, (i) => s.type(t, RIGHT, i));
        assert.equal(s.seen.checks, 0, "no more checks for it");
        assert.deepEqual(ended, { verification_locked: 5 });
        assert.equal(await s.left(t), 0);
        assert.deepEqual(s.seen.wakes, ["verification_locked"]);
        never.open();
        await Promise.all(lost);
      });

      await check(`${name}: the right code whose result can't be stored is given back, and the retry opens (${how})`, async () => {
        const state = { broken: false };
        const s = bootVerify(
          (await stores()).map((store) => new Proxy(store, {
            get(target, prop) {
              const v = Reflect.get(target, prop, target);
              if (prop !== "updateSession") return typeof v === "function" ? v.bind(target) : v;
              return async (id: string, patch: Record<string, unknown>) => {
                if (state.broken && patch.verifiedAt) throw new Error("connection reset");
                return target.updateSession(id, patch);
              };
            },
          })),
        );
        const t = await s.link();
        for (let i = 0; i < 4; i++) await s.type(t, "000000", i);
        state.broken = true;
        assert.equal(await s.type(t, RIGHT), "internal");
        state.broken = false;
        assert.equal(await s.type(t, RIGHT), "ok");
      });
    }
  } catch (err) {
    error("errors logged before the failure, the last ones:", ...hidden.slice(-5));
    throw err;
  } finally {
    console.warn = warn;
    console.error = error;
  }
}

/** The PIN limits on stores and options that don't fit the usual shape. */
async function verifyOddities() {
  await check("a custom store that saves when a claim expires: an instance that dies after renewing doesn't hold its key for long", async () => {
    const inner = new MemoryStore();
    const rows = new Map<string, { holder?: string; until: number; done?: string | true }>();
    const at = (id: string, key: string) => `${id} ${key}`;
    const expiring: Partial<UiStore> = {
      async claimEventKey(id, key, staleMs, holder) {
        const row = rows.get(at(id, key));
        if (row?.done) return { status: "done", ...(row.done === true ? {} : { eventId: row.done }) };
        if (row && row.until > Date.now() && row.holder !== holder) return { status: "running" };
        rows.set(at(id, key), { holder, until: Date.now() + staleMs });
        return { status: "claimed" };
      },
      async finishEventKey(id, key, eventId) {
        rows.set(at(id, key), { until: 0, done: eventId ?? true });
      },
      async releaseEventKey(id, key, holder) {
        const row = rows.get(at(id, key));
        if (row && !row.done && row.holder === holder) rows.delete(at(id, key));
      },
    };
    const store = new Proxy(inner, {
      get(target, prop) {
        const v = Reflect.get(expiring, prop) ?? Reflect.get(target, prop, target);
        return typeof v === "function" ? v.bind(target) : v;
      },
    });
    const dying = mortal(store);
    const [a, b] = [boot(dying.store, { eventKeyStaleMs: 300 }), boot(store, { eventKeyStaleMs: 300 })];
    const t = await a.open();
    const body = { type: "booked", payload: { seats: 1 }, key: "tap-expiring" };
    a.behave.hang = new Promise(() => {});
    void a.post(t, body);
    await sleep(700);
    assert.equal((await b.post(t, body)).status, 409, "renewed while it ran");
    dying.die();
    await until(async () => (await b.post(t, body)).status === 200);
    assert.equal(b.runs.length, 1);
  });

  await check("verify: any size of maxVerifyAttempts works on every store", async () => {
    for (const [, fresh] of stores) {
      for (const [maxVerifyAttempts, left] of [[Infinity, 2 ** 31 - 2], [Number.MAX_SAFE_INTEGER, 2 ** 31 - 2], [4.5, 4], [1, 0]] as const) {
        const s = bootVerify([(await fresh()).store], { maxVerifyAttempts });
        const t = await s.link();
        assert.equal(await s.type(t, "000000"), left ? "wrong_code" : "verification_locked", String(maxVerifyAttempts));
        assert.equal(await s.left(t), left);
        if (left) assert.equal(await s.type(t, RIGHT), "ok");
      }
    }
  });

  await check("verify: verifyTimeoutMs takes no limit, and a short one doesn't write off attempts other instances just took", async () => {
    for (const verifyTimeoutMs of [0, Infinity, 2 ** 31]) {
      const s = bootVerify([new MemoryStore()], { verifyTimeoutMs });
      assert.equal(await s.type(await s.link(), RIGHT), "ok", String(verifyTimeoutMs));
    }
    const store = new MemoryStore();
    const s = bootVerify([store], { verifyTimeoutMs: 2000 });
    const t = await s.link();
    const answered = gate();
    s.behave.check = async (typed) => (await answered.opened, typed === RIGHT);
    const taken = Array.from({ length: 5 }, () => s.type(t, RIGHT));
    await s.checking(5);
    // Taken just now by an instance whose clock is 10 s behind.
    await store.updateSession((await store.listSessions({ conversationId: who.conversationId }))[0]!.id, { verifyTriedAt: new Date(Date.now() - 10_000).toISOString() });
    assert.equal(await s.type(t, RIGHT), "in_progress");
    answered.open();
    assert.deepEqual(await Promise.all(taken), Array(5).fill("ok"));
  });

  await check("verify: an attempt is dated before it's taken, so whoever finds none free sees it may be running", async () => {
    const ops: string[] = [];
    const store = new Proxy(new MemoryStore(), {
      get(target, prop) {
        const v = Reflect.get(target, prop, target);
        if (typeof v !== "function") return v;
        return (...args: unknown[]) => {
          if (prop === "updateSession") ops.push(...Object.keys(args[1] as object));
          if (prop === "addToSession") ops.push(String(args[1]));
          return v.apply(target, args);
        };
      },
    });
    const s = bootVerify([store]);
    await s.type(await s.link(), "000000");
    // The last one is the event that tells the agent about the wrong answer.
    assert.deepEqual(ops, ["verifyTriedAt", "verifyChecks", "verifyFailures", "eventsTaken"]);
  });

  await check("verify: a link with wrong answers from a version that didn't count attempts taken gets only what's left", async () => {
    const store = new MemoryStore();
    const s = bootVerify([slow(store)]);
    const t = await s.link();
    await store.updateSession((await store.listSessions({ conversationId: who.conversationId }))[0]!.id, { verifyFailures: 3 });
    await burst(20, () => s.type(t, "000000"));
    assert.equal(s.seen.checks, 2);
    assert.deepEqual(s.seen.wakes, ["verification_locked"]);
  });

  await check("verify: a store without addToSession says once that its limits hold only in this process", async () => {
    const warned: string[] = [];
    const warn = console.warn;
    console.warn = (m: string) => void (m.includes("addToSession") && warned.push(m));
    try {
      const s = bootVerify([without(new MemoryStore(), "addToSession")]);
      const t = await s.link();
      await s.send(t);
      await s.type(t, "000000");
      await s.type(t, RIGHT);
    } finally {
      console.warn = warn;
    }
    assert.equal(warned.length, 1);
  });

  await check("verify: a store that spreads another but keeps sessions elsewhere gets an error naming addToSession, not a lock", async () => {
    const own = new MemoryStore();
    const base = postgresStore(await pglite());
    const pick = <K extends keyof UiStore>(k: K) => (own[k as keyof MemoryStore] as (...a: unknown[]) => unknown).bind(own) as unknown as UiStore[K];
    const spread: UiStore = { ...base, createSession: pick("createSession"), getSession: pick("getSession"), getSessionByTokenHash: pick("getSessionByTokenHash"), updateSession: pick("updateSession") };
    const said: string[] = [];
    const error = console.error;
    console.error = (e: unknown) => void said.push(String(e));
    try {
      const s = bootVerify([spread]);
      const t = await s.link();
      assert.equal(await s.type(t, RIGHT), "internal");
      assert.equal(await s.send(t), "internal");
      assert.equal(s.seen.checks + s.seen.sends, 0, "nothing uncounted gets through");
    } finally {
      console.error = error;
    }
    assert.equal(said.filter((m) => m.includes("replace addToSession too")).length, 2);
  });

  await check("limits: on a store that spreads another but keeps sessions elsewhere, actions run and the limit on events holds, with a warning", async () => {
    const own = new MemoryStore();
    const pick = <K extends keyof UiStore>(k: K) => (own[k as keyof MemoryStore] as (...a: unknown[]) => unknown).bind(own) as unknown as UiStore[K];
    const spread: UiStore = { ...postgresStore(await pglite()), createSession: pick("createSession"), getSession: pick("getSession"), getSessionByTokenHash: pick("getSessionByTokenHash"), updateSession: pick("updateSession") };
    const said: string[] = [];
    const warn = console.warn;
    console.warn = (m: string) => void said.push(m);
    try {
      const s = bootLimits([slow(spread)], { maxEventsPerSession: 10 });
      const { t } = await s.link();
      assert.deepEqual(await burst(30, () => s.emit(t, "step"), 2), { ok: 10, too_many_events: 20 });
    } finally {
      console.warn = warn;
    }
    assert.ok(said.length && said.every((m) => m.includes("replace addToSession too")), said[0]);
  });

  await check("limits: values that aren't a limit mean the default, and a code that isn't text still reaches the agent", async () => {
    const s = bootLimits([new MemoryStore()], { maxEventsPerSession: NaN, maxWakesPerMinute: NaN, describeError: () => ({ code: 503 as unknown as string, message: "Down", retryable: true }) });
    const { t } = await s.link();
    await burst(8, () => s.emit(t, "sent"));
    assert.equal(s.seen.wakes, 6);
    s.behave.run = async () => Promise.reject(new Error("down"));
    await s.emit(t, "step");
    assert.equal(s.seen.wakes, 7);
  });

  await check("limits: without addToSession, a link's last event isn't refused, and a tap doesn't wait for other actions to end", async () => {
    for (let seed = 1; seed <= 40; seed++) {
      const s = bootLimits([uneven(without(new MemoryStore(), "addToSession"), seed, 10)], { maxEventsPerSession: 10 });
      const { t } = await s.link();
      assert.deepEqual(await burst(10, () => s.emit(t, "step"), 3), { ok: 10 }, `seed ${seed}`);
    }
    // On a store so slow that one look takes longer than the time given to look again.
    await Promise.all(Array.from({ length: 40 }, async (_, seed) => {
      const s = bootLimits([uneven(without(new MemoryStore(), "addToSession"), seed + 1, 180)], { maxEventsPerSession: 10 });
      const { t } = await s.link();
      assert.deepEqual(await burst(10, () => s.emit(t, "step"), 3), { ok: 10 }, `slow, seed ${seed + 1}`);
    }));
    const s = bootLimits([slow(without(new MemoryStore(), "addToSession"))]);
    const { t } = await s.link();
    let ended = 0;
    const others = burst(100, async () => (await s.emit(t, "step"), ended++, "ok"), 10);
    await sleep(300);
    const before = ended;
    await s.emit(t, "step");
    assert.ok(ended - before < 25, `${ended - before} others ended first`);
    await others;
  });

  await check("limits: without addToSession, a store that fails halfway, or saves and then answers an error, never gets a link past its events or costs it one", async () => {
    const error = console.error;
    console.error = () => {};
    try {
      await Promise.all(Array.from({ length: 150 }, async (_, run) => {
        const inner = new MemoryStore();
        const max = 1 + (run % 12);
        let failing = true;
        let n = 0;
        const store = new Proxy(inner, {
          get(target, prop) {
            const v = Reflect.get(target, prop, target);
            if (prop !== "appendEvent") return typeof v === "function" ? v.bind(target) : v;
            return async (e: never) => {
              const turn = failing ? (++n + run) % 5 : -1;
              if (turn === 0) throw new Error("disk full");
              await target.appendEvent(e);
              if (turn === 1) throw new Error("connection reset");
            };
          },
        });
        const s = bootLimits([uneven(without(store, "addToSession"), run + 1, 12)], { maxEventsPerSession: max });
        const { t, id } = await s.link();
        s.behave.run = async (ctx) => (await sleep(run % 7), ++n % 4 ? undefined : ctx.unchanged());
        await burst(30, (i) => s.emit(t, i % 3 ? "step" : "left"), 1 + (run % 4));
        const recorded = async () => (await inner.listEvents({ sessionId: id })).length;
        assert.ok((await recorded()) <= max, `run ${run}: ${await recorded()} events, at most ${max}`);
        failing = false;
        s.behave.run = async () => undefined;
        while ((await s.emit(t, "step")) === "ok");
        assert.equal(await recorded(), max, `run ${run}: every place can still be used`);
      }));
    } finally {
      console.error = error;
    }
  });

  await check("limits: a maxFiles that isn't a number holds one file", async () => {
    const odd = defineSurface({ name: "odd", description: "Odd.", input: z.object({}), data: z.object({}), events: {}, files: { photos: { accept: ["image/*"], maxBytes: 10_000, maxFiles: NaN } } });
    const ui = createUiCalling({ baseUrl: "https://ui.example.com", surfaces: [implement(odd, { resolve: async () => ({}), summarize: () => "" })] });
    const t = (await ui.call("show_odd", {}, who)).url.split("/s/")[1]!;
    const put = () => ui.upload(t, "photos", { name: "p.png", type: "image/png", bytes: pngBytes() });
    await put();
    await assert.rejects(put, { reason: "too_many_files" });
  });

  await check("limits: a store without addToSession gets no new field or write on its sessions", async () => {
    const writes: unknown[] = [];
    const inner = new MemoryStore();
    const store = new Proxy(inner, {
      get(target, prop) {
        if (prop === "addToSession") return undefined;
        const v = Reflect.get(target, prop, target);
        if (prop === "updateSession") return (id: string, patch: never) => (writes.push(patch), target.updateSession(id, patch));
        return typeof v === "function" ? v.bind(target) : v;
      },
    });
    const s = bootLimits([store], { maxEventsPerSession: 3 });
    const { t } = await s.link();
    assert.deepEqual(await burst(6, () => s.emit(t, "step")), { ok: 3, too_many_events: 3 });
    assert.deepEqual(writes, []);
  });

  await check("verify: a link that already used up its events still tells the agent it locked", async () => {
    const s = bootVerify([new MemoryStore()], { maxEventsPerSession: 2 });
    const t = await s.link();
    for (let i = 0; i < 5; i++) await s.type(t, "000000");
    assert.deepEqual(s.seen.wakes, ["verification_locked"]);
  });

  await check("verify: a try that finds none free because the right one just got in waits, then opens with the cookie the right one left", async () => {
    const answered = gate();
    let fifth: Promise<string> | undefined;
    const inner = new MemoryStore();
    const store = new Proxy(inner, {
      get(target, prop) {
        const v = Reflect.get(target, prop, target);
        if (prop !== "getSession" || !fifth) return typeof v === "function" ? v.bind(target) : v;
        // The sixth looks why none is free: by then the fifth has been answered.
        return async (id: string) => (answered.open(), await fifth, target.getSession(id));
      },
    });
    const s = bootVerify([store]);
    const t = await s.link();
    for (let i = 0; i < 4; i++) await s.type(t, "000000");
    s.behave.check = async (typed) => (await answered.opened, typed === RIGHT);
    const right = s.type(t, RIGHT);
    await s.checking(5);
    fifth = right;
    // Sent before the right one's answer brought this browser its cookie: it's not let in on someone else's PIN
    // (UIC-103), so it's told to try again, as the screen does.
    assert.equal(await s.type(t, RIGHT), "in_progress");
    assert.equal(await right, "ok");
    assert.equal(await s.type(t, RIGHT), "ok", "the retry carries the cookie");
    assert.equal(s.seen.checks, 5);
  });

  await check("verify: a link forgotten while its code is checked is unknown, not locked", async () => {
    const store = new MemoryStore();
    const s = bootVerify([store]);
    const t = await s.link();
    s.behave.check = async () => (await store.forget({ subject: who.subject }), false);
    assert.equal(await s.type(t, "000000"), "not_found");
  });
}

async function liveRoute() {
  await check("live route: bad revisions and waits are 400; a surface that isn't live answers at once; verify and device gates hold", async () => {
    const vault = defineSurface({ ...caseFile, name: "vault", verify: true });
    const bound = defineSurface({ ...caseFile, name: "bound", bindToDevice: true });
    const impl = <S extends typeof vault | typeof bound | typeof caseFile>(c: S) =>
      implement(c as typeof caseFile, {
        resolve: async ({ caseId }) => ({ caseId, invoice: null, amount: null, request: null, priority: "normal", confirmed: false }),
        summarize: () => "A case.",
      });
    const ui = createUiCalling({
      baseUrl: "https://ui.example.com",
      surfaces: [
        implement(booking, { resolve: async ({ slot }) => ({ slot, booked: 0 }), summarize: () => "A booking." }),
        impl(vault),
        impl(bound),
        impl(caseFile),
      ],
      verifier: { kind: "pin", check: async () => false },
      deviceClaimGraceMs: 0, // no grace for a page loading twice: the next request without the cookie is another device
    });
    const handler = uiCallingHandler(ui, { liveWaitMs: 2000 });
    const get = async (path: string, headers: Record<string, string> = {}) => {
      const res = await handler(new Request(`https://ui.example.com/api/ui/sessions/${path}`, { headers }));
      return { status: res.status, json: (await res.json()) as any, cookie: res.headers.get("set-cookie") };
    };
    const tokenOf = async (tool: string, input: object) => {
      const run = await ui.runTool(tool, { ...input, locale: "en" }, who);
      assert.ok(run.ok && !run.silent);
      return run.link.url.split("/s/")[1]!;
    };
    const live = await tokenOf("show_case_file", { caseId: "K-1" });
    for (const q of ["after=abc", "after=-1", "after=1.5", "after=0&wait=abc", "after=0&wait=-5"]) {
      const r = await get(`${live}/live?${q}`);
      assert.equal(r.status, 400, q);
      assert.equal(r.json.error, "invalid_payload");
    }
    assert.equal((await get(`nope-token-0000000000000/live?after=0`)).status, 404);
    const t0 = Date.now();
    assert.deepEqual((await get(`${await tokenOf("show_booking", { slot: "10:00" })}/live?after=0`)).json, { revision: 0 });
    assert.ok(Date.now() - t0 < 500, "not held: nothing will ever change it");
    const locked = await get(`${await tokenOf("show_vault", { caseId: "K-1" })}/live?after=0`);
    assert.equal(locked.status, 403);
    assert.equal(locked.json.error, "verification_required");
    const b = await tokenOf("show_bound", { caseId: "K-1" });
    const first = await get(b);
    assert.ok(first.cookie);
    const elsewhere = await get(`${b}/live?after=0`);
    assert.equal(elsewhere.status, 403);
    assert.equal(elsewhere.json.error, "other_device");
  });

  await check("live route: a screen that goes away mid-wait ends its request at once and leaves nothing waiting", async () => {
    const s = bootLive(new MemoryStore(), {}, 20_000);
    const { token } = await s.link();
    // Through the fetch handler: the Request's signal.
    const gone = new AbortController();
    const started = Date.now();
    const held = s.call("GET", `${token}/live?after=0`, undefined, gone.signal);
    await sleep(50);
    assert.equal(waitersOf(s.ui).size, 1);
    gone.abort();
    assert.deepEqual((await held).json, { revision: 0 });
    assert.ok(Date.now() - started < 1000, "answered when the screen left, not after liveWaitMs");
    assert.equal(waitersOf(s.ui).size, 0);
    // Through the Node handler, on a real socket the browser closes.
    const server = createServer(uiCallingNodeHandler(s.ui, { liveWaitMs: 20_000 }));
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
    const { port } = server.address() as AddressInfo;
    const socketGone = new AbortController();
    const req = fetch(`http://127.0.0.1:${port}/api/ui/sessions/${token}/live?after=0`, { signal: socketGone.signal }).catch((e) => e);
    for (let i = 0; i < 50 && !waitersOf(s.ui).size; i++) await sleep(10);
    assert.equal(waitersOf(s.ui).size, 1, "held on the server");
    socketGone.abort();
    await req;
    for (let i = 0; i < 50 && waitersOf(s.ui).size; i++) await sleep(10);
    assert.equal(waitersOf(s.ui).size, 0, "the server stopped waiting when the socket closed");
    server.close();
  });
}

/** Another process writing the same SQLite file at the same time: neither loses the other's writes. */
async function sqliteAcrossProcesses(path: string) {
  await check("sqlite: two processes on one file, one updating the screen and one the session, lose nothing", async () => {
    const store = sqliteStore(path);
    const s = bootLive(store);
    const { sessionId } = await s.link();
    const n = 150;
    const child = fork(fileURLToPath(import.meta.url), ["--live-writer", path, sessionId, String(n)], { execArgv: process.execArgv });
    const exited = new Promise<number | null>((r) => child.on("exit", r));
    await Promise.race([new Promise((r) => child.once("message", r)), exited.then((code) => assert.fail(`the other process ended with ${code}`))]);
    child.send("go");
    // Meanwhile, here: the session's other writes (verify bookkeeping), each a read and a write.
    for (let i = 0; i < n; i++) {
      await store.updateSession(sessionId, { verifyFailures: i });
      await store.addToSession!(sessionId, "verifySends", 1);
      await sleep(0);
    }
    assert.equal(await exited, 0);
    const session = await store.getSession(sessionId);
    assert.equal(session?.live?.revision, n, "every update counted, none overwritten");
    assert.equal(Object.keys(session?.live?.data ?? {}).length, 1);
    assert.equal(session?.live?.data.request, `r${n - 1}`);
    assert.equal(session?.verifyFailures, n - 1);
    assert.equal(session?.verifySends, 2 * n, "both processes' counts, none lost");
  });

  await check("sqlite: a write waits out another process that holds the file longer than busy_timeout, without blocking this one (UIC-139)", async () => {
    const store = sqliteStore(path);
    const s = bootLive(store);
    const { sessionId } = await s.link();
    const holder = fork(fileURLToPath(import.meta.url), ["--lock-holder", path, "6000"], { execArgv: process.execArgv });
    const gone = new Promise<number | null>((r) => holder.once("exit", r));
    await Promise.race([new Promise((r) => holder.once("message", r)), gone.then((code) => assert.fail(`the holder ended with ${code}`))]);
    let ticks = 0;
    const clock = setInterval(() => ticks++, 100);
    const started = Date.now();
    // A read-then-write, and plain writes (an event, a turn), all at once.
    store.db.exec("PRAGMA busy_timeout = 1234"); // the app's own, kept through the retries
    const [, turn] = await Promise.all([
      store.updateSession(sessionId, { verifyFailures: 7 }),
      store.acquireTurn!("held-conversation", "me", 60_000),
      store.appendEvent({ id: "ev-held", sessionId, conversationId: "held-conversation", type: "opened", at: new Date().toISOString() } as Parameters<typeof store.appendEvent>[0]),
    ]);
    clearInterval(clock);
    assert.ok(Date.now() - started >= 5500, "it waited for the other process");
    assert.equal((await store.getSession(sessionId))?.verifyFailures, 7);
    assert.equal((await store.listEvents({ sessionId })).filter((e) => e.id === "ev-held").length, 1);
    assert.equal(turn, true);
    assert.equal((store.db.prepare("PRAGMA busy_timeout").get() as { timeout: number }).timeout, 1234);
    assert.ok(ticks >= 20, `this process kept serving meanwhile (${ticks} ticks of 100 ms)`);
    assert.equal(await gone, 0);
  });

  await check("sqlite: two processes guessing one PIN share the customer's attempts", async () => {
    const pins = `${path}.pins`;
    const max = 40;
    const store = sqliteStore(pins);
    const identity = sqliteIdentity(store, { maxAttempts: max });
    identity.link("wa:1", "E-1");
    identity.setPin("E-1", "4242");
    const guessers = Array.from({ length: 2 }, () => fork(fileURLToPath(import.meta.url), ["--pin-guesser", pins, String(max), String(max)], { execArgv: process.execArgv }));
    const said = (c: (typeof guessers)[number]) => new Promise<unknown>((r, fail) => (c.once("message", r), c.once("exit", (code) => code && fail(new Error(`exit ${code}`)))));
    await Promise.all(guessers.map(said));
    const answers = Promise.all(guessers.map(said));
    for (const g of guessers) g.send("go");
    const all = ((await answers) as VerifyResult[][]).flat();
    // 80 guesses: 39 are wrong codes, the 40th locks the customer and the rest aren't checked.
    assert.equal(all.filter((a) => !a.ok && a.reason === "wrong_code").length, max - 1);
    assert.equal(all.filter((a) => !a.ok && a.reason === "locked").length, max + 1);
    assert.deepEqual(identity.checkPin("wa:1", "4242"), { ok: false, reason: "locked" });
    store.close();
  });
}

async function scenarios(name: string, fresh: () => Promise<UiStore>) {
  await check(`${name}: a key reused for another action is refused with key_reused: the new one isn't lost behind a false success`, async () => {
    const s = boot(await fresh());
    const t = await s.open();
    assert.equal((await s.post(t, { type: "booked", payload: { seats: 2 }, key: "tap-reused-01" })).status, 200);
    const other = await s.post(t, { type: "booked", payload: { seats: 3 }, key: "tap-reused-01" });
    assert.equal(other.status, 422);
    assert.equal(other.json.error, "key_reused");
    assert.notEqual(other.json.repeat, true, "not answered as if it had worked");
    assert.equal(s.runs.length, 1, "nothing ran");
    assert.equal((await s.domain()).length, 1, "nothing recorded");
    // The first action's own retry still gets its result.
    assert.equal((await s.post(t, { type: "booked", payload: { seats: 2 }, key: "tap-reused-01" })).json.repeat, true);
  });

  await check(`${name}: a retry of the same action is a repeat, even if the contract adds a timestamp or the handler changes its payload`, async () => {
    const sorter = defineSurface({
      name: "sorter",
      description: "Sorts a list.",
      input: z.object({}),
      data: z.object({ sorted: z.array(z.string()) }),
      events: {
        // A default that differs on every try, and a redacted field: neither tells a retry from another action.
        sorted: event(z.object({ items: z.array(z.string()), meta: z.any(), at: z.string().default(() => `${Date.now()}-${Math.random()}`), pin: z.string().optional() }), {
          describe: () => "Sorted the list",
          redact: ["pin"],
        }),
      },
    });
    let runs = 0;
    const ui = createUiCalling({
      baseUrl: "https://ui.example.com",
      store: await fresh(),
      surfaces: [
        implement(sorter, {
          resolve: async () => ({ sorted: [] }),
          summarize: (d) => `Sorted: ${d.sorted.join(", ")}.`,
          on: {
            sorted: async (p) => {
              runs++;
              // In place: what gets recorded is no longer what the screen sent. zod copies arrays, but z.any() hands
              // the handler the request's own object.
              p.items.sort();
              p.meta?.list?.sort();
              return { sorted: p.items };
            },
          },
        }),
      ],
    });
    const handler = uiCallingHandler(ui);
    const post = async (t: string, body: unknown) => {
      const res = await handler(new Request(`https://ui.example.com/api/ui/sessions/${t}/events`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) }));
      return { status: res.status, json: (await res.json()) as any };
    };
    const run = await ui.runTool("show_sorter", { locale: "en" }, who);
    assert.ok(run.ok && !run.silent);
    const t = run.link.url.split("/s/")[1];
    const body = { type: "sorted", payload: { pin: "1234", items: ["b", "a"], meta: { list: ["y", "x"] } }, key: "tap-sorted-01" };
    assert.equal((await post(t, body)).status, 200);
    await sleep(5);
    const again = await post(t, { ...body, payload: { meta: { list: ["y", "x"] }, items: ["b", "a"], pin: "1234" } }); // its keys in another order
    assert.equal(again.status, 200);
    assert.equal(again.json.repeat, true);
    assert.equal(runs, 1);
    assert.equal((await post(t, { ...body, payload: { items: ["c"], meta: { list: ["y", "x"] }, pin: "1234" } })).json.error, "key_reused");
    assert.equal(runs, 1);
  });

  await check(`${name}: a repeated event (same key) runs its handler once and is recorded once`, async () => {
    const s = boot(await fresh());
    const t = await s.open();
    const first = await s.post(t, { type: "booked", payload: { seats: 2 }, key: "tap-0000001" });
    const again = await s.post(t, { type: "booked", payload: { seats: 2 }, key: "tap-0000001" });
    assert.equal(first.status, 200);
    assert.equal(again.status, 200);
    assert.equal(again.json.repeat, true);
    assert.equal(again.json.event.id, first.json.event.id, "the retry gets the first try's event");
    assert.equal(again.json.data.booked, 2, "and what the screen shows now");
    assert.equal(s.runs.length, 1);
    assert.equal(s.booked(), 2);
    assert.equal((await s.domain()).length, 1, "the agent reads it once");
    // A new tap is a new action.
    await s.post(t, { type: "booked", payload: { seats: 1 }, key: "tap-0000002" });
    assert.equal(s.booked(), 3);
  });

  await check(`${name}: a retry while the first try is still running gets 409 in_progress, then the result`, async () => {
    const s = boot(await fresh());
    const t = await s.open();
    let finish!: () => void;
    s.behave.hang = new Promise((r) => (finish = r));
    const slow = s.post(t, { type: "booked", payload: { seats: 1 }, key: "tap-slow-001" });
    await sleep(20);
    const meanwhile = await s.post(t, { type: "booked", payload: { seats: 1 }, key: "tap-slow-001" });
    assert.equal(meanwhile.status, 409);
    assert.equal(meanwhile.json.error, "in_progress");
    assert.equal(meanwhile.json.retryable, true);
    finish();
    assert.equal((await slow).status, 200);
    assert.equal((await s.post(t, { type: "booked", payload: { seats: 1 }, key: "tap-slow-001" })).json.repeat, true);
    assert.equal(s.runs.length, 1);
  });

  await check(`${name}: a failed action frees its key, so the retry runs it again and only the success is an event`, async () => {
    const s = boot(await fresh());
    const t = await s.open();
    s.behave.fail = true;
    const failed = await s.post(t, { type: "booked", payload: { seats: 1 }, key: "tap-fail-001" });
    assert.equal(failed.status, 502);
    assert.equal(failed.json.reason, "seats_api_down");
    s.behave.fail = false;
    const retried = await s.post(t, { type: "booked", payload: { seats: 1 }, key: "tap-fail-001" });
    assert.equal(retried.status, 200);
    assert.equal(retried.json.repeat, undefined, "it ran");
    assert.equal(s.runs.length, 2);
    assert.equal((await s.domain()).length, 1);
    const errors = (await s.ui.events("c1")).filter((e) => e.kind === "error");
    assert.equal(errors.length, 1, "the agent still learns the first try failed");
  });

  await check(`${name}: storage failing after the handler never confirms; after eventKeyStaleMs the retry runs with the same key`, async () => {
    const { store, state } = breakable(await fresh());
    // 600 ms: the failed try and the too-soon retry fit in it on a slow runner against a real Postgres (UIC-162).
    const s = boot(store, { eventKeyStaleMs: 600 });
    const t = await s.open();
    state.broken = true;
    const log = console.error;
    console.error = () => {}; // the server logs the failure: expected here
    const lost = await s.post(t, { type: "booked", payload: { seats: 1 }, key: "tap-lost-001" }).finally(() => (console.error = log));
    assert.equal(lost.status, 500, "no false confirmation");
    state.broken = false;
    // Too soon: the first try may still be running somewhere.
    assert.equal((await s.post(t, { type: "booked", payload: { seats: 1 }, key: "tap-lost-001" })).status, 409);
    await sleep(750);
    const retried = await s.post(t, { type: "booked", payload: { seats: 1 }, key: "tap-lost-001" });
    assert.equal(retried.status, 200);
    // The handler ran twice (at least once is the promise), with the same key both times: an API that takes it
    // as its idempotency key books one seat.
    assert.deepEqual(s.runs, ["tap-lost-001", "tap-lost-001"]);
    assert.equal((await s.domain()).length, 1);
  });

  /** A link not opened yet, on a runtime with `wakeOnOpen`, and the wakes it sends. */
  const unopened = async (store: UiStore, more: Partial<UiCallingOptions> = {}) => {
    const s = boot(store, { wakeOnOpen: true, eventKeyStaleMs: 80, ...more });
    const wakes: string[] = [];
    s.ui.onEvent((e) => void (e.wake && wakes.push(e.type)));
    const run = await s.ui.runTool("show_booking", { slot: "10:00", locale: "en" }, who);
    assert.ok(run.ok && !run.silent);
    return { ...s, wakes, t: run.link.url.split("/s/")[1]! };
  };
  const quietly = async <T>(fn: () => Promise<T>) => {
    const log = console.error;
    console.error = () => {}; // the server logs the failure: expected here
    try {
      return await fn();
    } finally {
      console.error = log;
    }
  };
  const timeline = async (s: { ui: { events(c: string): Promise<{ type: string; wake: boolean }[]> } }) =>
    (await s.ui.events("c1")).map((e) => `${e.type}${e.wake ? "!" : ""}`);

  await check(`${name}: a first open that fails to store: the next load is the first open, and wakes the agent (wakeOnOpen)`, async () => {
    const { store, st } = openFailing(await fresh());
    const s = await unopened(store);
    st.opened = "fail";
    assert.equal((await quietly(() => s.post(s.t, { type: "opened" }))).status, 500);
    const again = await s.post(s.t, { type: "opened" });
    assert.equal(again.json.event.type, "opened", "not a quiet `returned`");
    const [opened] = await s.ui.events("c1");
    assert.ok(opened!.state, "with what the user first saw");
    assert.equal((await s.post(s.t, { type: "opened" })).json.event.type, "returned", "later loads are visits again");
    assert.deepEqual(await timeline(s), ["opened!", "returned"]);
    assert.deepEqual(s.wakes, ["opened"], "one wake for the link");
  });

  await check(`${name}: the whole store down during the first open: once it's back, the next load is the first open`, async () => {
    const { store, st } = openFailing(await fresh());
    const s = await unopened(store);
    st.opened = "down"; // the link is marked opened, then nothing more can be written: not even undoing that
    assert.equal((await quietly(() => s.post(s.t, { type: "opened" }))).status, 500);
    assert.equal((await quietly(() => s.post(s.t, { type: "opened" }))).status, 500, "still down");
    st.down = false;
    assert.equal((await s.post(s.t, { type: "opened" })).json.event.type, "opened");
    assert.deepEqual(await timeline(s), ["opened!"]);
    assert.deepEqual(s.wakes, ["opened"]);
  });

  await check(`${name}: an instance dies between marking the link opened and storing the open: a load on the next one opens it`, async () => {
    const inner = await fresh();
    const dying = mortal(inner);
    const { store, st } = openFailing(dying.store);
    const before = await unopened(store);
    st.opened = "hang";
    void before.post(before.t, { type: "opened" });
    await until(async () => (await inner.listSessions!({ status: "opened" })).length === 1);
    dying.die();
    const after = boot(inner, { wakeOnOpen: true, eventKeyStaleMs: 80 });
    const wakes: string[] = [];
    after.ui.onEvent((e) => void (e.wake && wakes.push(e.type)));
    assert.equal((await after.post(before.t, { type: "opened" })).json.event.type, "opened", "once the dead claim is stale");
    assert.deepEqual(await timeline(after), ["opened!"]);
    assert.deepEqual(wakes, ["opened"]);
  });

  await check(`${name}: a first open stored but answered with an error isn't stored twice`, async () => {
    const { store, st } = openFailing(await fresh());
    const s = await unopened(store);
    st.opened = "commit";
    assert.equal((await quietly(() => s.post(s.t, { type: "opened" }))).status, 500);
    assert.equal((await s.post(s.t, { type: "opened" })).json.event.type, "returned");
    assert.deepEqual(await timeline(s), ["opened!", "returned"], "one `opened` with wake");
  });

  await check(`${name}: a second tab while the first open is failing waits for it: one open, one wake, no \`returned\` before it`, async () => {
    const { store, st } = openFailing(await fresh());
    const s = await unopened(store);
    let fail!: () => void;
    st.gate = new Promise((r) => (fail = r));
    st.opened = "slow";
    const first = quietly(() => s.post(s.t, { type: "opened" }));
    await sleep(20);
    const second = s.post(s.t, { type: "opened" });
    await sleep(100);
    fail();
    assert.equal((await first).status, 500);
    assert.equal((await second).json.event.type, "opened", "the second tab's load is the first open");
    assert.deepEqual(await timeline(s), ["opened!"]);
    assert.deepEqual(s.wakes, ["opened"]);
  });

  await check(`${name}: a first open stored only after an action doesn't wake the agent as "just opened"`, async () => {
    const { store, st } = openFailing(await fresh());
    const s = await unopened(store);
    st.opened = "fail";
    assert.equal((await quietly(() => s.post(s.t, { type: "opened" }))).status, 500);
    assert.equal((await s.post(s.t, { type: "booked", payload: { seats: 1 }, key: "tap-late-001" })).status, 200);
    assert.equal((await s.post(s.t, { type: "opened" })).json.event.type, "opened");
    const late = (await s.ui.events("c1")).find((e) => e.type === "opened")!;
    assert.deepEqual(late.payload, { late: true });
    assert.equal(late.wake, false);
    assert.deepEqual(s.wakes, ["booked"]);
    assert.doesNotMatch(formatEventsForAgent([late], { woken: true }), /just opened/);
    assert.doesNotMatch(formatEventsForAgent([late], { woken: true, channel: "voice" }), /just opened/);
  });

  await check(`${name}: invalid payloads run nothing, record nothing and don't use up the key`, async () => {
    const s = boot(await fresh());
    const t = await s.open();
    const bad = await s.post(t, { type: "booked", payload: { seats: 99 }, key: "tap-bad-0001" });
    assert.equal(bad.status, 400);
    assert.equal(bad.json.error, "invalid_payload");
    assert.equal((await s.post(t, { type: "booked", payload: { seats: 1 }, key: "short" })).json.error, "invalid_payload");
    assert.equal(s.runs.length, 0);
    assert.equal((await s.domain()).length, 0);
    assert.equal((await s.post(t, { type: "booked", payload: { seats: 1 }, key: "tap-bad-0001" })).status, 200);
  });

  await check(`${name}: simultaneous actions with different keys all run and are all recorded, in order`, async () => {
    const s = boot(await fresh());
    const t = await s.open();
    const res = await Promise.all([1, 2, 3].map((n) => s.post(t, { type: "booked", payload: { seats: 1 }, key: `tap-par-00${n}` })));
    assert.deepEqual(res.map((r) => r.status), [200, 200, 200]);
    assert.equal(s.booked(), 3);
    assert.equal((await s.domain()).length, 3);
  });

  await check(`${name}: an expired or completed link reads and acts on nothing, retries included`, async () => {
    const store = await fresh();
    const s = boot(store);
    const t = await s.open();
    await s.post(t, { type: "booked", payload: { seats: 1 }, key: "tap-exp-0001" });
    const [session] = await store.listSessions!({ status: "opened" });
    await store.updateSession(session.id, { expiresAt: new Date(Date.now() - 1000).toISOString() });
    const late = await s.post(t, { type: "booked", payload: { seats: 1 }, key: "tap-exp-0001" });
    assert.equal(late.status, 410);
    assert.equal(late.json.error, "expired", "not a repeat: an expired link tells the screen nothing");
    const t2 = await s.open();
    await s.post(t2, { type: "completed" });
    assert.equal((await s.post(t2, { type: "booked", payload: { seats: 1 }, key: "tap-exp-0002" })).json.error, "completed");
    assert.equal(s.runs.length, 1);
  });

  await check(`${name}: an action slower than eventKeyStaleMs keeps its key: a retry gets 409 while it runs, whether it then works or fails`, async () => {
    const store = await fresh();
    // Keys go stale after 1 s and are renewed every 333 ms. Both instances share this process, so a CI runner that
    // stalls a few hundred ms holds back a's renewal too: with 300 ms, a stall of 350 ms in b's retry made the key look
    // stale (UIC-194). The action still runs 2.5 times eventKeyStaleMs.
    const staleMs = 1000;
    const [a, b] = [boot(store, { eventKeyStaleMs: staleMs }), boot(store, { eventKeyStaleMs: staleMs })];
    const t = await a.open();
    for (const fail of [false, true]) {
      const body = { type: "booked", payload: { seats: 1 }, key: `tap-slow-${fail}` };
      const g = gate();
      a.behave.hang = g.opened;
      a.behave.fail = fail;
      a.runs.length = b.runs.length = 0;
      const first = a.post(t, body);
      // From when a holds the key and its handler runs, not from when its request left.
      await until(() => a.runs.length === 1);
      const started = Date.now();
      // Long enough that a renewal stopping after its first two would let a retry run.
      while (Date.now() - started < 2.5 * staleMs) {
        await sleep(400);
        const retry = await b.post(t, body);
        assert.equal(retry.status, 409, `${Date.now() - started} ms in, the retry got ${retry.status}; runs: a ${a.runs.length}, b ${b.runs.length}`);
      }
      g.open();
      assert.equal((await first).status, fail ? 502 : 200);
      assert.deepEqual([a.runs.length, b.runs.length], [1, 0], "one run so far");
      const retried = await b.post(t, body);
      assert.equal(retried.status, 200);
      assert.equal(b.runs.length, fail ? 1 : 0, fail ? "a failed action's retry runs at once" : "the retry gets the first run's result");
    }
    assert.equal((await a.domain()).length, 2);
  });

  await check(`${name}: a renewal still on its way when a failed action frees its key doesn't take the key back: the retry runs`, async () => {
    const inner = await fresh();
    const key = "tap-late-renewal";
    let claims = 0;
    const renewal = gate();
    let renewalSent = false;
    let renewalLanded = false;
    let releases = 0;
    const afterRetry = gate();
    const slowRenewal = new Proxy(inner, {
      get(target, prop) {
        const v = Reflect.get(target, prop, target);
        // The first renewal reaches the store only when the test lets it.
        if (prop === "claimEventKey") {
          return async (...args: unknown[]) => {
            if (args[1] === key && ++claims === 2) {
              renewalSent = true;
              await renewal.opened;
              try {
                return await v.apply(target, args);
              } finally {
                renewalLanded = true;
              }
            }
            return v.apply(target, args);
          };
        }
        // A second release would come from that renewal taking the key back: hold it until the retry has been tried.
        if (prop === "releaseEventKey") {
          return async (...args: unknown[]) => {
            if (args[1] === key && ++releases === 2) await afterRetry.opened;
            return v.apply(target, args);
          };
        }
        return typeof v === "function" ? v.bind(target) : v;
      },
    });
    const [a, b] = [boot(slowRenewal, { eventKeyStaleMs: 300 }), boot(inner, { eventKeyStaleMs: 300 })];
    const t = await a.open();
    const body = { type: "booked", payload: { seats: 1 }, key };
    const handler = gate();
    a.behave.hang = handler.opened;
    a.behave.fail = true;
    const first = a.post(t, body);
    await until(() => renewalSent);
    handler.open(); // it fails while its renewal is on the way
    setTimeout(() => renewal.open(), 50); // the renewal lands after the action ended
    assert.equal((await first).status, 502);
    await until(() => renewalLanded);
    try {
      const retried = await b.post(t, body);
      assert.equal(retried.status, 200, "the retry runs: the key isn't held by a renewal that came back late");
      assert.equal(b.runs.length, 1);
    } finally {
      afterRetry.open();
    }
  });

  for (const [kind, as, cuts] of [
    ["", (s: UiStore) => s, true],
    [" (custom store that ignores holders)", withoutHolders, true],
    [" (custom store that ignores holders, and answers its renewals)", withoutHolders, false],
  ] as const) {
    await check(`${name}: an attempt that lost its key frees nothing: two runs at most, never a third${kind}`, async () => {
      const store = await fresh();
      // This instance can't renew its claims: it was frozen, or couldn't reach the store.
      let cut = false;
      const cutOff = new Proxy(store, {
        get(target, prop) {
          const v = Reflect.get(target, prop, target);
          if (prop === "claimEventKey") {
            return (...args: unknown[]) => {
              if (cut) throw new Error("connection refused"); // at once, not as a rejected promise: it mustn't end the process either
              return v.apply(target, args);
            };
          }
          return typeof v === "function" ? v.bind(target) : v;
        },
      });
      // The second one's claim can't go stale here, so a third run can only come from the first one freeing it.
      const [a, b, c] = [boot(as(cutOff), { eventKeyStaleMs: 60 }), boot(as(store), { eventKeyStaleMs: 60 }), boot(as(store), { eventKeyStaleMs: 60_000 })];
      const t = await a.open();
      const body = { type: "booked", payload: { seats: 1 }, key: "tap-lost-key" };
      const [ga, gb] = [gate(), gate()];
      a.behave.hang = ga.opened;
      a.behave.fail = true;
      b.behave.hang = gb.opened;
      const log = console.error;
      console.error = () => {}; // the renewals that fail are logged: expected here
      try {
        const first = a.post(t, body);
        await until(() => a.runs.length === 1);
        cut = cuts;
        await sleep(120);
        const second = b.post(t, body);
        await until(() => b.runs.length === 1);
        if (!cuts) await sleep(150); // slow too: its own claim is stale by now, and the first one mustn't take it back
        ga.open();
        assert.equal((await first).status, 502);
        assert.equal((await c.post(t, body)).status, 409, "the second attempt still runs");
        gb.open();
        assert.equal((await second).status, 200);
        assert.equal((await c.post(t, body)).json.repeat, true);
        assert.equal(a.runs.length + b.runs.length + c.runs.length, 2);
      } finally {
        console.error = log;
      }
    });
  }

  for (const [kind, as] of [["", (s: UiStore) => s], [" (custom store that ignores holders)", withoutHolders]] as const) {
    await check(`${name}: an attempt that lost its key to an instance with a longer eventKeyStaleMs doesn't take it back or free it${kind}`, async () => {
      const inner = await fresh();
      let cut = false;
      const cutOff = new Proxy(inner, {
        get(target, prop) {
          const v = Reflect.get(target, prop, target);
          if (prop === "claimEventKey") return async (...args: unknown[]) => (cut ? Promise.reject(new Error("connection refused")) : v.apply(target, args));
          return typeof v === "function" ? v.bind(target) : v;
        },
      });
      // While a longer one is being deployed. The second one renews every second, so to the first it looks stale.
      const [a, b] = [boot(as(cutOff), { eventKeyStaleMs: 60 }), boot(as(inner), { eventKeyStaleMs: 3_000 })];
      const t = await a.open();
      const body = { type: "booked", payload: { seats: 1 }, key: "tap-two-ages" };
      const [ga, gb] = [gate(), gate()];
      a.behave.hang = ga.opened;
      a.behave.fail = true;
      b.behave.hang = gb.opened;
      const log = console.error;
      console.error = () => {}; // the renewals that fail are logged: expected here
      try {
        const first = a.post(t, body);
        await until(() => a.runs.length === 1);
        cut = true;
        await sleep(20);
        // As if 3 seconds had gone by: freed, and taken by the second one.
        const [session] = await inner.listSessions!({});
        await inner.releaseEventKey!(session!.id, body.key);
        const second = b.post(t, body);
        await until(() => b.runs.length === 1);
        await sleep(120);
        cut = false; // the store answers the first one again
        ga.open();
        assert.equal((await first).status, 502);
        assert.equal((await b.post(t, body)).status, 409, "the second attempt still runs");
        gb.open();
        assert.equal((await second).status, 200);
        assert.equal(a.runs.length + b.runs.length, 2);
      } finally {
        console.error = log;
      }
    });
  }

  await check(`${name}: an attempt that lost its key and then works counts as done, though the one that took it failed`, async () => {
    const inner = await fresh();
    const [a, b] = [boot(inner), boot(inner)];
    const t = await a.open();
    const body = { type: "booked", payload: { seats: 1 }, key: "tap-late-win" };
    const g = gate();
    a.behave.hang = g.opened;
    const first = a.post(t, body);
    await until(() => a.runs.length === 1);
    // Taken from the first one and then freed, as a second attempt that failed would.
    const [session] = await inner.listSessions!({});
    assert.equal((await inner.claimEventKey!(session!.id, body.key, 0, "second")).status, "claimed");
    await inner.releaseEventKey!(session!.id, body.key, "second");
    g.open();
    assert.equal((await first).status, 200);
    assert.equal((await b.post(t, body)).json.repeat, true);
    assert.equal(b.runs.length, 0);
  });

  await check(`${name}: an action that fails while its key is being renewed still frees it`, async () => {
    const inner = await fresh();
    const reaches = gate();
    let claims = 0;
    const store = new Proxy(inner, {
      get(target, prop) {
        const v = Reflect.get(target, prop, target);
        if (prop !== "claimEventKey") return typeof v === "function" ? v.bind(target) : v;
        return async (...args: Parameters<NonNullable<UiStore["claimEventKey"]>>) => {
          if (args[1] === "tap-renewing" && ++claims === 2) await reaches.opened;
          return target.claimEventKey!(...args);
        };
      },
    });
    const s = boot(store, { eventKeyStaleMs: 3_000 });
    const t = await s.open();
    const body = { type: "booked", payload: { seats: 1 }, key: "tap-renewing" };
    const g = gate();
    s.behave.hang = g.opened;
    s.behave.fail = true;
    const first = s.post(t, body);
    await until(() => claims === 2);
    g.open(); // it fails with a renewal on its way to the store
    await sleep(50);
    reaches.open();
    assert.equal((await first).status, 502);
    await sleep(50);
    s.behave.fail = false;
    assert.equal((await s.post(t, body)).status, 200, "not held by a renewal that arrived late");
  });

  /** The store, with what a key's claims after the first (its renewals) do: `reach` runs the real one. */
  const renewing = (inner: UiStore, key: RegExp, renewal: (reach: () => Promise<unknown>) => Promise<unknown>) => {
    const seen = { renewals: 0 };
    const claimed = new Set<string>(); // by attempt: a retry's first claim is its own
    const store = new Proxy(inner, {
      get(target, prop) {
        const v = Reflect.get(target, prop, target);
        if (prop !== "claimEventKey") return typeof v === "function" ? v.bind(target) : v;
        return (...args: unknown[]) => {
          const reach = () => v.apply(target, args);
          if (!key.test(String(args[1]))) return reach();
          const attempt = `${args[1]} ${args[3]}`;
          if (!claimed.has(attempt)) return claimed.add(attempt), reach();
          seen.renewals++;
          return renewal(reach);
        };
      },
    });
    return { store, seen };
  };

  await check(`${name}: a renewal the store never answers holds up neither a failed action nor an upload`, async () => {
    const never = () => new Promise(() => {});
    const a = renewing(await fresh(), /^tap-/, never);
    const s = boot(a.store, { eventKeyStaleMs: 3_000 });
    const t = await s.open();
    const g = gate();
    s.behave.hang = g.opened;
    s.behave.fail = true;
    const failed = s.post(t, { type: "booked", payload: { seats: 1 }, key: "tap-no-answer" });
    await until(() => a.seen.renewals > 0);
    g.open();
    const late = sleep(5_000).then(() => ({ status: "no answer" as const }));
    assert.equal((await Promise.race([failed, late])).status, 502);
    assert.equal((await s.ui.events("c1")).filter((e) => e.kind === "error").length, 1, "and the agent hears of it");
    s.behave.fail = false;
    assert.equal((await s.post(t, { type: "booked", payload: { seats: 1 }, key: "tap-no-answer" })).status, 200, "its key is free too");

    const b = renewing(await fresh(), /^ui-calling:place:/, never);
    const u = bootUploads(b.store, { eventKeyStaleMs: 3_000 });
    const t2 = await u.open();
    const g2 = gate();
    u.behave.hang = g2.opened;
    const stored = u.upload(t2, "up-no-answer");
    await until(() => b.seen.renewals > 0);
    g2.open();
    assert.equal((await Promise.race([stored, sleep(5_000).then(() => ({ status: "no answer" as const }))])).status, 200);
  });

  await check(`${name}: a store that stops answering claims doesn't hold up an action that fails after eventKeyStaleMs`, async () => {
    const { store } = renewing(await fresh(), /^tap-/, () => new Promise(() => {}));
    const s = boot(store, { eventKeyStaleMs: 300 });
    const t = await s.open();
    const g = gate();
    s.behave.hang = g.opened;
    s.behave.fail = true;
    const failed = s.post(t, { type: "booked", payload: { seats: 1 }, key: "tap-no-claims" });
    await sleep(500);
    g.open();
    assert.equal((await Promise.race([failed, sleep(5_000).then(() => ({ status: "no answer" as const }))])).status, 502);
    assert.equal((await s.ui.events("c1")).filter((e) => e.kind === "error").length, 1, "and the agent hears of it");
  });

  await check(`${name}: a renewal that lands long after its action failed doesn't hold the key`, async () => {
    const g2 = gate();
    const a = renewing(await fresh(), /^tap-/, async (reach) => (await g2.opened, reach()));
    const s = boot(a.store, { eventKeyStaleMs: 6_000 });
    const t = await s.open();
    const body = { type: "booked", payload: { seats: 1 }, key: "tap-late-claim" };
    const g = gate();
    s.behave.hang = g.opened;
    s.behave.fail = true;
    const failed = s.post(t, body);
    await until(() => a.seen.renewals > 0);
    g.open();
    assert.equal((await failed).status, 502, "answered before the renewal was");
    g2.open();
    s.behave.fail = false;
    const from = Date.now();
    await until(async () => (await s.post(t, body)).status === 200);
    assert.ok(Date.now() - from < 2_000, "freed as soon as it lands, not once it's stale");
  });

  await check(`${name}: a slow action whose renewals were saved but never confirmed still frees its key when it fails`, async () => {
    let lost = true;
    const { store } = renewing(await fresh(), /^tap-/, async (reach) => {
      const answer = await reach();
      if (lost) throw new Error("connection reset");
      return answer;
    });
    const s = boot(store, { eventKeyStaleMs: 600 });
    const t = await s.open();
    const body = { type: "booked", payload: { seats: 1 }, key: "tap-unconfirmed" };
    const g = gate();
    s.behave.hang = g.opened;
    s.behave.fail = true;
    const log = console.error;
    console.error = () => {}; // the renewals that fail are logged: expected here
    try {
      const first = s.post(t, body);
      await sleep(700);
      lost = false;
      g.open(); // its last renewal is under 200 ms old: the store holds the key for 400 more
      assert.equal((await first).status, 502);
    } finally {
      console.error = log;
    }
    s.behave.fail = false;
    assert.equal((await s.post(t, body)).status, 200);
  });

  await check(`${name}: a wrapper that passes on only the arguments it knew still frees a failed action's key`, async () => {
    const inner = await fresh();
    const store = new Proxy(inner, {
      get(target, prop) {
        const v = Reflect.get(target, prop, target);
        if (prop === "claimEventKey") return (id: string, key: string, staleMs: number) => target.claimEventKey!(id, key, staleMs);
        return typeof v === "function" ? v.bind(target) : v;
      },
    });
    const s = boot(store);
    const t = await s.open();
    const body = { type: "booked", payload: { seats: 1 }, key: "tap-wrapped-1" };
    s.behave.fail = true;
    assert.equal((await s.post(t, body)).status, 502);
    s.behave.fail = false;
    assert.equal((await s.post(t, body)).status, 200);
  });

  await check(`${name}: a store whose release throws at once still answers the failed action, and the agent hears of it`, async () => {
    const inner = await fresh();
    const s = boot(new Proxy(inner, {
      get(target, prop) {
        const v = Reflect.get(target, prop, target);
        if (prop === "releaseEventKey") return () => { throw new Error("not connected"); };
        return typeof v === "function" ? v.bind(target) : v;
      },
    }));
    const t = await s.open();
    s.behave.fail = true;
    const log = console.error;
    console.error = () => {};
    const res = await s.post(t, { type: "booked", payload: { seats: 1 }, key: "tap-no-release" }).finally(() => (console.error = log));
    assert.equal(res.status, 502);
    assert.equal((await s.ui.events("c1")).filter((e) => e.kind === "error").length, 1);
  });

  await check(`${name}: eventKeyStaleMs 0 renews nothing and warns of nothing`, async () => {
    const s = boot(await fresh(), { eventKeyStaleMs: 0 });
    const warn = console.warn;
    const warned: string[] = [];
    console.warn = (m: string) => void warned.push(m);
    try {
      const t = await s.open();
      s.behave.hang = sleep(20) as Promise<void>;
      assert.equal((await s.post(t, { type: "booked", payload: { seats: 1 }, key: "tap-zero-001" })).status, 200);
    } finally {
      console.warn = warn;
    }
    assert.deepEqual(warned, []);
  });

  await check(`${name}: an action that never ends stops holding its key, so a retry can run`, async () => {
    const store = await fresh();
    // Renewed every 150 ms: a process that stalls for about 300 looks dead, and its key free, before it gets to say
    // why. A loaded CI runner can stall for 200.
    const [a, b] = [boot(store, { eventKeyStaleMs: 450 }), boot(store, { eventKeyStaleMs: 450 })];
    const t = await a.open();
    const body = { type: "booked", payload: { seats: 1 }, key: "tap-hung-001" };
    a.behave.hang = new Promise(() => {});
    const warn = console.warn;
    const warned: string[] = [];
    const hung = () => warned.filter((m) => /tap-hung-001.*without ending/.test(m)).length;
    console.warn = (m: string) => void warned.push(m);
    try {
      void a.post(t, body);
      await sleep(700);
      assert.equal((await b.post(t, body)).status, 409, "still held");
      await until(async () => (await b.post(t, body)).status === 200);
      await until(() => hung() > 0); // said when it stopped renewing, which a stall may delay past the retry
      await sleep(150);
    } finally {
      console.warn = warn;
    }
    assert.equal(b.runs.length, 1);
    assert.equal(hung(), 1, "and the server's log says so, once");
  });

  // UIC-173: the event was stored, but the answer saying so never came back (a lost commit ack, the instance dying
  // right after the write). The key stays claimed; once it's stale, the retry must find that event, not run the
  // handler again and record the action twice.
  await check(`${name}: an event stored whose answer was lost is confirmed at once, and told to the agent`, async () => {
    const inner = await fresh();
    let lose = false;
    const store = new Proxy(inner, {
      get(target, prop, receiver) {
        if (prop === "appendEvent") {
          return async (e: Parameters<UiStore["appendEvent"]>[0]) => {
            await target.appendEvent(e);
            if (lose && e.kind === "domain") throw new Error("connection reset after commit");
          };
        }
        const v = Reflect.get(target, prop, receiver);
        return typeof v === "function" ? v.bind(target) : v;
      },
    });
    const told: string[] = [];
    const s = boot(store, { eventKeyStaleMs: 300, onEvent: (e) => void (e.kind === "domain" && told.push(e.type)) });
    const t = await s.open();
    lose = true;
    const res = await s.post(t, { type: "booked", payload: { seats: 1 }, key: "tap-acked-00" });
    lose = false;
    assert.equal(res.status, 200, "the event is there: a true confirmation");
    assert.equal(res.json.repeat, undefined, "this attempt's own event, not a repeat");
    assert.deepEqual(told, ["booked"]);
    assert.equal((await s.post(t, { type: "booked", payload: { seats: 1 }, key: "tap-acked-00" })).json.repeat, true);
    assert.deepEqual(s.runs, ["tap-acked-00"]);
    assert.equal((await s.domain()).length, 1);
  });

  // UIC-173: the event was stored, but the answer saying so never came back, and the store can't be read either. The
  // key stays claimed; once it's stale, the retry must find that event, not run the handler again.
  await check(`${name}: an event stored whose answer was lost: the stale retry gets it, and the handler doesn't run again`, async () => {
    const inner = await fresh();
    let lose = false;
    const store = new Proxy(inner, {
      get(target, prop, receiver) {
        if (prop === "appendEvent") {
          return async (e: Parameters<UiStore["appendEvent"]>[0]) => {
            await target.appendEvent(e);
            if (lose && e.kind === "domain") throw new Error("connection reset after commit");
          };
        }
        if ((prop === "findEvent" || prop === "listEvents") && lose) return async () => { throw new Error("connection reset"); };
        const v = Reflect.get(target, prop, receiver);
        return typeof v === "function" ? v.bind(target) : v;
      },
    });
    const told: string[] = [];
    const s = boot(store, { eventKeyStaleMs: 300, onEvent: (e) => void (e.kind === "domain" && told.push(e.type)) });
    const t = await s.open();
    const log = console.error;
    console.error = () => {}; // the server logs the failure: expected here
    const lost = await (async () => {
      // Reads before the handler work; from the write on, the store answers nothing.
      let go!: () => void;
      s.behave.hang = new Promise((r) => (go = r));
      const pending = s.post(t, { type: "booked", payload: { seats: 1 }, key: "tap-acked-01" });
      await until(() => s.runs.length === 1);
      lose = true;
      s.behave.hang = undefined;
      go();
      return pending;
    })().finally(() => (console.error = log));
    lose = false;
    assert.equal(lost.status, 500, "no false confirmation");
    assert.deepEqual(told, [], "the agent wasn't told yet: the write's answer was lost");
    const retried = await staleRetry(s, t, { type: "booked", payload: { seats: 1 }, key: "tap-acked-01" });
    assert.equal(retried.status, 200);
    assert.equal(retried.json.repeat, true, "answered with the stored event");
    assert.deepEqual(s.runs, ["tap-acked-01"], "the handler ran once");
    assert.equal((await s.domain()).length, 1, "the action is recorded once");
    assert.deepEqual(told, ["booked"], "and the agent is told of it, once");
    // Another action with that key is refused, not answered with the stored one's result.
    assert.equal((await s.post(t, { type: "booked", payload: { seats: 2 }, key: "tap-acked-01" })).json.error, "key_reused");
  });

  await check(`${name}: the stale retry of the action that filled the link gets its event, not too_many_events`, async () => {
    const inner = await fresh();
    let lose = false;
    const store = new Proxy(inner, {
      get(target, prop, receiver) {
        if (prop === "appendEvent") {
          return async (e: Parameters<UiStore["appendEvent"]>[0]) => {
            await target.appendEvent(e);
            if (lose && e.kind === "domain") throw new Error("connection reset after commit");
          };
        }
        if ((prop === "findEvent" || prop === "listEvents") && lose) return async () => { throw new Error("connection reset"); };
        const v = Reflect.get(target, prop, receiver);
        return typeof v === "function" ? v.bind(target) : v;
      },
    });
    // The open is one event; the booking fills the link.
    const s = boot(store, { eventKeyStaleMs: 300, maxEventsPerSession: 2 });
    const t = await s.open();
    const log = console.error;
    console.error = () => {};
    let go!: () => void;
    s.behave.hang = new Promise((r) => (go = r));
    const pending = s.post(t, { type: "booked", payload: { seats: 1 }, key: "tap-filled-01" });
    await until(() => s.runs.length === 1);
    lose = true;
    s.behave.hang = undefined;
    go();
    const lost = await pending.finally(() => (console.error = log));
    lose = false;
    assert.equal(lost.status, 500);
    const retried = await staleRetry(s, t, { type: "booked", payload: { seats: 1 }, key: "tap-filled-01" });
    assert.equal(retried.status, 200, `got ${retried.json.error}`);
    assert.equal(retried.json.repeat, true);
    assert.equal((await s.post(t, { type: "booked", payload: { seats: 1 }, key: "tap-other-001" })).json.error, "too_many_events", "other actions are still refused");
  });

  await check(`${name}, store without claims: two attempts of one key at once record one event, and a different payload is refused`, async () => {
    const told: string[] = [];
    const s = boot(without(await fresh(), "claimEventKey", "finishEventKey", "releaseEventKey"), { onEvent: (e) => void (e.kind === "domain" && told.push(e.id)) });
    const t = await s.open();
    let go!: () => void;
    s.behave.hang = new Promise((r) => (go = r));
    const a = s.post(t, { type: "booked", payload: { seats: 1 }, key: "tap-twice-001" });
    const b = s.post(t, { type: "booked", payload: { seats: 2 }, key: "tap-twice-001" });
    await until(() => s.runs.length === 2); // both ran: the documented limit of a store without claims
    s.behave.hang = undefined;
    go();
    const answers = (await Promise.all([a, b])).map((r) => r.json.error ?? r.status).sort();
    assert.deepEqual(answers, [200, "key_reused"]);
    assert.equal((await s.domain()).length, 1);
    await sleep(20);
    const [one] = await s.domain();
    assert.ok(told.length >= 1 && told.every((id) => id === one!.id), "the agent is told of that one event, at least once");
  });

  await check(`${name}, store without claims: two attempts of one key and payload at once record one event, and the second is a repeat`, async () => {
    const told: string[] = [];
    const s = boot(without(await fresh(), "claimEventKey", "finishEventKey", "releaseEventKey"), { onEvent: (e) => void (e.kind === "domain" && told.push(e.id)) });
    const t = await s.open();
    let go!: () => void;
    s.behave.hang = new Promise((r) => (go = r));
    const a = s.post(t, { type: "booked", payload: { seats: 1 }, key: "tap-twice-002" });
    const b = s.post(t, { type: "booked", payload: { seats: 1 }, key: "tap-twice-002" });
    await until(() => s.runs.length === 2); // both ran: the documented limit of a store without claims
    s.behave.hang = undefined;
    go();
    const answers = await Promise.all([a, b]);
    assert.deepEqual(answers.map((r) => r.status), [200, 200]);
    assert.deepEqual(answers.map((r) => r.json.repeat === true).sort(), [false, true], "one stored it, the other is its repeat");
    assert.equal((await s.domain()).length, 1);
    await sleep(20);
    const [one] = await s.domain();
    assert.ok(told.length >= 1 && told.every((id) => id === one!.id), "the agent is told of that one event, at least once");
  });

  await check(`${name}, store without claims: a retry of a finished action runs nothing and records nothing again`, async () => {
    const s = boot(without(await fresh(), "claimEventKey", "finishEventKey", "releaseEventKey"));
    const t = await s.open();
    assert.equal((await s.post(t, { type: "booked", payload: { seats: 1 }, key: "tap-noclaim-1" })).status, 200);
    const again = await s.post(t, { type: "booked", payload: { seats: 1 }, key: "tap-noclaim-1" });
    assert.equal(again.json.repeat, true);
    assert.deepEqual(s.runs, ["tap-noclaim-1"]);
    assert.equal((await s.domain()).length, 1);
  });

  await check(`${name}: an instance that dies right after storing an event: the next one finds it, and runs nothing twice`, async () => {
    const store = await fresh();
    const dying = mortal(store);
    const proxied = new Proxy(dying.store, {
      get(target, prop, receiver) {
        if (prop === "appendEvent") {
          return async (e: Parameters<UiStore["appendEvent"]>[0]) => {
            await target.appendEvent(e);
            if (e.kind === "domain") dying.die(); // stored, and nothing after it (finishing the key) happens
          };
        }
        const v = Reflect.get(target, prop, receiver);
        return typeof v === "function" ? v.bind(target) : v;
      },
    });
    const before = boot(proxied, { eventKeyStaleMs: 300 });
    const t = await before.open();
    void before.post(t, { type: "booked", payload: { seats: 1 }, key: "tap-died-001" });
    await until(() => before.runs.length === 1);
    const told: string[] = [];
    const after = boot(store, { eventKeyStaleMs: 300, onEvent: (e) => void (e.kind === "domain" && told.push(e.type)) });
    await until(async () => (await after.domain()).length === 1);
    const retried = await staleRetry(after, t, { type: "booked", payload: { seats: 1 }, key: "tap-died-001" });
    assert.equal(retried.status, 200);
    assert.deepEqual(told, ["booked"], "the new instance tells the agent");
    assert.equal(retried.json.repeat, true, "answered with the stored event");
    assert.deepEqual(after.runs, [], "the new instance doesn't run it again");
    assert.equal((await after.domain()).length, 1, "the action is recorded once");
  });

  await check(`${name}: a restart mid-action: the new instance finishes nothing twice and runs the stale claim again`, async () => {
    const store = await fresh();
    const dying = mortal(store);
    // The key goes stale after 1 s: a CI runner that stalls a few hundred ms between the crash
    // and the first retry still sends it while the claim is fresh (UIC-170).
    const before = boot(dying.store, { eventKeyStaleMs: 1000 });
    const t = await before.open();
    before.behave.hang = new Promise(() => {});
    void before.post(t, { type: "booked", payload: { seats: 1 }, key: "tap-crash-01" });
    await until(() => before.runs.length === 1);
    dying.die(); // mid-handler: it never returns, and nothing renews its key
    const after = boot(store, { eventKeyStaleMs: 1000 });
    assert.equal((await after.post(t, { type: "booked", payload: { seats: 1 }, key: "tap-crash-01" })).status, 409);
    await sleep(1200);
    assert.equal((await after.post(t, { type: "booked", payload: { seats: 1 }, key: "tap-crash-01" })).status, 200);
    assert.deepEqual(after.runs, ["tap-crash-01"]);
    assert.equal((await after.domain()).length, 1);
  });
}

/** A payment screen whose `paid` action runs once per link and options (UIC-174), and a `noted` action that doesn't. */
const checkout = defineSurface({
  name: "checkout",
  description: "Pays for a slot.",
  input: z.object({ order: z.string() }),
  data: z.object({ paid: z.number() }),
  events: {
    paid: event(z.object({ slot: z.string(), pin: z.string().optional() }), { describe: (p) => `Paid for ${p.slot}`, wake: true, once: true, redact: ["pin"] }),
    // A contract whose output isn't its input: its key is the whole payload as sent.
    renamed: event(z.object({ slot: z.string() }).transform((p) => ({ slotId: p.slot })), { describe: (p) => `Renamed ${p.slotId}`, once: true }),
    noted: event(z.object({ text: z.string() }), { describe: (p) => `Noted ${p.text}` }),
  },
});

function bootOnce(store: UiStore, more: Partial<UiCallingOptions> = {}) {
  // What each run of a handler was handed: the operation key it would send the payments API.
  const charges: { slot: string; operationKey: string | undefined }[] = [];
  const notes: (string | undefined)[] = [];
  const behave = { fail: false, unchanged: false, hang: undefined as Promise<void> | undefined };
  const ui = createUiCalling({
    baseUrl: "https://ui.example.com",
    store,
    surfaces: [
      implement(checkout, {
        resolve: async () => ({ paid: charges.length }),
        summarize: (d) => `${d.paid} payments.`,
        on: {
          paid: async ({ slot }, ctx) => {
            if (behave.unchanged) return ctx.unchanged();
            charges.push({ slot, operationKey: ctx.operationKey });
            if (behave.hang) await behave.hang;
            if (behave.fail) throw new SurfaceError("payments_down", "The payments API timed out", { retryable: true });
            return ctx.resolve();
          },
          renamed: async ({ slotId }, ctx) => {
            charges.push({ slot: slotId, operationKey: ctx.operationKey });
            return ctx.resolve();
          },
          noted: async (_, ctx) => {
            notes.push(ctx.operationKey);
            return ctx.resolve();
          },
        },
      }),
    ],
    ...more,
  });
  const handler = uiCallingHandler(ui);
  const post = async (t: string, body: unknown) => {
    const res = await handler(
      new Request(`https://ui.example.com/api/ui/sessions/${t}/events`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) }),
    );
    return { status: res.status, json: (await res.json()) as any };
  };
  const open = async (order = "A-1") => {
    const run = await ui.runTool("show_checkout", { order, locale: "en" }, who);
    assert.ok(run.ok && !run.silent);
    const t = run.link.url.split("/s/")[1];
    await post(t, { type: "opened" });
    return t;
  };
  const paid = async () => (await ui.events("c1")).filter((e) => e.kind === "domain" && e.type === "paid");
  return { ui, post, open, charges, notes, behave, paid };
}

async function onceScenarios(name: string, fresh: Fresh) {
  await check(`${name}: once: a reload or another tab sending the same action again runs it once, and is told it's a repeat`, async () => {
    const s = bootOnce((await fresh()).store);
    const t = await s.open();
    const first = await s.post(t, { type: "paid", payload: { slot: "10:00" }, key: "page-one-0001" });
    assert.equal(first.status, 200);
    assert.notEqual(first.json.repeat, true);
    // A reload: a new key from the same page.
    const reload = await s.post(t, { type: "paid", payload: { slot: "10:00" }, key: "page-two-0001" });
    // Another tab opens the link and pays without a key at all.
    await s.post(t, { type: "opened" });
    const tab = await s.post(t, { type: "paid", payload: { slot: "10:00" } });
    for (const r of [reload, tab]) {
      assert.equal(r.status, 200, `got ${r.json.error}`);
      assert.equal(r.json.repeat, true);
      assert.deepEqual(r.json.data, { paid: 1 }, "with the screen's current data");
    }
    assert.equal(s.charges.length, 1, "charged once");
    assert.equal((await s.paid()).length, 1, "the agent reads one payment");
  });

  await check(`${name}: once: a send the handler says changed nothing doesn't lock the action; fields the contract drops don't make a new one`, async () => {
    const s = bootOnce((await fresh()).store);
    const t = await s.open();
    s.behave.unchanged = true; // e.g. sent before the step it needs
    const early = await s.post(t, { type: "paid", payload: { slot: "10:00" }, key: "tap-unch-0001" });
    assert.equal(early.status, 200);
    assert.notEqual(early.json.repeat, true);
    s.behave.unchanged = false;
    const later = await s.post(t, { type: "paid", payload: { slot: "10:00" }, key: "tap-unch-0002" });
    assert.notEqual(later.json.repeat, true, "it runs once things changed");
    assert.equal(s.charges.length, 1);
    // An unknown field (stripped by the contract) is the same action.
    const extra = await s.post(t, { type: "paid", payload: { slot: "10:00", sentAt: Date.now() }, key: "tap-unch-0003" });
    assert.equal(extra.json.repeat, true);
    assert.equal(s.charges.length, 1);
    assert.equal((await s.paid()).length, 1);
    // A contract that renames its fields: different slots are still different actions.
    assert.equal((await s.post(t, { type: "renamed", payload: { slot: "10:00" } })).status, 200);
    assert.notEqual((await s.post(t, { type: "renamed", payload: { slot: "11:00" } })).json.repeat, true);
    assert.equal((await s.post(t, { type: "renamed", payload: { slot: "11:00" } })).json.repeat, true);
    assert.deepEqual(s.charges.map((c) => c.slot), ["10:00", "10:00", "11:00"]);
  });

  await check(`${name}: once: the action that filled the link, sent again from a reload, is a repeat, not too_many_events`, async () => {
    const s = bootOnce((await fresh()).store, { maxEventsPerSession: 2 });
    const t = await s.open();
    assert.equal((await s.post(t, { type: "paid", payload: { slot: "10:00" }, key: "tap-full-0001" })).status, 200);
    const reload = await s.post(t, { type: "paid", payload: { slot: "10:00" }, key: "tap-full-0002" });
    assert.equal(reload.status, 200, `got ${reload.json.error}`);
    assert.equal(reload.json.repeat, true);
    assert.equal((await s.post(t, { type: "paid", payload: { slot: "11:00" } })).json.error, "too_many_events", "another action is still refused");
  });

  await check(`${name}: once: different options are different actions, and a redacted field doesn't make one`, async () => {
    const s = bootOnce((await fresh()).store);
    const t = await s.open();
    assert.equal((await s.post(t, { type: "paid", payload: { slot: "10:00", pin: "1111" }, key: "tap-opts-0001" })).status, 200);
    assert.equal((await s.post(t, { type: "paid", payload: { slot: "11:00" }, key: "tap-opts-0002" })).status, 200);
    // Keys in another order are the same options.
    const again = await s.post(t, { type: "paid", payload: { pin: "2222", slot: "10:00" }, key: "tap-opts-0003" });
    assert.equal(again.json.repeat, true, "the PIN isn't part of what the action is");
    assert.deepEqual(s.charges.map((c) => c.slot), ["10:00", "11:00"]);
    assert.equal((await s.paid()).length, 2);
    // An action without `once` still runs each time it's sent with a new key, and has no operation key.
    assert.equal((await s.post(t, { type: "noted", payload: { text: "hi" }, key: "tap-note-0001" })).status, 200);
    assert.equal((await s.post(t, { type: "noted", payload: { text: "hi" }, key: "tap-note-0002" })).status, 200);
    assert.deepEqual(s.notes, [undefined, undefined]);
  });

  await check(`${name}: once: a handler that threw runs again on the next send, with the same operation key`, async () => {
    const s = bootOnce((await fresh()).store);
    const t = await s.open();
    s.behave.fail = true;
    const log = console.error;
    console.error = () => {}; // the failure is logged: expected here
    const failed = await s.post(t, { type: "paid", payload: { slot: "10:00" }, key: "tap-fail-0001" }).finally(() => (console.error = log));
    assert.equal(failed.status, 502);
    s.behave.fail = false;
    // After a reload: a new key.
    const retried = await s.post(t, { type: "paid", payload: { slot: "10:00" }, key: "tap-fail-0002" });
    assert.equal(retried.status, 200);
    assert.notEqual(retried.json.repeat, true);
    assert.equal(s.charges.length, 2, "it ran again");
    const [a, b] = s.charges.map((c) => c.operationKey);
    assert.ok(a && /^[A-Za-z0-9_-]{22}$/.test(a), `an operation key the payments API takes, got ${a}`);
    assert.equal(a, b, "the same operation key, so the payments API dedupes it");
    assert.equal((await s.paid()).length, 1);
    // Another link with the same options is another operation.
    const other = await s.open("A-2");
    assert.equal((await s.post(other, { type: "paid", payload: { slot: "10:00" } })).status, 200);
    assert.notEqual(s.charges[2]!.operationKey, a, "operation keys are unique across links");
    // The key doesn't give the session away.
    assert.ok(!a.includes((await s.ui.events("c1"))[0]!.sessionId));
  });

  await check(`${name}: once: two instances paying at once run it once; the other is in progress, then a repeat`, async () => {
    const { store, another } = await fresh();
    const a = bootOnce(store);
    const b = bootOnce(another());
    const t = await a.open();
    let go!: () => void;
    a.behave.hang = b.behave.hang = new Promise((r) => (go = r));
    const first = a.post(t, { type: "paid", payload: { slot: "10:00" }, key: "tap-inst-0001" });
    await until(() => a.charges.length === 1);
    const second = await b.post(t, { type: "paid", payload: { slot: "10:00" }, key: "tap-inst-0002" });
    assert.equal(second.status, 409, "the other tab is told it's still being processed");
    go();
    assert.equal((await first).status, 200);
    const later = await b.post(t, { type: "paid", payload: { slot: "10:00" }, key: "tap-inst-0003" });
    assert.equal(later.json.repeat, true);
    assert.equal(a.charges.length + b.charges.length, 1, "charged once");
    assert.equal((await a.paid()).length, 1);
  });

  await check(`${name}, store without claims: once: a send after the action finished runs nothing again`, async () => {
    const s = bootOnce(without((await fresh()).store, "claimEventKey", "finishEventKey", "releaseEventKey"));
    const t = await s.open();
    assert.equal((await s.post(t, { type: "paid", payload: { slot: "10:00" } })).status, 200);
    const again = await s.post(t, { type: "paid", payload: { slot: "10:00" }, key: "tap-nocl-0002" });
    assert.equal(again.json.repeat, true);
    assert.equal(s.charges.length, 1);
    assert.equal((await s.paid()).length, 1);
  });
}

/** A screen that takes one photo, on a store whose `putFile` can be made to fail or hang. */
const photoSlot = defineSurface({
  name: "photo_slot",
  description: "Takes one photo.",
  input: z.object({}),
  data: z.object({}),
  events: {
    done: event(z.object({}), { describe: () => "Done" }),
    // A draft step: the user can still take the photo back. And the same photo handed over for good (UIC-59).
    photo_drafted: event(z.object({ photo: z.string() }), { describe: () => "Picked a photo", files: ["photo"] }),
    photo_sent: event(z.object({ photo: z.string() }), { describe: () => "Sent the photo", files: ["photo"], keepFiles: true, reasons: ["blurry"] }),
    id_sent: event(z.object({ id_photo: z.string() }), { describe: () => "Sent their ID", files: ["id_photo"], redact: ["id_photo"], keepFiles: true }),
  },
  files: { photo: { accept: ["image/*"], maxBytes: 10_000, maxFiles: 1 }, photos: { accept: ["image/*"], maxBytes: 10_000, maxFiles: 6 }, receipt: { accept: ["application/pdf"], maxBytes: 10_000, maxFiles: 1 } },
});
// The smallest real PNG header: uploads are checked against their bytes, not their declared type.
const pngBytes = () => new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 13, 0x49, 0x48, 0x44, 0x52]);

function bootUploads(inner: UiStore, more: Partial<UiCallingOptions> = {}) {
  const behave = { fail: false, hang: undefined as Promise<void> | undefined, hangAfterPut: undefined as Promise<void> | undefined, failFinish: false, puts: 0, send: "ok" as "ok" | "refuse" | "fail" | "unchanged", sends: 0, listEvents: 0 };
  const store = new Proxy(inner, {
    get(target, prop, receiver) {
      if (prop === "putFile") {
        return async (...args: Parameters<NonNullable<UiStore["putFile"]>>) => {
          behave.puts++;
          if (behave.hang) await behave.hang;
          if (behave.fail) throw new Error("connection reset");
          await target.putFile!(...args);
          if (behave.hangAfterPut) await behave.hangAfterPut;
        };
      }
      if (prop === "listEvents") {
        return async (...args: Parameters<UiStore["listEvents"]>) => {
          behave.listEvents++;
          return target.listEvents(...args);
        };
      }
      if (prop === "finishEventKey") {
        return async (...args: Parameters<NonNullable<UiStore["finishEventKey"]>>) => {
          if (behave.failFinish) throw new Error("connection reset");
          return target.finishEventKey!(...args);
        };
      }
      const v = Reflect.get(target, prop, receiver);
      return typeof v === "function" ? v.bind(target) : v;
    },
  });
  const ui = createUiCalling({ baseUrl: "https://ui.example.com", store, surfaces: [implement(photoSlot, {
          resolve: async () => ({}),
          summarize: () => "A photo.",
          on: {
            photo_sent: async (_p, ctx) => {
              behave.sends++;
              if (behave.send === "unchanged") return ctx.unchanged();
              if (behave.send === "refuse") throw new SurfaceError("blurry", "Too blurry to read");
              if (behave.send === "fail") throw new Error("claims API down");
              return {};
            },
          },
        })], ...more });
  const handler = uiCallingHandler(ui);
  // Through the fetch handler, or through the Node handler on a real socket when `origin` is set.
  const upload = async (t: string, key?: string, origin?: string, slot: "photo" | "receipt" = "photo") => {
    const body = new FormData();
    if (slot === "photo") body.append("file", new Blob([pngBytes()], { type: "image/png" }), "photo.png");
    else body.append("file", new Blob(["%PDF-1.7 receipt"], { type: "application/pdf" }), "receipt.pdf");
    if (key !== undefined) body.append("key", key);
    const url = `${origin ?? "https://ui.example.com"}/api/ui/sessions/${t}/files/${slot}`;
    const res = origin ? await fetch(url, { method: "POST", body }) : await handler(new Request(url, { method: "POST", body }));
    return { status: res.status, json: (await res.json()) as any };
  };
  const open = async () => {
    const run = await ui.runTool("show_photo_slot", { locale: "en" }, who);
    assert.ok(run.ok && !run.silent);
    return run.link.url.split("/s/")[1];
  };
  const stored = async () => (await inner.listFiles!((await inner.listSessions!({}))[0].id)).length;
  const photo = async (t: string) => (await ui.upload(t, "photos", { name: "p.png", type: "image/png", bytes: pngBytes() })).id;
  const deletable = (t: string, id: string) =>
    ui.deleteFile(t, id).then(
      () => true,
      (err: { code?: string }) => (err.code === "not_found" ? false : Promise.reject(err)),
    );
  return { ui, upload, open, behave, stored, photo, deletable };
}

/** A note screen: counts handler runs and wakes, on one runtime per store. */
const noteScreen = defineSurface({
  name: "note",
  description: "Takes a note.",
  input: z.object({}),
  data: z.object({}),
  events: {
    sent: event(z.object({}), { describe: () => "Sent a note", wake: true }),
    step: event(z.object({}), { describe: () => "Took a step" }),
  },
  files: { photos: { accept: ["image/*"], maxBytes: 10_000, maxFiles: 3 } },
});

function bootLimits(stores: UiStore[], more: Partial<UiCallingOptions> = {}) {
  const seen = { runs: 0, wakes: 0 };
  const behave = { loads: true, partial: undefined as unknown, run: async (_ctx: SurfaceContext): Promise<unknown> => sleep(5) };
  const uis = stores.map((store) =>
    createUiCalling({
      baseUrl: "https://ui.example.com",
      store,
      onEvent: (e) => void (e.wake && seen.wakes++),
      surfaces: [
        implement(noteScreen, {
          resolve: async (_input, ctx) => {
            if (behave.partial) await ctx.reportError(behave.partial);
            if (!behave.loads) throw new SurfaceError("orders_down", "Orders are down");
            return {};
          },
          summarize: () => "A note.",
          on: {
            sent: async () => void (await sleep(5)),
            step: async (_p, ctx) => {
              seen.runs++;
              return (await behave.run(ctx)) as never;
            },
          },
        }),
      ],
      ...more,
    }),
  );
  const ended = (p: Promise<unknown>) => p.then(() => "ok", (e: { code?: string; reason?: string; message: string }) => e.reason ?? e.code ?? e.message);
  const at = (i: number) => uis[i % uis.length]!;
  return {
    ui: uis[0]!,
    seen,
    behave,
    emit: (t: string, type: string, i = 0, key?: string, payload: unknown = {}) => ended(at(i).emit(t, type, payload, { key })),
    open: (t: string, i = 0) => ended(at(i).open(t)),
    upload: (t: string, i = 0, key?: string) => ended(at(i).upload(t, "photos", { name: "p.png", type: "image/png", bytes: pngBytes(), key })),
    link: async () => {
      const run = await uis[0]!.runTool("show_note", { locale: "en" }, who);
      assert.ok(run.ok && !run.silent);
      const t = run.link.url.split("/s/")[1]!;
      for (const ui of uis) await ui.open(t);
      return { t, id: run.link.sessionId };
    },
  };
}

/** Coming and going, and a screen whose data is down, don't use up the link's events (UIC-109). */
async function churnScenarios(name: string, fresh: Fresh) {
  await check(`${name}: after 1,000 tab switches an action still runs, and the agent reads that they're back`, async () => {
    const { store, another } = await fresh();
    const s = bootLimits([store, another()]);
    const { t, id } = await s.link();
    assert.equal(await s.emit(t, "opened"), "ok");
    // A hidden tab sends `left`, a visible one `opened` (stored as `returned`), from any instance.
    for (let i = 0; i < 1000; i += 10) {
      const both = await burst(10, async (j) => `${await s.emit(t, "left", i + j)}/${await s.emit(t, "opened", i + j + 1)}`);
      assert.deepEqual(both, { "ok/ok": 10 }, "never refused: the screen isn't told anything went wrong");
    }
    assert.equal(await s.emit(t, "step"), "ok", "a real action isn't refused with too_many_events");
    assert.equal(s.seen.runs, 1);
    const events = await s.ui.store.listEvents({ sessionId: id });
    assert.ok(events.length < 200, `comings and goings stop being recorded (${events.length} stored)`);
    const lifecycle = events.filter((e) => e.kind === "lifecycle");
    assert.equal(lifecycle.at(-1)!.type, "returned", "the last one the agent reads says they came back");
  });

  await check(`${name}: on a link that records 100, switching tabs takes at most a fifth of them: 80 actions still run`, async () => {
    const s = bootLimits([(await fresh()).store], { maxEventsPerSession: 100 });
    const { t, id } = await s.link();
    assert.equal(await s.emit(t, "opened"), "ok");
    for (let i = 0; i < 60; i++) assert.deepEqual([await s.emit(t, "left"), await s.emit(t, "opened")], ["ok", "ok"]);
    const lifecycle = (await s.ui.store.listEvents({ sessionId: id })).length;
    assert.ok(lifecycle <= 21, `${lifecycle} lifecycle events stored`);
    assert.deepEqual(await burst(100, (i) => s.emit(t, "step", i), 1), { ok: 100 - lifecycle, too_many_events: lifecycle });
  });

  await check(`${name}: a user who keeps coming back past the cap isn't called abandoned`, async () => {
    // 250 ms between returns against an abandon time of 2 s: the check fails only if one gap passes 2 s, so a runner
    // has to stall for ~1.7 s at once. With 1 s, a stall of ~0.8 s failed it in CI (UIC-161).
    const s = bootLimits([(await fresh()).store], { abandonAfterMs: 2000 });
    const { t, id } = await s.link();
    assert.equal(await s.emit(t, "opened"), "ok");
    for (let i = 0; i < 60; i++) await s.emit(t, "left"), await s.emit(t, "opened");
    // From here no switch is recorded: each return still counts as the user being there, for 1.5 times the abandon time.
    for (let i = 0; i < 12; i++) {
      await sleep(250);
      await s.emit(t, "left");
      await s.emit(t, "opened");
    }
    const events = await s.ui.store.listEvents({ sessionId: id });
    assert.equal(events.filter((e) => e.type === "abandoned").length, 0, "not abandoned while they keep coming back");
    assert.equal(s.seen.wakes, 0);
    // Gone for good: abandoned, as always.
    for (const end = Date.now() + 8000; Date.now() < end && !(await s.ui.store.listEvents({ sessionId: id })).some((e) => e.type === "abandoned"); ) await sleep(50);
    assert.ok((await s.ui.store.listEvents({ sessionId: id })).some((e) => e.type === "abandoned"), "abandoned once they stop coming back");
  });

  await check(`${name}: a return that lands while abandon is being recorded is read after it, not lost before it (UIC-180)`, async () => {
    const inner = (await fresh()).store;
    // The check has decided and is moving the screen to abandoned: hold the move while the user comes back.
    let comeBack: (() => Promise<unknown>) | undefined;
    let back: Promise<unknown> | undefined;
    const store = new Proxy(inner, {
      get(target, prop) {
        const v = Reflect.get(target, prop, target);
        if (prop === "updateSessionIf") {
          return async (id: string, from: string, patch: Record<string, unknown>) => {
            if (patch.status === "abandoned" && comeBack) {
              back = comeBack();
              comeBack = undefined;
              await back;
            }
            return target.updateSessionIf!(id, from as never, patch);
          };
        }
        return typeof v === "function" ? v.bind(target) : v;
      },
    }) as UiStore;
    // A cap of 2 comings and goings: a left, then the first open, and it's reached. The next return isn't recorded.
    const s = bootLimits([store], { maxEventsPerSession: 10, abandonAfterMs: 200, abandonTimers: false });
    const { t, id } = await s.link();
    assert.equal(await s.emit(t, "left"), "ok");
    assert.equal(await s.emit(t, "opened"), "ok");
    await sleep(300);
    comeBack = () => s.emit(t, "opened");
    assert.equal((await s.ui.sweep()).abandoned, 1);
    assert.ok(back, "the return came in while abandon was being recorded");
    await back;
    const lifecycle = (await s.ui.store.listEvents({ sessionId: id })).filter((e) => e.kind === "lifecycle").map((e) => e.type);
    assert.equal(lifecycle.at(-1), "returned", `the last thing the agent reads is that they're back (${lifecycle.join(", ")})`);
    assert.equal(s.seen.wakes, 0, "nor is the agent woken to hear they left");
  });

  await check(`${name}: on a link with no events left, a return after abandoned is still recorded (UIC-180)`, async () => {
    // A few ms per store call, so the burst below overlaps as it would over a network.
    const s = bootLimits([slow((await fresh()).store)], { maxEventsPerSession: 10, abandonAfterMs: 200, abandonTimers: false });
    const { t, id } = await s.link();
    assert.equal(await s.emit(t, "opened"), "ok");
    for (let i = 0; i < 9; i++) assert.equal(await s.emit(t, "step"), "ok");
    await sleep(300);
    assert.equal((await s.ui.sweep()).abandoned, 1);
    // Many at once (tabs, or a script holding the link): one is recorded, the cap holds for the rest.
    assert.deepEqual(await burst(20, () => s.emit(t, "opened")), { ok: 20 }, "not refused");
    const lifecycle = (await s.ui.store.listEvents({ sessionId: id })).filter((e) => e.kind === "lifecycle").map((e) => e.type);
    assert.deepEqual(lifecycle.slice(-2), ["abandoned", "returned"], "the agent reads that they came back");
    assert.equal(lifecycle.filter((x) => x === "returned").length, 1, `once (${lifecycle.join(", ")})`);
    // Once: further comings and goings on the full link aren't recorded.
    for (let i = 0; i < 3; i++) assert.deepEqual([await s.emit(t, "left"), await s.emit(t, "opened")], ["ok", "ok"]);
    assert.equal((await s.ui.store.listEvents({ sessionId: id })).filter((e) => e.type === "returned").length, 1);
  });

  await check(`${name}: on a link with no events left, coming back still keeps the user from being called abandoned`, async () => {
    // As above: 250 ms between returns, 2 s to abandon, for 1.5 times the abandon time.
    const s = bootLimits([(await fresh()).store], { maxEventsPerSession: 10, abandonAfterMs: 2000 });
    const { t, id } = await s.link();
    assert.equal(await s.emit(t, "opened"), "ok");
    for (let i = 0; i < 9; i++) assert.equal(await s.emit(t, "step"), "ok");
    for (let i = 0; i < 12; i++) {
      await sleep(250);
      assert.deepEqual([await s.emit(t, "left"), await s.emit(t, "opened")], ["ok", "ok"], "not refused");
    }
    assert.equal((await s.ui.store.listEvents({ sessionId: id })).filter((e) => e.type === "abandoned").length, 0);
  });

  await check(`${name}: a load that fails again after the screen worked is recorded again`, async () => {
    const s = bootLimits([(await fresh()).store]);
    const { t, id } = await s.link();
    s.behave.loads = false;
    assert.equal(await s.open(t), "orders_down");
    assert.equal(await s.open(t), "orders_down");
    s.behave.loads = true;
    assert.equal(await s.emit(t, "opened"), "ok");
    assert.equal(await s.emit(t, "step"), "ok");
    s.behave.loads = false;
    assert.equal(await s.open(t), "orders_down");
    assert.equal(await s.open(t), "orders_down");
    const types = (await s.ui.store.listEvents({ sessionId: id })).map((e) => e.type);
    assert.deepEqual(types, ["error", "opened", "step", "error"]);
  });

  await check(`${name}: a screen that can't load, reloaded 50 times, records its error once per code, and an action still runs`, async () => {
    const s = bootLimits([(await fresh()).store], { maxEventsPerSession: 20 });
    const { t, id } = await s.link();
    s.behave.loads = false;
    for (let i = 0; i < 50; i++) assert.equal(await s.open(t), "orders_down");
    s.behave.loads = true;
    assert.equal(await s.emit(t, "step"), "ok");
    const errors = (await s.ui.store.listEvents({ sessionId: id })).filter((e) => e.kind === "error");
    assert.equal(errors.length, 1);
    assert.equal(s.seen.wakes, 1);
  });
}

/** A deploy that removes a surface while links to it still work (UIC-134). */
async function removedSurfaceScenarios(name: string, fresh: Fresh) {
  await check(`${name}: a live link to a surface the next deploy removed answers expired (surface_removed), not 500; a new one, retryable while a deploy rolls out`, async () => {
    const { store, another } = await fresh();
    const before = createUiCalling({
      baseUrl: "https://ui.example.com",
      store,
      surfaces: [implement(booking, { resolve: async ({ slot }) => ({ slot, booked: 0 }), summarize: () => "A booking." })],
    });
    const run = await before.runTool("show_booking", { slot: "10:00", locale: "en" }, who);
    assert.ok(run.ok && !run.silent);
    const t = run.link.url.split("/s/")[1]!;
    // The new deploy has other surfaces, not this one.
    const after = createUiCalling({
      baseUrl: "https://ui.example.com",
      store: another(),
      surfaces: [
        implement(caseFile, {
          resolve: async ({ caseId }) => ({ caseId, invoice: null, amount: null, request: null, priority: "normal", confirmed: false }),
          summarize: () => "A case.",
        }),
      ],
    });
    const handler = uiCallingHandler(after);
    const send = (method: string, path: string, body?: unknown) =>
      handler(
        new Request(`https://ui.example.com/api/ui/sessions/${t}${path}`, {
          method,
          headers: { "Content-Type": "application/json" },
          ...(body ? { body: JSON.stringify(body) } : {}),
        }),
      );
    // Just created: an instance without the surface yet, while a deploy that adds it rolls out. Try again.
    const first = await send("GET", "");
    const young = (await first.json()) as { error?: string; reason?: string; retryable?: boolean };
    assert.equal(first.status, 502);
    assert.deepEqual([young.error, young.reason, young.retryable], ["upstream_error", "surface_unavailable", true]);
    // Older than any rollout: the surface is gone.
    const [session] = await store.listSessions!({ conversationId: who.conversationId });
    await store.updateSession(session!.id, { createdAt: new Date(Date.now() - 20 * 60_000).toISOString() });
    for (const [method, path, body] of [
      ["GET", "", undefined],
      ["POST", "/events", { type: "booked", payload: { seats: 1 } }],
      ["POST", "/events", { type: "opened" }],
      ["GET", "/live?after=0", undefined],
    ] as const) {
      const res = await handler(
        new Request(`https://ui.example.com/api/ui/sessions/${t}${path}`, {
          method,
          headers: { "Content-Type": "application/json" },
          ...(body ? { body: JSON.stringify(body) } : {}),
        }),
      );
      const json = (await res.json()) as { error?: string; reason?: string };
      assert.equal(res.status, 410, `${method} ${path || "/"}`);
      assert.equal(json.error, "expired", `${method} ${path || "/"}`);
      assert.equal(json.reason, "surface_removed", `${method} ${path || "/"}`);
    }
  });
}

/** A link bound to the device that opened it, served by two instances that share the store. */
async function deviceScenarios(name: string, fresh: Fresh) {
  await check(`${name}: a bound link's first loads on two instances at once hand out one device secret, not two`, async () => {
    const bound = defineSurface({ ...caseFile, name: "bound", bindToDevice: true });
    const boot = (store: UiStore) => {
      const ui = createUiCalling({
        baseUrl: "https://ui.example.com",
        store,
        deviceClaimGraceMs: 100, // the double load's grace, short: what's checked is the browser coming back after it
        surfaces: [
          implement(bound, {
            resolve: async ({ caseId }) => ({ caseId, invoice: null, amount: null, request: null, priority: "normal", confirmed: false }),
            summarize: () => "A case.",
          }),
        ],
      });
      const handler = uiCallingHandler(ui);
      const get = async (t: string, cookie?: string) => {
        const res = await handler(new Request(`https://ui.example.com/api/ui/sessions/${t}`, { headers: cookie ? { cookie } : {} }));
        await res.body?.cancel();
        return { status: res.status, cookie: res.headers.get("set-cookie")?.split(";")[0] };
      };
      return { ui, get };
    };
    const { store, another } = await fresh();
    for (let i = 0; i < 10; i++) {
      const [a, b] = [boot(store), boot(another())];
      const run = await a.ui.runTool("show_bound", { caseId: `K-${i}`, locale: "en" }, who);
      assert.ok(run.ok && !run.silent);
      const t = run.link.url.split("/s/")[1]!;
      // The page loads twice at once (a quick reload, React's dev mode), and the load balancer sends each load to
      // another instance. The browser keeps whichever cookie it got last.
      const loads = await Promise.all([a.get(t), b.get(t)]);
      const cookies = [...new Set(loads.map((l) => l.cookie).filter((c): c is string => Boolean(c)))];
      assert.ok(cookies.length >= 1, `link ${i}: one of the loads binds the link`);
      assert.ok(cookies.length <= 1, `link ${i}: both loads that got a cookie got the same one`);
      await sleep(150);
      for (const cookie of cookies) {
        assert.equal((await a.get(t, cookie)).status, 200, `link ${i}: a cookie the server handed out lets that browser back in`);
      }
    }
  });
}

/** One rule for abandon, whichever path finds it: a timer, a restart or `ui.sweep()`, link expired or not (UIC-107). */
async function abandonScenarios(name: string, fresh: Fresh) {
  const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));
  /** Until a link has expired: for checks that need it to, with a lifetime a stalled runner doesn't reach first (UIC-169). */
  const untilExpired = (expiresAt: string) => wait(Math.max(0, Date.parse(expiresAt) - Date.now()) + 60);
  // The link lives 300 ms, so sweep() and the restart run on an expired one: a daily cron always would.
  const options = (more: Partial<UiCallingOptions> = {}): Partial<UiCallingOptions> => ({ abandonAfterMs: 50, ttlSeconds: 0.3, ...more });
  /** Until `ok`, for at most 3 s: a fresh connection pool can be slow on CI. */
  const until = async <T>(read: () => Promise<T>, ok: (v: T) => boolean) => {
    let v = await read();
    for (const end = Date.now() + 3000; !ok(v) && Date.now() < end; v = await read()) await wait(20);
    return v;
  };
  const abandonedOf = async (ui: ReturnType<typeof bootLive>["ui"], conversationId: string) =>
    (await ui.events(conversationId)).filter((e) => e.type === "abandoned").map((e) => ({ wake: e.wake, late: (e.payload as { late?: boolean }).late === true }));

  // UIC-151: the agent must never hear "they left partway" about someone who finished, or was finishing.
  await check(`${name}: a screen whose action is still running when the abandon time passes isn't abandoned`, async () => {
    const s = bootLive((await fresh()).store, options({ ttlSeconds: 60 }));
    const { token } = await s.link("abandon-acting");
    await s.ui.emit(token, "opened", {});
    await wait(20);
    let release!: () => void;
    s.behave.hang = new Promise<void>((r) => (release = r));
    const confirming = s.ui.emit(token, "confirmed", {});
    await wait(80); // idle since the open for longer than abandonAfterMs, but the user is acting
    assert.equal((await s.ui.sweep()).abandoned, 0, "the action started before the abandon time");
    release();
    await confirming;
    await wait(80);
    assert.equal((await s.ui.sweep()).abandoned, 0, "they finished");
    assert.deepEqual((await s.ui.events("abandon-acting")).map((e) => e.type), ["opened", "confirmed"]);
  });

  await check(`${name}: a long action still running after a short one ended keeps the screen from being abandoned`, async () => {
    const s = bootLive((await fresh()).store, options({ ttlSeconds: 60 }));
    const { token } = await s.link("abandon-overlap");
    await s.ui.emit(token, "opened", {});
    let release!: () => void;
    s.behave.hang = new Promise<void>((r) => (release = r));
    const long = s.ui.emit(token, "confirmed", {});
    await wait(10);
    await s.ui.emit(token, "amount_corrected", { amount: 12 }); // starts after the long one, ends first
    await wait(80);
    assert.equal((await s.ui.sweep()).abandoned, 0, "the long action is still running");
    release();
    await long;
    assert.ok(!(await s.ui.events("abandon-overlap")).some((e) => e.type === "abandoned"));
  });

  await check(`${name}: a completed that arrives while the abandon is being written is recorded after it, never before`, async () => {
    // The abandon's write takes a while (a slow pool, a stalled event loop): `completed` must wait for it.
    const inner = (await fresh()).store;
    const store = new Proxy(inner, {
      get(target, prop) {
        const v = Reflect.get(target, prop, target);
        if (prop !== "appendEvent") return typeof v === "function" ? v.bind(target) : v;
        return async (e: Parameters<typeof target.appendEvent>[0]) => {
          if (e.type === "abandoned") await wait(120);
          return target.appendEvent(e);
        };
      },
    });
    const s = bootLive(store, options({ ttlSeconds: 60 }));
    const { token, sessionId } = await s.link("abandon-slow-write");
    await s.ui.emit(token, "opened", {});
    await wait(60);
    await Promise.all([s.ui.sweep(), wait(30).then(() => s.ui.emit(token, "completed", {}))]);
    const types = (await s.ui.events("abandon-slow-write")).map((e) => e.type);
    assert.ok(!types.includes("abandoned") || types.indexOf("abandoned") < types.indexOf("completed"), types.join(", "));
    assert.equal((await store.getSession(sessionId))?.status, "completed");
  });

  await check(`${name}: a finish and an abandon check at the same moment never leave "abandoned" after the finish, or a finished screen abandoned`, async () => {
    for (const [how, store] of [["", (await fresh()).store], [" (no updateSessionIf)", without(slow((await fresh()).store), "updateSessionIf")]] as const) {
      const s = bootLive(store, options({ ttlSeconds: 60 }));
      for (let i = 0; i < 8; i++) {
        for (const finish of ["confirmed", "completed"] as const) {
          const id = `abandon-race-${finish}-${i}`;
          const { token, sessionId } = await s.link(id);
          await s.ui.emit(token, "opened", {});
          await wait(45 + (i % 4) * 3); // the finish lands just before, at or just after the abandon time
          // A step at the same moment too: it mustn't leave a finished screen anything but completed.
          await Promise.all([s.ui.sweep(), s.ui.emit(token, finish, {}), s.ui.emit(token, "amount_corrected", { amount: i }).catch(() => undefined)]);
          const types = (await s.ui.events(id)).map((e) => e.type);
          const at = types.indexOf("abandoned");
          if (at >= 0) assert.ok(at < types.indexOf(finish), `${how} ${id}: ${types.join(", ")}`);
          if (finish === "completed") assert.equal((await store.getSession(sessionId))?.status, "completed", `${how} ${id}: ${types.join(", ")}`);
        }
      }
    }
  });

  await check(`${name}: an abandon is recorded and wakes the agent the same way from a timer and from sweep(), even after the link expired`, async () => {
    // One after the other: on PGlite, fresh() empties the one database.
    // Links last 1.5 s, not 0.3: opened right after they're made, they must still be valid on a runner that stalls. The
    // timer fires 50 ms after opening, before the link expires; sweep() is the path that finds it after expiry.
    const timer = bootLive((await fresh()).store, options({ abandonTimers: true, ttlSeconds: 1.5 }));
    const { token: t1, expiresAt: e1 } = await timer.link("abandon-timer");
    await timer.ui.emit(t1, "opened");
    await untilExpired(e1);
    const byTimer = await until(() => abandonedOf(timer.ui, "abandon-timer"), (a) => a.length > 0);
    const swept = bootLive((await fresh()).store, options({ ttlSeconds: 1.5 }));
    const { token: t2, expiresAt: e2 } = await swept.link("abandon-sweep");
    await swept.ui.emit(t2, "opened");
    await untilExpired(e2);
    assert.equal((await swept.ui.sweep()).abandoned, 1, "sweep() finds the expired screen");
    assert.deepEqual(await abandonedOf(swept.ui, "abandon-sweep"), [{ wake: true, late: false }]);
    assert.deepEqual(byTimer, await abandonedOf(swept.ui, "abandon-sweep"), "both paths agree");
    assert.equal((await swept.ui.sweep()).abandoned, 0, "once");
  });

  await check(`${name}: a screen left open before a restart is abandoned after it, even if its link expired meanwhile`, async () => {
    const { store, another } = await fresh();
    const before = bootLive(store, options({ ttlSeconds: 1.5 })); // opened right after it's made, on a runner that may stall (UIC-169)
    const { token, expiresAt } = await before.link("abandon-restart");
    await before.ui.emit(token, "opened");
    await untilExpired(expiresAt); // the process was down: the link expired and the abandon time passed
    const after = bootLive(another(), options({ abandonTimers: true }));
    await after.ui.ready;
    assert.deepEqual(await until(() => abandonedOf(after.ui, "abandon-restart"), (a) => a.length > 0), [{ wake: true, late: false }]);
  });

  /** The store, with `method` throwing on its next `n` calls once `armed` is set (UIC-108). */
  const failing = (store: UiStore, method: "getSession" | "listSessions", n = 1) => {
    const state = { armed: false, left: n, failed: 0, firstArg: undefined as unknown };
    const proxied = new Proxy(store, {
      get: (t, p) => {
        const v = Reflect.get(t, p, t);
        if (typeof v !== "function") return v;
        if (p !== method) return v.bind(t);
        return (...args: unknown[]) => {
          if (state.armed && state.left > 0) {
            state.left--;
            if (!state.failed++) state.firstArg = args[0];
            return Promise.reject(new Error(`${method} is down for a moment`));
          }
          return v.apply(t, args);
        };
      },
    }) as UiStore;
    return Object.assign(state, { store: proxied });
  };
  // The first retry comes about a second later: up to 10 s for it, on a slow CI runner.
  const eventually = async <T>(read: () => Promise<T>, ok: (v: T) => boolean) => {
    let v = await read();
    for (const end = Date.now() + 10_000; !ok(v) && Date.now() < end; v = await read()) await wait(50);
    return v;
  };

  await check(`${name}: an abandon check that fails once (the store threw) is tried again, and the abandon is still recorded`, async () => {
    const down = failing((await fresh()).store, "getSession");
    const steps: TraceStep[] = [];
    const s = bootLive(down.store, options({ abandonTimers: true, ttlSeconds: 60, onTrace: (step) => void steps.push(step) }));
    const { token } = await s.link("abandon-retry");
    await s.ui.emit(token, "opened");
    down.armed = true; // the timer's read, 50 ms from now, is the next getSession
    await eventually(async () => down.failed, (n) => n === 1);
    assert.equal(down.failed, 1, "the timer's check hit the failing store");
    assert.ok(
      steps.some((t) => t.step === "event.failed" && t.type === "abandoned" && t.kind === "infrastructure" && t.conversationId === "abandon-retry"),
      "onTrace hears that the check failed",
    );
    assert.deepEqual(await eventually(() => abandonedOf(s.ui, "abandon-retry"), (a) => a.length > 0), [{ wake: true, late: false }]);
  });

  await check(`${name}: a restart whose first read of open screens fails tries again, and still abandons them`, async () => {
    const { store, another } = await fresh();
    const before = bootLive(store, options({ ttlSeconds: 60 }));
    const { token } = await before.link("abandon-restore-retry");
    await before.ui.emit(token, "opened");
    await wait(100);
    const down = failing(another(), "listSessions");
    down.armed = true;
    const after = bootLive(down.store, options({ abandonTimers: true, ttlSeconds: 60 }));
    await after.ui.ready; // resolves after the first attempt, failed or not: a request never waits on it
    assert.equal(down.failed, 1, "the restore's read failed");
    assert.deepEqual(await eventually(() => abandonedOf(after.ui, "abandon-restore-retry"), (a) => a.length > 0), [{ wake: true, late: false }]);
  });

  await check(`${name}: after a restart, a screen past its abandon time whose check fails once is tried again, with the ones after it`, async () => {
    const { store, another } = await fresh();
    const before = bootLive(store, options({ ttlSeconds: 60 }));
    for (const id of ["due-retry-a", "due-retry-b"]) await before.ui.emit((await before.link(id)).token, "opened");
    await wait(100);
    const down = failing(another(), "getSession");
    down.armed = true; // the first overdue screen's check fails; the second waits behind it
    const after = bootLive(down.store, options({ abandonTimers: true, ttlSeconds: 60 }));
    await after.ui.ready;
    for (const id of ["due-retry-a", "due-retry-b"]) {
      assert.deepEqual(await eventually(() => abandonedOf(after.ui, id), (a) => a.length > 0), [{ wake: true, late: false }], id);
    }
    assert.equal(down.failed, 1);
    // One queue: the second waited for the first instead of going ahead, so after an outage they don't all come back at once.
    const abandonedAt = async (conversationId: string) => (await after.ui.events(conversationId)).find((e) => e.type === "abandoned")!;
    const [a, b] = await Promise.all(["due-retry-a", "due-retry-b"].map(abandonedAt));
    const [failed, other] = a!.sessionId === down.firstArg ? [a!, b!] : [b!, a!];
    assert.equal(failed.sessionId, down.firstArg, "the failed check was one of the two screens'");
    assert.ok(Date.parse(failed.at) <= Date.parse(other.at), "the screen after the failed one waited for it");
  });

  await check(`${name}: after a restart, screens already past their abandon time are checked one at a time, not all at once`, async () => {
    const { store, another } = await fresh();
    const before = bootLive(store, options({ ttlSeconds: 1.5 })); // each opened right after it's made (UIC-169)
    let last = "";
    for (let i = 0; i < 8; i++) {
      const { token, expiresAt } = await before.link(`backlog-${i}`);
      await before.ui.emit(token, "opened");
      last = expiresAt;
    }
    await untilExpired(last);
    let running = 0;
    let most = 0;
    const counted = new Proxy(slow(another(), 10), {
      get: (t, p) => {
        const v = Reflect.get(t, p, t);
        // Event reads: the whole log, or one lookup where the store has findEvent.
        if ((p !== "listEvents" && p !== "findEvent") || typeof v !== "function") return typeof v === "function" ? v.bind(t) : v;
        return async (...args: unknown[]) => {
          most = Math.max(most, ++running);
          try {
            return await v.apply(t, args);
          } finally {
            running--;
          }
        };
      },
    }) as UiStore;
    const after = bootLive(counted, options({ abandonTimers: true }));
    await after.ui.ready;
    // Polled through listSessions: event reads are what's being counted.
    // One check is about 15 store calls of 20 ms on this store, so the eight take about 2.5 s, on CI too: 3 s left
    // no margin for a stalled runner (UIC-190). A screen left unchecked still fails, after 10 s.
    const gone = await eventually(async () => (await counted.listSessions!({ status: "abandoned" })).length, (n) => n === 8);
    assert.equal(gone, 8, "all eight are abandoned");
    assert.equal(most, 1, "the store isn't hit by every check at once");
  });

  await check(`${name}: a store without findEvent reads a screen's events once per abandon check, and gets the same answer`, async () => {
    let reads = 0;
    const plain = new Proxy((await fresh()).store, {
      get: (t, p) => {
        if (p === "findEvent") return undefined;
        const v = Reflect.get(t, p, t);
        if (typeof v !== "function") return v;
        return p === "listEvents" ? (...args: unknown[]) => (reads++, v.apply(t, args)) : v.bind(t);
      },
    }) as UiStore;
    const s = bootLive(plain, options({ ttlSeconds: 60 })); // needs no expiry: a stalled runner mustn't reach it (UIC-169)
    const { token } = await s.link("no-find");
    await s.ui.emit(token, "opened");
    await wait(100);
    reads = 0;
    assert.equal((await s.ui.sweep()).abandoned, 1);
    // Two: once unlocked, and once more under the lock because the abandon was due (UIC-151). Never one per question.
    assert.equal(reads, 2, "one read of the log per pass, however many questions the check asks");
    assert.deepEqual(await abandonedOf(s.ui, "no-find"), [{ wake: true, late: false }]);
  });

  await check(`${name}: an expired link the user finished is read once by sweep(), not on every run`, async () => {
    let reads = 0;
    const counted = new Proxy((await fresh()).store, {
      get: (t, p) => {
        const v = Reflect.get(t, p, t);
        if (typeof v !== "function") return v;
        // Event reads: the whole log, or one lookup where the store has findEvent.
        return p === "listEvents" || p === "findEvent" ? (...args: unknown[]) => (reads++, v.apply(t, args)) : v.bind(t);
      },
    }) as UiStore;
    // Links last 1.5 s, not 0.3: each is opened and finished right after it's made, on a runner that may stall.
    const s = bootLive(counted, options({ ttlSeconds: 1.5 }));
    let last = "";
    for (let i = 0; i < 3; i++) {
      const { token, expiresAt } = await s.link(`done-${i}`);
      await s.ui.emit(token, "opened");
      await s.ui.emit(token, "confirmed", {}); // finished, never completed: it stays `opened`
      last = expiresAt;
    }
    await untilExpired(last);
    assert.equal((await s.ui.sweep()).abandoned, 0);
    reads = 0;
    assert.equal((await s.ui.sweep()).abandoned, 0);
    assert.equal(reads, 0, "nothing can change on an expired link: settled after the first look");
  });

  await check(`${name}: a screen whose surface a later deploy removed is never judged abandoned: its contract is unknown`, async () => {
    const { store, another } = await fresh();
    const before = bootLive(store, options({ ttlSeconds: 1.5 })); // opened right after it's made (UIC-169)
    const { token, expiresAt } = await before.link("removed-surface");
    await before.ui.emit(token, "opened");
    await before.ui.emit(token, "confirmed", {}); // finished, never completed
    await untilExpired(expiresAt);
    // Another surface keeps abandon on, so the restart path runs too.
    const note = defineSurface({ name: "note", description: "A note", input: z.object({}), data: z.object({}), events: {} });
    const after = createUiCalling({ baseUrl: "https://ui.example.com", store: another(), abandonAfterMs: 50, surfaces: [implement(note, { resolve: async () => ({}), summarize: () => "A note." })] });
    await after.ready;
    await wait(100);
    assert.equal((await after.sweep()).abandoned, 0);
    assert.deepEqual((await after.events("removed-surface")).filter((e) => e.type === "abandoned"), []);
  });

  await check(`${name}: an abandon found long after it happened is recorded quietly, so a first sweep doesn't wake every old conversation`, async () => {
    // Links last a minute: a slow runner opening them later than `ttlSeconds: 0.3` found them expired.
    const s = bootLive((await fresh()).store, options({ abandonWakeWithinMs: 100, ttlSeconds: 60 }));
    const woke: string[] = [];
    s.ui.onEvent((e) => void (e.wake && woke.push(e.type)));
    for (const c of ["old-1", "old-2"]) await s.ui.emit((await s.link(c)).token, "opened");
    await wait(300); // idle 50 ms after opening, so it was abandoned 250 ms ago: past the 100 ms window
    assert.equal((await s.ui.sweep()).abandoned, 2);
    assert.deepEqual(await abandonedOf(s.ui, "old-1"), [{ wake: false, late: true }], "the agent reads it on its next turn");
    assert.deepEqual(woke, []);
    const quiet = (await s.ui.events("old-1")).find((e) => e.type === "abandoned")!;
    assert.match(quiet.description, /recorded late/);
    // Read on a later woken turn, beside a new screen they just opened: that stale screen isn't a reason to write.
    const { token } = await s.link("old-1");
    const opened = await s.ui.emit(token, "opened");
    const batch = formatEventsForAgent([quiet, opened.event!], { woken: true });
    assert.doesNotMatch(batch, /reply to them this turn/);
    assert.match(batch, /just opened/);
    assert.throws(() => bootLive(new MemoryStore(), { abandonWakeWithinMs: 0 }), RangeError);
  });
}

/** ui.turn: one agent turn per conversation, and a turn that hangs, nests or loses its lease never blocks it (UIC-99). */
async function turnScenarios(name: string, fresh: Fresh) {
  const boot = (store: UiStore) => createUiCalling({ baseUrl: "https://ui.example.com", store, surfaces: [] });
  const never = () => new Promise<never>(() => {});
  const setups = [
    ["two instances", async () => { const { store, another } = await fresh(); return [boot(store), boot(another())]; }],
    ["store without a lease", async () => {
      const store = without((await fresh()).store, "acquireTurn", "releaseTurn");
      const [a, b] = [boot(store), boot(store)];
      // Each runtime warns once that it serializes turns only within its process: expected here.
      const warn = mock.method(console, "warn", () => {});
      await Promise.all([a, b].map((ui) => ui.turn("c-warm", () => {})));
      warn.mock.restore();
      return [a, b];
    }],
  ] as const;
  for (const [how, uis] of setups) {
    await check(`${name}: a turn that never ends is cut at timeoutMs, its signal aborts, and the next turn runs (${how})`, async () => {
      const [a, b] = await uis();
      let signal: AbortSignal | undefined;
      const hung = a.turn("c-hung", (t) => ((signal = t.signal), never()), { timeoutMs: 100 });
      const next = a.turn("c-hung", (t) => (assert.equal(t.signal.aborted, false), "next"));
      const elsewhere = b.turn("c-hung", () => "elsewhere");
      await assert.rejects(hung, (e: unknown) => e instanceof TurnAbortedError && e.reason === "timeout" && e.conversationId === "c-hung");
      assert.equal(signal?.aborted, true);
      assert.ok(signal?.reason instanceof TurnAbortedError, "the signal says why");
      assert.equal(await next, "next");
      assert.equal(await elsewhere, "elsewhere");
    });

    await check(`${name}: turns queued behind several that hang all run, however long they wait: none is dropped (${how})`, async () => {
      const [a] = await uis();
      const hung = [0, 1, 2].map(() => a.turn("c-queue", never, { timeoutMs: 60, waitMs: 100 }));
      const last = a.turn("c-queue", () => "answered", { waitMs: 100 });
      for (const h of hung) await assert.rejects(h, TurnAbortedError);
      assert.equal(await last, "answered", "it waited about 180 ms behind this instance's turns: waitMs is for other instances");
    });

    await check(`${name}: timeoutMs and waitMs of Infinity mean no limit, not one that fires at once (${how})`, async () => {
      const [a] = await uis();
      const warn = mock.method(process, "emitWarning", () => {});
      try {
        let end!: () => void;
        const first = a.turn("c-inf", () => new Promise<string>((r) => (end = () => r("first"))), { timeoutMs: Infinity });
        const second = a.turn("c-inf", () => "second", { waitMs: Infinity, timeoutMs: 2 ** 40 });
        const longLease = a.turn("c-inf-lease", () => new Promise<string>((r) => setTimeout(() => r("long lease"), 30)), { ttlMs: Infinity });
        const hugeLease = a.turn("c-huge-lease", () => new Promise<string>((r) => setTimeout(() => r("huge lease"), 30)), { ttlMs: 2 ** 32 });
        // The first turn starts once its lease is taken, which a slow runner can take more than 30 ms to do.
        for (const by = Date.now() + 5000; !end; await new Promise((r) => setTimeout(r, 5))) assert.ok(Date.now() < by, "the first turn never started");
        end();
        assert.equal(await first, "first");
        assert.equal(await second, "second");
        assert.equal(await longLease, "long lease");
        assert.equal(await hugeLease, "huge lease");
        assert.equal(warn.mock.callCount(), 0, "no TimeoutOverflowWarning");
      } finally {
        warn.mock.restore();
      }
    });

    await check(`${name}: a turn that awaits a ui.turn of its own conversation is cut at timeoutMs, and the error says why (${how})`, async () => {
      const [a] = await uis();
      const nested = a.turn("c-nest", () => a.turn("c-nest", () => "inner"), { timeoutMs: 100 });
      await assert.rejects(nested, (e: unknown) => e instanceof TurnAbortedError && e.reason === "timeout" && /started inside it/.test(e.message));
      assert.equal(await a.turn("c-nest", () => "free"), "free", "the conversation is free again");
      // Another conversation inside a turn runs at once.
      assert.equal(await a.turn("c-nest2", () => a.turn("c-other", () => "fine")), "fine");
    });

    await check(`${name}: a ui.turn started inside a turn without awaiting it runs after it (${how})`, async () => {
      const [a] = await uis();
      const order: string[] = [];
      let later!: Promise<void>;
      await a.turn("c-follow", async () => {
        later = a.turn("c-follow", () => void order.push("follow-up"));
        await new Promise((r) => setTimeout(r, 20));
        order.push("first");
      });
      await later;
      assert.deepEqual(order, ["first", "follow-up"]);
    });
  }

  await check(`${name}: a turn that loses its lease is aborted, so two turns never run at once (renewal refused)`, async () => {
    const { store, another } = await fresh();
    let refuse = false;
    // Another instance took the lease, e.g. after this process stalled past ttlMs: renewals answer false.
    const stolen = new Proxy(store, { get: (t, p) => (p === "acquireTurn" ? (...args: Parameters<NonNullable<UiStore["acquireTurn"]>>) => (refuse ? Promise.resolve(false) : t.acquireTurn!(...args)) : Reflect.get(t, p, t)) }) as UiStore;
    const [a, b] = [boot(stolen), boot(another())];
    let signal: AbortSignal | undefined;
    const held = a.turn("c-lost", (t) => ((signal = t.signal), (refuse = true), never()), { ttlMs: 90, timeoutMs: 0 });
    await assert.rejects(held, (e: unknown) => e instanceof TurnAbortedError && e.reason === "lease_lost");
    assert.equal(signal?.aborted, true);
    refuse = false;
    assert.equal(await b.turn("c-lost", () => "other instance"), "other instance");
  });

  await check(`${name}: a turn whose lease renewal never answers is stopped before the lease runs out`, async () => {
    const { store, another } = await fresh();
    let hang = false;
    let acquired = 0;
    const stuck = new Proxy(store, {
      get: (t, p) => (p === "acquireTurn" ? (...args: Parameters<NonNullable<UiStore["acquireTurn"]>>) => (hang ? new Promise<boolean>(() => {}) : ((acquired = Date.now()), t.acquireTurn!(...args))) : Reflect.get(t, p, t)),
    }) as UiStore;
    const [a, b] = [boot(stuck), boot(another())];
    let stoppedAt = 0;
    // ttlMs/6 is the margin the turn keeps for a process that stalls (10 s with the default 60 s). 1200 ms leaves
    // 200 ms: a loaded CI runner or a GC pause can stall past the 50 ms that 300 ms would leave.
    const held = a.turn("c-stuck-renew", (t) => ((hang = true), t.signal.addEventListener("abort", () => (stoppedAt = Date.now())), never()), { ttlMs: 1200, timeoutMs: 0 });
    await assert.rejects(held, (e: unknown) => e instanceof TurnAbortedError && e.reason === "lease_lost");
    // The store's lease runs out 1200 ms after it was last taken; the turn stops at 5/6 of that, 1000 ms.
    const after = stoppedAt - acquired;
    assert.ok(after >= 990 && after < 1200, `stopped ${after} ms after the lease was taken: not before 5/6 of it, and before another instance could take it`);
    assert.equal(await b.turn("c-stuck-renew", () => "other", { waitMs: 2000 }), "other");
  });

  await check(`${name}: a slow first acquire doesn't delay the stop past the store's lease`, async () => {
    const { store } = await fresh();
    let calls = 0;
    let sent = 0;
    const late = new Proxy(store, {
      get: (t, p) =>
        p === "acquireTurn"
          ? async (...args: Parameters<NonNullable<UiStore["acquireTurn"]>>) => {
              if (++calls > 1) return new Promise<boolean>(() => {}); // renewals never answer
              sent = Date.now();
              const ok = await t.acquireTurn!(...args);
              await new Promise((r) => setTimeout(r, 400)); // the store took the lease; its answer arrives 400 ms later
              return ok;
            }
          : Reflect.get(t, p, t),
    }) as UiStore;
    await assert.rejects(boot(late).turn("c-slow-first", never, { ttlMs: 1800, timeoutMs: 0 }), TurnAbortedError);
    // 5/6 of ttlMs (1500 ms) after the lease was taken, so it stops before the store's lease runs out (1800 ms): not
    // counted from the acquire's answer, which would stop it at 1900 ms, past the lease. That leaves slow timers 300 ms;
    // with the answer 270 ms late the two were 270 ms apart, too close for a slow CI runner (UIC-147, UIC-157).
    assert.ok(Date.now() - sent < 1800, `stopped ${Date.now() - sent} ms after the lease was taken; it runs out at 1800`);
  });

  await check(`${name}: one renewal that fails or is slow doesn't stop a turn whose lease is still good`, async () => {
    const { store } = await fresh();
    for (const trouble of ["fails", "slow"] as const) {
      let calls = 0;
      const once = new Proxy(store, {
        get: (t, p) =>
          p === "acquireTurn"
            ? async (...args: Parameters<NonNullable<UiStore["acquireTurn"]>>) => {
                // The first renewal (the second call): a transient error, or an answer that takes longer than ttlMs/3.
                // ttlMs 1800 renews every 600 ms and stops 1500 ms after the last renewal that landed was sent: after
                // the one that fails, the next (at 1200 ms) has 300 ms, less the first acquire's own latency, to land:
                // room for a slow runner (UIC-160). The slow one lands after the next two, so a late answer that took
                // the deadline back to when it was sent would stop the turn before it ends.
                if (++calls === 2) {
                  if (trouble === "fails") throw new Error("connection reset");
                  await new Promise((r) => setTimeout(r, 1300));
                }
                return t.acquireTurn!(...args);
              }
            : Reflect.get(t, p, t),
      }) as UiStore;
      const err = mock.method(console, "error", () => {});
      try {
        const ui = boot(once);
        assert.equal(await ui.turn(`c-once-${trouble}`, () => new Promise((r) => setTimeout(() => r("done"), 2400)), { ttlMs: 1800, timeoutMs: 0 }), "done", trouble);
      } finally {
        err.mock.restore();
      }
    }
  });

  await check(`${name}: a renewal that answers after the turn released its lease doesn't leave the lease held`, async () => {
    const { store, another } = await fresh();
    // Its renewals hang, so the turn is stopped and releases its lease; then they land, and would take it again.
    let stall = false;
    const pending: (() => void)[] = [];
    const stalled = new Proxy(store, {
      get: (t, p) =>
        p === "acquireTurn"
          ? (...args: Parameters<NonNullable<UiStore["acquireTurn"]>>) => (stall ? new Promise<boolean>((r) => pending.push(() => void t.acquireTurn!(...args).then(r))) : t.acquireTurn!(...args))
          : Reflect.get(t, p, t),
    }) as UiStore;
    const [a, b] = [boot(stalled), boot(another())];
    await assert.rejects(a.turn("c-late", () => ((stall = true), never()), { ttlMs: 300, timeoutMs: 0 }), TurnAbortedError);
    stall = false;
    for (const land of pending) land();
    await new Promise((r) => setTimeout(r, 30));
    const started = Date.now();
    assert.equal(await b.turn("c-late", () => "next", { waitMs: 2000 }), "next");
    assert.ok(Date.now() - started < 200, `the next turn waited ${Date.now() - started} ms for a lease nobody holds`);
  });

  await check(`${name}: a turn whose lease can't be renewed for ttlMs is aborted (renewal failing)`, async () => {
    const { store } = await fresh();
    let failing = false;
    const flaky = new Proxy(store, { get: (t, p) => (p === "acquireTurn" ? (...args: Parameters<NonNullable<UiStore["acquireTurn"]>>) => (failing ? Promise.reject(new Error("db down")) : t.acquireTurn!(...args)) : Reflect.get(t, p, t)) }) as UiStore;
    const a = boot(flaky);
    const err = mock.method(console, "error", () => {});
    try {
      await assert.rejects(a.turn("c-flaky", () => ((failing = true), never()), { ttlMs: 90, timeoutMs: 0 }), (e: unknown) => e instanceof TurnAbortedError && e.reason === "lease_lost");
    } finally {
      err.mock.restore();
      failing = false;
    }
  });

  await check(`${name}: a turn that ends normally gets a signal that never aborts`, async () => {
    const a = boot((await fresh()).store);
    let signal: AbortSignal | undefined;
    assert.equal(await a.turn("c-ok", (t) => ((signal = t.signal), "done"), { timeoutMs: 50 }), "done");
    await new Promise((r) => setTimeout(r, 80));
    assert.equal(signal?.aborted, false, "the timer stops with the turn");
  });
}

/** What one link may do, whatever arrives at once: wake the agent, record events, upload files (UIC-96). */
async function limitScenarios(name: string, fresh: Fresh) {
  const setups = [
    ["two instances", async () => { const { store, another } = await fresh(); return [slow(store), slow(another())]; }],
    // A custom store with none of the atomic operations, within one instance.
    ["one instance, store without atomic operations", async () => [slow(without(readThenWrite((await fresh()).store), "addToSession", "mergeLive", "claimEventKey", "finishEventKey", "releaseEventKey", "updateSessionIf"))]],
    // And one that counts but can't claim keys: nothing else spaces its requests out.
    ["one instance, store without claims", async () => [slow(without((await fresh()).store, "claimEventKey", "finishEventKey", "releaseEventKey"))]],
  ] as const;
  for (const [how, stores] of setups) {
    for (const every of [0, 2]) {
      const pace = every ? "one after another" : "at once";
      await check(`${name}: 20 actions ${pace} wake the agent 6 times, and all are recorded (${how})`, async () => {
        const s = bootLimits(await stores());
        const { t, id } = await s.link();
        assert.deepEqual(await burst(20, (i) => s.emit(t, "sent", i), every), { ok: 20 });
        assert.equal(s.seen.wakes, 6);
        const events = await s.ui.store.listEvents({ sessionId: id });
        assert.deepEqual([events.length, events.filter((e) => e.wake).length], [20, 6]);
      });

      await check(`${name}: 30 actions ${pace} on a link that records 10 run and record 10 (${how})`, async () => {
        const s = bootLimits(await stores(), { maxEventsPerSession: 10 });
        const { t, id } = await s.link();
        assert.deepEqual(await burst(30, (i) => s.emit(t, "step", i), every), { ok: 10, too_many_events: 20 });
        assert.equal(s.seen.runs, 10, "an action that can't be recorded doesn't run");
        assert.equal((await s.ui.store.listEvents({ sessionId: id })).length, 10);
      });

      await check(`${name}: 12 uploads ${pace} into a slot for 3 store 3 (${how})`, async () => {
        const s = bootLimits(await stores());
        const { t, id } = await s.link();
        assert.deepEqual(await burst(12, (i) => s.upload(t, i, `photo-${1000 + i}`), every), { ok: 3, too_many_files: 9 });
        const files = await s.ui.store.listFiles!(id);
        assert.equal(files.length, 3);
        // Taking one back makes room for one, and only one.
        await s.ui.deleteFile(t, files[0]!.id);
        assert.deepEqual(await burst(6, (i) => s.upload(t, i), every), { ok: 1, too_many_files: 5 });
      });
    }

    await check(`${name}: 20 actions failing at once wake the agent once per code, and the screen's own errors once (${how})`, async () => {
      const s = bootLimits(await stores());
      const { t, id } = await s.link();
      s.behave.run = async () => {
        await sleep(5);
        throw new SurfaceError("api_down", "The API is down");
      };
      assert.deepEqual(await burst(20, (i) => s.emit(t, "step", i)), { api_down: 20 });
      assert.equal(s.seen.wakes, 1);
      assert.deepEqual(await burst(20, (i) => s.emit(t, "error", i, undefined, { source: "client", code: `c${i}`, message: "Broken", retryable: false })), { ok: 20 });
      assert.equal(s.seen.wakes, 2);
      assert.equal((await s.ui.store.listEvents({ sessionId: id })).length, 40);
    });

    await check(`${name}: a screen that fails to load 20 times at once records no more than the link's events (${how})`, async () => {
      const s = bootLimits(await stores(), { maxEventsPerSession: 5 });
      const { t, id } = await s.link();
      s.behave.loads = false;
      assert.deepEqual(await burst(20, (i) => s.open(t, i)), { orders_down: 20 });
      assert.equal((await s.ui.store.listEvents({ sessionId: id })).length, 5);
      assert.equal(s.seen.wakes, 1);
    });

    await check(`${name}: events stored before they were counted still use up the link's (${how})`, async () => {
      const s = bootLimits(await stores(), { maxEventsPerSession: 10 });
      const { t, id } = await s.link();
      const { conversationId, subject } = who;
      for (let i = 0; i < 7; i++) {
        await s.ui.store.appendEvent({ id: `old-${i}-${id}`, sessionId: id, conversationId, subject, surface: "note", type: "step", kind: "domain", payload: {}, description: "Took a step", at: new Date().toISOString(), wake: false });
      }
      assert.deepEqual(await burst(20, (i) => s.emit(t, "step", i), 1), { ok: 3, too_many_events: 17 });
    });

    await check(`${name}: 30 times leaving the screen on a link that records 10 aren't refused, and leave its actions the rest (${how})`, async () => {
      const s = bootLimits(await stores(), { maxEventsPerSession: 10 });
      const { t, id } = await s.link();
      // Sent at once, some get past the cap before it counts them: none is refused, and the link records 10 at most.
      assert.deepEqual(await burst(30, (i) => s.emit(t, "left", i), 2), { ok: 30 });
      assert.ok((await s.ui.store.listEvents({ sessionId: id })).length <= 10);
      // One after another, as a screen sends them, a link of 10 keeps 2 for them and 8 for actions.
      const other = await s.link();
      for (let i = 0; i < 30; i++) assert.equal(await s.emit(other.t, "left", i), "ok");
      assert.equal((await s.ui.store.listEvents({ sessionId: other.id })).length, 2);
      assert.deepEqual(await burst(20, (i) => s.emit(other.t, "step", i), 1), { ok: 8, too_many_events: 12 });
    });

    await check(`${name}: wakes from before they were claimed count for their minute (${how})`, async () => {
      const s = bootLimits(await stores());
      const { t, id } = await s.link();
      const { conversationId, subject } = who;
      for (let i = 0; i < 6; i++) {
        await s.ui.store.appendEvent({ id: `woke-${i}-${id}`, sessionId: id, conversationId, subject, surface: "note", type: "sent", kind: "domain", payload: {}, description: "Sent a note", at: new Date().toISOString(), wake: true });
      }
      assert.deepEqual(await burst(5, (i) => s.emit(t, "sent", i)), { ok: 5 });
      assert.equal(s.seen.wakes, 0);
    });

    await check(`${name}: an error the store couldn't save wakes the agent the next time it happens (${how})`, async () => {
      let down = true;
      const failing = (await stores()).map((inner) => new Proxy(inner, { get: (target, prop) => (prop === "appendEvent" && down ? async () => Promise.reject(new Error("disk full")) : Reflect.get(target, prop, target)) }) as UiStore);
      const s = bootLimits(failing);
      const { t } = await s.link();
      s.behave.run = async () => Promise.reject(new SurfaceError("api_down", "The API is down"));
      assert.equal(await s.emit(t, "step"), "disk full");
      down = false;
      assert.equal(await s.emit(t, "step", 1), "api_down");
      assert.equal(s.seen.wakes, 1);
    });

    await check(`${name}: an action refused while another held the last place runs when that one records nothing (${how})`, async () => {
      const s = bootLimits(await stores(), { maxEventsPerSession: 1 });
      const { t } = await s.link();
      const running = gate();
      const finish = gate();
      s.behave.run = async (ctx) => (running.open(), await finish.opened, ctx.unchanged());
      const first = s.emit(t, "step", 0, "key-first-1");
      await running.opened;
      assert.equal(await s.emit(t, "step", 1, "key-second-1"), "too_many_events");
      finish.open();
      assert.equal(await first, "ok");
      s.behave.run = async () => undefined;
      assert.equal(await s.emit(t, "step", 1, "key-second-1"), "ok");
    });

    await check(`${name}: an event the store couldn't save gives back its place and its wake (${how})`, async () => {
      const all = await stores();
      let down = true;
      const failing = all.map((inner) => new Proxy(inner, { get: (target, prop) => (prop === "appendEvent" && down ? async () => Promise.reject(new Error("disk full")) : Reflect.get(target, prop, target)) }) as UiStore);
      const s = bootLimits(failing, { maxEventsPerSession: 2, maxWakesPerMinute: 2 });
      const { t } = await s.link();
      for (let i = 0; i < 3; i++) assert.equal(await s.emit(t, "sent", i), "disk full");
      down = false;
      assert.deepEqual([await s.emit(t, "sent"), await s.emit(t, "sent"), await s.emit(t, "sent")], ["ok", "ok", "too_many_events"]);
      assert.equal(s.seen.wakes, 2);
    });

    await check(`${name}: actions that record nothing use up none of the link's events (${how})`, async () => {
      const s = bootLimits(await stores(), { maxEventsPerSession: 2 });
      const { t } = await s.link();
      s.behave.run = async (ctx) => ctx.unchanged();
      for (let i = 0; i < 4; i++) assert.equal(await s.emit(t, "step", i), "ok");
      for (let i = 0; i < 4; i++) assert.equal(await s.emit(t, "nope", i), "unknown_event");
      s.behave.run = async () => undefined;
      assert.equal(await s.emit(t, "step"), "ok");
      assert.equal(await s.emit(t, "step"), "ok");
      assert.equal(await s.emit(t, "step"), "too_many_events");
    });
  }
}

/** The same limits with a store that answers at its own pace, and when an instance dies or the store fails halfway (UIC-96). */
async function limitsWhenUneven(name: string, fresh: Fresh) {
  const down = () => Promise.reject(new SurfaceError("api_down", "The API is down"));

  const ways = [
    ["two instances", (a: UiStore, b: UiStore, seed: number) => [uneven(a, seed), uneven(b, seed + 100)]],
    ["one instance, store without atomic operations", (a: UiStore, _b: UiStore, seed: number) => [uneven(without(a, "addToSession", "claimEventKey", "finishEventKey", "releaseEventKey"), seed)]],
  ] as const;
  for (const [how, boot] of ways) await check(`${name}: whatever order the store answers in, one code wakes the agent once, and the limits hold (${how})`, async () => {
    const { store, another } = await fresh();
    const other = another(); // one for all the seeds: on a server, each is a pool of connections
    const run = async (seed: number) => {
      const s = bootLimits(boot(store, other, seed), { maxEventsPerSession: 12 });
      const { t, id } = await s.link();
      s.behave.run = down;
      await burst(2 + (seed % 4), (i) => s.emit(t, "step", i));
      assert.equal(s.seen.wakes, 1, `seed ${seed}: the agent hears about the outage, once`);
      await burst(20, (i) => s.emit(t, "sent", i));
      assert.ok(s.seen.wakes <= 7, `seed ${seed}: ${s.seen.wakes} wakes`);
      assert.equal((await store.listEvents({ sessionId: id })).length, 12, `seed ${seed}`);
      assert.deepEqual(await burst(8, (i) => s.upload(t, i)), { ok: 3, too_many_files: 5 }, `seed ${seed}`);
    };
    await Promise.all(Array.from({ length: 25 }, (_, i) => run(i + 1)));
  });

  await check(`${name}: files stored before they had a place still fill their slot`, async () => {
    const { store, another } = await fresh();
    // Saving takes a while, so every upload has looked before the first is stored.
    const saving = (inner: UiStore) =>
      new Proxy(inner, {
        get(target, prop) {
          const v = Reflect.get(target, prop, target);
          if (prop === "putFile") return async (file: never, bytes: never) => (await sleep(60), target.putFile!(file, bytes));
          return typeof v === "function" ? v.bind(target) : v;
        },
      });
    const s = bootLimits([saving(store), saving(another())]);
    const { t, id } = await s.link();
    for (const n of [1, 2]) await store.putFile!({ id: `old-${n}-${id}`, sessionId: id, slot: "photos", name: "p.png", type: "image/png", size: 16, at: new Date().toISOString() }, pngBytes());
    assert.deepEqual(await burst(6, (i) => s.upload(t, i)), { ok: 1, too_many_files: 5 });

    // Beside a newer file on a place the old ones would have, or past a limit that's lower since.
    for (const held of [[2, undefined], [4], [4, 2]]) {
      const { t, id } = await s.link();
      for (const place of held) await store.putFile!({ id: `held-${place}-${id}`, sessionId: id, slot: "photos", name: "p.png", type: "image/png", size: 16, at: new Date().toISOString(), ...(place === undefined ? {} : { place }) }, pngBytes());
      assert.deepEqual(await burst(8, (i) => s.upload(t, i)), { ok: 3 - held.length, too_many_files: 5 + held.length }, String(held));
    }
  });

  await check(`${name}: part of a screen that couldn't load is heard about, though a quiet report of it came first`, async () => {
    const { store } = await fresh();
    const s = bootLimits([store]);
    const { t, id } = await s.link();
    // What's left when the load that would have woken the agent died before storing its event.
    await store.appendEvent({ id: `quiet-${id}`, sessionId: id, conversationId: who.conversationId, subject: who.subject, surface: "note", type: "error", kind: "error", payload: { source: "partial", code: "carrier_down" }, description: "Part of the screen couldn't load", at: new Date().toISOString(), wake: false });
    s.behave.partial = new SurfaceError("carrier_down", "The carrier is down");
    for (let i = 0; i < 3; i++) await s.open(t);
    assert.equal(s.seen.wakes, 1);
    assert.equal((await store.listEvents({ sessionId: id })).length, 2);
  });

  await check(`${name}: uploads waiting for a place don't hammer the store`, async () => {
    const { store } = await fresh();
    const calls = { n: 0 };
    const reached = gate();
    let puts = 0;
    const hung = new Proxy(store, {
      get(target, prop) {
        const v = Reflect.get(target, prop, target);
        if (typeof v !== "function") return v;
        if (prop === "putFile") return () => (++puts === 3 && reached.open(), new Promise(() => {}));
        return (...args: unknown[]) => (calls.n++, v.apply(target, args));
      },
    });
    const s = bootLimits([hung]);
    const { t } = await s.link();
    for (let i = 0; i < 3; i++) void s.upload(t);
    await reached.opened;
    calls.n = 0;
    void s.upload(t);
    await sleep(1_500);
    assert.ok(calls.n < 50, `${calls.n} calls in 1.5 s`);
  });

  await check(`${name}: an outage is heard about even when the failure that would have said so isn't stored and another is`, async () => {
    const { store } = await fresh();
    let first = true;
    const stored = gate();
    const failing = new Proxy(store, {
      get(target, prop) {
        const v = Reflect.get(target, prop, target);
        if (prop !== "appendEvent") return typeof v === "function" ? v.bind(target) : v;
        return async (e: never) => {
          if (first) {
            first = false;
            await stored.opened;
            throw new Error("connection reset");
          }
          await target.appendEvent(e);
          stored.open();
        };
      },
    });
    const s = bootLimits([failing]);
    const { t } = await s.link();
    s.behave.run = down;
    assert.deepEqual(await burst(2, (i) => s.emit(t, "step", i), 10), { "connection reset": 1, api_down: 1 });
    await s.emit(t, "step");
    await s.emit(t, "step");
    assert.equal(s.seen.wakes, 1);
  });

  await check(`${name}: uploads into a slot with room don't wait for each other, and one the store never answers takes one place`, async () => {
    const { store } = await fresh();
    let puts = 0;
    const three = gate();
    const hanging = new Proxy(store, {
      get(target, prop) {
        const v = Reflect.get(target, prop, target);
        if (prop !== "putFile") return typeof v === "function" ? v.bind(target) : v;
        return async (file: never, bytes: never) => {
          const n = ++puts;
          if (n === 3) three.open();
          await three.opened; // all three are being stored at the same time
          if (n === 1) await new Promise(() => {});
          await target.putFile!(file, bytes);
        };
      },
    });
    const s = bootLimits([hanging]);
    const { t, id } = await s.link();
    // Whichever is stored first never ends; the other two do.
    const ended: string[] = [];
    const two = gate();
    for (const i of [0, 1, 2]) void s.upload(t, i).then((o) => ended.push(o) === 2 && two.open());
    await two.opened;
    assert.deepEqual(ended, ["ok", "ok"]);
    const files = await store.listFiles!(id);
    assert.equal(files.length, 2);
    await s.ui.deleteFile(t, files[0]!.id);
    assert.equal(await s.upload(t), "ok", "the place given back");
  });

  await check(`${name}: an upload that waited for a place isn't stored on a link that finished or was forgotten meanwhile`, async () => {
    for (const end of ["completed", "forgotten"]) {
      const { store } = await fresh();
      const begun = gate();
      const fail = gate();
      let puts = 0;
      const busy = new Proxy(store, {
        get(target, prop) {
          const v = Reflect.get(target, prop, target);
          if (prop !== "putFile") return typeof v === "function" ? v.bind(target) : v;
          return async (file: never, bytes: never) => {
            if (++puts > 3) return target.putFile!(file, bytes);
            if (puts === 3) begun.open();
            await fail.opened;
            throw new Error("connection reset");
          };
        },
      });
      const s = bootLimits([busy]);
      const { t, id } = await s.link();
      const uploads = [0, 1, 2].map(() => s.upload(t));
      await begun.opened;
      const waiting = s.upload(t);
      await sleep(40);
      if (end === "completed") await s.ui.emit(t, "completed");
      else await s.ui.forget({ subject: who.subject });
      fail.open();
      await Promise.all(uploads);
      assert.equal(await waiting, end === "completed" ? "completed" : "not_found");
      assert.equal((await store.listFiles!(id)).length, 0);
    }
  });

  await check(`${name}: a store that can't claim a key for a moment doesn't lose an action that ran, nor an outage`, async () => {
    const { store } = await fresh();
    const failing = new Proxy(store, {
      get(target, prop) {
        const v = Reflect.get(target, prop, target);
        if (prop === "claimEventKey") return async () => Promise.reject(new Error("connection reset"));
        return typeof v === "function" ? v.bind(target) : v;
      },
    });
    const error = console.error;
    console.error = () => {};
    try {
      const s = bootLimits([failing]);
      const { t, id } = await s.link();
      assert.equal(await s.emit(t, "sent"), "ok");
      s.behave.run = down;
      assert.equal(await s.emit(t, "step"), "api_down");
      assert.deepEqual((await store.listEvents({ sessionId: id })).map((e) => [e.type, e.wake]), [["sent", true], ["error", true]]);
    } finally {
      console.error = error;
    }
  });
}

/**
 * What a store still holds of a session: its events and files through the store's own methods, and every row (or
 * entry) left in its tables, keys included, for the stores whose tables the test can read.
 */
async function leftOf(store: UiStore, id: string) {
  const left: string[] = [];
  for (const e of await store.listEvents({ sessionId: id })) left.push(`event ${e.type}`);
  for (const f of (await store.listFiles?.(id)) ?? []) left.push(`file ${f.id}`);
  if (store instanceof MemoryStore) {
    const inner = store as unknown as { events: { sessionId: string }[]; files: Map<string, { file: { sessionId: string } }>; keyring: { keys: Map<string, unknown> } };
    for (const k of inner.keyring.keys.keys()) if (k.startsWith(`${id}:`)) left.push(`key ${k}`);
    if (inner.events.some((e) => e.sessionId === id)) left.push("an event in memory");
    if ([...inner.files.values()].some((f) => f.file.sessionId === id)) left.push("a file in memory");
  } else if ("db" in store) {
    const db = (store as ReturnType<typeof sqliteStore>).db;
    for (const table of ["ui_events", "ui_files", "ui_event_keys"]) {
      for (const row of db.prepare(`SELECT * FROM ${table} WHERE session_id = ?`).all(id)) left.push(`${table} ${String((row as { key?: string; id?: string }).key ?? (row as { id?: string }).id)}`);
    }
  } else if (pg) {
    for (const table of ["ui_events", "ui_files", "ui_event_keys"]) {
      for (const row of (await pg.query<{ key?: string; id?: string }>(`SELECT * FROM ${table} WHERE session_id = $1`, [id])).rows) left.push(`${table} ${row.key ?? row.id}`);
    }
  }
  return left;
}

/** `ui.forget()` while an action or an upload is still running leaves nothing of that user once it ends (UIC-133). */
async function forgetScenarios(name: string, fresh: () => Promise<UiStore>) {
  await check(`${name}: forget during an action leaves nothing once it ends: no event, no key`, async () => {
    const store = await fresh();
    const s = boot(store);
    const t = await s.open();
    const id = (await store.listSessions!({}))[0]!.id;
    const go = gate();
    s.behave.hang = go.opened;
    const tap = s.post(t, { type: "booked", payload: { seats: 2 }, key: "tap-forget-01" });
    await until(() => s.runs.length === 1);
    const gone = await s.ui.forget({ subject: who.subject });
    assert.equal(gone.sessions, 1);
    go.open();
    await tap;
    assert.deepEqual(await leftOf(store, id), [], "nothing of the forgotten session is stored");
    assert.deepEqual(await store.listEvents({ conversationId: who.conversationId }), [], "nor in the conversation");
    assert.deepEqual(await s.ui.forget({ subject: who.subject }), { sessions: 0, events: 0, files: 0 });
  });

  await check(`${name}: forget during an upload leaves nothing once it ends: no file, no key`, async () => {
    const store = await fresh();
    const s = bootUploads(store);
    const t = await s.open();
    const id = (await store.listSessions!({}))[0]!.id;
    const go = gate();
    s.behave.hang = go.opened;
    const sending = s.upload(t, "upload-forget-01");
    await until(() => s.behave.puts === 1);
    await s.ui.forget({ subject: who.subject });
    go.open();
    await sending;
    assert.deepEqual(await leftOf(store, id), [], "nothing of the forgotten session is stored");
  });
}

/** What a link gets back with time, on a clock the test moves (Postgres claims go by the database's clock). */
async function limitsOverTime(name: string, fresh: () => UiStore) {
  await check(`${name}: a link that used up its wakes gets them back after a minute`, async () => {
    mock.timers.enable({ apis: ["Date"], now: Date.now() });
    try {
      const s = bootLimits([slow(fresh())]);
      const { t } = await s.link();
      const send = () => burst(10, (i) => s.emit(t, "sent", i));
      await send();
      assert.equal(s.seen.wakes, 6);
      mock.timers.tick(50_000);
      await send();
      assert.equal(s.seen.wakes, 6, "not before");
      mock.timers.tick(10_001);
      await send();
      assert.equal(s.seen.wakes, 12);
    } finally {
      mock.timers.reset();
    }
  });

  await check(`${name}: an upload that never ended keeps its place for two minutes, not for good`, async () => {
    mock.timers.enable({ apis: ["Date"], now: Date.now() });
    try {
      const store = fresh();
      const reached = gate();
      let died = false;
      const dying = new Proxy(store, {
        get(target, prop) {
          if (prop === "putFile" && !died) return () => ((died = true), reached.open(), new Promise(() => {}));
          const v = Reflect.get(target, prop, target);
          return typeof v === "function" ? v.bind(target) : v;
        },
      });
      const s = bootLimits([dying]);
      const { t, id } = await s.link();
      void s.upload(t);
      await reached.opened;
      assert.deepEqual([await s.upload(t), await s.upload(t)], ["ok", "ok"], "the other places are free");
      const next = s.upload(t);
      await sleep(60);
      mock.timers.tick(10_000);
      assert.equal(await next, "in_progress", "the screen retries");
      mock.timers.tick(110_001);
      assert.equal(await s.upload(t), "ok");
      assert.equal(await s.upload(t), "too_many_files");
      assert.equal((await store.listFiles!(id)).length, 3);
    } finally {
      mock.timers.reset();
    }
  });
}

async function uploadScenarios(name: string, fresh: () => Promise<UiStore>) {
  await check(`${name}: a retried upload (same key) is stored once and gets the same file, even in a full slot`, async () => {
    const s = bootUploads(await fresh());
    const t = await s.open();
    const first = await s.upload(t, "up-key-0001");
    assert.equal(first.status, 200);
    // The response was lost and the screen sends it again: the slot holds one file, and it's this one.
    const again = await s.upload(t, "up-key-0001");
    assert.equal(again.status, 200, again.json.reason);
    assert.equal(again.json.file.id, first.json.file.id);
    assert.equal(s.behave.puts, 1);
    assert.equal(await s.stored(), 1);
    // A new key is a new file: the slot is full.
    const other = await s.upload(t, "up-key-0002");
    assert.equal(other.json.reason, "too_many_files");
    assert.equal((await s.upload(t)).json.reason, "too_many_files", "without a key, as before");
  });

  await check(`${name}: a retry while the first upload is still being stored gets 409 in_progress, then the file`, async () => {
    const s = bootUploads(await fresh());
    const t = await s.open();
    let finish!: () => void;
    s.behave.hang = new Promise((r) => (finish = r));
    const slow = s.upload(t, "up-slow-001");
    await sleep(20);
    const meanwhile = await s.upload(t, "up-slow-001");
    assert.equal(meanwhile.status, 409);
    assert.equal(meanwhile.json.error, "in_progress");
    assert.equal(meanwhile.json.retryable, true);
    finish();
    const first = await slow;
    assert.equal(first.status, 200);
    assert.equal((await s.upload(t, "up-slow-001")).json.file.id, first.json.file.id);
    assert.equal(await s.stored(), 1);
  });

  await check(`${name}: a failing putFile frees the key, so the retry stores the file`, async () => {
    const s = bootUploads(await fresh());
    const t = await s.open();
    s.behave.fail = true;
    const log = console.error;
    console.error = () => {}; // the server logs the failure: expected here
    const failed = await s.upload(t, "up-fail-001").finally(() => (console.error = log));
    assert.equal(failed.status, 500);
    assert.equal(failed.json.error, "internal", "the screen retries internal errors");
    s.behave.fail = false;
    const retried = await s.upload(t, "up-fail-001");
    assert.equal(retried.status, 200, retried.json.reason);
    assert.equal(await s.stored(), 1);
  });

  await check(`${name}: a key is per link, and a bad key is refused before anything is stored`, async () => {
    const s = bootUploads(await fresh());
    const a = await s.open();
    const b = await s.open();
    const fromA = await s.upload(a, "up-same-001");
    const fromB = await s.upload(b, "up-same-001");
    assert.equal(fromB.status, 200);
    assert.notEqual(fromB.json.file.id, fromA.json.file.id);
    assert.equal((await s.upload(a, "short")).json.error, "invalid_payload");
    assert.equal(s.behave.puts, 2);
  });

  await check(`${name}: the same key in another slot is another upload`, async () => {
    const s = bootUploads(await fresh());
    const t = await s.open();
    const photo = await s.upload(t, "up-both-001");
    const receipt = await s.upload(t, "up-both-001", undefined, "receipt");
    assert.equal(receipt.status, 200, receipt.json.reason);
    assert.notEqual(receipt.json.file.id, photo.json.file.id);
    assert.equal(receipt.json.file.type, "application/pdf");
    assert.equal(await s.stored(), 2, "both are stored");
  });

  await check(`${name}: storage failing after the file is stored still confirms it, and the retry gets the same file`, async () => {
    const s = bootUploads(await fresh(), { eventKeyStaleMs: 80 });
    const t = await s.open();
    s.behave.failFinish = true;
    const log = console.error;
    console.error = () => {}; // logged, not fatal: expected here
    const first = await s.upload(t, "up-finish-01").finally(() => (console.error = log));
    assert.equal(first.status, 200, "the file is stored: the screen shows it");
    s.behave.failFinish = false;
    // The key never became done: once it's stale, the retry finds the file by its ID instead of storing it again.
    await sleep(120);
    const again = await s.upload(t, "up-finish-01");
    assert.equal(again.status, 200, again.json.reason);
    assert.equal(again.json.file.id, first.json.file.id);
    assert.equal(await s.stored(), 1);
    assert.equal(s.behave.puts, 1);
  });

  await check(`${name}: an upload slower than eventKeyStaleMs keeps its key and its place in the slot`, async () => {
    const store = await fresh();
    // Keys go stale after 1 s and are renewed every 333 ms: a CI runner that stalls a few hundred ms between two
    // renewals doesn't make the slot's place look free to the other instance (UIC-154). The upload still runs past it.
    const [a, b] = [bootUploads(store, { eventKeyStaleMs: 1000 }), bootUploads(store, { eventKeyStaleMs: 1000 })];
    const t = await a.open();
    const g = gate();
    a.behave.hang = g.opened;
    const first = a.upload(t, "up-slow-0001");
    await sleep(1500);
    assert.equal((await b.upload(t, "up-slow-0001")).status, 409, "the same upload, retried");
    const other = b.upload(t, "up-slow-0002");
    await sleep(100);
    g.open();
    assert.equal((await first).status, 200);
    const second = await other;
    assert.equal(second.json.reason, "too_many_files", `the other upload got ${second.status} ${JSON.stringify(second.json)}`);
    assert.equal(b.behave.puts, 0);
    assert.equal(await a.stored(), 1);
  });

  await check(`${name}: an upload that fails reading the store frees its key, so the retry stores it at once`, async () => {
    const inner = await fresh();
    let down = true;
    const s = bootUploads(new Proxy(inner, {
      get(target, prop) {
        const v = Reflect.get(target, prop, target);
        if ((prop === "getFile" || prop === "getFileInfo") && down) return async () => Promise.reject(new Error("connection reset"));
        return typeof v === "function" ? v.bind(target) : v;
      },
    }));
    const t = await s.open();
    const log = console.error;
    console.error = () => {}; // the server logs the failure: expected here
    assert.equal((await s.upload(t, "up-read-0001").finally(() => (console.error = log))).status, 500);
    down = false;
    assert.equal((await s.upload(t, "up-read-0001")).status, 200);
    assert.equal(await s.stored(), 1);
  });

  await check(`${name}: a restart right after storing: the retry gets the stored file, not too_many_files`, async () => {
    const inner = await fresh();
    const dying = mortal(inner);
    // The key goes stale after 1 s: a CI runner that stalls a few hundred ms still retries while it is fresh (UIC-145).
    const before = bootUploads(dying.store, { eventKeyStaleMs: 1000 });
    const t = await before.open();
    before.behave.hangAfterPut = new Promise(() => {}); // the instance dies here: stored, key never finished
    void before.upload(t, "up-crash-001");
    await until(async () => (await before.stored()) === 1);
    dying.die();
    const after = bootUploads(inner, { eventKeyStaleMs: 1000 });
    assert.equal((await after.upload(t, "up-crash-001")).status, 409, "too soon: it may still be running");
    await sleep(1200);
    const retried = await after.upload(t, "up-crash-001");
    assert.equal(retried.status, 200, retried.json.reason);
    const [file] = await inner.listFiles!((await inner.listSessions!({}))[0].id);
    assert.equal(retried.json.file.id, file.id, "the file the first try stored");
    assert.equal(after.behave.puts, 0, "stored once");
    assert.equal(await after.stored(), 1);
  });

  await check(`${name}: a file a keepFiles event listed can't be deleted from another tab or link; a draft event's still can`, async () => {
    const s = bootUploads(await fresh());
    const t = await s.open();
    // A draft step: the photo can be taken back, as before.
    const draft = await s.photo(t);
    await s.ui.emit(t, "photo_drafted", { photo: draft });
    assert.equal(await s.deletable(t, draft), true, "a draft's photo can be taken back");
    // The same photo first in a draft step, then handed over: the link stays open.
    const sent = await s.photo(t);
    await s.ui.emit(t, "photo_drafted", { photo: sent });
    await s.ui.emit(t, "photo_sent", { photo: sent });
    assert.equal(await s.deletable(t, sent), false, "a stale tab of the same link can't delete it");
    assert.equal(await s.deletable(await s.open(), sent), false, "nor a later link of the same user");
    assert.equal((await s.ui.file(t, sent)).file.id, sent, "still there, and shown");
    // An upload after the handover isn't kept by it.
    const later = await s.photo(t);
    assert.equal(await s.deletable(t, later), true);
  });

  await check(`${name}: a retried keepFiles event (same key) runs once and keeps the file`, async () => {
    const s = bootUploads(await fresh());
    const t = await s.open();
    const id = await s.photo(t);
    const first = await s.ui.emit(t, "photo_sent", { photo: id }, { key: "keep-key-001" });
    const again = await s.ui.emit(t, "photo_sent", { photo: id }, { key: "keep-key-001" });
    assert.equal(again.repeat, true);
    assert.equal(again.event?.id, first.event?.id);
    assert.equal(s.behave.sends, 1);
    assert.equal(await s.deletable(t, id), false);
  });

  await check(`${name}: a keepFiles event that was refused, failed or changed nothing lists no files, so it keeps nothing`, async () => {
    const s = bootUploads(await fresh());
    const t = await s.open();
    const [warn, error] = [console.warn, console.error];
    console.warn = console.error = () => {}; // the runtime logs the refusal and the failure: expected here
    try {
      for (const outcome of ["refuse", "fail"] as const) {
        const id = await s.photo(t);
        s.behave.send = outcome;
        await assert.rejects(s.ui.emit(t, "photo_sent", { photo: id }, { key: `keep-${outcome}-01` }));
        assert.equal(await s.deletable(t, id), true, `${outcome}: the user can still take the photo back`);
      }
    } finally {
      [console.warn, console.error] = [warn, error];
    }
    // A handler that says nothing changed records no event.
    s.behave.send = "unchanged";
    const same = await s.photo(t);
    assert.equal((await s.ui.emit(t, "photo_sent", { photo: same })).event, undefined);
    assert.equal(await s.deletable(t, same), true, "unchanged: nothing recorded, nothing kept");
    // The failed one's key was freed: once the API is back, the same tap keeps a new photo.
    s.behave.send = "ok";
    const id = await s.photo(t);
    await s.ui.emit(t, "photo_sent", { photo: id }, { key: "keep-fail-01" });
    assert.equal(await s.deletable(t, id), false);
  });

  await check(`${name}: a keepFiles event with a redacted file field keeps every earlier upload of that user and surface`, async () => {
    const s = bootUploads(await fresh());
    const t = await s.open();
    const before = await s.photo(t);
    const idPhoto = await s.photo(t);
    const sent = await s.ui.emit(t, "id_sent", { id_photo: idPhoto });
    assert.equal(sent.event?.files, undefined, "a redacted field's files aren't listed");
    assert.equal(await s.deletable(t, idPhoto), false, "the ID photo is kept");
    assert.equal(await s.deletable(await s.open(), before), false, "and so is anything uploaded before it: the safe side");
    await sleep(5); // in the same millisecond it would count: the safe side
    const after = await s.photo(t);
    assert.equal(await s.deletable(t, after), true, "an upload after it is the user's to take back");
  });

  await check(`${name}: deleteFile reads each link's events once, as before keepFiles`, async () => {
    const s = bootUploads(await fresh());
    const [a, b] = [await s.open(), await s.open()];
    const id = await s.photo(a);
    await s.ui.emit(b, "photo_drafted", { photo: id });
    s.behave.listEvents = 0;
    assert.equal(await s.deletable(a, id), true);
    assert.equal(s.behave.listEvents, 2, "one listEvents per link of this user and surface");
  });

  await check(`${name}: the Node handler takes the key too`, async () => {
    const s = bootUploads(await fresh());
    const t = await s.open();
    const server = createServer(uiCallingNodeHandler(s.ui));
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
    const origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    try {
      const first = await s.upload(t, "up-node-001", origin);
      const again = await s.upload(t, "up-node-001", origin);
      assert.equal(again.status, 200, again.json.reason);
      assert.equal(again.json.file.id, first.json.file.id);
      assert.equal(await s.stored(), 1);
    } finally {
      server.close();
    }
  });
}

const dir = mkdtempSync(join(tmpdir(), "ui-calling-guarantees-"));
let n = 0;
// One for the whole run, emptied for each check: every PGlite takes about 250 MB, and a hundred of them, all of the
// CI runner's memory.
let pg: PGlite | undefined;
async function pglite() {
  pg ??= new PGlite();
  const { rows } = await pg.query<{ tablename: string }>("SELECT tablename FROM pg_tables WHERE schemaname = 'public'");
  for (const { tablename } of rows) await pg.query(`DROP TABLE "${tablename}"`);
  return pg;
}
const stores: [string, Fresh][] = [
  ["memory", async () => {
    const store = new MemoryStore();
    return { store, another: () => store };
  }],
  ["sqlite", async () => {
    const path = join(dir, `g${n++}.db`);
    return { store: sqliteStore(path), another: () => sqliteStore(path) };
  }],
  // PGlite is one connection: "another instance" shares it. Two connections need a Postgres server.
  ["postgres", async () => {
    const pg = await pglite();
    return { store: postgresStore(pg), another: () => postgresStore(pg) };
  }],
];
// A real server when TEST_DATABASE_URL is set (CI): each instance is its own pg Pool, so "another instance" is
// another connection, as on several hosts.
const server = testDatabaseUrl ? pgServer(testDatabaseUrl) : undefined;
if (server) stores.push(["postgres server", async () => {
  const db = await server.database();
  return { store: postgresStore(db.pool()), another: () => postgresStore(db.pool()) };
}]);
if (!server) console.log("skip postgres server: TEST_DATABASE_URL not set");
try {
  for (const [name, fresh] of stores) {
    await scenarios(name, async () => (await fresh()).store);
    await onceScenarios(name, fresh);
    await uploadScenarios(name, async () => (await fresh()).store);
    await forgetScenarios(name, async () => (await fresh()).store);
    await liveScenarios(name, fresh);
    await verifyScenarios(name, fresh);
    await verifyPerBrowser(name, fresh);
    await limitScenarios(name, fresh);
    await limitsWhenUneven(name, fresh);
    await turnScenarios(name, fresh);
    await abandonScenarios(name, fresh);
    await deviceScenarios(name, fresh);
    await removedSurfaceScenarios(name, fresh);
    await churnScenarios(name, fresh);
  }
  // Files in a bucket (UIC-177): what uploads and forget promise holds with the bytes on S3.
  const s3 = fakeS3({ pageSize: 2, deleteMax: 2 });
  let bucket = 0;
  const inBucket: [string, () => Promise<UiStore>][] = [
    ["memory + s3", async () => objectStorageFiles(new MemoryStore(), s3Bucket(s3.client, `g${bucket++}`, { deleteBatchSize: 2 }))],
    ["postgres + s3", async () => objectStorageFiles(postgresStore(await pglite()), s3Bucket(s3.client, `g${bucket++}`, { deleteBatchSize: 2 }))],
  ];
  for (const [name, make] of inBucket) {
    await uploadScenarios(name, make);
    await forgetScenarios(name, make);
  }
  await check("memory: reading a file reads the store once (no separate check that loads the bytes too)", async () => {
    let reads = 0;
    const inner = new MemoryStore();
    const counted = new Proxy(inner, {
      get(target, prop) {
        const v = Reflect.get(target, prop, target);
        if (prop === "getFile") return async (id: string) => (reads++, target.getFile(id));
        return typeof v === "function" ? v.bind(target) : v;
      },
    });
    const s = bootUploads(counted);
    const t = await s.open();
    const id = await s.photo(t);
    reads = 0;
    assert.ok((await s.ui.file(t, id)).bytes.length > 0);
    assert.equal(reads, 1);
  });
  await check("memory + s3: checking which link may use a file reads the store, not the bucket; only reading it fetches the bytes", async () => {
    const s = bootUploads(objectStorageFiles(new MemoryStore(), s3Bucket(s3.client, `g${bucket++}`)));
    const t = await s.open();
    const id = await s.photo(t);
    const before = s3.calls.length;
    await s.ui.emit(t, "photo_drafted", { photo: id });
    await s.ui.emit(t, "photo_sent", { photo: id });
    assert.deepEqual(s3.calls.slice(before).filter((c) => c.startsWith("get")), [], "no download to check a file");
    assert.equal(await s.deletable(t, id), false, "kept: the user sent it");
    assert.deepEqual(s3.calls.slice(before).filter((c) => c.startsWith("get")), []);
    const read = await s.ui.file(t, id);
    assert.ok(read.bytes.length > 0);
    assert.equal(s3.calls.slice(before).filter((c) => c.startsWith("get")).length, 1, "reading it is the one download");
  });
  await verifyOddities();
  await limitsOverTime("memory", () => new MemoryStore());
  await limitsOverTime("memory without atomic operations", () => without(new MemoryStore(), "addToSession", "claimEventKey", "finishEventKey", "releaseEventKey"));
  await limitsOverTime("sqlite", () => sqliteStore(":memory:"));
} finally {
  await server?.close();
}
await liveRoute();
await sqliteAcrossProcesses(join(dir, "processes.db"));
await pg?.close();

// The steps template: a draft saved by an older version of the screen, or naming an option that's gone.
const { __const__Impl } = await import("../packages/cli/templates/steps/__name__.server");
const { drafts } = await import("../packages/cli/templates/init/store");
await check("drafts: a stale draft starts over, and a choice that's no longer offered is dropped back to its step", async () => {
  const ui = createUiCalling({ baseUrl: "https://ui.example.com", surfaces: [__const__Impl] });
  const read = async (id: string) => {
    const run = await ui.runTool("show___surface__", { id, locale: "en" }, who);
    assert.ok(run.ok && !run.silent);
    return (await ui.open(run.link.url.split("/s/")[1])).data as { draft: { step: string; choice: string | null; details: string } };
  };
  await drafts.set("__surface__:user-1:R-1", { draft: { step: "review", details: 7 }, submitted: null });
  assert.deepEqual((await read("R-1")).draft, { step: "details", details: "", choice: null });
  await drafts.set("__surface__:user-1:R-2", { draft: { step: "review", details: "Two boxes", choice: "gone" }, submitted: null });
  assert.deepEqual((await read("R-2")).draft, { step: "choice", details: "Two boxes", choice: null });
});

// UIC-173: the submit saved its outcome, then storing the event failed. The next submit finds the outcome already
// saved: it must still record the event, or the agent never learns the user submitted. With `once` (UIC-174) that
// holds after a reload too, which sends a new key.
for (const [how, retryKey] of [["the retry of that tap", "tap-submit-01"], ["a reload", "tap-reload-01"]] as const) await check(`drafts: a submit whose event failed to store is recorded on ${how}`, async () => {
  const { store, state } = breakable(new MemoryStore());
  const ui = createUiCalling({ baseUrl: "https://ui.example.com", surfaces: [__const__Impl], store, eventKeyStaleMs: 200 });
  const run = await ui.runTool("show___surface__", { id: "R-3", locale: "en" }, who);
  assert.ok(run.ok && !run.silent);
  const token = run.link.url.split("/s/")[1];
  await ui.open(token);
  await ui.emit(token, "details_saved", { details: "Two boxes" }, { key: "tap-details-1" });
  await ui.emit(token, "choice_saved", { choice: "a" }, { key: "tap-choice-01" });
  state.broken = true;
  const log = console.error;
  console.error = () => {};
  await assert.rejects(ui.emit(token, "submitted", {}, { key: "tap-submit-01" })).finally(() => (console.error = log));
  state.broken = false;
  // Until the claim is stale the retry is told it's still in progress; a slower runner only waits longer.
  for (const end = Date.now() + 10_000; ; await sleep(50)) {
    const err = await ui.emit(token, "submitted", {}, { key: retryKey }).then(() => undefined, (e: { code?: string }) => e);
    if (!err) break;
    assert.ok(err.code === "in_progress" && Date.now() < end, `the retry failed: ${err.code}`);
  }
  const submitted = (await ui.events(who.conversationId)).filter((e) => e.kind === "domain" && e.type === "submitted");
  assert.equal(submitted.length, 1, "the agent reads that the user submitted");
  // A second tap from another tab (a new key) changes nothing and isn't recorded again.
  assert.equal((await ui.emit(token, "submitted", {}, { key: "tap-submit-02" })).repeat, true);
  assert.equal((await ui.events(who.conversationId)).filter((e) => e.kind === "domain" && e.type === "submitted").length, 1);
});

// drafts.claim (UIC-193), in both store.ts templates init writes: many callers at once, one gets the key. The Postgres
// one on a real server when TEST_DATABASE_URL is set (CI: several connections at once), else on PGlite. The template
// takes the pool it finds on globalThis (as it keeps one across hot reloads).
const lite = testDatabaseUrl ? undefined : new PGlite();
const draftsServer = testDatabaseUrl ? pgServer(testDatabaseUrl) : undefined;
(globalThis as { uiCallingPool?: unknown }).uiCallingPool = draftsServer
  ? (await draftsServer.database()).pool()
  : {
      async query(text: string, params?: unknown[]) {
        const r = await lite!.query(text, params);
        return { rows: r.rows, rowCount: r.affectedRows ?? 0 };
      },
    };
const { drafts: pgDrafts } = await import("../packages/cli/templates/init/store.postgres");
for (const [name, d] of [["sqlite", drafts], [draftsServer ? "postgres server" : "postgres", pgDrafts]] as const) {
  await check(`${name}: drafts.claim: twenty callers at once, one gets the key; after delete, the next one; delete with onlyIf`, async () => {
    const key = `claim-check:${crypto.randomUUID()}`;
    assert.deepEqual(await burst(20, async (i) => String(await d.claim(key, { i }))), { true: 1, false: 19 });
    const kept = await d.get<{ i: number }>(key);
    assert.equal(typeof kept?.i, "number", "the winner's value is the one kept");
    assert.equal(await d.claim(key, { i: 99 }), false);
    await d.delete(key);
    assert.equal(await d.get(key), undefined);
    assert.equal(await d.claim(key, { i: 100 }), true);
    await d.delete(key);
    // delete with onlyIf: only while the record is still that value (on Postgres, get returns jsonb's key order).
    assert.equal(await d.claim(key, { a: 1, b: 2 }), true);
    await d.delete(key, { a: 1, b: 3 });
    assert.deepEqual(await d.get(key), { a: 1, b: 2 }, "another value: kept");
    await d.delete(key, await d.get(key));
    assert.equal(await d.get(key), undefined, "the value as read: removed");
  });
}
await lite?.close();
await draftsServer?.close();

// The appointment block (UIC-193): its bookings in init's store, each time taken once with drafts.claim. The store's
// drafts answer after an uneven wait here, as a database a few ms away does: requests sent at once interleave between
// the block's reads and its claims (node:sqlite alone answers at once, and they never would).
const { appointmentImpl } = await import("../packages/cli/registry/blocks/appointment/appointment.server");
const { store: initStore } = await import("../packages/cli/templates/init/store");
type Slot = { id: string };
type AppointmentData = { days: { slots: Slot[] }[]; booking: { reference: string; slotId: string } | null };
const realDrafts = { ...drafts };
/** The drafts the block uses, `ms` away; with `atomic: false`, a claim that reads then writes, as a check-then-insert would. */
function distantDrafts(seed: number, { atomic = true } = {}) {
  let n = seed * 7919 + 1;
  const away = () => sleep(1 + ((n = (n * 48271) % 2147483647) % 6));
  const far = <A extends unknown[], R>(fn: (...a: A) => Promise<R>) => async (...a: A) => {
    await away();
    try {
      return await fn(...a);
    } finally {
      await away();
    }
  };
  Object.assign(drafts, {
    get: far(realDrafts.get),
    set: far(realDrafts.set),
    delete: far(realDrafts.delete),
    claim: atomic ? far(realDrafts.claim) : far(async (key: string, value: unknown) => {
      if (await drafts.get(key)) return false;
      await sleep(30); // wide enough that every request sent at once has read before the first writes
      await realDrafts.set(key, value);
      return true;
    }),
  });
}
async function appointmentLinks(n: number, seed = 1, opts?: { atomic?: boolean }) {
  // Every check starts with no bookings: the store's records outlive a check (GUARANTEES_REPEAT runs it again).
  Object.assign(drafts, realDrafts);
  await drafts.get("appointment:none");
  initStore.db.exec("DELETE FROM ui_drafts WHERE key LIKE 'appointment:%'");
  distantDrafts(seed, opts);
  const ui = createUiCalling({ baseUrl: "https://ui.example.com", surfaces: [appointmentImpl], store: slow(new MemoryStore()) });
  const tokens: string[] = [];
  const sessions: string[] = [];
  for (let i = 0; i < n; i++) {
    const run = await ui.runTool("show_appointment", { locale: "en" }, { conversationId: `appt-${i}`, subject: `user-${i}` });
    assert.ok(run.ok && !run.silent);
    tokens.push(run.link.url.split("/s/")[1]!);
    sessions.push(run.link.sessionId);
  }
  const open = async (t: string) => (await ui.open(t)).data as AppointmentData;
  const offered = async (t: string) => (await open(t)).days.flatMap((d) => d.slots.map((s) => s.id));
  const book = (t: string, slot: string, key: string) =>
    ui.emit(t, "book", { slot_id: slot }, { key: `appointment-${key}-0000` }).then(
      (r) => (r.repeat ? "repeat" : "booked"),
      (e: { reason?: string; code?: string }) => e.reason ?? e.code ?? "failed",
    );
  return { tokens, sessions, open, offered, book };
}
const quiet = async <T,>(fn: () => Promise<T>) => {
  const log = console.error;
  console.error = () => {};
  try {
    return await fn();
  } finally {
    console.error = log;
    Object.assign(drafts, realDrafts);
  }
};
await check("appointment: eight links race for one free time: one books it, the others get slot_unavailable and no longer see it", () => quiet(async () => {
  for (const seed of [1, 2, 3]) {
    const { tokens, open, offered, book } = await appointmentLinks(8, seed);
    const last = (await offered(tokens[0]!)).at(-1)!;
    const ended = await burst(8, (i) => book(tokens[i]!, last, `race-${i}`));
    assert.deepEqual(ended, { booked: 1, slot_unavailable: 7 }, `seed ${seed}`);
    for (const t of tokens) assert.ok(!(await offered(t)).includes(last));
    assert.equal((await Promise.all(tokens.map(open))).filter((d) => d.booking).length, 1);
  }
  // The same race with a claim that reads then writes books the time more than once: the check can see it.
  const { tokens, book, offered } = await appointmentLinks(8, 1, { atomic: false });
  const last = (await offered(tokens[0]!)).at(-1)!;
  const loose = await burst(8, (i) => book(tokens[i]!, last, `loose-${i}`));
  assert.ok((loose.booked ?? 0) > 1, `a claim that isn't atomic double-books: ${JSON.stringify(loose)}`);
}));
await check("appointment: one link taps several times at once: one booking, the same one for the same time, and no other time held", () => quiet(async () => {
  const { tokens, open, offered, book } = await appointmentLinks(2);
  const [t, watcher] = tokens as [string, string];
  const times = (await offered(t)).slice(-4);
  const ended = await burst(8, (i) => book(t, times[i % 4]!, `tap-${i}`));
  const booked = (await open(t)).booking!;
  // The same time again while its first tap runs is in_progress (once); after it, a repeat.
  assert.equal((ended.booked ?? 0) + (ended.repeat ?? 0) + (ended.in_progress ?? 0) + (ended.already_booked ?? 0), 8, JSON.stringify(ended));
  assert.equal(ended.booked, 1, `one booking: ${JSON.stringify(ended)}`);
  // The times that lost on this link are offered again: only the booked one is taken.
  const left = await offered(watcher);
  assert.deepEqual(times.filter((s) => !left.includes(s)), [booked.slotId]);
}));
await check("appointment: a booking that stopped after taking its time: the link still offers it and the next tap finishes it; another time frees it", () => quiet(async () => {
  for (const next of ["same", "another"] as const) {
    const { tokens, sessions, open, offered, book } = await appointmentLinks(2);
    const [t, other] = tokens as [string, string];
    const [slot, instead] = (await offered(t)).slice(-2) as [string, string];
    // What the handler wrote before it stopped: the time's record, naming this link's session, and no link record.
    assert.ok(await drafts.claim(`appointment:slot:${slot}`, { reference: "APT-HALF22", slotId: slot, date: slot.slice(0, 10), time: slot.slice(11), sessionId: sessions[0]! }));
    assert.ok(!(await offered(other)).includes(slot), "another link doesn't see it");
    assert.equal(await book(other, slot, "other-1"), "slot_unavailable", "nor can take it");
    assert.ok((await offered(t)).includes(slot), "this link, reloaded, still sees it");
    if (next === "same") {
      assert.equal(await book(t, slot, "retry-1"), "booked");
      assert.equal((await open(t)).booking?.reference, "APT-HALF22", "the booking it started, not a second one");
    } else {
      assert.equal(await book(t, instead, "instead-1"), "booked");
      assert.equal((await open(t)).booking?.slotId, instead);
      assert.ok((await offered(other)).includes(slot), "the time it left halfway is free again");
    }
  }
}));

await check("appointment: a time given back by a tap that lost on its own link never removes another link's claim made since", () => quiet(async () => {
  const { tokens, sessions, open, offered, book } = await appointmentLinks(4);
  const [s, t, u] = tokens as [string, string, string];
  const [x, y] = (await offered(s)).slice(-2) as [string, string];
  // The tap on y waits after it took y, before it claims the link's record: the moment the others act in.
  const claim = drafts.claim;
  let reached!: () => void;
  let go!: () => void;
  const waiting = new Promise<void>((r) => (reached = r));
  const gate = new Promise<void>((r) => (go = r));
  drafts.claim = async (key: string, value: unknown) => {
    if (key === `appointment:link:${sessions[0]}` && (value as { slotId: string }).slotId === y) {
      reached();
      await gate;
    }
    return claim(key, value);
  };
  const late = book(s, y, "late-y");
  await waiting;
  assert.equal(await book(s, x, "first-x"), "booked", "x wins the link and gives y back");
  assert.equal(await book(t, y, "other-y"), "booked", "another link takes y");
  go();
  assert.equal(await late, "already_booked");
  assert.equal((await open(t)).booking?.slotId, y);
  assert.ok(!(await offered(u)).includes(y), "y is still the other link's");
  assert.equal(await book(u, y, "third-y"), "slot_unavailable", "so a third link can't book it too");
}));
await check("appointment: a time left held by a link that booked another one is free for anyone", () => quiet(async () => {
  const { tokens, sessions, offered, open, book } = await appointmentLinks(2);
  const [s, t] = tokens as [string, string];
  const [x, y] = (await offered(s)).slice(-2) as [string, string];
  assert.equal(await book(s, x, "booked-x"), "booked");
  // What a tap on y that was cut off after losing the link's record leaves: y, held in s's name.
  assert.ok(await drafts.claim(`appointment:slot:${y}`, { reference: "APT-LEFT22", slotId: y, date: y.slice(0, 10), time: y.slice(11), sessionId: sessions[0]! }));
  assert.ok((await offered(t)).includes(y));
  assert.equal(await book(t, y, "takes-y"), "booked");
  assert.equal((await open(t)).booking?.slotId, y);
}));

if (only && !passed) throw new Error(`No check matches GUARANTEES_CHECK="${only}"`);
console.log(`\n${passed} guarantees hold`);
