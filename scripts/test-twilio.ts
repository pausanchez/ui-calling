// @ui-calling/twilio against a simulated ConversationRelay and a fake Twilio REST API: no calls, no network.
// Run: npx tsx -C ui-calling-source scripts/test-twilio.ts
import assert from "node:assert/strict";
import { createHmac } from "node:crypto";
import { z } from "zod";
import { createUiCalling, defineSurface, event, formatEventsForAgent, implement, type TraceStep, type UiEvent } from "@ui-calling/core";
import { TwilioError, phoneSubject, validateTwilioSignature, type TwilioCredentials } from "@ui-calling/twilio";
import {
  callSubject,
  conversationRelay,
  conversationRelayTwiml,
  heardText,
  speakScreenEvents,
  startCall,
  type RelayReply,
  type ScreenEventsTurn,
} from "@ui-calling/twilio/voice";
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
  const preempted: { heard: string; reply: RelayReply }[] = [];
  const relay = conversationRelay({
    send: (json) => sent.push(JSON.parse(json)),
    onPrompt: (text) => prompts.push(text),
    onInterrupt: (heard, reply) => interrupts.push({ heard, reply }),
    onPreempted: (heard, reply) => preempted.push({ heard, reply }),
    quietMs: opts.quietMs ?? 0,
    audioTimeoutMs: opts.audioTimeoutMs,
  });
  const twilio = (msg: object) => relay.receive(JSON.stringify(msg));
  const speaking = (who: "agent" | "client", on: boolean) => twilio({ type: "info", name: `${who}Speaking`, value: on ? "on" : "off" });
  const tokens = () => sent.filter((m) => m.type === "text").map((m) => m.token + (m.last ? "|" : ""));
  // Twilio reports what it just played, many times per reply; one that ends a sentence marks the end of it.
  const played = (text: string) => twilio({ type: "info", name: "tokensPlayed", value: text });
  return { relay, sent, prompts, interrupts, preempted, twilio, speaking, tokens, played };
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

await check("say preempt: closes the reply's message, then replaces its rest at the end of the sentence playing", async () => {
  const c = fakeCall();
  const r = c.relay.reply();
  r.write("Tengo tu caso. Laura te llamará en seis minutos. Mientras tanto, revisa tu correo. ");
  c.speaking("agent", true);
  c.played("Tengo tu caso.");
  c.played("Laura te"); // the second sentence is playing
  let sent = false;
  const p = c.relay.say("Ya veo la factura en la pantalla.", { preempt: true }).then((ok) => (sent = ok));
  assert.equal(r.stopped, true, "the model stops now: nothing more goes out");
  // `last: true` ends the reply's message, so the comment is a new one, which is what `preemptible` lets replace it.
  assert.deepEqual(c.tokens(), ["Tengo tu caso.", "Laura te llamará en seis minutos.", "Mientras tanto, revisa tu correo.", "|"]);
  r.write("Y otra cosa. ");
  await tick();
  assert.equal(sent, false, "waits for the sentence playing to end");
  assert.equal(r.heard, undefined, "not known yet");
  c.played("Laura te llamará en seis minutos.");
  await p;
  assert.deepEqual(c.tokens().slice(4), ["Ya veo la factura en la pantalla.", "|"]);
  assert.ok(c.sent.filter((m) => m.type === "text").every((m) => m.preemptible));
  assert.equal(r.heard, "Tengo tu caso. Laura te llamará en seis minutos. —", "the rest never played");
  assert.deepEqual(c.preempted, [{ heard: r.heard, reply: r }], "onPreempted: correct the history");
});

await check("say preempt: a reply whose audio hasn't started goes first; so does all of it without tokensPlayed text", async () => {
  // The model is still writing its first sentence: the caller's answer isn't dropped.
  const c = fakeCall();
  const r = c.relay.reply();
  r.write("Déjame mir");
  const p = c.relay.say("Ya la veo.", { preempt: true });
  assert.equal(r.stopped, false);
  r.write("arlo. ");
  r.end();
  c.speaking("agent", true);
  c.speaking("agent", false);
  await p;
  assert.deepEqual(c.tokens(), ["Déjame mirarlo.", "|", "Ya la veo.", "|"]);
  assert.equal(c.preempted.length, 0);

  // No tokensPlayed text yet on this call: no sentence ends to wait for, so it never cuts.
  const d = fakeCall();
  const s = d.relay.reply();
  s.write("Su pedido llega mañana. ");
  d.speaking("agent", true);
  const q = d.relay.say("Veo la foto.", { preempt: true });
  s.write("Y el reembolso es de veinte euros. ");
  s.end();
  assert.equal(s.stopped, false);
  await tick();
  d.speaking("agent", false);
  await q;
  assert.deepEqual(d.tokens(), ["Su pedido llega mañana.", "Y el reembolso es de veinte euros.", "|", "Veo la foto.", "|"]);
});

