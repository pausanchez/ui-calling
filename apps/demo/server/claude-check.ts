// The Claude agent's loop (runClaude in agent.ts) on a simulated model: what reaches the chat when the model opens two
// screens in one reply, runs out of steps, declines, or ends with no text (UIC-111). Its own process, because it runs
// the demo with AGENT=claude, which smoke.ts doesn't. No API key: requests to the API are answered here, in order.
// Run: npm run smoke -w @ui-calling/demo (after smoke.ts).
import assert from "node:assert/strict";

process.env.AGENT = "claude";
process.env.ANTHROPIC_API_KEY = "test-key";
process.env.ABANDON_AFTER_MS = "0";
process.env.UI_CALLING_DB = ":memory:";
// Chats that reach "real-number" are live: their sends hit the stub below instead of Meta.
process.env.WHATSAPP_TOKEN = "test-token";
process.env.WHATSAPP_PHONE_NUMBER_ID = "real-number";

type Block = Record<string, unknown>;
type Json = Record<string, any>;
/** A model reply, or an error the API answers with (400 isn't retried by the SDK). */
type Step = { content: Block[]; stop: string } | { status: number };
const steps: Step[] = [];
const requests: { messages: { role: string; content: unknown }[] }[] = [];
let unplanned = 0;
/** Bodies Meta got, in the order its answers came back; the first one answers late, to show the order is kept. */
const meta: Json[] = [];
let metaCalls = 0;
const realFetch = globalThis.fetch;
globalThis.fetch = (async (url: RequestInfo | URL, init?: RequestInit) => {
  if (String(url).startsWith("https://graph.facebook.com/")) {
    const body = JSON.parse(String(init?.body)) as Json;
    if (metaCalls++ === 0) await new Promise((r) => setTimeout(r, 40));
    meta.push(body);
    return Response.json({ messages: [{ id: `wamid.${crypto.randomUUID()}` }] });
  }
  if (!String(url).startsWith("https://api.anthropic.com/")) return realFetch(url, init);
  requests.push(JSON.parse(String(init?.body)));
  const step = steps.shift();
  // Counted and asserted in the check: an assert thrown in here would only look like a network error to the SDK.
  if (!step) unplanned++;
  if (!step || "status" in step) {
    const status = step?.status ?? 400;
    return Response.json({ type: "error", error: { type: "invalid_request_error", message: "not in the plan" } }, { status });
  }
  return Response.json({
    id: `msg_${crypto.randomUUID()}`, type: "message", role: "assistant", model: "fake",
    content: step.content, stop_reason: step.stop, stop_sequence: null, usage: { input_tokens: 1, output_tokens: 1 },
  });
}) as typeof fetch;

const { app, CONVERSATION } = await import("./app");
const { settled } = await import("./agent");

type Msg = { from: string; text: string; cta?: { label: string; url: string } };
async function call(method: string, path: string, body?: unknown) {
  const res = await app.request(path, { method, headers: body ? { "Content-Type": "application/json" } : {}, body: body ? JSON.stringify(body) : undefined });
  return (await res.json()) as Json;
}
const agentSaid = async () => ((await call("GET", "/api/chat")).chat as Msg[]).filter((m) => m.from === "agent");
/** A user message on a fresh chat, answered by these model steps: what the agent posted. */
async function turn(plan: Step[], text = "Quiero trabajar con vosotros") {
  steps.push(...plan);
  const before = (await agentSaid()).length;
  await call("POST", "/api/chat", { text });
  await settled(CONVERSATION);
  assert.equal(steps.length, 0, "every planned model step was used");
  assert.equal(unplanned, 0, "no model step beyond the plan");
  return (await agentSaid()).slice(before);
}
/** A screen event on a link, and the woken turn it starts (wakeOnOpen: the first open wakes). */
async function wake(url: string, plan: Step[]) {
  steps.push(...plan);
  await call("POST", `/api/ui/sessions/${token(url)}/events`, { type: "opened" });
  await settled(CONVERSATION);
  assert.equal(steps.length, 0, "the woken turn used every planned step");
  assert.equal(unplanned, 0, "no model step beyond the plan");
}
let n = 0;
const apply = (job: string, locale = "es") => ({ type: "tool_use", id: `toolu_${++n}`, name: "show_job_application", input: { job_id: job, locale } });
const silence = (reason = "nothing to add") => ({ type: "tool_use", id: `toolu_${++n}`, name: "stay_silent", input: { reason } });
const toolUse = (...calls: Block[]) => ({ content: calls, stop: "tool_use" });
const say = (text: string) => ({ content: [{ type: "text", text }], stop: "end_turn" });
const token = (url: string) => url.split("/s/")[1]!;

