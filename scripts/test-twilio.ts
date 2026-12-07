// @ui-calling/twilio against a simulated ConversationRelay and a fake Twilio REST API: no calls, no network.
// Run: npx tsx -C ui-calling-source scripts/test-twilio.ts
import assert from "node:assert/strict";
import { createHmac } from "node:crypto";
import { z } from "zod";
import { createUiCalling, defineSurface, implement } from "@ui-calling/core";
import { TwilioError, phoneSubject, validateTwilioSignature, type TwilioCredentials } from "@ui-calling/twilio";
import { callSubject, conversationRelay, conversationRelayTwiml, heardText, startCall, type RelayReply } from "@ui-calling/twilio/voice";
import { sendSms } from "@ui-calling/twilio/sms";

async function check(name: string, fn: () => Promise<void> | void) {
  await fn();
  console.log(`ok  ${name}`);
}
const tick = (ms = 0) => new Promise((r) => setTimeout(r, ms));

/** A call on ConversationRelay: what our side sent, and helpers to play Twilio's side. */
function fakeCall(opts: { quietMs?: number; audioTimeoutMs?: number } = {}) {
  const sent: any[] = [];
  const prompts: string[] = [];
  const interrupts: { heard: string; reply?: RelayReply }[] = [];
  const relay = conversationRelay({
    send: (json) => sent.push(JSON.parse(json)),
    onPrompt: (text) => prompts.push(text),
    onInterrupt: (heard, reply) => interrupts.push({ heard, reply }),
    quietMs: opts.quietMs ?? 0,
    audioTimeoutMs: opts.audioTimeoutMs,
  });
  const twilio = (msg: object) => relay.receive(JSON.stringify(msg));
  const speaking = (who: "agent" | "client", on: boolean) => twilio({ type: "info", name: `${who}Speaking`, value: on ? "on" : "off" });
  const tokens = () => sent.filter((m) => m.type === "text").map((m) => m.token + (m.last ? "|" : ""));
  return { relay, sent, prompts, interrupts, twilio, speaking, tokens };
}

await check("twiml: ConversationRelay with speaker events on by default, escaped, with parameters", () => {
  const xml = conversationRelayTwiml({
    url: "wss://x.example.com/ws",
    language: "es-ES",
    welcomeGreeting: 'Hola, "bienvenido" & gracias',
    parameters: { queue: "billing" },
    action: "https://x.example.com/handoff",
  });
  assert.match(xml, /<Connect action="https:\/\/x.example.com\/handoff">/);
  assert.match(xml, /url="wss:\/\/x.example.com\/ws" language="es-ES" welcomeGreeting="Hola, &quot;bienvenido&quot; &amp; gracias"/);
  assert.match(xml, /events="speaker-events tokens-played"/);
  assert.match(xml, /<Parameter name="queue" value="billing" \/>/);
  assert.doesNotMatch(xml, /voice=|ttsProvider=|interruptSensitivity=/, "unset attributes are left out");
  // A "vale" shouldn't cut the agent off: on unless turned off. Echo filtering swallowed real answers: off unless asked.
  assert.match(xml, /ignoreBackchannel="true"/);
  assert.doesNotMatch(xml, /echoPromptFiltering/);
  const tuned = conversationRelayTwiml({ url: "wss://x", ignoreBackchannel: false, echoPromptFiltering: true, interruptSensitivity: "medium" });
  assert.match(tuned, /ignoreBackchannel="false" echoPromptFiltering="true" interruptSensitivity="medium"/);
});

await check("reply: each sentence goes out as soon as it's written, preemptible, then last", () => {
  const c = fakeCall();
  c.twilio({ type: "setup", callSid: "CA1", from: "+34600000001", to: "+15550000000", sessionId: "VX1" });
  c.twilio({ type: "prompt", voicePrompt: "Me han cobrado dos veces", last: false });
  c.twilio({ type: "prompt", voicePrompt: "Me han cobrado dos veces.", last: true });
  assert.deepEqual(c.prompts, ["Me han cobrado dos veces."], "only last prompts reach onPrompt");
  const r = c.relay.reply();
  r.write("Vaya, lo sie");
  assert.deepEqual(c.tokens(), [], "half a sentence waits");
  r.write("nto. ¿De qué importe");
  assert.deepEqual(c.tokens(), ["Vaya, lo siento."]);
  r.write(" era?");
  r.end();
  assert.deepEqual(c.tokens(), ["Vaya, lo siento.", "¿De qué importe era?|"]);
  assert.ok(c.sent.filter((m) => m.type === "text").every((m) => m.preemptible === true && m.interruptible === true));
  assert.equal(r.text, "Vaya, lo siento. ¿De qué importe era?");
});