await check("say preempt: waits while the caller speaks (Twilio drops text sent then); their next question is answered first", async () => {
  const c = fakeCall({ quietMs: 30 });
  c.speaking("client", true);
  const p = c.relay.say("Ya tengo tu factura.", { preempt: true });
  c.played("x."); // a sentence end doesn't matter while they speak
  await tick();
  assert.deepEqual(c.tokens(), []);
  c.speaking("client", false);
  const r = c.relay.reply(); // their question, within quietMs
  r.write("Son cuarenta euros. ");
  c.speaking("agent", true);
  c.played("Son cuarenta euros.");
  r.end();
  await tick(50);
  assert.equal(r.stopped, false);
  assert.ok(!c.tokens().includes("Ya tengo tu factura."));
  c.speaking("agent", false);
  await p;
  assert.deepEqual(c.tokens().slice(-2), ["Ya tengo tu factura.", "|"]);
});

await check("say preempt: a second comment waits behind the first instead of replacing it", async () => {
  const c = fakeCall();
  const r = c.relay.reply();
  r.write("Uno. Dos. Tres. ");
  r.end();
  c.speaking("agent", true);
  c.played("Un");
  const results: boolean[] = [];
  const a = c.relay.say("Comentario A.", { preempt: true }).then((ok) => results.push(ok));
  const b = c.relay.say("Comentario B.", { preempt: true }).then((ok) => results.push(ok));
  c.played("Uno.");
  await a;
  assert.deepEqual(c.tokens().slice(4), ["Comentario A.", "|"], "A replaces Dos and Tres; B isn't sent with it");
  assert.equal(r.heard, "Uno. —");
  c.played("Comentario A.");
  await tick();
  assert.equal(c.tokens().length, 6, "A isn't replaced");
  c.speaking("agent", false);
  await b;
  assert.deepEqual(c.tokens().slice(6), ["Comentario B.", "|"]);
  assert.deepEqual(results, [true, true]);
});

await check("say preempt: if the caller cuts in before the sentence ends, that's what they heard", async () => {
  const c = fakeCall();
  const r = c.relay.reply();
  r.write("Uno. Dos. ");
  r.end();
  c.speaking("agent", true);
  c.played("Un");
  const p = c.relay.say("Comentario.", { preempt: true });
  c.twilio({ type: "interrupt", utteranceUntilInterrupt: "Uno" });
  assert.equal(r.heard, "Uno —");
  assert.equal(c.interrupts[0]!.reply, r);
  c.speaking("client", true);
  c.speaking("client", false);
  await p;
  assert.deepEqual(c.tokens().slice(-2), ["Comentario.", "|"]);
  assert.equal(c.preempted.length, 0);
});

await check("say preempt: a question after the tap releases it; a later interrupt stops the new reply, not the old one", async () => {
  const c = fakeCall({ quietMs: 30 });
  const r = c.relay.reply();
  r.write("Uno. Dos. ");
  r.end();
  c.speaking("agent", true);
  c.played("Un");
  const p = c.relay.say("Comentario.", { preempt: true });
  c.speaking("client", true); // a "vale" over the agent: no interrupt (ignoreBackchannel)
  c.played("Uno."); // the boundary passes while they speak: held
  c.played("Dos.");
  c.speaking("agent", false);
  c.speaking("client", false);
  const r2 = c.relay.reply(); // they ask something, within quietMs
  assert.equal(r.heard, "Uno. Dos.", "the comment no longer replaces it: all of it played");
  assert.equal(c.preempted.length, 0);
  r2.write("Son cuarenta euros. Y además ");
  c.speaking("agent", true);
  c.twilio({ type: "interrupt", utteranceUntilInterrupt: "Son cuar" });
  assert.equal(r2.stopped, true, "the reply they cut in on stops");
  assert.equal(r2.heard, "Son cuar —");
  assert.equal(c.interrupts[0]!.reply, r2);
  assert.equal(r.heard, "Uno. Dos.", "the old reply is untouched");
  r2.write("el envío es gratis. ");
  assert.ok(!c.tokens().some((t) => t.includes("envío")), "nothing more goes out over the caller");
  c.speaking("client", true);
  c.speaking("client", false);
  await p;
  assert.deepEqual(c.tokens().slice(-2), ["Comentario.", "|"]);
});

