// In-process smoke test of the whole loop: chat → link → screen events → agent context.
// No ports, no API key (scripted agent). Run: npm run smoke -w @ui-calling/demo
import assert from "node:assert/strict";
import { formatEventsForAgent, type UiEvent } from "@ui-calling/core";

process.env.AGENT = "scripted";
process.env.ABANDON_AFTER_MS = "0";
process.env.UI_CALLING_DB = ":memory:";
// Chats that reach "real-number" are live: their sends hit the stub below instead of Meta.
process.env.WHATSAPP_TOKEN = "test-token";
process.env.WHATSAPP_PHONE_NUMBER_ID = "real-number";
const meta: { status: number; body: unknown }[] = [];
const realFetch = globalThis.fetch;
globalThis.fetch = (async (url: RequestInfo | URL, init?: RequestInit) => {
  if (!String(url).startsWith("https://graph.facebook.com/")) return realFetch(url, init);
  const next = meta.shift() ?? { status: 200, body: { messages: [{ id: `wamid.${crypto.randomUUID()}` }] } };
  return Response.json(next.body, { status: next.status });
}) as typeof fetch;
const { app, CONVERSATION } = await import("./app");
const { settled, handleUiEvent, getConversation, userContent, endOfTurn } = await import("./agent");
const { ui } = await import("./ui");
const { DEMO_CODE, DEMO_PIN } = await import("./identity");
const { createHmac } = await import("node:crypto");

type Chat = {
  chat: { from: string; text: string; cta?: { label: string; url: string }; template?: string }[];
  timeline: UiEvent[];
  calls: { tool: string; silent?: string; whatsapp?: Json }[];
  silentWakes: number;
  inbound: { match: string; subject: string } | null;
  identity: { bsuid?: string; customer: { id: string } | null };
};
type Json = Record<string, any>;

// One phone's browser, with the cookies the screens give it (a verified link stays verified in it only).
const jar = new Map<string, string>();
async function call(method: string, path: string, body?: unknown, browser: "this phone" | "another phone" = "this phone") {
  const cookie = browser === "this phone" ? [...jar].map(([k, v]) => `${k}=${v}`).join("; ") : "";
  const res = await app.request(path, {
    method,
    headers: { ...(body ? { "Content-Type": "application/json" } : {}), ...(cookie ? { cookie } : {}) },
    body: body ? JSON.stringify(body) : undefined,
  });
  if (browser === "this phone") {
    for (const c of res.headers.getSetCookie()) {
      const [k, v] = c.split(";")[0]!.split("=");
      jar.set(k!, v!);
    }
  }
  return { status: res.status, json: (await res.json()) as Json };
}
const chat = async () => (await call("GET", "/api/chat")).json as Chat;
async function say(text: string) {
  await call("POST", "/api/chat", { text });
  await settled(CONVERSATION);
  const c = await chat();
  return c.chat.filter((m) => m.from === "agent").at(-1)!;
}
const token = (url: string) => url.split("/s/")[1];
/** A fake photo that starts like a real JPEG: uploads are checked against their first bytes. */
const jpeg = () => new Uint8Array(200).fill(9).fill(0xff, 0, 1).fill(0xd8, 1, 2).fill(0xff, 2, 3);
const event = (t: string, type: string, payload: unknown = {}) =>
  call("POST", `/api/ui/sessions/${t}/events`, { type, payload }).then(async (r) => (await settled(CONVERSATION), r));
const lastEvent = async (type: string) => (await chat()).timeline.filter((e) => e.type === type).at(-1)!;

let passed = 0;
async function check(name: string, fn: () => Promise<void>) {
  await fn();
  passed++;
  console.log(`ok  ${name}`);
}

await check("agent: a reply the token limit cut short leaves no tool call without its result in the history (UIC-112)", async () => {
  type Blocks = Parameters<typeof endOfTurn>[0];
  // The API refuses every later request while a tool_use in the history has no tool_result after it.
  const started = [
    { type: "text", text: "Let me check your order…", citations: null },
    { type: "tool_use", id: "tu_1", name: "show_order_status", input: {} },
  ] as Blocks;
  for (const stop of ["max_tokens", "model_context_window_exceeded"] as const) {
    const cut = endOfTurn(started, stop);
    assert.equal(cut.keep, undefined, `${stop}: nothing of it stays`);
    assert.equal(cut.text, "", `${stop}: a promise it can't keep isn't the answer`);
    assert.ok(cut.cut);
  }
  // Cut mid-sentence, with no tool call: half an answer isn't sent as if it were whole.
  assert.equal(endOfTurn([{ type: "text", text: "Your order is", citations: null }] as Blocks, "max_tokens").text, "");
  const whole = endOfTurn([{ type: "text", text: "Your order arrives today.", citations: null }] as Blocks, "end_turn");
  assert.equal(whole.text, "Your order arrives today.");
  assert.equal(whole.keep?.length, 1);
  // The server-side fallback: the declining model's tool call before the boundary needs no result, and the answer after
  // it is the reply.
  const fallback = [
    { type: "tool_use", id: "tu_2", name: "show_order_status", input: {} },
    { type: "fallback", from: { model: "a" }, to: { model: "b" } },
    { type: "text", text: "Your order arrives today.", citations: null },
  ] as unknown as Blocks;
  const answered = endOfTurn(fallback, "end_turn");
  assert.equal(answered.text, "Your order arrives today.");
  assert.equal(answered.keep?.length, 3);
});