await check("interrupt: the reply stops and keeps what the caller heard, re-spaced, with a dash", () => {
  const c = fakeCall();
  const r = c.relay.reply();
  r.write("Tengo tu caso. Laura te llamará en seis minutos. Mientras tanto, ");
  c.speaking("agent", true);
  c.twilio({ type: "interrupt", utteranceUntilInterrupt: "Tengo tu caso.Laura te", durationUntilInterruptMs: 1800 });
  assert.equal(r.stopped, true);
  assert.equal(r.heard, "Tengo tu caso. Laura te —");
  assert.equal(c.interrupts[0]!.heard, "Tengo tu caso. Laura te —");
  assert.equal(c.interrupts[0]!.reply, r);
  const before = c.sent.length;
  r.write("te ayudo con algo más. ");
  r.end();
  assert.equal(c.sent.length, before, "writes after the interrupt are dropped");
  assert.equal(heardText(""), "");
  assert.equal(heardText("Vale, lo siento mucho.¿De qué compra o servicio es "), "Vale, lo siento mucho. ¿De qué compra o servicio es —");
});

await check("say: waits while the caller speaks, then goes out", async () => {
  const c = fakeCall();
  c.speaking("client", true);
  let sent = false;
  const p = c.relay.say("Ya veo en la pantalla que has subido la factura.").then((ok) => (sent = ok));
  await tick();
  assert.equal(sent, false);
  assert.deepEqual(c.tokens(), []);
  c.speaking("client", false);
  await p;
  assert.deepEqual(c.tokens(), ["Ya veo en la pantalla que has subido la factura.", "|"]);
});

await check("say: never cuts the agent's reply; goes after its audio ends", async () => {
  const c = fakeCall();
  const r = c.relay.reply();
  r.write("Perfecto, apuntado. ");
  const p = c.relay.say("Ha llegado tu factura.");
  await tick();
  assert.deepEqual(c.tokens(), ["Perfecto, apuntado."], "the reply is still being written");
  r.end();
  await tick();
  assert.equal(c.tokens().length, 2, "sent but not yet heard: still waits");
  c.speaking("agent", true);
  await tick();
  assert.equal(c.tokens().length, 2);
  c.speaking("agent", false);
  await p;
  assert.deepEqual(c.tokens(), ["Perfecto, apuntado.", "|", "Ha llegado tu factura.", "|"]);
});

await check("say: waits for both sides to stay quiet for quietMs (the gap between sentences)", async () => {
  const c = fakeCall({ quietMs: 40 });
  c.speaking("agent", true);
  const p = c.relay.say("Una cosa más.");
  c.speaking("agent", false);
  await tick(10);
  c.speaking("agent", true); // the next sentence started
  await tick(50);
  assert.deepEqual(c.tokens(), []);
  c.speaking("agent", false);
  await p;
  assert.deepEqual(c.tokens(), ["Una cosa más.", "|"]);
});

await check("say: if sent speech never starts playing, stops waiting after audioTimeoutMs", async () => {
  const c = fakeCall({ audioTimeoutMs: 30 });
  const r = c.relay.reply();
  r.write("Hola. ");
  r.end(); // Twilio never reports agentSpeaking (a TTS error)
  const p = c.relay.say("Sigo aquí.");
  await tick(5);
  assert.equal(c.tokens().length, 2);
  await p;
  assert.deepEqual(c.tokens().slice(2), ["Sigo aquí.", "|"]);
});

await check("say: cutIn replaces what the agent is saying; close() resolves pending says with false", async () => {
  const c = fakeCall();
  const r = c.relay.reply();
  r.write("Una frase larga que se va a cortar. ");
  assert.equal(await c.relay.say("Corto.", { cutIn: true }), true);
  assert.equal(r.stopped, true);
  c.speaking("agent", true);
  const pending = c.relay.say("Nunca llega.");
  c.relay.close();
  assert.equal(await pending, false);
  assert.ok(!c.tokens().includes("Nunca llega."));
});

await check("a new reply stops the previous one; end() sends handoff data", () => {
  const c = fakeCall();
  const a = c.relay.reply();
  const b = c.relay.reply();
  assert.equal(a.stopped, true);
  assert.equal(b.stopped, false);
  c.relay.end({ reason: "agent_requested", summary: "Doble cobro" });
  const end = c.sent.at(-1);
  assert.equal(end.type, "end");
  assert.deepEqual(JSON.parse(end.handoffData), { reason: "agent_requested", summary: "Doble cobro" });
});

await check("callSubject: the caller's number, like an SMS to them; the call when the number is withheld", () => {
  assert.equal(callSubject({ from: "+34600000001", callSid: "CA1" }), phoneSubject("+34600000001"));
  assert.equal(callSubject({ from: "anonymous", callSid: "CA1" }), "call:CA1");
  assert.equal(callSubject({ from: "client:alice", callSid: "CA2" }), "call:CA2");
});