await check("say preempt: only a reply whose own audio is playing; one queued behind another's audio goes first", async () => {
  const c = fakeCall();
  const r1 = c.relay.reply();
  r1.write("Te mando el enlace. Llega en un minuto. ");
  r1.end();
  c.speaking("agent", true);
  c.played("Te mando");
  const r2 = c.relay.reply(); // the follow-up after a tool call, while r1 still plays
  assert.equal(r1.stopped, false, "an ended reply that's still playing isn't marked stopped");
  const p = c.relay.say("Ya la veo.", { preempt: true });
  assert.equal(r2.stopped, false, "none of r2 is playing: it isn't cut");
  r2.write("Ya está en camino. ");
  r2.end();
  c.played("Te mando el enlace.");
  c.played("Llega en un minuto.");
  c.played("Ya está en camino.");
  c.speaking("agent", false);
  await p;
  assert.deepEqual(c.tokens(), ["Te mando el enlace.", "Llega en un minuto.", "|", "Ya está en camino.", "|", "Ya la veo.", "|"]);
});

await check("say preempt: heard keeps a sentence said twice when only the second copy is dropped", async () => {
  const c = fakeCall();
  const r = c.relay.reply();
  r.write("Vale. Lo miro. Vale. ");
  r.end();
  c.speaking("agent", true);
  c.played("Va");
  const p = c.relay.say("Ya está.", { preempt: true });
  c.played("Vale.");
  await p;
  assert.equal(r.heard, "Vale. —", "Lo miro and the second Vale were replaced");
  const d = fakeCall();
  const s2 = d.relay.reply();
  s2.write("Vale. Vale. Lo miro. ");
  s2.end();
  d.speaking("agent", true);
  d.played("Va");
  d.played("Vale.");
  const q = d.relay.say("Ya está.", { preempt: true });
  d.played("Vale.x"); // a different chunk, ending mid-word: not a sentence end
  d.played("Vale. Vale.");
  await q;
  assert.equal(s2.heard, "Vale. Vale. —", "both copies played; only Lo miro was replaced");
});