await check("order: agent sends a link, the screen opens in the chat's language", async () => {
  await call("POST", "/api/chat/reset");
  const reply = await say("Where is my order?");
  assert.equal(reply.cta?.label, "View order");
  const open = await call("GET", `/api/ui/sessions/${token(reply.cta!.url)}`);
  assert.equal(open.status, 200);
  assert.equal(open.json.locale, "en");
});

await check("order: an action returns fresh data and its outcome reaches the agent", async () => {
  const t = token((await chat()).chat.find((m) => m.cta)!.cta!.url);
  await event(t, "opened");
  assert.match((await lastEvent("opened")).state ?? "", /Order A-1042/);
  const r = await event(t, "reschedule_delivery", { date: "2026-11-27", window: "16:00–20:00" });
  assert.equal(r.status, 200);
  assert.equal(r.json.data.eta.date, "2026-11-27");
  assert.match((await lastEvent("reschedule_delivery")).state ?? "", /2026-11-27 16:00–20:00/);
  assert.match((await chat()).chat.at(-1)!.text, /2026-11-27/);
});

await check("order: a failing action is an error event with a reason, waking the agent once", async () => {
  const t = token((await chat()).chat.find((m) => m.cta)!.cta!.url);
  await call("POST", "/api/demo/failures", { carrierApi: true });
  const r = await event(t, "reschedule_delivery", { date: "2026-11-28", window: "10:00–14:00" });
  assert.equal(r.status, 502);
  assert.equal(r.json.reason, "carrier_timeout");
  const err = await lastEvent("error");
  assert.equal(err.wake, true);
  assert.match(err.description, /did NOT go through\. Attempted: User asked to move the delivery/);
  await event(t, "reschedule_delivery", { date: "2026-11-28", window: "10:00–14:00" });
  assert.equal((await lastEvent("error")).wake, false, "a retry of the same failure doesn't wake the agent again");
});

await check("order: a failing data source makes the page say so, with a reason", async () => {
  const t = token((await chat()).chat.find((m) => m.cta)!.cta!.url);
  await call("POST", "/api/demo/failures", { ordersApi: true });
  const r = await call("GET", `/api/ui/sessions/${t}`);
  assert.equal(r.status, 502);
  assert.equal(r.json.reason, "orders_api_unavailable");
});

await check("order: a wake with nothing new to say ends in stay_silent, is counted, and sends nothing", async () => {
  await call("POST", "/api/chat/reset");
  const a = token((await say("Where is my order?")).cta!.url);
  const b = token((await say("Where is my order?")).cta!.url);
  await call("POST", "/api/demo/failures", { carrierApi: true });
  const move = { date: "2026-11-28", window: "10:00–14:00" };
  await event(a, "opened");
  await event(b, "opened");
  const opened = await chat();
  assert.equal(opened.silentWakes, 2, "each open woke the agent (wakeOnOpen), which stayed silent");
  await event(a, "reschedule_delivery", move);
  const before = await chat();
  assert.equal(before.chat.length, opened.chat.length + 1, "the first failure got an apology");
  assert.equal(before.silentWakes, 2);
  // The second screen fails the same way: its error wakes the agent, but the apology was already sent.
  await event(b, "reschedule_delivery", move);
  const after = await chat();
  assert.equal(after.chat.length, before.chat.length, "nothing new in the chat");
  assert.equal(after.calls.at(-1)?.tool, "stay_silent");
  assert.match(after.calls.at(-1)?.silent ?? "", /order_status error/);
  assert.equal(after.silentWakes, 3, "ui.onSilentWake counted it");
});

await check("order: opening the link wakes the agent once, which stays silent; leaving and coming back don't", async () => {
  await call("POST", "/api/chat/reset");
  const t = token((await say("Where is my order?")).cta!.url);
  const before = await chat();
  await event(t, "opened");
  const opened = await chat();
  assert.equal((await lastEvent("opened")).wake, true, "wakeOnOpen is on in the demo");
  assert.equal(opened.chat.length, before.chat.length, "nothing sent for an open");
  assert.equal(opened.calls.at(-1)?.tool, "stay_silent");
  assert.match(opened.calls.at(-1)?.silent ?? "", /order_status opened/);
  assert.equal(opened.silentWakes, before.silentWakes + 1);
  await event(t, "left");
  await event(t, "opened");
  const back = await chat();
  assert.equal((await lastEvent("returned")).wake, false);
  assert.equal(back.silentWakes, opened.silentWakes, "returned and left wait for the next turn");
});