let failed = 0;
async function check(name: string, fn: () => Promise<void>) {
  await call("POST", "/api/chat/reset");
  steps.length = 0;
  requests.length = 0;
  unplanned = 0;
  try {
    await fn();
    console.log(`ok  ${name}`);
  } catch (err) {
    failed++;
    console.error(`FAIL ${name}\n`, err);
  }
}

await check("two screens in one reply: each goes out as its own button, the reply's text with the first", async () => {
  const sent = await turn([toolUse(apply("J-310"), apply("J-311")), say("Aquí tienes las dos ofertas.")]);
  assert.equal(sent.length, 2, "one message per link");
  assert.equal(sent[0]!.text, "Aquí tienes las dos ofertas.");
  assert.ok(sent[0]!.cta && sent[1]!.cta, "both carry a button");
  assert.notEqual(sent[0]!.cta!.url, sent[1]!.cta!.url, "two links, not the same one twice");
  assert.match(sent[1]!.text, /enlace/, "the second message is in the screen's language");
});

await check("five steps that all end in tool_use: the link opened still goes out, with a fallback text", async () => {
  // Then four calls to a tool that doesn't exist: the model keeps trying until the steps run out.
  const refused = () => toolUse({ type: "tool_use", id: `toolu_${++n}`, name: "show_store_map", input: {} });
  const sent = await turn([toolUse(apply("J-310")), refused(), refused(), refused(), refused()]);
  assert.equal(sent.length, 1, "one message, not silence");
  assert.ok(sent[0]!.cta, "with the button for the screen the model opened");
  assert.ok(sent[0]!.text.length > 0);
});

await check("five steps with no screen opened: the user still gets an answer", async () => {
  const refused = () => toolUse({ type: "tool_use", id: `toolu_${++n}`, name: "show_store_map", input: {} });
  const sent = await turn([refused(), refused(), refused(), refused(), refused()], "¿Dónde está mi pedido?");
  assert.equal(sent.length, 1);
  assert.equal(sent[0]!.cta, undefined);
});

await check("the model declines after opening a screen: the message keeps its button", async () => {
  const sent = await turn([toolUse(apply("J-310")), { content: [], stop: "refusal" }]);
  assert.equal(sent.length, 1);
  assert.ok(sent[0]!.cta, "the model was told the link was sent");
});

await check("the model ends with no text after opening a screen: the link still goes out", async () => {
  const sent = await turn([toolUse(apply("J-310")), { content: [], stop: "end_turn" }]);
  assert.equal(sent.length, 1);
  assert.ok(sent[0]!.cta);
  assert.ok(sent[0]!.text.length > 0, "with a short text of its own");
});

await check("the model ends with no text and no screen on the user's turn: they still get an answer", async () => {
  const sent = await turn([{ content: [], stop: "end_turn" }], "¿Dónde está mi pedido?");
  assert.equal(sent.length, 1, "the user always gets an answer");
  assert.equal(sent[0]!.cta, undefined);
  assert.ok(sent[0]!.text.length > 0);
});