await check("say onPlay: when Twilio reports the audio started, or undefined after audioTimeoutMs", async () => {
  const c = fakeCall();
  let at: number | undefined = 0;
  await c.relay.say("Hola.", { onPlay: (t) => (at = t) });
  assert.equal(at, 0);
  c.speaking("agent", true);
  assert.ok(at! > 0);
  // While the agent was already speaking (a preempt), its tokensPlayed says when ours started.
  let at2: number | undefined = 0;
  const r = c.relay.reply();
  r.write("Algo largo. Y más. ");
  c.played("Hola.");
  const p = c.relay.say("La foto se ve bien.", { preempt: true, onPlay: (t) => (at2 = t) });
  c.played("Algo largo.");
  await p;
  c.played("La foto se");
  assert.ok(at2! > 0);

  const d = fakeCall({ audioTimeoutMs: 20 });
  let at3: number | undefined = 0;
  await d.relay.say("Nadie lo oye.", { onPlay: (t) => (at3 = t) });
  await tick(30);
  assert.equal(at3, undefined);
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

await check("formatEventsForAgent voice: spoken sentences, nothing to read; chat unchanged", () => {
  const e: UiEvent = {
    id: "e1", sessionId: "s1", conversationId: "CA1", subject: "tel:+34600000001", surface: "case_form",
    type: "invoice_attached", kind: "domain", payload: {}, description: "Attached the invoice", wake: true, at: new Date().toISOString(),
  };
  const voice = formatEventsForAgent([e], { woken: true, channel: "voice" });
  assert.match(voice, /<ui_events[\s\S]*Attached the invoice[\s\S]*<\/ui_events>/);
  assert.match(voice, /phone call/);
  assert.match(voice, /spoken aloud/);
  assert.match(voice, /one or two short sentences/);
  assert.match(voice, /no URLs, links, buttons/);
  const chat = formatEventsForAgent([e], { woken: true });
  assert.equal(chat, formatEventsForAgent([e], { woken: true, channel: "chat" }));
  assert.doesNotMatch(chat, /phone call|spoken/);
  assert.equal(formatEventsForAgent([e], { channel: "voice" }), formatEventsForAgent([e]), "only woken turns get guidance");
});

await check("speakScreenEvents: a tap wakes a voice turn, the comment is spoken, the latency reaches onTrace", async () => {
  const form = defineSurface({
    name: "case_form",
    description: "Lets the caller attach the invoice of their billing problem.",
    input: z.object({}),
    data: z.object({}),
    events: {
      invoice_attached: event(z.object({ amount: z.number() }), { describe: (p) => `Attached an invoice for ${p.amount} EUR`, wake: true }),
      note_typed: event(z.object({}), { describe: () => "Typed a note" }),
    },
  });
  const steps: TraceStep[] = [];
  const ui = createUiCalling({
    baseUrl: "https://ui.example.com",
    deliverLinks: "sms",
    onTrace: (s) => void steps.push(s),
    surfaces: [
      implement(form, { resolve: async () => ({}), summarize: () => "A form to attach the invoice.", on: { invoice_attached: async () => {}, note_typed: async () => {} } }),
    ],
  });
  const c = fakeCall();
  const turns: ScreenEventsTurn[] = [];
  const spoken: { text: string; ms: number }[] = [];
  let answer: string | undefined = "**Perfecto**, ya veo la factura de 42 euros: https://ui.example.com/s/x";
  const stop = speakScreenEvents(ui, c.relay, {
    conversationId: "CA1",
    turn: async (t) => {
      turns.push(t);
      await tick(5); // the model
      return answer;
    },
    onSpoken: (s) => spoken.push(s),
  });
  const who = { conversationId: "CA1", subject: "tel:+34600000001" };
  const link = await ui.call("show_case_form", { locale: "es" }, who);
  const token = new URL(link.url).pathname.split("/").pop()!;
  await ui.emit(token, "opened");
  await ui.emit(token, "note_typed", {});
  await tick(20);
  assert.equal(turns.length, 0, "quiet events don't wake it");

  c.speaking("client", true); // the caller is talking when they tap
  await ui.emit(token, "invoice_attached", { amount: 42 });
  await tick(20);
  assert.equal(turns.length, 1);
  const [t] = turns;
  assert.deepEqual(t!.who, { ...who, woken: true });
  assert.deepEqual(t!.events.map((e) => e.type), ["opened", "note_typed", "invoice_attached"], "quiet events ride along");
  assert.match(t!.prompt, /Attached an invoice for 42 EUR/);
  assert.match(t!.prompt, /phone call/);
  assert.deepEqual(c.tokens(), [], "waits for the caller");
  c.speaking("client", false);
  await tick();
  assert.deepEqual(c.tokens(), ["Perfecto, ya veo la factura de 42 euros.", "|"], "words to say: no markdown, no URL");
  c.speaking("agent", true);
  await tick(5);
  assert.equal(spoken.length, 1);
  const delivered = steps.find((s) => s.step === "reply.delivered")!;
  assert.equal(delivered.type, "invoice_attached");
  assert.equal(delivered.sessionId, link.sessionId);
  assert.equal(delivered.channel, "voice");
  assert.ok(delivered.turnMs! >= 4 && delivered.waitMs! >= 0 && delivered.audioMs! >= 0);
  assert.ok(delivered.ms! >= delivered.turnMs! + delivered.waitMs!, "tap to voice covers the model and the wait");
  const tapped = t!.events.at(-1)!;
  assert.equal(Date.parse(delivered.at) - Date.parse(tapped.at), delivered.ms, "the step's time is when the voice started");
  c.speaking("agent", false);

  // Another call's events, and a turn that stays silent, say nothing.
  const other = await ui.call("show_case_form", { locale: "es" }, { conversationId: "CA2", subject: "tel:+34600000002" });
  await ui.emit(new URL(other.url).pathname.split("/").pop()!, "invoice_attached", { amount: 1 });
  answer = undefined;
  await ui.emit(token, "invoice_attached", { amount: 43 });
  await tick(20);
  assert.equal(turns.length, 2);
  assert.deepEqual(turns[1]!.events.map((e) => e.type), ["invoice_attached"], "only what's new since the last turn");
  assert.equal(c.tokens().length, 2);

  stop();
  answer = "Nunca.";
  await ui.emit(token, "invoice_attached", { amount: 44 });
  await tick(20);
  assert.equal(turns.length, 2, "stopped");
});