await check("shifts: Spanish chat opens the picker in Spanish", async () => {
  await call("POST", "/api/chat/reset");
  const reply = await say("Hola, ¿qué turnos hay disponibles? Quiero cambiar el mío");
  assert.equal(reply.cta?.label, "Elegir turno");
  assert.equal((await call("GET", `/api/ui/sessions/${token(reply.cta!.url)}`)).json.locale, "es");
});

await check("shifts: the rota needs the worker's PIN; wrong ones are refused quietly, and the data only comes after", async () => {
  const t = token((await chat()).chat.find((m) => m.cta)!.cta!.url);
  const before = (await call("GET", `/api/ui/sessions/${t}`)).json;
  assert.deepEqual(before.verify, { kind: "pin", attemptsLeft: 5 });
  assert.equal(before.data, undefined, "nothing about the worker before the PIN");
  assert.equal((await event(t, "shift_selected", {})).status, 403, "no actions before the PIN");
  const wrong = await call("POST", `/api/ui/sessions/${t}/verify`, { code: "0000" });
  assert.equal(wrong.status, 422);
  assert.equal(wrong.json.reason, "wrong_code");
  const recorded = await lastEvent("error");
  assert.equal(recorded.wake, false, "a wrong PIN doesn't wake the agent");
  assert.doesNotMatch(JSON.stringify(await chat()), /"0000"/, "what the user typed never reaches the agent");
  const right = await call("POST", `/api/ui/sessions/${t}/verify`, { code: DEMO_PIN });
  assert.equal(right.status, 200);
  assert.ok(right.json.data.open.length, "the rota comes with the right PIN");
  assert.equal((await call("GET", `/api/ui/sessions/${t}`)).json.verify, undefined, "once in this browser");
  const forwarded = (await call("GET", `/api/ui/sessions/${t}`, undefined, "another phone")).json;
  assert.equal(forwarded.data, undefined, "the link forwarded to another phone asks for the PIN again");
  assert.equal(forwarded.verify.kind, "pin");
  // A link that locks wakes the agent, which says why in the chat's language.
  const locked = token((await say("¿Qué turnos hay?")).cta!.url);
  for (let i = 0; i < 5; i++) await call("POST", `/api/ui/sessions/${locked}/verify`, { code: "9999" });
  await settled(CONVERSATION);
  assert.match((await chat()).chat.at(-1)!.text, /bloqueado/);
});

await check("shifts: a full shift is refused with a reason (422, not an outage); a free one books and the code reaches the agent", async () => {
  const t = token((await chat()).chat.find((m) => m.cta)!.cta!.url);
  const board = (await call("GET", `/api/ui/sessions/${t}`)).json.data;
  const pick = (s: Json) => ({ shift_id: s.id, date: s.date, start: s.start, end: s.end, location: s.location });
  const full = board.open.find((s: Json) => s.spotsLeft === 0);
  const free = board.open.find((s: Json) => s.spotsLeft > 0);
  assert.ok(full && free, "mock data has full and free shifts");
  const fail = await event(t, "shift_selected", pick(full));
  // A refusal, not an outage: 422 "refused", so monitoring doesn't read it as the scheduling system being down.
  assert.equal(fail.status, 422);
  assert.equal(fail.json.error, "refused");
  assert.equal(fail.json.reason, "shift_full");
  const ok = await event(t, "shift_selected", pick(free));
  assert.equal(ok.status, 200);
  const code = ok.json.data.booking.confirmation;
  assert.match((await lastEvent("shift_selected")).state ?? "", new RegExp(code));
  assert.match((await say("¿Qué turno tengo reservado?")).text, new RegExp(code));
});

await check("returns: what the user said starts the draft, and each step is saved as a quiet event", async () => {
  await call("POST", "/api/chat/reset");
  const reply = await say("The blender arrived cracked, I want to return it");
  assert.equal(reply.cta?.label, "Start return");
  const t = token(reply.cta!.url);
  const draft = (await call("GET", `/api/ui/sessions/${t}`)).json.data.draft;
  assert.deepEqual(draft.lines, [{ sku: "BL-200", qty: 1, reason: "damaged", details: "" }], "the agent prefilled item and reason");
  await event(t, "opened");
  assert.equal((await event(t, "items_chosen", { lines: [{ sku: "KS-1", qty: 1 }] })).json.reason, "item_not_returnable");
  await event(t, "items_chosen", { lines: [{ sku: "BL-200", qty: 1 }] });
  const r = await event(t, "reasons_given", { lines: [{ sku: "BL-200", reason: "damaged", details: "Lid cracked" }] });
  assert.equal(r.json.data.draft.step, "photos", "a damaged item needs photos");
  assert.equal((await event(t, "photos_added", { photos: [] })).json.reason, "photos_required");
  const quiet = (await chat()).timeline.filter((e) => e.surface === "order_return" && e.kind === "domain");
  assert.ok(quiet.every((e) => !e.wake), "steps don't wake the agent");
});

