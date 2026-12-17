// The UiStore contract, run against every store, plus what persistence is for: surviving a restart.
// Run: npx tsx scripts/test-store.ts
import assert from "node:assert/strict";
import { scryptSync } from "node:crypto";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { z } from "zod";
import { MemoryStore, TurnBusyError, UnknownEventError, createUiCalling, defineSurface, event, findEventIn, implement, objectStorageFiles, type EventMatch, type UiCallingOptions, type UiEvent, type UiFile, type UiSession, type UiStore } from "@ui-calling/core";
import { s3Bucket } from "@ui-calling/s3";
import { fakeS3 } from "./fake-s3";
import { sqliteIdentity, sqliteStore } from "@ui-calling/sqlite";
import { postgresStore } from "@ui-calling/postgres";
import { PGlite } from "@electric-sql/pglite";
import type { Pool } from "pg";
import { pgServer, testDatabaseUrl } from "./pg-server";

const dir = mkdtempSync(join(tmpdir(), "ui-calling-store-"));
let passed = 0;
async function check(name: string, fn: () => Promise<void>) {
  await fn();
  passed++;
  console.log(`ok  ${name}`);
}

const session = (id: string, conversationId = "c1"): UiSession => ({
  id,
  conversationId,
  subject: "user-1",
  surface: "ticket",
  input: { ticket_id: "T-1" },
  locale: "es",
  status: "sent",
  createdAt: new Date().toISOString(),
  expiresAt: new Date(Date.now() + 60_000).toISOString(),
});
const ev = (id: string, s: UiSession, type: string): UiEvent => ({
  id, sessionId: s.id, conversationId: s.conversationId, subject: s.subject, surface: s.surface, type, kind: "domain",
  payload: { n: id }, description: type, wake: false, at: new Date().toISOString(),
});

