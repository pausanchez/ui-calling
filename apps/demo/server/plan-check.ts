// The return screen's plan in packages/cli/recipes/plan-for-failure.md, as checks: its lines that depend on
// ui-calling (abandon, the carrier down, the screen switched off). Its own process, because it runs the demo with the
// plan's 15-minute abandon, which smoke.ts turns off. Run: npm run smoke -w @ui-calling/demo (after smoke.ts).
import assert from "node:assert/strict";
import type { UiEvent } from "@ui-calling/core";

const ABANDON_AFTER_MS = 15 * 60_000; // the plan: "If they stop: one nudge after 15 minutes, naming the step"
process.env.AGENT = "scripted";
process.env.ABANDON_AFTER_MS = String(ABANDON_AFTER_MS);
process.env.UI_CALLING_DB = ":memory:";
const { app, CONVERSATION } = await import("./app");
const { settled } = await import("./agent");
const { ui } = await import("./ui");

type Json = Record<string, any>;
type Chat = { chat: { from: string; text: string; cta?: { label: string; url: string } }[]; timeline: UiEvent[]; calls: { tool: string; error?: string }[] };

async function call(method: string, path: string, body?: unknown) {
  const res = await app.request(path, { method, headers: body ? { "Content-Type": "application/json" } : {}, body: body ? JSON.stringify(body) : undefined });
  return { status: res.status, json: (await res.json()) as Json };
}
const chat = async () => (await call("GET", "/api/chat")).json as Chat;
const agentSaid = async () => (await chat()).chat.filter((m) => m.from === "agent");
async function say(text: string) {
  await call("POST", "/api/chat", { text });
  await settled(CONVERSATION);
  return (await agentSaid()).at(-1)!;
}
const token = (url: string) => url.split("/s/")[1]!;
const event = (t: string, type: string, payload: unknown = {}) =>
  call("POST", `/api/ui/sessions/${t}/events`, { type, payload }).then(async (r) => (await settled(CONVERSATION), r));

/** Runs `ui.sweep()` as if `ms` had passed: what a cron (or the in-process timer) finds then. */
const realNow = Date.now;
async function sweepAfter(ms: number) {
  const start = realNow();
  Date.now = () => start + ms;
  try {
    await ui.sweep();
    await settled(CONVERSATION);
  } finally {
    Date.now = realNow;
  }
}

let passed = 0;
async function check(name: string, fn: () => Promise<void>) {
  await fn();
  passed++;
  console.log(`ok  plan: ${name}`);
}

await check("a return left at the photos step gets one nudge after 15 minutes, naming the step", async () => {
  await call("POST", "/api/chat/reset");
  const t = token((await say("The blender arrived cracked, I want to return it")).cta!.url);
  await event(t, "opened");
  await event(t, "items_chosen", { lines: [{ sku: "BL-200", qty: 1 }] });
  await event(t, "reasons_given", { lines: [{ sku: "BL-200", reason: "damaged", details: "Lid cracked" }] });
  const before = (await agentSaid()).length;
  const abandons = async () => (await chat()).timeline.filter((e) => e.type === "abandoned");

  await sweepAfter(ABANDON_AFTER_MS - 60_000);
  assert.equal((await abandons()).length, 0, "not before 15 minutes");

  await sweepAfter(ABANDON_AFTER_MS + 60_000);
  const [abandoned] = await abandons();
  assert.equal(abandoned?.wake, true, "the abandon wakes the agent");
  assert.equal((abandoned!.payload as Json).lastStep, "reasons_given", "it names the last step saved");
  const said = await agentSaid();
  assert.equal(said.length, before + 1);
  assert.match(said.at(-1)!.text, /stopped at the photos step/);

  await sweepAfter(3 * ABANDON_AFTER_MS);
  assert.equal((await abandons()).length, 1, "one nudge per link, not a series");
  assert.equal((await agentSaid()).length, before + 1);
});

await check("with the carrier down, a failed submit wakes the agent once, keeps the draft, and nothing says it was filed", async () => {
  await call("POST", "/api/chat/reset");
  const t = token((await say("I want to return the bowls")).cta!.url);
  await event(t, "opened");
  await event(t, "items_chosen", { lines: [{ sku: "GB-3", qty: 1 }] });
  await event(t, "reasons_given", { lines: [{ sku: "GB-3", reason: "no_longer_needed", details: "" }] });
  const slot = (await call("GET", `/api/ui/sessions/${t}`)).json.data.pickupOptions[0];
  await event(t, "pickup_chosen", { refund: "store_credit", date: slot.date, window: slot.window });
  const before = (await agentSaid()).length;
  await call("POST", "/api/demo/failures", { carrierApi: true });
  try {
    for (let i = 0; i < 2; i++) {
      const fail = await event(t, "return_submitted");
      assert.equal(fail.status, 502);
      assert.deepEqual([fail.json.reason, fail.json.retryable], ["carrier_unavailable", true]);
    }
    const errors = (await chat()).timeline.filter((e) => e.kind === "error" && e.surface === "order_return");
    assert.deepEqual(errors.map((e) => e.wake), [true, false], "the agent hears it once, not on every retry");
    assert.match(errors[0]!.description, /Attempted: Step 5 of 5: submitted the return/);
    assert.ok(!(await chat()).timeline.some((e) => e.type === "return_submitted"), "no submit event: nothing to confirm");
    const said = await agentSaid();
    assert.equal(said.length, before + 1);
    assert.match(said.at(-1)!.text, /isn't responding.*saved/);
    assert.doesNotMatch(said.at(-1)!.text, /Done|filed|R-\d/);
    assert.equal((await call("GET", `/api/ui/sessions/${t}`)).json.data.draft.step, "review", "the draft stays where they were");
  } finally {
    await call("POST", "/api/demo/failures", { carrierApi: false });
  }
  const ok = await event(t, "return_submitted");
  assert.match((await agentSaid()).at(-1)!.text, new RegExp(`Done.*${ok.json.data.submitted.returnId}`), "the confirmation carries the reference");
});

await check("with the return screen switched off, new calls are refused, and a link sent before still works", async () => {
  await call("POST", "/api/chat/reset");
  const sent = token((await say("The blender arrived cracked, I want to return it")).cta!.url);
  await call("POST", "/api/demo/failures", { returnsOff: true });
  try {
    const reply = await say("I also want to return the bowls");
    assert.equal(reply.cta, undefined, "no new return link");
    assert.match(reply.text, /can't start a return from this chat/);
    const last = (await chat()).calls.at(-1)!;
    assert.equal(last.tool, "show_order_return");
    assert.match(last.error ?? "", /^unknown_surface/, "the runtime refused it: the flag is the run helper's filter");
    // Switching a tool off doesn't close links already sent: they open and act until they expire.
    assert.equal((await call("GET", `/api/ui/sessions/${sent}`)).status, 200);
    const steps = async () => (await chat()).timeline.filter((e) => e.type === "items_chosen").length;
    const before = await steps();
    assert.equal((await event(sent, "items_chosen", { lines: [{ sku: "BL-200", qty: 1 }] })).status, 200);
    assert.equal(await steps(), before + 1, "and its events still reach the agent");
  } finally {
    await call("POST", "/api/demo/failures", { returnsOff: false });
  }
  assert.ok((await say("I want to return the bowls")).cta, "back on: the next call gets a link");
});

console.log(`\n${passed} plan checks passed`);