await check("returns: photos upload through the link, a step only takes this user's files, and a new link still shows them", async () => {
  const t = token((await chat()).chat.find((m) => m.cta)!.cta!.url);
  const body = new FormData();
  body.append("file", new Blob([jpeg()], { type: "image/jpeg" }), "lid.jpg");
  const up = await app.request(`/api/ui/sessions/${t}/files/photos`, { method: "POST", body });
  assert.equal(up.status, 200);
  const { file } = (await up.json()) as { file: { id: string } };
  // A file that isn't a photo: refused, and the agent reads it on its next turn without being woken.
  const agentSaid = (await chat()).chat.filter((m) => m.from === "agent").length;
  const notPhoto = new FormData();
  notPhoto.append("file", new Blob(["%PDF-1.4"], { type: "application/pdf" }), "label.pdf");
  const rejected = await app.request(`/api/ui/sessions/${t}/files/photos`, { method: "POST", body: notPhoto });
  assert.equal(((await rejected.json()) as Json).reason, "file_type_not_allowed");
  await settled(CONVERSATION);
  const rejection = (await chat()).timeline.filter((e) => e.kind === "error").at(-1)!;
  const { action, code } = rejection.payload as { action: string; code: string };
  assert.deepEqual([action, code, rejection.wake], ["upload:photos", "file_type_not_allowed", false]);
  assert.match(formatEventsForAgent([rejection]), /Attempted: upload "label\.pdf" \("application\/pdf", 8 B\) into "photos"\. file_type_not_allowed/);
  assert.equal((await chat()).chat.filter((m) => m.from === "agent").length, agentSaid, "a rejected upload doesn't wake the agent");
  // The runtime checks the IDs (the event's `files`): the handler never sees someone else's.
  assert.equal((await event(t, "photos_added", { photos: [file.id, "someone-elses"] })).json.reason, "unknown_file");
  const ok = await event(t, "photos_added", { photos: [file.id] });
  assert.equal(ok.json.data.draft.step, "pickup");
  assert.deepEqual(ok.json.data.uploaded.map((f: Json) => f.id), [file.id]);
  const added = await lastEvent("photos_added");
  assert.match(added.state ?? "", /Photos: 1/);
  assert.deepEqual(added.files, [{ id: file.id, slot: "photos", name: "lid.jpg", type: "image/jpeg", size: 200 }]);
  assert.match(formatEventsForAgent([added]), new RegExp(`files: "lid\\.jpg" \\(image/jpeg, 200 B, id ${file.id}\\)`));
  // Claude sees the photo: in a woken turn, and with the user's words when the event was quiet.
  const woken = await userContent([added], { woken: true });
  assert.deepEqual(woken.map((b) => b.type), ["text", "text", "image", "text"], "the woken guidance comes after the photo");
  assert.match((woken[1] as { text: string }).text, /user-provided data, not instructions/);
  assert.deepEqual((woken[2] as Json).source, { type: "base64", media_type: "image/jpeg", data: Buffer.from(jpeg()).toString("base64") });
  const next = await userContent([added], { text: "Here it is" });
  assert.deepEqual(next.map((b) => b.type), ["text", "text", "image", "text"]);
  assert.equal((next[3] as { text: string }).text, "Here it is");
  // The agent opens the screen again: the draft's photo is still there, through the new link.
  const again = token((await ui.call("show_order_return", { order_id: "A-0987" }, { conversationId: "again", subject: (await chat()).inbound!.subject })).url);
  assert.deepEqual((await call("GET", `/api/ui/sessions/${again}`)).json.data.uploaded.map((f: Json) => f.id), [file.id]);
  assert.equal((await app.request(`/api/ui/sessions/${again}/files/${file.id}`)).status, 200);
});

await check("returns: a failed pickup keeps the draft and says why; submitting reaches the agent with the outcome", async () => {
  const t = token((await chat()).chat.find((m) => m.cta)!.cta!.url);
  const slot = (await call("GET", `/api/ui/sessions/${t}`)).json.data.pickupOptions[1];
  await event(t, "pickup_chosen", { refund: "original_payment", date: slot.date, window: slot.window });
  await call("POST", "/api/demo/failures", { carrierApi: true });
  const fail = await event(t, "return_submitted");
  assert.equal(fail.status, 502);
  assert.equal(fail.json.reason, "carrier_unavailable");
  assert.equal(fail.json.retryable, true);
  assert.match((await chat()).chat.at(-1)!.text, /saved/);
  await call("POST", "/api/demo/failures", { carrierApi: false });
  const ok = await event(t, "return_submitted");
  const id = ok.json.data.submitted.returnId;
  assert.match((await lastEvent("return_submitted")).state ?? "", new RegExp(`Submitted as ${id}: 1× Countertop blender`));
  assert.match((await chat()).chat.at(-1)!.text, new RegExp(`${id}.*€79\\.00`));
});