async function contract(name: string, store: UiStore) {
  await check(`${name}: event keys are claimed once per session, freed on failure, reclaimed when stale, and remember their event`, async () => {
    assert.deepEqual(await store.claimEventKey!("s-k", "key-1", 60_000), { status: "claimed" });
    assert.deepEqual(await store.claimEventKey!("s-k", "key-1", 60_000), { status: "running" });
    assert.deepEqual(await store.claimEventKey!("s-other", "key-1", 60_000), { status: "claimed" }, "keys are per session");
    await store.releaseEventKey!("s-k", "key-1");
    assert.deepEqual(await store.claimEventKey!("s-k", "key-1", 60_000), { status: "claimed" }, "a failed action can run again");
    await store.finishEventKey!("s-k", "key-1", "ev-9");
    assert.deepEqual(await store.claimEventKey!("s-k", "key-1", 0), { status: "done", eventId: "ev-9" }, "done is never stale");
    await store.releaseEventKey!("s-k", "key-1");
    assert.deepEqual(await store.claimEventKey!("s-k", "key-1", 60_000), { status: "done", eventId: "ev-9" }, "release can't undo done");
    await store.claimEventKey!("s-k", "key-2", 60_000);
    await store.finishEventKey!("s-k", "key-2", undefined);
    assert.deepEqual(await store.claimEventKey!("s-k", "key-2", 60_000), { status: "done" }, "ctx.unchanged(): done, no event");
    await store.claimEventKey!("s-k", "key-3", 60_000);
    await new Promise((r) => setTimeout(r, 20));
    assert.deepEqual(await store.claimEventKey!("s-k", "key-3", 5), { status: "claimed" }, "an unfinished claim goes stale");
  });
  await check(`${name}: a claim belongs to its holder: only it renews it or frees it, and finishing holds for everyone`, async () => {
    const claim = (key: string, staleMs: number, holder?: string) => store.claimEventKey!("s-h", key, staleMs, holder);
    const pause = (ms: number) => new Promise((r) => setTimeout(r, ms));
    assert.deepEqual(await claim("key-1", 60_000, "a"), { status: "claimed" });
    assert.deepEqual(await claim("key-1", 60_000, "b"), { status: "running" });
    assert.deepEqual(await claim("key-1", 60_000), { status: "running" }, "nor someone without a name");
    // Wide margins: a slow CI runner stalls for 100 ms or more. Unrenewed, the claim would be 600 ms old by now.
    await pause(600);
    assert.deepEqual(await claim("key-1", 60_000, "a"), { status: "claimed" }, "its holder renews it");
    assert.deepEqual(await claim("key-1", 500, "b"), { status: "running" }, "renewed: not stale any more");
    await store.releaseEventKey!("s-h", "key-1", "b");
    assert.deepEqual(await claim("key-1", 60_000, "c"), { status: "running" }, "another holder can't free it");
    await pause(20);
    assert.deepEqual(await claim("key-1", 5, "b"), { status: "claimed" }, "stale: taken over");
    await store.releaseEventKey!("s-h", "key-1", "a");
    assert.deepEqual(await claim("key-1", 60_000, "a"), { status: "running" }, "the one that lost it neither frees nor renews it");
    await store.releaseEventKey!("s-h", "key-1", "b");
    assert.deepEqual(await claim("key-1", 60_000, "a"), { status: "claimed" });
    await store.finishEventKey!("s-h", "key-1", "ev-1");
    assert.deepEqual(await claim("key-1", 0, "a"), { status: "done", eventId: "ev-1" }, "done, for its holder too");
    await store.releaseEventKey!("s-h", "key-1", "a");
    assert.deepEqual(await claim("key-1", 0, "b"), { status: "done", eventId: "ev-1" });
    // Finished after someone else took it and freed it: it still ran.
    await store.finishEventKey!("s-h", "key-2", "ev-2");
    assert.deepEqual(await claim("key-2", 0, "b"), { status: "done", eventId: "ev-2" });
    // How old is too old is each caller's: the store keeps when a key was claimed, not when it expires.
    await claim("key-age", 2 ** 31 - 1, "a");
    await pause(20);
    assert.deepEqual(await claim("key-age", 2 ** 31 - 1, "b"), { status: "running" });
    assert.deepEqual(await claim("key-age", 5, "b"), { status: "claimed" });
    // No event, and nothing of the holder's shows.
    await claim("key-3", 60_000, "a");
    await store.finishEventKey!("s-h", "key-3", undefined);
    assert.deepEqual(await claim("key-3", 0, "b"), { status: "done" });
    // Claimed without a name (an older runtime): anyone frees it.
    await claim("key-4", 60_000);
    assert.deepEqual(await claim("key-4", 60_000), { status: "running" });
    await store.releaseEventKey!("s-h", "key-4");
    assert.deepEqual(await claim("key-4", 60_000), { status: "claimed" });
    await store.releaseEventKey!("s-h", "key-4", "a");
    assert.deepEqual(await claim("key-4", 60_000), { status: "claimed" }, "by someone with a name too: a wrapper may have dropped it from the claim");
  });
  await check(`${name}: sessions by token hash and id, partial updates, status queries`, async () => {
    const a = session("s-a");
    await store.createSession(a, "hash-a");
    assert.deepEqual(await store.getSessionByTokenHash("hash-a"), a);
    assert.equal(await store.getSessionByTokenHash("nope"), undefined);
    await store.updateSession("s-a", { status: "opened", openedAt: "2026-11-24T10:00:00.000Z" });
    const updated = await store.getSession("s-a");
    assert.equal(updated?.status, "opened");
    assert.equal(updated?.locale, "es", "untouched fields survive an update");
    assert.deepEqual((await store.listSessions!({ status: "opened" })).map((s) => s.id), ["s-a"]);
  });
  await check(`${name}: events keep append order and filter by session and conversation`, async () => {
    const a = (await store.getSession("s-a"))!;
    const b = session("s-b", "c2");
    await store.createSession(b, "hash-b");
    for (const [id, s] of [["e1", a], ["e2", b], ["e3", a]] as const) await store.appendEvent(ev(id, s, `t-${id}`));
    assert.deepEqual((await store.listEvents({ sessionId: "s-a" })).map((e) => e.id), ["e1", "e3"]);
    assert.deepEqual((await store.listEvents({ conversationId: "c2" })).map((e) => e.id), ["e2"]);
    assert.deepEqual((await store.listEvents({ conversationId: "c1", sessionId: "s-a" })).map((e) => e.payload), [{ n: "e1" }, { n: "e3" }]);
  });
  await check(`${name}: \`after\` returns only newer events, \`limit\` pages, and an unknown cursor throws`, async () => {
    const a = (await store.getSession("s-a"))!;
    await store.appendEvent(ev("e4", a, "t-e4"));
    const ids = async (q: Parameters<UiStore["listEvents"]>[0]) => (await store.listEvents(q)).map((e) => e.id);
    assert.deepEqual(await ids({ conversationId: "c1", after: "e1" }), ["e3", "e4"]);
    // The cursor is a position, not a filter: an event from another conversation works too.
    assert.deepEqual(await ids({ conversationId: "c1", after: "e2" }), ["e3", "e4"]);
    assert.deepEqual(await ids({ sessionId: "s-a", after: "e4" }), [], "nothing new yet");
    assert.deepEqual(await ids({ conversationId: "c1", limit: 2 }), ["e1", "e3"]);
    assert.deepEqual(await ids({ conversationId: "c1", after: "e1", limit: 1 }), ["e3"]);
    assert.deepEqual(await ids({ after: "e1" }), ["e2", "e3", "e4"]);
    // Silently returning everything would duplicate the agent's context, so a bad cursor must fail loudly.
    await assert.rejects(store.listEvents({ conversationId: "c1", after: "missing" }), UnknownEventError);
  });
  await check(`${name}: an event whose ID is already stored is refused, and stored once`, async () => {
    const twice = session("s-twice", "c-twice");
    await store.createSession(twice, "hash-twice");
    await store.appendEvent(ev("e-twice", twice, "booked"));
    await assert.rejects(store.appendEvent(ev("e-twice", twice, "booked")));
    assert.deepEqual((await store.listEvents({ sessionId: "s-twice" })).map((e) => e.id), ["e-twice"]);
  });
  await check(`${name}: files keep their bytes, list by session in upload order, and delete`, async () => {
    const file = (id: string, sessionId: string) => ({ id, sessionId, slot: "photos", name: `${id}.png`, type: "image/png", size: 3, at: new Date().toISOString() });
    await store.putFile!(file("f1", "s-a"), new Uint8Array([1, 2, 3]));
    await store.putFile!(file("f2", "s-b"), new Uint8Array([4, 5, 6]));
    await store.putFile!(file("f3", "s-a"), new Uint8Array([7, 8, 9]));
    const got = await store.getFile!("f1");
    assert.deepEqual([...got!.bytes], [1, 2, 3]);
    assert.equal(got!.file.name, "f1.png");
    assert.deepEqual((await store.listFiles!("s-a")).map((f) => f.id), ["f1", "f3"]);
    assert.equal(await store.fileExists!("f1"), true);
    await store.deleteFile!("f1");
    assert.equal(await store.getFile!("f1"), undefined);
    assert.equal(await store.fileExists!("f1"), false);
    assert.deepEqual((await store.listFiles!("s-a")).map((f) => f.id), ["f3"]);
  });

  await check(`${name}: forget deletes a conversation's, a user's or expired sessions with their events and files`, async () => {
    const mine = { ...session("fg-1", "conv-forget"), subject: "user-9" };
    const other = { ...session("fg-2", "conv-keep"), subject: "user-9" };
    const old = { ...session("fg-3", "conv-old"), subject: "user-8", expiresAt: "2020-01-01T00:00:00.000Z" };
    for (const [s, hash] of [[mine, "h-fg-1"], [other, "h-fg-2"], [old, "h-fg-3"]] as const) {
      await store.createSession(s, hash);
      await store.appendEvent(ev(`e-${s.id}`, s, "opened"));
    }
    await store.putFile!({ id: "f-fg-1", sessionId: "fg-1", slot: "photos", name: "x.png", type: "image/png", size: 1, at: new Date().toISOString() }, new Uint8Array([1]));
    await store.claimEventKey!("fg-1", "key-forget", 60_000);
    await store.finishEventKey!("fg-1", "key-forget", "e-fg-1");
    assert.deepEqual(await store.forget!({ conversationId: "conv-forget" }), { sessions: 1, events: 1, files: 1 });
    assert.notEqual((await store.claimEventKey!("fg-1", "key-forget", 60_000)).status, "done", "its event keys go too");
    assert.equal(await store.getSessionByTokenHash("h-fg-1"), undefined, "its link no longer opens");
    assert.equal(await store.getFile!("f-fg-1"), undefined);
    assert.equal((await store.listEvents({ conversationId: "conv-keep" })).length, 1, "other conversations stay");
    assert.equal((await store.forget!({ expiredBefore: new Date().toISOString() })).sessions, 1);
    assert.equal(await store.getSession("fg-3"), undefined);
    assert.equal((await store.forget!({ subject: "user-9" })).sessions, 1);
    assert.equal(await store.getSession("fg-2"), undefined);
  });
  await check(`${name}: nothing is stored for a session forget deleted: no event, file or key (an action that ends after it, UIC-133)`, async () => {
    const gone = { ...session("fg-gone", "conv-gone"), subject: "user-gone" };
    await store.createSession(gone, "h-fg-gone");
    await store.claimEventKey!("fg-gone", "key-running", 60_000);
    await store.forget!({ subject: "user-gone" });
    // What an action, an upload or a wake that was still running writes when it ends.
    await store.appendEvent(ev("e-fg-gone", gone, "booked"));
    await store.putFile!({ id: "f-fg-gone", sessionId: "fg-gone", slot: "photos", name: "x.png", type: "image/png", size: 1, at: new Date().toISOString() }, new Uint8Array([1]));
    assert.notEqual((await store.claimEventKey!("fg-gone", "key-new", 60_000)).status, "claimed", "a new key isn't claimed");
    await store.finishEventKey!("fg-gone", "key-running", "e-fg-gone");
    await store.finishEventKey!("fg-gone", "key-unchanged", undefined);
    assert.deepEqual(await store.listEvents({ conversationId: "conv-gone" }), []);
    assert.equal(await store.getFile!("f-fg-gone"), undefined);
    for (const key of ["key-running", "key-unchanged", "key-new"]) {
      assert.notEqual((await store.claimEventKey!("fg-gone", key, 60_000)).status, "done", `${key} isn't kept`);
    }
    assert.equal(await store.getSession("fg-gone"), undefined);
    assert.equal(await store.getSessionByTokenHash("h-fg-gone"), undefined);
    assert.deepEqual(await store.listSessions!({}).then((all) => all.filter((x) => x.id === "fg-gone")), []);
    assert.deepEqual(await store.forget!({ subject: "user-gone" }), { sessions: 0, events: 0, files: 0 });
    assert.deepEqual(await store.forget!({ expiredBefore: new Date(Date.now() + 86_400_000).toISOString() }).then((r) => r.sessions >= 0), true);
    // A session the store never had (one that keeps sessions elsewhere) still gets its events.
    const elsewhere = session("fg-elsewhere", "conv-elsewhere");
    await store.appendEvent(ev("e-fg-elsewhere", elsewhere, "booked"));
    assert.deepEqual((await store.listEvents({ conversationId: "conv-elsewhere" })).map((e) => e.id), ["e-fg-elsewhere"]);
  });
  await check(`${name}: one turn lease per conversation, renewed by its holder, free once released or expired`, async () => {
    assert.equal(await store.acquireTurn!("turn-c1", "a", 60_000), true);
    assert.equal(await store.acquireTurn!("turn-c1", "b", 60_000), false, "another holder waits");
    assert.equal(await store.acquireTurn!("turn-c2", "b", 60_000), true, "other conversations don't");
    assert.equal(await store.acquireTurn!("turn-c1", "a", 60_000), true, "the holder renews it");
    await store.releaseTurn!("turn-c1", "b");
    assert.equal(await store.acquireTurn!("turn-c1", "b", 60_000), false, "only the holder releases it");
    await store.releaseTurn!("turn-c1", "a");
    assert.equal(await store.acquireTurn!("turn-c1", "b", 1), true);
    await new Promise((r) => setTimeout(r, 5));
    // A process that died mid-turn doesn't block the conversation for good.
    assert.equal(await store.acquireTurn!("turn-c1", "c", 60_000), true, "an expired lease can be taken");
  });
  await check(`${name}: updateSessionIf moves a session only from the status it names, and only once`, async () => {
    await store.createSession(session("s-c"), "hash-c");
    assert.equal(await store.updateSessionIf!("s-c", "opened", { status: "abandoned" }), false, "not from a status it isn't in");
    assert.equal(await store.updateSessionIf!("s-c", "sent", { status: "opened", openedAt: "2026-11-24T10:00:00.000Z" }), true);
    assert.equal(await store.updateSessionIf!("s-c", "sent", { status: "opened" }), false, "the second one loses");
    const now = await store.getSession("s-c");
    assert.equal(now?.openedAt, "2026-11-24T10:00:00.000Z");
    assert.equal(now?.locale, "es", "untouched fields survive");
    assert.ok((await store.listSessions!({ status: "opened" })).some((s) => s.id === "s-c"), "the status query sees the move");
    assert.equal(await store.updateSessionIf!("nope", "sent", { status: "opened" }), false);
  });
  await check(`${name}: mergeLive merges fields (null included), counts revisions, keeps the rest of the session`, async () => {
    await store.createSession(session("s-live"), "hash-live");
    assert.deepEqual(await store.mergeLive!("s-live", { invoice: "F-1", amount: 10 }, "2026-12-07T10:00:00.000Z"), {
      revision: 1,
      data: { invoice: "F-1", amount: 10 },
      at: "2026-12-07T10:00:00.000Z",
    });
    await Promise.all([store.mergeLive!("s-live", { amount: null }, "2026-12-07T10:00:01.000Z"), store.mergeLive!("s-live", { note: "x" }, "2026-12-07T10:00:01.000Z")]);
    const now = await store.getSession("s-live");
    assert.equal(now?.live?.revision, 3);
    assert.deepEqual(now?.live?.data, { invoice: "F-1", amount: null, note: "x" });
    assert.equal(now?.locale, "es", "untouched fields survive");
    assert.equal(await store.mergeLive!("nope", { a: 1 }, "2026-12-07T10:00:00.000Z"), undefined);
    await store.updateSession("s-live", { status: "opened" });
    assert.equal((await store.getSession("s-live"))?.live?.revision, 3, "a later update keeps live");
    // Releasing removes fields (one the data doesn't have is fine), and counts as a revision.
    const released = await store.mergeLive!("s-live", { invoice: "F-2" }, "2026-12-07T10:00:02.000Z", ["amount", "never-set"]);
    assert.equal(released?.revision, 4);
    assert.deepEqual(released?.data, { invoice: "F-2", note: "x" });
  });
  await check(`${name}: addToSession counts up and down, stops at max, and an update meanwhile keeps the count`, async () => {
    await store.createSession(session("s-count"), "hash-count");
    assert.equal(await store.addToSession!("s-count", "verifyFailures", 1, 2), 1, "from nothing");
    assert.equal(await store.addToSession!("s-count", "verifyFailures", 1, 2), 2, "up to max, included");
    assert.equal(await store.addToSession!("s-count", "verifyFailures", 1, 2), undefined, "over it");
    assert.equal((await store.getSession("s-count"))?.verifyFailures, 2, "and unchanged");
    assert.equal((await store.getSession("s-count"))?.verifySends, undefined, "the other counter is its own");
    assert.equal(await store.addToSession!("s-count", "verifyFailures", -1), 1);
    assert.equal(await store.addToSession!("s-count", "verifyFailures", 5), 6, "no max, no limit");
    assert.equal(await store.addToSession!("nope", "verifyFailures", 1, 2), undefined);
    const sent = await Promise.all([
      ...Array.from({ length: 10 }, () => store.addToSession!("s-count", "verifySends", 1, 3)),
      store.updateSession("s-count", { openedAt: "2026-12-10T10:00:00.000Z" }),
    ]);
    assert.deepEqual(sent.filter(Boolean).sort(), [1, 2, 3], "ten at once: three get in, each with its own number");
    const now = await store.getSession("s-count");
    assert.equal(now?.verifySends, 3);
    assert.equal(now?.openedAt, "2026-12-10T10:00:00.000Z");
    assert.equal(now?.locale, "es", "untouched fields survive");
  });
  await check(`${name}: listSessions filters by conversation, and by status with it`, async () => {
    const at = (s: UiSession, ms: number) => ({ ...s, createdAt: new Date(Date.parse("2026-12-07T10:00:00.000Z") + ms).toISOString() });
    await store.createSession(at(session("s-old", "c-latest"), 0), "hash-old");
    await store.createSession(at(session("s-new", "c-latest"), 1000), "hash-new");
    await store.createSession({ ...at(session("s-other", "c-latest"), 2000), surface: "other" }, "hash-other");
    await store.updateSession("s-old", { status: "opened" });
    assert.deepEqual((await store.listSessions!({ conversationId: "c-latest" })).map((s) => s.id).sort(), ["s-new", "s-old", "s-other"]);
    assert.deepEqual((await store.listSessions!({ conversationId: "c-latest", status: "opened" })).map((s) => s.id), ["s-old"]);
    assert.deepEqual(await store.listSessions!({ conversationId: "c-none" }), []);
  });
  await check(`${name}: listSessions filters by subject, and by status with it`, async () => {
    await store.createSession({ ...session("s-subj-1", "c-subj-a"), subject: "user-subj" }, "hash-subj-1");
    await store.createSession({ ...session("s-subj-2", "c-subj-b"), subject: "user-subj" }, "hash-subj-2");
    await store.createSession({ ...session("s-subj-3", "c-subj-a"), subject: "user-else" }, "hash-subj-3");
    await store.updateSession("s-subj-2", { status: "completed" });
    assert.deepEqual((await store.listSessions!({ subject: "user-subj" })).map((s) => s.id).sort(), ["s-subj-1", "s-subj-2"]);
    assert.deepEqual((await store.listSessions!({ subject: "user-subj", status: "completed" })).map((s) => s.id), ["s-subj-2"]);
    assert.deepEqual(await store.listSessions!({ subject: "user-none" }), []);
  });
  await check(`${name}: countEvents counts a session's events by kind, wake and time`, async () => {
    const c = (await store.getSession("s-c"))!;
    await store.appendEvent({ ...ev("k1", c, "a"), wake: true, at: "2026-11-24T10:00:00.000Z" });
    await store.appendEvent({ ...ev("k2", c, "b"), wake: true, at: "2026-11-24T10:05:00.000Z" });
    await store.appendEvent({ ...ev("k3", c, "opened"), kind: "lifecycle", at: "2026-11-24T10:06:00.000Z" });
    assert.equal(await store.countEvents!({ sessionId: "s-c" }), 3);
    assert.equal(await store.countEvents!({ sessionId: "s-c", kind: "domain", wake: true }), 2);
    assert.equal(await store.countEvents!({ sessionId: "s-c", wake: false }), 1);
    assert.equal(await store.countEvents!({ sessionId: "s-c", kind: "domain", since: "2026-11-24T10:01:00.000Z" }), 1);
    assert.equal(await store.countEvents!({ sessionId: "nope" }), 0);
  });
  await findEventContract(name, store);
}