await check("a regional locale (es-ES) gets the Spanish text of our own", async () => {
  const sent = await turn([toolUse(apply("J-310", "es-ES"), apply("J-311", "es-ES")), { content: [], stop: "end_turn" }]);
  assert.equal(sent.length, 2);
  assert.match(sent[0]!.text, /pantalla/);
  assert.match(sent[1]!.text, /enlace/);
});

await check("the model fails on a later step: the screen it opened goes out with an apology", async () => {
  const sent = await turn([toolUse(apply("J-310")), { status: 400 }]);
  assert.equal(sent.length, 1, "one message, not the generic error as well");
  assert.ok(sent[0]!.cta, "with the button the history says was sent");
  assert.match(sent[0]!.text, /fallado/);
});

await check("a refusal with no content leaves a history the next request can send", async () => {
  await turn([toolUse(apply("J-310")), { content: [], stop: "refusal" }]);
  requests.length = 0;
  await turn([say("Vale.")], "Hola");
  const messages = requests[0]!.messages;
  assert.ok(messages.every((m) => !Array.isArray(m.content) || m.content.length), "no empty message");
  assert.ok(messages.every((m, i) => i === 0 || m.role !== messages[i - 1]!.role), "roles alternate");
  assert.equal(messages.at(-1)!.role, "user");
});

await check("stay_silent on a woken turn still sends nothing", async () => {
  const [first] = await turn([toolUse(apply("J-310")), say("Aquí la tienes.")]);
  await wake(first!.cta!.url, [toolUse(silence("they just opened it"))]);
  assert.equal((await agentSaid()).length, 1, "nothing new in the chat");
});

await check("stay_silent with a screen opened in the same step: the model is asked for the message that carries it", async () => {
  const [first] = await turn([toolUse(apply("J-310")), say("Aquí la tienes.")]);
  // As GUIDE.md's loops do: silence with no link ends the turn; with one, the model writes its message.
  await wake(first!.cta!.url, [toolUse(apply("J-311"), silence()), say("Y esta otra también te puede interesar.")]);
  const sent = (await agentSaid()).slice(1);
  assert.equal(sent.length, 1);
  assert.ok(sent[0]!.cta && sent[0]!.cta.url !== first!.cta!.url, "the new screen's link");
  assert.equal(sent[0]!.text, "Y esta otra también te puede interesar.");
});

await check("a screen opened before stay_silent in a later step still goes out", async () => {
  const [first] = await turn([toolUse(apply("J-310")), say("Aquí la tienes.")]);
  await wake(first!.cta!.url, [toolUse(apply("J-311")), toolUse(silence()), { content: [], stop: "end_turn" }]);
  const sent = (await agentSaid()).slice(1);
  assert.equal(sent.length, 1);
  assert.ok(sent[0]!.cta);
});

await check("on WhatsApp, a turn's messages reach Meta in the order they were posted", async () => {
  const conversation = "wa:PF-1000000001:ES.claude-check";
  steps.push(toolUse(apply("J-310"), apply("J-311")), say("Aquí tienes las dos ofertas."));
  await app.request("/api/whatsapp/webhook", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ entry: [{ id: "waba", changes: [{ field: "messages", value: {
      metadata: { phone_number_id: "real-number" },
      messages: [{ id: "m1", type: "text", text: { body: "Quiero trabajar con vosotros" }, from_user_id: "ES.claude-check" }],
    } }] }] }),
  });
  await settled(conversation);
  await new Promise((r) => setTimeout(r, 100));
  assert.equal(steps.length, 0);
  assert.equal(meta.length, 2, "two sends");
  assert.equal(meta[0]!.interactive?.body?.text, "Aquí tienes las dos ofertas.", "the reply first, though its answer came late");
  assert.match(meta[1]!.interactive?.body?.text ?? "", /enlace/);
});

if (failed) {
  console.error(`\n${failed} Claude-loop check(s) failed`);
  process.exit(1);
}
console.log("\nClaude-loop checks passed");
process.exit(0);