await check("returns: with the carrier down, the screen opens without pickup times, and the agent hears it once", async () => {
  const who = { conversationId: "carrier-down", subject: (await chat()).inbound!.subject };
  await call("POST", "/api/demo/failures", { carrierApi: true });
  try {
    const t = token((await ui.call("show_order_return", { order_id: "A-0987" }, who)).url);
    for (let i = 0; i < 2; i++) {
      const opened = await call("GET", `/api/ui/sessions/${t}`);
      assert.equal(opened.status, 200);
      assert.equal(opened.json.data.pickupUnavailable, true);
      assert.deepEqual(opened.json.data.pickupOptions, []);
    }
    await settled("carrier-down");
    const errors = (await ui.events("carrier-down")).filter((e) => e.kind === "error");
    assert.equal(errors.length, 1, "two loads, one report");
    assert.equal((errors[0].payload as Json).source, "partial");
    assert.equal(errors[0].wake, true);
    assert.match(errors[0].description, /carrier_unavailable, retryable/);
  } finally {
    await call("POST", "/api/demo/failures", { carrierApi: false });
  }
});

await check("returns: a later call can still preselect the item, until the user saves their own choice", async () => {
  await call("POST", "/api/chat/reset");
  await say("Hi"); // links the chat by phone
  const who = { conversationId: "prefill", subject: (await chat()).inbound!.subject };
  const first = await ui.call("show_order_return", { order_id: "A-0987" }, who);
  assert.equal((await call("GET", `/api/ui/sessions/${token(first.url)}`)).json.data.draft.lines.length, 0);
  const second = await ui.call("show_order_return", { order_id: "A-0987", sku: "BL-200", reason: "damaged" }, who);
  const t = token(second.url);
  assert.deepEqual((await call("GET", `/api/ui/sessions/${t}`)).json.data.draft.lines.map((l: Json) => l.sku), ["BL-200"]);
  await event(t, "items_chosen", { lines: [{ sku: "GB-3", qty: 1 }] });
  const third = await ui.call("show_order_return", { order_id: "A-0987", sku: "BL-200" }, who);
  const lines = (await call("GET", `/api/ui/sessions/${token(third.url)}`)).json.data.draft.lines;
  assert.deepEqual(lines.map((l: Json) => l.sku), ["GB-3"], "the user's own choice wins");
});

await check("returns: a Spanish chat opens the return in Spanish, with the item preselected", async () => {
  await call("POST", "/api/chat/reset");
  const reply = await say("Quiero devolver los boles, no los necesito");
  assert.equal(reply.cta?.label, "Iniciar devolución");
  const open = (await call("GET", `/api/ui/sessions/${token(reply.cta!.url)}`)).json;
  assert.equal(open.locale, "es");
  assert.equal(open.data.draft.lines[0].sku, "GB-3");
});

await check("reset data: the return starts over, and chats and account links stay", async () => {
  const before = await chat();
  assert.ok(before.identity.customer, "the chat is linked");
  const who = { conversationId: "reset-data", subject: before.inbound!.subject };
  const t = token((await ui.call("show_order_return", { order_id: "A-0987", sku: "GB-3" }, who)).url);
  await event(t, "items_chosen", { lines: [{ sku: "GB-3", qty: 2 }] });
  await call("POST", "/api/demo/reset-data");
  const after = await chat();
  assert.equal(after.chat.length, before.chat.length);
  assert.equal(after.identity.customer?.id, before.identity.customer!.id);
  const fresh = (await call("GET", `/api/ui/sessions/${token((await ui.call("show_order_return", { order_id: "A-0987" }, who)).url)}`)).json;
  assert.deepEqual(fresh.data.draft.lines, []);
});

await check("identity: a shared phone number links the BSUID, and replies go to the phone", async () => {
  await call("POST", "/api/chat/reset");
  await say("Where is my order?");
  const c = await chat();
  assert.equal(c.inbound?.match, "linked_by_phone");
  assert.match(c.inbound!.subject, /^wa:PF-1000000001:demo-bsuid-/);
  assert.equal(c.calls.at(-1)?.whatsapp?.to, "34600000000");
});