// findEvent: one event of a session, the oldest match or the newest, without reading the log.
async function findEventContract(name: string, store: UiStore) {
  const s = session("s-f");
  const other = session("s-f-other");
  const at = (m: number) => `2026-11-24T10:${String(m).padStart(2, "0")}:00.000Z`;
  const e = (id: string, type: string, kind: UiEvent["kind"], wake: boolean, m: number, payload: unknown, of = s): UiEvent => ({
    ...ev(id, of, type), kind, wake, at: at(m), payload,
  });
  const events = [
    e("f1", "opened", "lifecycle", false, 0, {}),
    e("f2", "error", "error", true, 1, { code: "carrier_down", source: "load", attempts: 1 }),
    e("f3", "picked", "domain", false, 2, { slot: 1, ok: true, "a.b": "dot", 'q"k': "quote" }),
    e("f4", "error", "error", false, 2, { code: "carrier_down", source: "client", attempts: "1" }),
    e("f5", "submitted", "domain", true, 3, { slot: "1", ok: "true", n: 1.5 }),
    e("f6", "error", "error", true, 4, { code: "bad_file", action: "upload:photo", source: "action", ok: false }),
    e("f7", "left", "lifecycle", false, 5, ["code", "carrier_down"]),
    e("f8", "error", "error", true, 5, null),
  ];
  // Interleaved with another session's events that match everything, so a leak shows.
  for (const x of events) {
    await store.appendEvent(x);
    await store.appendEvent({ ...x, id: `o-${x.id}`, sessionId: other.id });
  }
  const find = store.findEvent!.bind(store);
  const id = async (q: EventMatch) => (await find(q))?.id;
  await check(`${name}: findEvent returns the whole event, the oldest match by default and the newest with last`, async () => {
    assert.deepEqual(await find({ sessionId: s.id }), events[0]);
    assert.equal(await id({ sessionId: s.id, last: true }), "f8");
    assert.equal(await id({ sessionId: s.id, type: "error" }), "f2");
    assert.equal(await id({ sessionId: s.id, type: "error", last: true }), "f8");
    assert.equal(await id({ sessionId: other.id, last: true }), "o-f8");
  });
  await check(`${name}: findEvent filters by id, type, kind and wake, alone and together, with arrays as any of`, async () => {
    assert.equal(await id({ sessionId: s.id, id: "f5" }), "f5");
    assert.equal(await id({ sessionId: s.id, id: "o-f5" }), undefined, "another session's event, by id");
    assert.equal(await id({ sessionId: s.id, id: "nope" }), undefined);
    assert.equal(await id({ sessionId: s.id, kind: "domain" }), "f3");
    assert.equal(await id({ sessionId: s.id, kind: "domain", last: true }), "f5");
    assert.equal(await id({ sessionId: s.id, wake: true }), "f2");
    assert.equal(await id({ sessionId: s.id, wake: false, kind: "error" }), "f4");
    assert.equal(await id({ sessionId: s.id, kind: "domain", wake: true }), "f5");
    assert.equal(await id({ sessionId: s.id, type: ["submitted", "picked"] }), "f3");
    assert.equal(await id({ sessionId: s.id, type: ["submitted", "picked"], last: true }), "f5");
    assert.equal(await id({ sessionId: s.id, kind: ["domain", "lifecycle"], last: true }), "f7");
    assert.equal(await id({ sessionId: s.id, type: [] }), undefined, "an empty list matches nothing");
    assert.equal(await id({ sessionId: s.id, kind: [] }), undefined);
    assert.equal(await id({ sessionId: s.id, id: "f5", type: "picked" }), undefined);
    assert.equal(await id({ sessionId: "nope" }), undefined);
  });
  await check(`${name}: findEvent's since is at or after a time, after is after an event in append order`, async () => {
    assert.equal(await id({ sessionId: s.id, since: at(2) }), "f3", "at the boundary");
    assert.equal(await id({ sessionId: s.id, since: at(2), kind: "error" }), "f4");
    assert.equal(await id({ sessionId: s.id, since: "2026-11-24T10:05:00.001Z" }), undefined);
    assert.equal(await id({ sessionId: s.id, after: "f3" }), "f4", "f4 has f3's time and still comes after it");
    assert.equal(await id({ sessionId: s.id, after: "f3", type: "error", payload: { code: "carrier_down" } }), "f4");
    assert.equal(await id({ sessionId: s.id, after: "f4", payload: { code: "carrier_down" } }), undefined);
    assert.equal(await id({ sessionId: s.id, after: "f8" }), undefined, "nothing after the last");
    await assert.rejects(find({ sessionId: s.id, after: "o-f3" }), UnknownEventError, "after is one of the session's own events");
    assert.equal(await id({ sessionId: s.id, after: "f2", since: at(3), last: true, kind: "domain" }), "f5");
    await assert.rejects(find({ sessionId: s.id, after: "nope" }), UnknownEventError, "an unknown cursor throws, as in listEvents");
  });
  await check(`${name}: findEvent's payload fields must be equal with the same JSON type, and an object's own`, async () => {
    assert.equal(await id({ sessionId: s.id, payload: { code: "carrier_down" } }), "f2");
    assert.equal(await id({ sessionId: s.id, payload: { code: "carrier_down" }, last: true }), "f4");
    assert.equal(await id({ sessionId: s.id, payload: { code: "carrier_down", source: "client" } }), "f4");
    assert.equal(await id({ sessionId: s.id, payload: { code: "carrier_down", source: ["load", "partial", "action"] }, last: true }), "f2");
    assert.equal(await id({ sessionId: s.id, payload: { source: [] } }), undefined);
    assert.equal(await id({ sessionId: s.id, payload: { attempts: 1 }, last: true }), "f2", "the number 1, not the string");
    assert.equal(await id({ sessionId: s.id, payload: { attempts: "1" } }), "f4", "the string, not the number");
    assert.equal(await id({ sessionId: s.id, payload: { slot: 1 }, last: true }), "f3");
    assert.equal(await id({ sessionId: s.id, payload: { slot: "1" } }), "f5");
    assert.equal(await id({ sessionId: s.id, payload: { ok: true }, last: true }), "f3", "true, not \"true\" nor 1");
    assert.equal(await id({ sessionId: s.id, payload: { ok: "true" } }), "f5");
    assert.equal(await id({ sessionId: s.id, payload: { ok: false } }), "f6");
    assert.equal(await id({ sessionId: s.id, payload: { ok: 1 } }), undefined);
    assert.equal(await id({ sessionId: s.id, payload: { slot: true } }), undefined, "1 isn't true");
    assert.equal(await id({ sessionId: s.id, payload: { n: 1.5 } }), "f5");
    assert.equal(await id({ sessionId: s.id, payload: { n: 1 } }), undefined);
    assert.equal(await id({ sessionId: s.id, payload: { "a.b": "dot" } }), "f3", "keys aren't paths");
    assert.equal(await id({ sessionId: s.id, payload: { 'q"k': "quote" } }), "f3");
    assert.equal(await id({ sessionId: s.id, payload: { a: "dot" } }), undefined);
    assert.equal(await id({ sessionId: s.id, payload: { "0": "code" } }), undefined, "an array payload has no fields");
    assert.equal(await id({ sessionId: s.id, payload: { toString: "x" } }), undefined, "only the payload's own fields");
    assert.equal(await id({ sessionId: s.id, payload: { code: "bad_file", action: "upload:photo" } }), "f6");
    assert.equal(await id({ sessionId: s.id, payload: { code: "bad_file", action: "upload:other" } }), undefined);
    assert.equal(await id({ sessionId: s.id, payload: {}, last: true }), "f8", "no fields: no condition");
  });
  await check(`${name}: findEvent answers like findEventIn on NULs, lone surrogates, long lists and values that aren't JSON scalars`, async () => {
    const o = session("s-f-odd");
    await store.appendEvent(e("u0", "t", "domain", false, 0, { x: "a\u0000", code: "nul" }, o));
    await store.appendEvent(e("u1", "t", "domain", false, 1, { code: "\ud800", a: null }, o));
    await store.appendEvent(e("u2", "t", "domain", false, 2, { code: "�", a: 1 }, o));
    const all = await store.listEvents({ sessionId: o.id });
    const same = async (q: EventMatch) => assert.deepEqual((await find(q))?.id, findEventIn(all, q)?.id, JSON.stringify(q));
    await same({ sessionId: o.id, type: "t", last: true });
    await same({ sessionId: o.id, payload: { code: "nul" } });
    await same({ sessionId: o.id, payload: { code: "u2" }, type: "t" });
    await same({ sessionId: o.id, payload: { x: "a\u0000" } });
    await same({ sessionId: o.id, type: "a\u0000" });
    await same({ sessionId: o.id, payload: { code: "\ud800" } });
    await same({ sessionId: o.id, payload: { code: "�" } });
    await same({ sessionId: o.id, id: "\ud800" });
    const many = Array.from({ length: 5000 }, (_, i) => (i % 2 ? `v${i}` : i));
    await same({ sessionId: o.id, payload: { a: many } });
    await same({ sessionId: o.id, payload: { a: [...many, 1] } });
    await same({ sessionId: o.id, type: [...many.map(String), "t"] });
    // Not allowed by the types, so only an untyped caller sends them: they never match, anywhere.
    const loose = (payload: Record<string, unknown>): EventMatch => ({ sessionId: o.id, payload: payload as EventMatch["payload"] });
    assert.equal(await id(loose({ a: null })), undefined);
    assert.equal(await id(loose({ a: [null, 1] })), "u2");
    assert.equal(await id(loose({ a: undefined })), undefined);
    assert.equal(await id(loose({ a: { b: 1 } })), undefined);
  });
  await check(`${name}: findEvent agrees with findEventIn(listEvents) on random queries`, async () => {
    const r = random(7);
    const pick = <T>(xs: T[]) => xs[Math.floor(r() * xs.length)]!;
    const values: (string | number | boolean)[] = ["carrier_down", "bad_file", "load", "client", "action", 1, "1", 1.5, true, "true", false, 0];
    const keys = ["code", "source", "attempts", "slot", "ok", "n", "action", "a.b"];
    const rs = session("s-f-rand");
    for (let i = 0; i < 60; i++) {
      const payload = r() < 0.15 ? pick([null, "x", [1, 2], 3]) : Object.fromEntries(keys.filter(() => r() < 0.4).map((k) => [k, pick(values)]));
      await store.appendEvent(e(`r${i}`, pick(["opened", "error", "picked", "left"]), pick(["lifecycle", "domain", "error"] as const), r() < 0.5, Math.floor(r() * 20), payload, rs));
    }
    const all = await store.listEvents({ sessionId: rs.id });
    for (let i = 0; i < 300; i++) {
      const q: EventMatch = { sessionId: rs.id };
      if (r() < 0.1) q.id = `r${Math.floor(r() * 70)}`;
      if (r() < 0.3) q.type = r() < 0.5 ? pick(["opened", "error", "picked"]) : ["error", "left"];
      if (r() < 0.3) q.kind = r() < 0.5 ? pick(["lifecycle", "domain", "error"] as const) : ["domain", "error"];
      if (r() < 0.3) q.wake = r() < 0.5;
      if (r() < 0.2) q.since = at(Math.floor(r() * 20));
      if (r() < 0.2) q.after = `r${Math.floor(r() * 60)}`;
      if (r() < 0.5) q.payload = Object.fromEntries(keys.filter(() => r() < 0.3).map((k) => [k, r() < 0.2 ? [pick(values), pick(values)] : pick(values)]));
      if (r() < 0.5) q.last = true;
      assert.deepEqual(await find(q), findEventIn(all, q), JSON.stringify(q));
    }
  });
}