await check("validateTwilioSignature: Twilio's documented example, and anything else is refused", async () => {
  // From Twilio's webhook security docs.
  const token = "12345";
  const url = "https://mycompany.com/myapp.php?foo=1&bar=2";
  const params = { CallSid: "CA1234567890ABCDE", Caller: "+12349013030", Digits: "1234", From: "+12349013030", To: "+18005551212" };
  const signature = createHmac("sha1", token)
    .update(url + Object.keys(params).sort().map((k) => k + params[k as keyof typeof params]).join(""))
    .digest("base64");
  assert.equal(signature, "0/KCTR6DLpKmkAf8muzZqo1nDgQ=");
  assert.equal(await validateTwilioSignature(token, url, params, signature), true);
  assert.equal(await validateTwilioSignature(token, url, new URLSearchParams(params), signature), true);
  assert.equal(await validateTwilioSignature(token, url, { ...params, Digits: "9999" }, signature), false);
  assert.equal(await validateTwilioSignature("wrong", url, params, signature), false);
  assert.equal(await validateTwilioSignature(token, url, params, undefined), false);
  // The ConversationRelay WebSocket: the wss URL, no params.
  const ws = "wss://x.example.com/ws";
  assert.equal(await validateTwilioSignature(token, ws, undefined, createHmac("sha1", token).update(ws).digest("base64")), true);
});

/** Records what we asked Twilio's REST API, and answers like it. */
function fakeTwilio(answer: (path: string, form: URLSearchParams) => [number, object]) {
  const calls: { url: string; auth: string; form: URLSearchParams }[] = [];
  const f = (async (url: string, init: RequestInit) => {
    const form = init.body as URLSearchParams;
    calls.push({ url, auth: (init.headers as Record<string, string>).authorization!, form });
    const [status, body] = answer(new URL(url).pathname, form);
    return new Response(JSON.stringify(body), { status });
  }) as typeof fetch;
  return { fetch: f, calls };
}
const creds: TwilioCredentials = { accountSid: "AC1", apiKey: "SK1", apiSecret: "secret" };

await check("runTool on a call: the link goes by SMS and the model is told so, without the URL", async () => {
  const ticket = defineSurface({
    name: "case_form",
    description: "Lets the caller attach the invoice and details of their billing problem.",
    input: z.object({}),
    cta: { en: "Prepare my case", es: "Preparar mi caso" },
    data: z.object({}),
    events: {},
  });
  const ui = createUiCalling({
    baseUrl: "https://ui.example.com",
    deliverLinks: "sms",
    surfaces: [implement(ticket, { resolve: async () => ({}), summarize: () => "A form to attach the invoice." })],
  });
  const setup = { from: "+34600000001", callSid: "CA1" };
  const who = { conversationId: setup.callSid, subject: callSubject(setup) };
  const run = await ui.runTool("show_case_form", { locale: "es" }, who);
  assert.ok(run.ok && !run.silent);
  assert.doesNotMatch(run.content, /https?:/, "the model never sees the URL");
  assert.match(run.content, /text message \(SMS\)/);
  assert.doesNotMatch(run.content, /button under your next message/);

  const twilio = fakeTwilio(() => [201, { sid: "SM1", status: "queued" }]);
  const res = await sendSms(creds, { to: setup.from, from: "+15550000000", body: `${run.link.label}: ${run.link.url}` }, { fetch: twilio.fetch });
  assert.deepEqual(res, { sid: "SM1", status: "queued" });
  const { url, auth, form } = twilio.calls[0]!;
  assert.equal(url, "https://api.twilio.com/2010-04-01/Accounts/AC1/Messages.json");
  assert.equal(auth, `Basic ${btoa("SK1:secret")}`);
  assert.equal(form.get("To"), "+34600000001");
  assert.equal(form.get("Body"), `Preparar mi caso: ${run.link.url}`);
  assert.equal(form.has("MessagingServiceSid"), false, "unset fields are left out");
});

await check("Twilio's refusals become a TwilioError with its code; startCall places a call", async () => {
  const twilio = fakeTwilio((path) =>
    path.endsWith("/Messages.json")
      ? [400, { code: 21408, message: "Permission to send an SMS has not been enabled for the region", more_info: "https://www.twilio.com/docs/errors/21408" }]
      : [201, { sid: "CA9" }],
  );
  const err = await sendSms({ accountSid: "AC1", authToken: "tok" }, { to: "+34600000001", from: "+15550000000", body: "x" }, { fetch: twilio.fetch }).catch((e) => e);
  assert.ok(err instanceof TwilioError);
  assert.equal(err.code, 21408);
  assert.equal(err.status, 400);
  assert.equal(twilio.calls[0]!.auth, `Basic ${btoa("AC1:tok")}`, "Auth Token credentials use the account SID");
  await assert.rejects(sendSms(creds, { to: "+34600000001", body: "x" }), /`from`/);
  assert.deepEqual(await startCall(creds, { to: "+34600000001", from: "+15550000000", url: "https://x.example.com/voice" }, { fetch: twilio.fetch }), { sid: "CA9" });
  assert.equal(twilio.calls[1]!.form.get("Url"), "https://x.example.com/voice");
  assert.equal(twilio.calls[1]!.form.has("Record"), false);
  await startCall(creds, { to: "+34600000001", from: "+15550000000", url: "https://x.example.com/voice", record: true }, { fetch: twilio.fetch });
  assert.equal(twilio.calls[2]!.form.get("RecordingChannels"), "dual");
});