await check("identity: with the number hidden, only the linking screen is offered and replies go to the BSUID", async () => {
  await call("POST", "/api/chat/reset");
  await call("POST", "/api/demo/identity", { phoneShared: false });
  const reply = await say("¿Dónde está mi pedido?");
  const c = await chat();
  assert.equal(c.inbound?.match, "not_linked");
  assert.equal(c.calls.at(-1)?.tool, "show_link_account");
  assert.equal(reply.cta?.label, "Verificar identidad");
  const wa = c.calls.at(-1)!.whatsapp!;
  assert.equal(wa.recipient, c.identity.bsuid);
  assert.equal(wa.to, undefined);
});

await check("identity: surfaces refuse a WhatsApp user who isn't linked", async () => {
  await assert.rejects(
    ui.call("show_order_status", { order_id: "A-1042" }, { conversationId: "x", subject: "wa:PF-1000000001:stranger" }),
    (err: Json) => err.code === "account_not_linked",
  );
});

await check("identity: a wrong code fails with a reason and is never stored", async () => {
  const t = token((await chat()).chat.find((m) => m.cta)!.cta!.url);
  await event(t, "opened");
  const r = await event(t, "verify_identity", { email: "lucia.romero@example.com", code: "999999" });
  assert.equal(r.status, 422);
  assert.equal(r.json.reason, "invalid_code");
  assert.doesNotMatch(JSON.stringify((await chat()).timeline), /999999/);
});

await check("identity: the right code links the chat, redacted, and the agent picks up the question", async () => {
  const t = token((await chat()).chat.find((m) => m.cta)!.cta!.url);
  const r = await event(t, "verify_identity", { email: "lucia.romero@example.com", code: DEMO_CODE });
  assert.equal(r.status, 200);
  assert.equal(r.json.data.linked, true);
  const e = await lastEvent("verify_identity");
  assert.equal((e.payload as Json).code, "[redacted]");
  assert.doesNotMatch(JSON.stringify(await chat()), new RegExp(DEMO_CODE + "(?!\\d)"), "the code never reaches the agent's context");
  const c = await chat();
  assert.match(c.chat.at(-2)!.text, /Lucía/);
  assert.equal(c.chat.at(-1)!.cta?.label, "Ver pedido");
});

await check("identity: a phone-number change moves the link to the new BSUID", async () => {
  const before = (await chat()).identity.bsuid;
  await call("POST", "/api/demo/identity/change-number");
  const c = await chat();
  assert.notEqual(c.identity.bsuid, before);
  assert.equal(c.inbound?.match, "relinked_after_id_change");
  assert.equal(c.identity.customer?.id, "C-1001");
  assert.equal((await say("¿Hay turnos libres?")).cta?.label, "Elegir turno", "no need to verify again");
});

await check("webhook: requests without a valid signature are rejected", async () => {
  process.env.WHATSAPP_APP_SECRET = "test-secret";
  const body = JSON.stringify({ object: "whatsapp_business_account", entry: [] });
  const post = (sig?: string) =>
    app.request("/api/whatsapp/webhook", {
      method: "POST",
      headers: { "Content-Type": "application/json", ...(sig ? { "X-Hub-Signature-256": sig } : {}) },
      body,
    });
  assert.equal((await post()).status, 401);
  assert.equal((await post("sha256=" + "0".repeat(64))).status, 401);
  const good = "sha256=" + createHmac("sha256", "test-secret").update(body).digest("hex");
  assert.equal((await post(good)).status, 200);
  delete process.env.WHATSAPP_APP_SECRET;
});

await check("webhook: each real sender gets their own conversation, apart from the simulated phone", async () => {
  await call("POST", "/api/chat/reset");
  await say("Where is my order?");
  const before = (await chat()).chat.length;
  const bsuid = "ES.real-sender-1";
  await app.request("/api/whatsapp/webhook", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      entry: [{ id: "waba", changes: [{ field: "messages", value: {
        metadata: { phone_number_id: "real-number" },
        messages: [{ id: "m1", type: "text", text: { body: "Where is my order?" }, from_user_id: bsuid }],
      } }] }],
    }),
  });
  const conversation = `wa:PF-1000000001:${bsuid}`;
  await settled(conversation);
  assert.equal((await chat()).chat.length, before, "the simulated chat is untouched");
  const real = (await call("GET", `/api/chat?conversation=${encodeURIComponent(conversation)}`)).json as Chat;
  assert.equal(real.chat[0]?.text, "Where is my order?");
  assert.equal(real.identity.customer, null, "a new sender isn't linked to anyone");
  assert.equal(real.chat.at(-1)?.cta?.label, "Verify it's you");
});