// A seeded generator, so a failure repeats.
function random(seed: number) {
  return () => ((seed = (seed * 1103515245 + 12345) % 2 ** 31) / 2 ** 31);
}

await contract("memory", new MemoryStore());
await contract("sqlite", sqliteStore(join(dir, "contract.db")));
// Postgres in-process (PGlite, Postgres compiled to WebAssembly): the same SQL a pg Pool runs, no server to start.
const pg = new PGlite();
await contract("postgres", postgresStore(pg));
// A real server when TEST_DATABASE_URL is set (CI): the same contract over a pg Pool.
const server = testDatabaseUrl ? pgServer(testDatabaseUrl) : undefined;
if (server) await contract("postgres server", postgresStore((await server.database()).pool()));
// Files in a bucket (UIC-177): the same contract with the bytes on S3, on S3's limits made small so paging runs.
const s3 = fakeS3({ pageSize: 2, deleteMax: 2 });
await contract("memory + s3", objectStorageFiles(new MemoryStore(), s3Bucket(s3.client, "contract-memory", { deleteBatchSize: 2 })));
await contract("sqlite + s3", objectStorageFiles(sqliteStore(join(dir, "contract-s3.db")), s3Bucket(s3.client, "contract-sqlite", { deleteBatchSize: 2 })));
const pgS3 = new PGlite();
await contract("postgres + s3", objectStorageFiles(postgresStore(pgS3), s3Bucket(s3.client, "contract-postgres", { prefix: "ui-calling/", deleteBatchSize: 2 })));
await objectStorage();