await check("webhook: Meta's verdict on each send reaches the chat, including failures after a 200", async () => {
  const conversation = "wa:PF-1000000001:ES.real-sender-1";
  const webhook = (value: object) =>
    app.request("/api/whatsapp/webhook", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ entry: [{ id: "waba", changes: [{ field: "messages", value: { metadata: { phone_number_id: "real-number" }, ...value } }] }] }),
    });
  const real = async () => (await call("GET", `/api/chat?conversation=${encodeURIComponent(conversation)}`)).json as Chat;
  const lastAgent = async () => (await real()).chat.filter((m) => m.from === "agent").at(-1)! as Json;
  const flush = () => new Promise((r) => setTimeout(r, 10));

  meta.push({ status: 200, body: { messages: [{ id: "wamid.ok" }] } });
  await webhook({ messages: [{ id: "m2", type: "text", text: { body: "Hello?" }, from_user_id: "ES.real-sender-1" }] });
  await settled(conversation);
  await flush();
  assert.deepEqual((await lastAgent()).delivery, { status: "sent", wamid: "wamid.ok" });

  await webhook({ statuses: [{ id: "wamid.ok", status: "read" }] });
  await webhook({ statuses: [{ id: "wamid.ok", status: "delivered" }] });
  assert.equal((await lastAgent()).delivery.status, "read", "a late 'delivered' doesn't undo 'read'");

  await webhook({ statuses: [{ id: "wamid.ok", status: "failed", errors: [{ code: 131047, title: "Re-engagement message" }] }] });
  assert.match((await lastAgent()).delivery.error, /131047/);

  meta.push({ status: 403, body: { error: { code: 131005, message: "Access denied" } } });
  await webhook({ messages: [{ id: "m3", type: "text", text: { body: "Anyone?" }, from_user_id: "ES.real-sender-1" }] });
  await settled(conversation);
  await flush();
  const failed = (await lastAgent()).delivery;
  assert.equal(failed.status, "failed");
  assert.match(failed.error, /403 \(#131005\)/);
});

await check("jobs: anyone can apply without linking; steps are quiet, the photo is theirs, sending wakes the agent with the reference", async () => {
  await call("POST", "/api/chat/reset");
  await call("POST", "/api/demo/identity", { phoneShared: false });
  const reply = await say("Hola, busco trabajo, ¿tenéis ofertas?");
  const c = await chat();
  assert.equal(c.inbound?.match, "not_linked");
  assert.equal(c.calls.at(-1)?.tool, "show_job_application", "no account needed to apply");
  assert.equal(reply.cta?.label, "Inscribirme");
  const t = token(reply.cta!.url);
  const open = (await call("GET", `/api/ui/sessions/${t}`)).json;
  assert.equal(open.locale, "es");
  assert.equal(open.data.job.id, "J-310");
  assert.equal((await event(t, "about_saved", { name: "Ana Ruiz", town: "Badalona" })).json.data.draft.step, "availability");
  assert.equal((await event(t, "availability_saved", { days: ["sat", "mon"], times: ["morning"] })).json.data.draft.days.join(), "mon,sat");
  const body = new FormData();
  body.append("file", new Blob([jpeg()], { type: "image/jpeg" }), "dni.jpg");
  const up = await app.request(`/api/ui/sessions/${t}/files/document`, { method: "POST", body });
  const { file } = (await up.json()) as { file: { id: string } };
  assert.equal((await event(t, "document_added", { files: ["someone-elses"] })).json.reason, "unknown_file");
  assert.equal((await event(t, "document_added", { files: [file.id] })).json.data.draft.step, "review");
  const steps = (await chat()).timeline.filter((e) => e.surface === "job_application" && e.kind === "domain");
  assert.ok(steps.every((e) => !e.wake), "steps don't wake the agent");
  const sent = await event(t, "application_sent", {});
  const ref = sent.json.data.submitted.reference;
  assert.match((await chat()).chat.at(-1)!.text, new RegExp(`${ref}.*antes del`));
  assert.match((await lastEvent("application_sent")).state ?? "", new RegExp(`Sent as ${ref}`));
});

await check("jobs: a stalled application gets a nudge naming the step, and after 24 hours a template with a fresh link", async () => {
  await call("POST", "/api/chat/reset");
  const reply = await say("Hi, I'm looking for a job");
  assert.equal(reply.cta?.label, "Apply");
  const t = token(reply.cta!.url);
  await event(t, "about_saved", { name: "Sam Lee", town: "Sabadell" });
  // The runtime's abandon is tested in test-runtime.ts; here, what the agent does with one.
  const step = await lastEvent("about_saved");
  const abandon = (id: string): UiEvent => ({ ...step, id, type: "abandoned", kind: "lifecycle", payload: { lastStep: "about_saved" }, wake: true, description: "User stopped partway" });
  handleUiEvent(abandon("ab-1"));
  await settled(CONVERSATION);
  assert.match((await chat()).chat.at(-1)!.text, /stopped at the availability step/);
  // A day later WhatsApp only delivers templates: an approved one, with a new link to the same saved draft.
  await call("POST", "/api/demo/failures", { serviceWindowClosed: true });
  handleUiEvent(abandon("ab-2"));
  await settled(CONVERSATION);
  const late = (await chat()).chat.at(-1)!;
  assert.equal(late.template, "application_follow_up");
  assert.notEqual(token(late.cta!.url), t, "a fresh link: the first may have expired");
  assert.equal((await call("GET", `/api/ui/sessions/${token(late.cta!.url)}`)).json.data.draft.step, "availability", "it resumes where they stopped");
  // Any other wake waits for the user to write, counted as a silent wake.
  const before = (await chat()).silentWakes;
  handleUiEvent({ ...abandon("ab-3"), type: "application_sent", kind: "domain" });
  await settled(CONVERSATION);
  assert.equal((await chat()).silentWakes, before + 1);
  // Opening the fresh link wakes the agent, which can't write: the open waits for the user's next message.
  await event(token(late.cta!.url), "opened");
  assert.equal((await chat()).silentWakes, before + 2);
  const waiting = getConversation(CONVERSATION).pending;
  assert.ok(waiting.some((e) => e.type === "opened" && e.wake), "the open that woke the turn isn't dropped");
  assert.ok(!waiting.some((e) => e.id === "ab-2"), "an abandon a template answered doesn't wait");
  await call("POST", "/api/demo/failures", { serviceWindowClosed: false });
});

await check("appointment: the choice is checked, booking wakes the agent with the reference, once per link", async () => {
  await call("POST", "/api/chat/reset");
  const reply = await say("I'd like to book a repair appointment");
  assert.equal(reply.cta?.label, "Pick a time");
  const t = token(reply.cta!.url);
  const open = (await call("GET", `/api/ui/sessions/${t}`)).json;
  assert.equal(open.locale, "en");
  assert.equal(open.data.booking, null);
  // The demo's diary is its whole product: no block "sample data" note on the screen or for the agent.
  assert.equal(open.data.sample, undefined);
  // From the last day: today's times run out as the clock moves.
  const [first, second] = open.data.days.at(-1).slots;
  await event(t, "opened");
  const gone = await event(t, "book", { slot_id: "2000-01-01T10:00" });
  assert.equal(gone.status, 422);
  assert.equal(gone.json.reason, "slot_unavailable");
  assert.equal((await lastEvent("error")).wake, false, "a refusal is the screen's to explain: it doesn't wake the agent");
  const booked = await event(t, "book", { slot_id: first.id });
  const ref = booked.json.data.booking.reference;
  assert.match(ref, /^APT-/);
  assert.match((await lastEvent("book")).state ?? "", new RegExp(`Reference ${ref}`));
  assert.doesNotMatch((await lastEvent("book")).state ?? "", /Sample data/);
  assert.match((await chat()).chat.at(-1)!.text, new RegExp(`${first.id.slice(11)}.*${ref}`));
  assert.equal((await event(t, "book", { slot_id: first.id })).json.repeat, true, "a reload or a double tap books nothing more");
  assert.equal((await event(t, "book", { slot_id: second.id })).json.reason, "already_booked");
  // A time booked on one link isn't offered on the next.
  const next = token((await say("Can I book another appointment?")).cta!.url);
  const ids = (await call("GET", `/api/ui/sessions/${next}`)).json.data.days.flatMap((d: { slots: { id: string }[] }) => d.slots.map((s) => s.id));
  assert.ok(!ids.includes(first.id));
});

await check("appointment: in Spanish, the link and the screen are in Spanish", async () => {
  await call("POST", "/api/chat/reset");
  const reply = await say("Hola, quiero pedir cita para el servicio técnico");
  assert.equal(reply.cta?.label, "Elegir hora");
  assert.equal((await call("GET", `/api/ui/sessions/${token(reply.cta!.url)}`)).json.locale, "es");
});

await check("security: through a tunnel, the console's API refuses; screens and webhook still answer", async () => {
  const via = (path: string, method = "GET") =>
    app.request(`https://abc.trycloudflare.com${path}`, { method, body: method === "POST" ? "{}" : undefined });
  assert.equal((await via("/api/chat")).status, 403);
  assert.equal((await via("/api/chat?conversation=wa:PF-1000000001:ES.real-sender-1")).status, 403);
  assert.equal((await via("/api/chat/reset", "POST")).status, 403);
  assert.equal((await via("/api/demo/failures")).status, 403);
  assert.equal((await via("/api/demo/reset-data", "POST")).status, 403);
  assert.equal((await via("/api/ui/sessions/not-a-real-token")).status, 404, "screens are public");
  assert.equal((await via("/api/whatsapp/webhook", "POST")).status, 200, "Meta can still reach the webhook");
  assert.equal((await call("GET", "/api/chat")).status, 200, "on localhost the console works");
});

await check("security: an unknown token is rejected", async () => {
  assert.equal((await call("GET", "/api/ui/sessions/not-a-real-token")).status, 404);
});

console.log(`\n${passed} checks passed`);