/** What only a store with its files in a bucket can get wrong: where the bytes are, and what's left there. */
async function objectStorage() {
  const upload = (id: string, sessionId: string): UiFile => ({ id, sessionId, slot: "photos", name: `${id}.png`, type: "image/png", size: 3, at: new Date().toISOString() });
  const fresh = (bucket: string) => {
    const base = new MemoryStore();
    return { base, store: objectStorageFiles(base, s3Bucket(s3.client, bucket, { prefix: "ui/", deleteBatchSize: 2 })) };
  };
  await check("s3: the bytes go to the bucket, under the session; the store keeps the rest of the file", async () => {
    const { base, store } = fresh("where");
    await store.putFile!(upload("f1", "s1"), new Uint8Array([1, 2, 3]));
    assert.deepEqual(s3.keys("where"), ["ui/s1/f1"]);
    assert.equal(s3.objects.get("where/ui/s1/f1")!.type, "image/png");
    assert.equal((await base.getFile("f1"))!.bytes.length, 0, "no bytes in the store");
    const got = await store.getFile!("f1");
    assert.deepEqual([...got!.bytes], [1, 2, 3]);
    assert.equal(got!.file.name, "f1.png");
    assert.deepEqual((await store.listFiles!("s1")).map((f) => f.id), ["f1"]);
    assert.equal(await store.fileExists!("f1"), true);
    await store.deleteFile!("f1");
    assert.deepEqual(s3.keys("where"), [], "deleting a file deletes its object");
    assert.equal(await store.getFile!("f1"), undefined);
  });
  await check("s3: forget deletes the bucket's objects for the sessions it deletes, and only those, past a page of keys", async () => {
    const { store } = fresh("forget");
    const s = (id: string, conversationId: string, subject: string, expiresAt?: string) => ({ ...session(id, conversationId), subject, ...(expiresAt ? { expiresAt } : {}) });
    const sessions = [s("a1", "conv-a", "u1"), s("a2", "conv-a", "u1"), s("b1", "conv-b", "u2"), s("c1", "conv-c", "u3", "2020-01-01T00:00:00.000Z")];
    for (const x of sessions) await store.createSession(x, `h-${x.id}`);
    // More files than a list page or a delete request holds (2 each here).
    for (const [f, sid] of [["fa1", "a1"], ["fa2", "a1"], ["fa3", "a1"], ["fa4", "a2"], ["fb1", "b1"], ["fc1", "c1"]] as const) await store.putFile!(upload(f, sid), new Uint8Array([1]));
    // Objects the store doesn't list (uploads that landed meanwhile), more than a list page.
    for (const o of ["o1", "o2", "o3"]) s3.objects.set(`forget/ui/a1/${o}`, { bytes: new Uint8Array([1]) });
    const before = s3.calls.length;
    assert.deepEqual(await store.forget!({ conversationId: "conv-a" }), { sessions: 2, events: 0, files: 4 });
    const made = s3.calls.slice(before);
    assert.deepEqual(made.filter((c) => c.startsWith("delete-many")), ["delete-many 2", "delete-many 2", "delete-many 2", "delete-many 1"], "the listed four, then the three by prefix, in requests of two");
    assert.equal(made.filter((c) => c === "list ui/a1/").length, 2, "a1's three unlisted keys take two list pages");
    assert.deepEqual(s3.keys("forget"), ["ui/b1/fb1", "ui/c1/fc1"]);
    const cron = s3.calls.length;
    assert.equal((await store.forget!({ expiredBefore: new Date().toISOString() })).files, 1);
    assert.deepEqual(s3.calls.slice(cron), ["delete ui/c1/fc1"], "a link long expired takes no uploads: no list request");
    assert.deepEqual(s3.keys("forget"), ["ui/b1/fb1"]);
    await store.forget!({ subject: "u2" });
    assert.deepEqual(s3.keys("forget"), []);
  });
  await check("s3: an upload that ends after forget deleted its session leaves nothing in the bucket", async () => {
    const { store } = fresh("late");
    await store.createSession({ ...session("gone", "conv-gone"), subject: "u-gone" }, "h-gone");
    await store.forget!({ subject: "u-gone" });
    await store.putFile!(upload("f-late", "gone"), new Uint8Array([1, 2]));
    assert.equal(await store.getFile!("f-late"), undefined);
    assert.deepEqual(s3.keys("late"), [], "the object it wrote is deleted again");
  });
  await check("s3: an upload the bucket refuses stores nothing, and the error reaches the caller", async () => {
    const { base, store } = fresh("refuse");
    s3.failNext.put = 1;
    await assert.rejects(store.putFile!(upload("f1", "s1"), new Uint8Array([1])));
    assert.deepEqual(await base.listFiles("s1"), []);
    assert.deepEqual(s3.keys("refuse"), []);
  });
  await check("s3: a delete the bucket refuses keeps the file listed, so deleting it again works", async () => {
    const { store } = fresh("undeleted");
    await store.putFile!(upload("f1", "s1"), new Uint8Array([1]));
    s3.failNext.delete = 1;
    await assert.rejects(store.deleteFile!("f1"));
    assert.deepEqual((await store.listFiles!("s1")).map((f) => f.id), ["f1"], "still listed: nothing points at a lost object");
    await store.deleteFile!("f1");
    assert.deepEqual(s3.keys("undeleted"), []);
  });
  await check("s3: wrapping a store opens nothing: no database file, no query, until it's used (next build, Docker)", async () => {
    const path = join(dir, "lazy-s3.db");
    const lite = objectStorageFiles(sqliteStore(path), s3Bucket(s3.client, "lazy"));
    assert.equal(existsSync(path), false, "wrapping sqliteStore must not create the database");
    await lite.getSession("none");
    assert.equal(existsSync(path), true);
    let queries = 0;
    const down = { query: async () => { queries++; throw new Error("no database at build time"); } };
    const pgWrapped = objectStorageFiles(postgresStore(down), s3Bucket(s3.client, "lazy"));
    await new Promise((r) => setTimeout(r, 10));
    assert.equal(queries, 0, "wrapping postgresStore must not query");
    await assert.rejects(pgWrapped.getSession("none"), /no database/);
  });
  await check("s3: a forget the bucket refuses before the store forgot deletes nothing, so asking again deletes the sessions and their objects", async () => {
    for (const fail of ["delete", "list"] as const) {
      const { store } = fresh(`forget-retry-${fail}`);
      await store.createSession({ ...session(`r-${fail}`, "conv-r"), subject: `u-${fail}` }, `h-r-${fail}`);
      await store.putFile!(upload(`fr-${fail}`, `r-${fail}`), new Uint8Array([1]));
      await store.putFile!(upload(`fr2-${fail}`, `r-${fail}`), new Uint8Array([1]));
      s3.failNext[fail] = 1;
      if (fail === "delete") {
        await assert.rejects(store.forget!({ subject: `u-${fail}` }));
        assert.equal((await store.forget!({ subject: `u-${fail}` })).sessions, 1, "the retry finds the session");
      } else {
        // A list fails in the pass by prefix, after the store forgot: it's logged, and forget still answers.
        const log = console.error;
        let logged = "";
        console.error = (m: string) => (logged = m);
        const result = await store.forget!({ subject: `u-${fail}` }).finally(() => (console.error = log));
        assert.deepEqual(result, { sessions: 1, events: 0, files: 2 });
        assert.match(logged, /r-list\//, "the log names the prefix it couldn't sweep");
      }
      s3.failNext[fail] = 0;
      assert.deepEqual(s3.keys(`forget-retry-${fail}`), [], `${fail}: no object is left`);
    }
  });
  await check("s3: objects a delete request leaves in place, or a bucket that doesn't exist, are errors, not files that look gone", async () => {
    const { store } = fresh("partial");
    await store.createSession({ ...session("p1", "conv-p"), subject: "u-p" }, "h-p1");
    for (const f of ["pa", "pb"]) await store.putFile!(upload(f, "p1"), new Uint8Array([1]));
    s3.undeletable.add("ui/p1/pa");
    await assert.rejects(store.forget!({ subject: "u-p" }), /didn't delete 1 object/);
    s3.undeletable.clear();
    assert.equal((await store.forget!({ subject: "u-p" })).sessions, 1);
    assert.deepEqual(s3.keys("partial"), []);
    const { store: typo } = fresh("typo");
    await typo.putFile!(upload("t1", "s1"), new Uint8Array([1])).catch(() => {});
    s3.missingBuckets.add("typo");
    await assert.rejects(typo.putFile!(upload("t2", "s1"), new Uint8Array([1])), /NoSuchBucket/);
    await assert.rejects(typo.getFile!("t1"), /NoSuchBucket/, "a missing bucket isn't a missing file");
    s3.missingBuckets.delete("typo");
  });
  await check("s3: a file whose object is gone reads as no file, not as an empty one", async () => {
    const { store } = fresh("lost");
    await store.putFile!(upload("f1", "s1"), new Uint8Array([1]));
    s3.objects.delete("lost/ui/s1/f1");
    assert.equal(await store.getFile!("f1"), undefined);
  });
  await check("s3: wrapping a store without files, or forgetting on one that can't list sessions, says what's missing", async () => {
    const bucket = s3Bucket(s3.client, "missing");
    const { putFile: _p, getFile: _g, listFiles: _l, deleteFile: _d, ...noFiles } = new MemoryStore() as unknown as Record<string, unknown>;
    void [_p, _g, _l, _d];
    assert.throws(() => objectStorageFiles(noFiles as unknown as UiStore, bucket), /putFile/);
    const base = new MemoryStore();
    const noList = objectStorageFiles(Object.assign(Object.create(base), { listSessions: undefined }) as UiStore, bucket);
    await assert.rejects(noList.forget!({ subject: "u" }), /listSessions/);
  });
}

// A surface and a helper to build a runtime over a given store, as a fresh process would.
const ticket = defineSurface({
  name: "ticket",
  description: "Shows a ticket.",
  input: z.object({ ticket_id: z.string() }),
  data: z.object({ id: z.string(), closed: z.boolean() }),
  events: { close: event(z.object({}), { describe: () => "User asked to close the ticket", wake: true }) },
});
const boot = (store: UiStore, abandonAfterMs?: number, more: Partial<UiCallingOptions> = {}) => {
  const woke: UiEvent[] = [];
  const ui = createUiCalling({
    ...more,
    baseUrl: "https://ui.example.com",
    store,
    abandonAfterMs,
    onEvent: (e) => void (e.wake && woke.push(e)),
    surfaces: [
      implement(ticket, {
        resolve: async ({ ticket_id }) => ({ id: ticket_id, closed: false }),
        summarize: (d) => `Ticket ${d.id}${d.closed ? " closed" : ""}.`,
        on: { close: async (_p, ctx) => ({ id: String(ctx.session.input.ticket_id), closed: true }) },
      }),
    ],
  });
  return { ui, woke };
};

await check("lazy: creating the store, an identity and a runtime opens nothing until the first request (next build imports them)", async () => {
  const path = join(dir, "lazy", "app.db");
  const store = sqliteStore(path);
  sqliteIdentity(store);
  const ui = createUiCalling({ baseUrl: "https://ui.example.com", store, abandonAfterMs: 1000, surfaces: [implement(ticket, { resolve: async () => ({ id: "T-1", closed: false }), summarize: () => "" })] });
  assert.equal(existsSync(path), false, "importing ui.ts must not create the database");
  await ui.call("show_ticket", { ticket_id: "T-1" }, { conversationId: "c", subject: "u" });
  assert.equal(existsSync(path), true, "the first request opens it");
  store.close();
});

await check("identity: codes link a subject once, expire, survive a reload, and lock per customer across chats", async () => {
  const store = sqliteStore(":memory:");
  const identity = sqliteIdentity(store, { maxAttempts: 3, codeTtlMs: 60_000 });
  assert.equal(identity.customerFor("wa:1"), undefined);
  const code = identity.startVerification("wa:1", "E-100")!;
  assert.match(code, /^\d{6}$/);
  assert.equal(identity.pending("wa:1")?.customerId, "E-100", "still waiting after a reload");
  assert.deepEqual(identity.verify("wa:1", "000000" === code ? "111111" : "000000"), { ok: false, reason: "wrong_code", attemptsLeft: 2 });
  assert.deepEqual(identity.verify("wa:1", code), { ok: true, customerId: "E-100" });
  assert.equal(identity.customerFor("wa:1"), "E-100");
  assert.equal(identity.verify("wa:1", code).ok, false, "a code works once");
  // Another chat guessing the same customer's code shares the attempt count, and gets locked out.
  identity.startVerification("wa:2", "E-200");
  identity.startVerification("wa:3", "E-200");
  identity.verify("wa:2", "x");
  identity.verify("wa:3", "y");
  assert.equal(identity.startVerification("wa:4", "E-200") !== undefined, true);
  assert.deepEqual(identity.verify("wa:4", "z"), { ok: false, reason: "locked" });
  assert.equal(identity.startVerification("wa:5", "E-200"), undefined, "no new codes while locked");
  // The right code on the last attempt gets in, and gives every attempt back.
  const last = identity.startVerification("wa:7", "E-400")!;
  identity.verify("wa:7", "x");
  assert.deepEqual(identity.verify("wa:7", "x"), { ok: false, reason: "wrong_code", attemptsLeft: 1 });
  assert.deepEqual(identity.verify("wa:7", last), { ok: true, customerId: "E-400" });
  identity.startVerification("wa:7", "E-400");
  assert.deepEqual(identity.verify("wa:7", "x"), { ok: false, reason: "wrong_code", attemptsLeft: 2 });
  // A lock that ran out starts the count again.
  const brief = sqliteIdentity(store, { maxAttempts: 2, lockMs: 30 });
  brief.startVerification("wa:8", "E-500");
  brief.verify("wa:8", "x");
  assert.deepEqual(brief.verify("wa:8", "x"), { ok: false, reason: "locked" });
  await new Promise((r) => setTimeout(r, 40));
  const again = brief.startVerification("wa:8", "E-500")!;
  assert.deepEqual(brief.verify("wa:8", "x"), { ok: false, reason: "wrong_code", attemptsLeft: 1 });
  assert.deepEqual(brief.verify("wa:8", again), { ok: true, customerId: "E-500" });
  // An expired code says so, and a phone-number change keeps the link.
  const short = sqliteIdentity(store, { codeTtlMs: -1 });
  const old = short.startVerification("wa:6", "E-300")!;
  assert.deepEqual(short.verify("wa:6", old), { ok: false, reason: "expired" });
  assert.equal(identity.moveLink("wa:1", "wa:1-new"), true);
  assert.equal(identity.customerFor("wa:1-new"), "E-100");
  assert.equal(identity.customerFor("wa:1"), "E-100", "links already sent to the old number keep working");
  identity.moveLink("wa:1-new", "wa:1-newer", { keepOld: false });
  assert.equal(identity.customerFor("wa:1-new"), undefined);
});

await check("identity: PIN and code verifiers check the linked customer and share one lockout", async () => {
  const store = sqliteStore(":memory:");
  const identity = sqliteIdentity(store, { maxAttempts: 3 });
  const who = { subject: "wa:pin", conversationId: "c" };
  const pin = identity.pinVerifier();
  assert.equal(await pin.check(who, "1234"), false, "not linked: no PIN to check");
  identity.link("wa:pin", "C-9");
  assert.throws(() => identity.setPin("C-9", "12"), /4 to 8 digits/);
  identity.setPin("C-9", "4821");
  assert.equal(identity.hasPin("C-9"), true);
  // Stored hashed: no column holds the PIN, and the hash is scrypt of the PIN with the row's own salt. (Searching the
  // row for "4821" failed now and then: the random hex salt and hash contain it by chance, ~0.14% of runs, UIC-168.)
  const pinRows = store.db.prepare("SELECT * FROM ui_pins").all() as { salt: string; hash: string }[];
  assert.equal(pinRows.length, 1);
  assert.ok(Object.values(pinRows[0]).every((v) => v !== "4821"), "stored hashed: no column is the PIN");
  assert.equal(pinRows[0].hash, scryptSync("4821", pinRows[0].salt, 32).toString("hex"), "stored hashed: scrypt with the row's salt");
  identity.setPin("C-10", "4821");
  const salts = (store.db.prepare("SELECT salt FROM ui_pins").all() as { salt: string }[]).map((r) => r.salt);
  assert.equal(new Set(salts).size, 2, "each customer gets its own salt");
  assert.equal(await pin.check(who, "4821"), true);
  assert.equal(await pin.check({ ...who, subject: "wa:other" }, "4821"), false, "another chat isn't that customer");
  const delivered: string[] = [];
  const code = identity.codeVerifier({ deliver: async (_c, c) => void delivered.push(c) });
  await code.send!(who, "es");
  assert.equal(delivered.length, 1);
  assert.equal(await code.check(who, delivered[0]), true);
  assert.equal(await code.check(who, delivered[0]), false, "a code works once");
  await assert.rejects(code.send!({ ...who, subject: "wa:nobody" }, "es"), { code: "not_linked" });
  // Wrong PINs lock the customer out, for codes too.
  for (let i = 0; i < 3; i++) await pin.check(who, "0000");
  assert.equal(await pin.check(who, "4821"), false, "locked, even with the right PIN");
  await assert.rejects(code.send!(who, "es"), { code: "locked" });
  store.close();
});

await check("restart: a link sent before a restart still opens, and the agent's context is still there", async () => {
  const file = join(dir, "restart.db");
  const before = sqliteStore(file);
  const first = boot(before).ui;
  const run = await first.runTool("show_ticket", { ticket_id: "T-7", locale: "es" }, { conversationId: "conv", subject: "u" });
  assert.ok(run.ok && !run.silent);
  const token = run.link.url.split("/s/")[1];
  await first.emit(token, "opened");
  before.close();

  // New process: new store object, same file.
  const after = sqliteStore(file);
  const second = boot(after).ui;
  const open = await second.open(token);
  assert.equal(open.locale, "es");
  const { event } = await second.emit(token, "close", {});
  assert.match(event?.state ?? "", /Ticket T-7 closed/);
  const all = await second.events("conv");
  assert.deepEqual(all.map((e) => e.type), ["opened", "close"]);
  // The cursor survives the restart: catch up from the last event handled before it.
  assert.deepEqual((await second.events("conv", { after: all[0].id })).map((e) => e.type), ["close"]);
  after.close();
});

await check("restart: an abandon timer that was running is re-armed with the time it had left", async () => {
  const file = join(dir, "abandon.db");
  const before = sqliteStore(file);
  const first = boot(before).ui; // no abandonAfterMs here, so the only timer will be the restored one
  const run = await first.runTool("show_ticket", { ticket_id: "T-8" }, { conversationId: "conv2", subject: "u" });
  assert.ok(run.ok && !run.silent);
  await first.emit(run.link.url.split("/s/")[1], "opened");
  before.close();

  const after = sqliteStore(file);
  const second = boot(after, 150);
  await second.ui.ready;
  await new Promise((r) => setTimeout(r, 400));
  assert.deepEqual(second.woke.map((e) => e.type), ["abandoned"], "the agent is woken once, after the restart");
  assert.equal((await after.listSessions!({ status: "abandoned" })).length, 1);
  after.close();
});

await check("turns: two instances on one database never run a conversation's turns at once, and run them all", async () => {
  // Two store objects on one file are two connections, as two processes would have.
  const file = join(dir, "turns.db");
  const [a, b] = [sqliteStore(file), sqliteStore(file)];
  const instances = [boot(a).ui, boot(b).ui];
  let running = 0;
  let most = 0;
  const done: number[] = [];
  const turn = (n: number) => async () => {
    most = Math.max(most, ++running);
    await new Promise((r) => setTimeout(r, 20));
    running--;
    done.push(n);
    return n;
  };
  const results = await Promise.all([0, 1, 2, 3, 4, 5].map((n) => instances[n % 2].turn("conv-turns", turn(n))));
  assert.deepEqual(results, [0, 1, 2, 3, 4, 5]);
  assert.equal(most, 1, "never two at once");
  assert.equal(done.length, 6);
  // A failed turn frees the conversation for the next one.
  await assert.rejects(instances[0].turn("conv-turns", () => Promise.reject(new Error("model down"))), /model down/);
  assert.equal(await instances[1].turn("conv-turns", () => "next"), "next");
  // Waiting has a limit: a turn held elsewhere for too long throws instead of hanging the request.
  await a.acquireTurn!("conv-stuck", "crashed-elsewhere", 60_000);
  await assert.rejects(instances[1].turn("conv-stuck", () => "never", { waitMs: 100 }), TurnBusyError);
  a.close();
  b.close();
});

await check("instances: two on one database record the first open once and the abandon once, with sweep() instead of timers", async () => {
  const file = join(dir, "sweep.db");
  const [a, b] = [sqliteStore(file), sqliteStore(file)];
  const [x, y] = [boot(a, 50, { abandonTimers: false }), boot(b, 50, { abandonTimers: false })];
  const run = await x.ui.runTool("show_ticket", { ticket_id: "T-9" }, { conversationId: "conv-sweep", subject: "u" });
  assert.ok(run.ok && !run.silent);
  const t = run.link.url.split("/s/")[1];
  // Two tabs opening the link at once, each served by a different instance.
  const opens = await Promise.all([x.ui.emit(t, "opened"), y.ui.emit(t, "opened")]);
  assert.deepEqual(opens.map((o) => o.event?.type).sort(), ["opened", "returned"], "only one of them is the first open");
  await new Promise((r) => setTimeout(r, 120));
  assert.equal(x.woke.length + y.woke.length, 0, "no timers ran");
  // A cron on every instance, firing together.
  const swept = await Promise.all([x.ui.sweep(), y.ui.sweep(), x.ui.sweep()]);
  assert.equal(swept.reduce((n, s) => n + s.abandoned, 0), 1, "one of them marks it");
  assert.deepEqual([...x.woke, ...y.woke].map((e) => e.type), ["abandoned"], "the agent is woken once");
  assert.equal((await x.ui.events("conv-sweep")).filter((e) => e.type === "abandoned").length, 1);
  assert.deepEqual(await y.ui.sweep(), { abandoned: 0 }, "nothing left to sweep");
  a.close();
  b.close();
});

async function twoInstances(name: string, another: () => UiStore) {
  await check(`${name}: two instances on one database open a link once, abandon it once and take turns`, async () => {
    const [a, b] = [another(), another()];
    const [x, y] = [boot(a, 50, { abandonTimers: false }), boot(b, 50, { abandonTimers: false })];
    const run = await x.ui.runTool("show_ticket", { ticket_id: "T-3" }, { conversationId: "pg-conv", subject: "u" });
    assert.ok(run.ok && !run.silent);
    const t = run.link.url.split("/s/")[1];
    const opens = await Promise.all([x.ui.emit(t, "opened"), y.ui.emit(t, "opened")]);
    assert.deepEqual(opens.map((o) => o.event?.type).sort(), ["opened", "returned"]);
    await new Promise((r) => setTimeout(r, 80));
    const swept = await Promise.all([x.ui.sweep(), y.ui.sweep()]);
    assert.equal(swept.reduce((n, s) => n + s.abandoned, 0), 1);
    assert.deepEqual([...x.woke, ...y.woke].map((e) => e.type), ["abandoned"]);
    // A new runtime on the same database, as after a deploy: the context is all there.
    const z = boot(another());
    assert.deepEqual((await z.ui.events("pg-conv")).map((e) => e.type), ["opened", "returned", "abandoned"]);
    let running = 0;
    let most = 0;
    await Promise.all([0, 1, 2, 3].map((n) => [x, y][n % 2].ui.turn("pg-turns", async () => {
      most = Math.max(most, ++running);
      await new Promise((r) => setTimeout(r, 15));
      running--;
    })));
    assert.equal(most, 1, "never two turns at once");
  });
}

/**
 * Makes a race certain: a third connection holds a row lock (`sql`, in a transaction) until `waiters` queries are
 * queued behind it, as pg_stat_activity shows, then rolls back so they all go at once.
 */
async function raced<T>(lock: Pool, sql: string, params: unknown[], waiters: number, run: () => Promise<T>[]): Promise<T[]> {
  const holder = await lock.connect();
  try {
    await holder.query("BEGIN");
    await holder.query(sql, params);
    const all = Promise.all(run());
    for (let waited = 0; ; waited += 10) {
      const { rows } = await lock.query("SELECT count(*)::int AS n FROM pg_stat_activity WHERE datname = current_database() AND wait_event_type = 'Lock'");
      if (rows[0].n >= waiters) break;
      assert.ok(waited < 3000, `only ${rows[0].n} of ${waiters} queries reached the lock`);
      await new Promise((r) => setTimeout(r, 10));
    }
    await holder.query("ROLLBACK");
    return await all;
  } finally {
    holder.release();
  }
}

/** What a single connection can't show: two pools on one server, at the same moment. */
async function serverRaces(server: ReturnType<typeof pgServer>) {
  await check("postgres server: instances starting at once on an empty database both create the tables", async () => {
    for (let i = 0; i < 5; i++) {
      const db = await server.database();
      const [a, b, c] = [postgresStore(db.pool()), postgresStore(db.pool()), postgresStore(db.pool())];
      await Promise.all([a.ready, b.ready, c.ready]);
      await a.createSession(session(`s-cold-${i}`), `h-cold-${i}`);
      assert.equal((await c.getSession(`s-cold-${i}`))?.id, `s-cold-${i}`);
    }
  });

  const db = await server.database();
  const [a, b] = [postgresStore(db.pool()), postgresStore(db.pool())];
  const lock = db.pool();
  await Promise.all([a.ready, b.ready]);

  await check("postgres server: an event key claimed by two instances at once goes to one of them", async () => {
    for (let i = 0; i < 25; i++) {
      const claims = await raced(lock, "INSERT INTO ui_event_keys (session_id, key, claimed_at) VALUES ('s-race', $1, now())", [`k${i}`], 2, () => [
        a.claimEventKey!("s-race", `k${i}`, 60_000),
        b.claimEventKey!("s-race", `k${i}`, 60_000),
      ]);
      assert.deepEqual(claims.map((c) => c.status).sort(), ["claimed", "running"], `key k${i}`);
    }
  });

  await check("postgres server: an event whose commit lands after a later one's is still read by a reader past that later one", async () => {
    const s = session("s-order");
    await a.createSession(s, "h-order");
    await a.appendEvent(ev("o1", s, "first"));
    // Instance A appends with the store's own SQL, but its commit is slow (a busy connection, a pause): the insert
    // runs inside a transaction this test ends later. Instance B appends right after it.
    const slow = await lock.connect();
    let held = true;
    const pool = db.pool();
    const slowA = postgresStore({
      query: async (text, params) => {
        if (held && text.includes("INSERT INTO ui_events")) {
          held = false;
          await slow.query("BEGIN");
        } else return pool.query(text, params);
        return slow.query(text, params);
      },
    });
    const seen: string[] = [];
    try {
      await slowA.appendEvent(ev("o2", s, "second"));
      let landed = false;
      const third = b.appendEvent(ev("o3", s, "third")).then(() => void (landed = true));
      // B's insert either committed already or waits for A's: give it the time to do either.
      for (let waited = 0; !landed; waited += 10) {
        const { rows } = await lock.query("SELECT count(*)::int AS n FROM pg_stat_activity WHERE datname = current_database() AND wait_event_type = 'Lock'");
        if (rows[0].n > 0 || waited > 1000) break;
        await new Promise((r) => setTimeout(r, 10));
      }
      // A reader catches up now, while the second isn't committed...
      seen.push(...(await a.listEvents({ sessionId: s.id, after: "o1" })).map((e) => e.id));
      await slow.query("COMMIT");
      await third;
    } finally {
      await slow.query("ROLLBACK").catch(() => {}); // a failure above mustn't hand the pool a client holding c1's lock
      slow.release();
    }
    // ...then goes on from the last one it saw: between the two reads it gets both, each once.
    seen.push(...(await a.listEvents({ sessionId: s.id, after: seen.at(-1) ?? "o1" })).map((e) => e.id));
    assert.deepEqual([...seen].sort(), ["o2", "o3"], `read ${JSON.stringify(seen)}: none skipped, none twice`);
  });

  await check("postgres server: an event whose commit is slow holds back only its own conversation's", async () => {
    const [x, y] = [session("s-wait-x"), session("s-wait-y", "c-other")];
    await a.createSession(x, "h-wait-x");
    await a.createSession(y, "h-wait-y");
    const slow = await lock.connect();
    let held = true;
    const pool = db.pool();
    const slowA = postgresStore({
      query: async (text, params) => {
        if (held && text.includes("INSERT INTO ui_events")) {
          held = false;
          await slow.query("BEGIN");
          return slow.query(text, params);
        }
        return pool.query(text, params);
      },
    });
    try {
      await slowA.appendEvent(ev("w1", x, "slow"));
      // If the lock ever held every conversation, this append would wait for the commit below forever: race it.
      const other = b.appendEvent(ev("w2", y, "other conversation")).then(() => "appended" as const);
      other.catch(() => {}); // a late failure after losing the race isn't an unhandled rejection
      const late = new Promise<"held back">((r) => setTimeout(() => r("held back"), 1000).unref());
      assert.equal(await Promise.race([other, late]), "appended", "another conversation's event isn't held back");
      assert.deepEqual((await a.listEvents({ sessionId: y.id })).map((e) => e.id), ["w2"]);
    } finally {
      await slow.query("COMMIT").catch(() => {});
      slow.release();
    }
  });

  // UIC-133: what another instance is still writing when forget runs is deleted with it, or never stored.
  const leftOf = async (id: string) => {
    const left: string[] = [];
    for (const t of ["ui_events", "ui_files", "ui_event_keys"]) {
      const n = (await lock.query(`SELECT count(*)::int AS n FROM ${t} WHERE session_id = $1`, [id])).rows[0].n;
      if (n) left.push(`${n} in ${t}`);
    }
    // Only its ID, as a tombstone.
    const row = (await lock.query("SELECT conversation_id, subject, data::text AS data FROM ui_sessions WHERE id = $1", [id])).rows[0];
    if (row && (row.conversation_id || row.subject || row.data !== "{}")) left.push(`the session: ${JSON.stringify(row)}`);
    return left;
  };
  const waitingOnLock = async () => {
    for (let waited = 0; ; waited += 10) {
      const { rows } = await lock.query("SELECT count(*)::int AS n FROM pg_stat_activity WHERE datname = current_database() AND wait_event_type = 'Lock'");
      if (rows[0].n > 0) return;
      assert.ok(waited < 3000, "nothing waited on the lock");
      await new Promise((r) => setTimeout(r, 10));
    }
  };
  const file = (id: string, sessionId: string) => ({ id, sessionId, slot: "photos", name: "x.png", type: "image/png", size: 1, at: new Date().toISOString() });

  await check("postgres server: forget while another instance's event, file and keys aren't committed yet deletes them once they are", async () => {
    const s = { ...session("s-fg-slow", "c-fg-slow"), subject: "user-fg-slow" };
    await a.createSession(s, "h-fg-slow");
    await a.claimEventKey!(s.id, "key-run", 60_000);
    // Instance A's writes as the end of an action would make them, in a transaction this test commits later.
    const slow = await lock.connect();
    const slowA = postgresStore({ query: (text, params) => slow.query(text, params) }, { createTables: false });
    try {
      await slow.query("BEGIN");
      await slowA.appendEvent(ev("e-fg-slow", s, "booked"));
      await slowA.putFile!(file("f-fg-slow", s.id), new Uint8Array([1]));
      await slowA.finishEventKey!(s.id, "key-run", "e-fg-slow");
      await slowA.claimEventKey!(s.id, "ui-calling:wake:0", 60_000);
      const forgot = b.forget!({ subject: s.subject });
      await waitingOnLock();
      await slow.query("COMMIT");
      assert.deepEqual(await forgot, { sessions: 1, events: 1, files: 1 });
    } finally {
      await slow.query("ROLLBACK").catch(() => {});
      slow.release();
    }
    assert.deepEqual(await leftOf(s.id), [], "nothing of the session is left");
  });

  await check("postgres server: a write that reaches the session while forget marks it stores nothing", async () => {
    const s = { ...session("s-fg-mark", "c-fg-mark"), subject: "user-fg-mark" };
    await a.createSession(s, "h-fg-mark");
    await a.claimEventKey!(s.id, "key-run", 60_000);
    // Forget on instance B, its first statement held uncommitted: the writes start before it ends.
    const slow = await lock.connect();
    const pool = db.pool();
    let marked!: () => void;
    const markedNow = new Promise<void>((r) => (marked = r));
    let release!: () => void;
    const commit = new Promise<void>((r) => (release = r));
    const slowB = postgresStore({
      query: async (text, params) => {
        if (!text.startsWith("UPDATE ui_sessions SET status = 'ui-calling:forgetting'")) return pool.query(text, params);
        await slow.query("BEGIN");
        const r = await slow.query(text, params);
        marked();
        await commit;
        await slow.query("COMMIT");
        return r;
      },
    }, { createTables: false });
    try {
      const forgot = slowB.forget!({ subject: s.subject });
      await Promise.race([markedNow, forgot.then(() => assert.fail("forget deleted the session without marking it first"))]);
      const writes = Promise.all([
        a.appendEvent(ev("e-fg-mark", s, "booked")),
        a.putFile!(file("f-fg-mark", s.id), new Uint8Array([1])),
        a.finishEventKey!(s.id, "key-run", "e-fg-mark"),
        a.claimEventKey!(s.id, "ui-calling:wake:0", 60_000),
      ]);
      await waitingOnLock();
      release();
      const [, , , claim] = await writes;
      assert.notEqual(claim.status, "claimed", "no key claimed for it");
      assert.deepEqual(await forgot, { sessions: 1, events: 0, files: 0 });
    } finally {
      release();
      await slow.query("ROLLBACK").catch(() => {});
      slow.release();
    }
    assert.deepEqual(await leftOf(s.id), [], "nothing of the session is left");
    // And what comes after forget ended.
    await a.appendEvent(ev("e-fg-late", s, "booked"));
    assert.deepEqual(await leftOf(s.id), [], "nor after");
  });

  await check("postgres server: writes to a session don't wait for each other's locks, nor for updates of the session", async () => {
    const s = session("s-fg-busy", "c-fg-busy");
    await a.createSession(s, "h-fg-busy");
    // A session update held open: event and key writes for that session go through meanwhile.
    const holder = await lock.connect();
    try {
      await holder.query("BEGIN");
      await holder.query("UPDATE ui_sessions SET data = data || '{\"x\":1}'::jsonb WHERE id = $1", [s.id]);
      const done = Promise.all([a.appendEvent(ev("e-fg-busy", s, "booked")), b.claimEventKey!(s.id, "key-busy", 60_000)]).then(() => "written" as const);
      done.catch(() => {});
      const late = new Promise<"held back">((r) => setTimeout(() => r("held back"), 1000).unref());
      assert.equal(await Promise.race([done, late]), "written");
    } finally {
      await holder.query("COMMIT").catch(() => {});
      holder.release();
    }
  });

  await check("postgres server: a turn asked for by two instances at once is held by one", async () => {
    for (let i = 0; i < 25; i++) {
      const got = await raced(lock, "INSERT INTO ui_turns (conversation_id, holder, expires_at) VALUES ($1, 'lock', now())", [`c-race-${i}`], 2, () => [
        a.acquireTurn!(`c-race-${i}`, "a", 60_000),
        b.acquireTurn!(`c-race-${i}`, "b", 60_000),
      ]);
      assert.equal(got.filter(Boolean).length, 1, `conversation c-race-${i}`);
    }
  });

  await check("postgres server: mergeLive, addToSession, updateSession and updateSessionIf from two pools at once lose nothing", async () => {
    await a.createSession(session("s-live"), "h-live");
    const n = 30;
    const at = new Date().toISOString();
    // Each pool has 4 connections: 8 writes wait on the row at once, the rest queue in the pools behind them.
    const moved = await raced<unknown>(lock, "SELECT 1 FROM ui_sessions WHERE id = 's-live' FOR UPDATE", [], 8, () => [
      a.updateSessionIf!("s-live", "sent", { status: "opened", openedAt: at }),
      b.updateSessionIf!("s-live", "sent", { status: "opened", openedAt: at }),
      ...Array.from({ length: n }, (_, i) => a.mergeLive!("s-live", { [`a${i}`]: i }, at)),
      ...Array.from({ length: n }, (_, i) => b.mergeLive!("s-live", { [`b${i}`]: i }, at)),
      ...Array.from({ length: n }, (_, i) => [a, b][i % 2].updateSession("s-live", { [`u${i}`]: i } as Partial<UiSession>)),
      ...Array.from({ length: n }, (_, i) => [a, b][i % 2].addToSession!("s-live", "verifyFailures", 1, 5)),
    ]);
    assert.equal(moved.slice(0, 2).filter(Boolean).length, 1, "one status move wins");
    const s = (await b.getSession("s-live")) as UiSession & Record<string, unknown>;
    assert.equal(s.status, "opened");
    assert.equal(s.live?.revision, 2 * n, "every merge counted");
    assert.equal(s.verifyFailures, 5, "counted up to max, not past it");
    assert.deepEqual(moved.slice(-n).filter(Boolean).sort(), [1, 2, 3, 4, 5]);
    for (let i = 0; i < n; i++) {
      assert.equal(s.live?.data[`a${i}`], i);
      assert.equal(s.live?.data[`b${i}`], i);
      assert.equal(s[`u${i}`], i, `updateSession u${i} kept`);
    }
    assert.deepEqual((await a.listSessions!({ status: "opened" })).map((x) => x.id), ["s-live"], "the status column moved with the data");
  });
}

await check("postgres: findEvent on a session with a stored NUL or lone surrogate never fails, inside a transaction too", async () => {
  const db = new PGlite();
  const base = postgresStore(db);
  const o = session("s-nul");
  const at = new Date().toISOString();
  await base.appendEvent({ ...ev("n0", o, "t"), at, payload: { code: "a" } });
  await base.appendEvent({ ...ev("n1", o, "t"), at, payload: { x: "a\u0000", code: "b" } });
  await base.appendEvent({ ...ev("n2", o, "t"), at, payload: { x: "\ud800", code: "b" } });
  await base.appendEvent({ ...ev("n3", o, "t"), at, payload: { code: "b" } });
  await db.transaction(async (tx) => {
    const store = postgresStore(tx, { createTables: false });
    assert.equal((await store.findEvent!({ sessionId: o.id, payload: { code: "a" } }))?.id, "n0", "the first match comes before them");
    assert.equal((await store.findEvent!({ sessionId: o.id, payload: { code: "b" } }))?.id, "n1");
    assert.equal((await store.findEvent!({ sessionId: o.id, payload: { code: "b" }, after: "n1" }))?.id, "n2");
    assert.equal((await store.findEvent!({ sessionId: o.id, type: "t", last: true }))?.id, "n3");
    assert.equal(await store.findEvent!({ sessionId: o.id, payload: { code: "c" } }), undefined);
    assert.equal((await store.listEvents({ sessionId: o.id })).length, 4, "the transaction is still usable");
  });
  await db.close();
});

await check("postgres: a failed table setup isn't kept, the next query tries again", async () => {
  const inner = new PGlite();
  let down = true;
  const store = postgresStore({ query: (text, params) => (down ? Promise.reject(new Error("database starting")) : inner.query(text, params)) });
  await assert.rejects(store.getSession("s-1"), /database starting/);
  down = false;
  await store.createSession(session("s-1"), "h-1");
  assert.equal((await store.getSession("s-1"))?.id, "s-1");
  await inner.close();
});

// PGlite is one connection: both instances share it. On a server, each instance is its own pg Pool.
const shared = new PGlite();
await twoInstances("postgres", () => postgresStore(shared));
await shared.close();
if (server) {
  try {
    const db = await server.database();
    await twoInstances("postgres server", () => postgresStore(db.pool()));
    await serverRaces(server);
  } finally {
    await server.close();
  }
} else console.log("skip postgres server: TEST_DATABASE_URL not set");

await pg.close();
rmSync(dir, { recursive: true, force: true });
console.log(`\n${passed} checks passed`);
