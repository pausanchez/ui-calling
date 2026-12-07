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

/**
 * A call on ConversationRelay: what our side sent, and helpers to play Twilio's side. `next()` plays its audio the way
 * real calls did: text splits into segments where a comma, colon or sentence end meets a space ("pantalla.Frase dos:"
 * stays one), each reported in `tokensPlayed` when it ends; a new message drops what an older one hasn't played once
 * the segment playing ends; text sent while the caller speaks, or before an interrupt, is gone.
 */
function fakeCall(opts: { quietMs?: number; audioTimeoutMs?: number; greeting?: boolean } = {}) {
  const sent: any[] = [];
  const prompts: string[] = [];
  const interrupts: { heard: string; reply?: RelayReply }[] = [];
  const preempted: { heard: string; reply: RelayReply }[] = [];
  /** Twilio's messages: their text, segments played, and how many it will play once a newer one dropped the rest. */
  const audio: { text: string; closed: boolean; done: number; limit?: number }[] = [];
  let agentOn = false;
  let clientOn = false;
  const segments = (m: (typeof audio)[number]) => {
    const all = m.text.split(/(?<=[,:;.!?…]["»)]?)(?=\s)/).filter((x) => x.trim());
    // While the message is open, its last piece is done only if it ends in punctuation.
    const ready = m.closed || /[,:;.!?…]["»)]?\s*$/.test(m.text) ? all : all.slice(0, -1);
    return ready.slice(0, m.limit);
  };
  const toTwilio = (msg: any) => {
    if (msg.type !== "text" || clientOn) return;
    let m = audio.at(-1);
    if (!m || m.closed) {
      if (!msg.token) return;
      // Every message is preemptible: the one playing finishes its segment, the rest of the older ones is dropped.
      for (const o of audio) o.limit = o === audio[0] && agentOn ? o.done + 1 : o.done;
      audio.push((m = { text: "", closed: false, done: 0 }));
    }
    m.text += msg.token;
    if (msg.last) m.closed = true;
  };
  const relay = conversationRelay({
    send: (json) => {
      sent.push(JSON.parse(json));
      toTwilio(JSON.parse(json));
    },
    onPrompt: (text) => prompts.push(text),
    onInterrupt: (heard, reply) => interrupts.push({ heard, reply }),
    onPreempted: (heard, reply) => preempted.push({ heard, reply }),
    quietMs: opts.quietMs ?? 0,
    audioTimeoutMs: opts.audioTimeoutMs,
  });
  const twilio = (msg: any) => {
    if (msg.type === "interrupt") (audio.length = 0), (agentOn = false);
    relay.receive(JSON.stringify(msg));
  };
  const speaking = (who: "agent" | "client", on: boolean) => {
    if (who === "agent") agentOn = on;
    else clientOn = on;
    twilio({ type: "info", name: `${who}Speaking`, value: on ? "on" : "off" });
  };
  const tokens = () => sent.filter((m) => m.type === "text").map((m) => m.token.trimEnd() + (m.last ? "|" : ""));
  /** A raw `tokensPlayed`, as Twilio sent it on a real call. */
  const played = (text: string) => twilio({ type: "info", name: "tokensPlayed", value: text });
  const heard: string[] = [];
  /** Twilio's audio moves on: it starts (agentSpeaking on), or the segment playing ends and is reported. */
  function next(times = 1) {
    for (let i = 0; i < times; i++) {
      while (audio[0] && audio[0].done >= segments(audio[0]).length && (audio[0].closed || audio[0].limit !== undefined)) audio.shift();
      const m = audio[0];
      if (!agentOn) {
        if (m && segments(m)[m.done]) speaking("agent", true);
        continue;
      }
      const seg = segments(m!)[m!.done]!;
      m!.done++;
      heard.push(seg);
      played(seg);
      while (audio[0] && audio[0].done >= segments(audio[0]).length && (audio[0].closed || audio[0].limit !== undefined)) audio.shift();
      if (!audio[0] || !segments(audio[0])[audio[0].done]) speaking("agent", false);
    }
  }
  /** Plays until the agent is quiet. */
  const playAll = () => {
    for (let n = 0; n < 100 && (agentOn || (audio[0] && segments(audio[0])[audio[0].done])); n++) next();
  };
  // The welcome greeting, as Twilio plays it from the TwiML: the first tokensPlayed of the call.
  if (opts.greeting ?? true) {
    speaking("agent", true);
    played("Hola, ¿en qué te ayudo?");
    speaking("agent", false);
  }
  return { relay, sent, prompts, interrupts, preempted, twilio, speaking, tokens, played, next, playAll, heard };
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
  // A space after each sentence: Twilio joins tokens as sent, and only splits its audio where a space follows.
  assert.equal(c.sent[0].token, "Vaya, lo siento. ");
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

await check("say preempt: closes the reply's message, then replaces its rest after the segment ending a sentence", async () => {
  const c = fakeCall();
  const r = c.relay.reply();
  r.write("Tengo tu caso. Laura, la de facturación, te llamará hoy. Mientras tanto, revisa tu correo. ");
  c.next(2); // the audio starts; "Tengo tu caso." played
  assert.deepEqual(c.heard, ["Tengo tu caso."]);
  let sent = false;
  const p = c.relay.say("Ya veo la factura en la pantalla.", { preempt: true }).then((ok) => (sent = ok));
  assert.equal(r.stopped, true, "the model stops now: nothing more goes out");
  // `last: true` ends the reply's message, so the comment is a new one, which is what `preemptible` lets replace it.
  assert.deepEqual(c.tokens(), ["Tengo tu caso.", "Laura, la de facturación, te llamará hoy.", "Mientras tanto, revisa tu correo.", "|"]);
  r.write("Y otra cosa. ");
  await tick();
  assert.equal(sent, false, '" Laura," is playing: going now would cut the sentence at its comma');
  c.next();
  await tick();
  assert.equal(sent, false, '" la de facturación," is playing');
  c.next();
  await p;
  assert.equal(sent, true, '" te llamará hoy." is playing: Twilio finishes it, then the comment');
  assert.deepEqual(c.tokens().slice(4), ["Ya veo la factura en la pantalla.", "|"]);
  assert.ok(c.sent.filter((m) => m.type === "text").every((m) => m.preemptible));
  assert.equal(r.heard, undefined, "not known until the comment plays");
  c.playAll();
  assert.deepEqual(c.heard.slice(3), [" te llamará hoy.", "Ya veo la factura en la pantalla."], "the rest never played");
  assert.equal(r.heard, "Tengo tu caso. Laura, la de facturación, te llamará hoy. —");
  assert.deepEqual(c.preempted, [{ heard: r.heard, reply: r }], "onPreempted: correct the history");
});

await check("say preempt: on a real call's tokensPlayed (glued sentences, a cut segment with no period)", async () => {
  // Call CA3fd1…: the tokens had no space after the period, so Twilio played "pantalla.Frase dos:" as one segment.
  const LONG = [
    "Frase uno: hoy vamos a probar cómo suena un comentario de la pantalla.",
    "Frase dos: esta frase debería oírse entera, hasta el punto final.",
    "Frase tres: si oyes esta frase, la cola no se ha descartado.",
    "Frase cuatro: esta tampoco debería oírse cuando llega un comentario.",
    "Frase cinco: y esta es la última de la respuesta larga.",
  ];
  const c = fakeCall();
  c.speaking("agent", true);
  c.played("Hola. Esta es la prueba de los comentarios de la pantalla."); // the welcome greeting: not ours
  c.played(" Cuando quieras, escribe uno, dos o tres en el terminal.");
  c.speaking("agent", false);
  const long = c.relay.reply();
  for (const s of LONG) long.write(s + " ");
  long.end();
  assert.ok(c.sent.filter((m) => m.type === "text" && m.token).every((m) => m.token.endsWith(" ")), "now with the space");
  c.speaking("agent", true);
  c.played("Frase uno:");
  // Test A: the comment 3 s in. The segment playing ends "pantalla.": it goes now (it never went on the call).
  const comment = c.relay.say("Comentario de la pantalla: ya veo que has subido la factura.", { preempt: true });
  assert.equal(await comment, true);
  // Without the space Twilio would finish " hoy… pantalla.Frase dos:", so that's what was heard.
  c.played(" hoy vamos a probar cómo suena un comentario de la pantalla.Frase dos:");
  assert.equal(long.heard, undefined);
  c.played("Comentario de la pantalla:");
  assert.equal(long.heard, "Frase uno: hoy vamos a probar cómo suena un comentario de la pantalla. Frase dos: —");
  c.played(" ya veo que has subido la factura.");
  c.speaking("agent", false);

  // Test C: a new reply while the long one plays. Twilio finished the segment playing (reported cut, without its
  // period) and dropped the rest; the new reply followed with no gap and agentSpeaking stayed on.
  const d = fakeCall();
  const first = d.relay.reply();
  for (const s of LONG) first.write(s + " ");
  first.end();
  d.speaking("agent", true);
  for (const seg of ["Frase uno:", " hoy vamos a probar cómo suena un comentario de la pantalla.Frase dos:", " esta frase debería oírse entera, ", "hasta el punto final.Frase tres:", " si oyes esta frase, "]) d.played(seg);
  const second = d.relay.reply();
  assert.equal(first.stopped, false, "it had ended: not stopped");
  for (const s of LONG) second.write(s + " ");
  second.end();
  d.played("la cola no se ha descartado");
  d.played("Frase uno:");
  assert.equal(first.heard, "Frase uno: hoy vamos a probar cómo suena un comentario de la pantalla. Frase dos: esta frase debería oírse entera, hasta el punto final. Frase tres: si oyes esta frase, la cola no se ha descartado —");
  assert.deepEqual(d.preempted.map((p) => p.reply), [first]);
  // The same, cut at a sentence end and reported glued to the next segment, with the identical reply after it.
  const e = fakeCall();
  const a = e.relay.reply();
  for (const s of LONG) a.write(s + " ");
  a.end();
  e.speaking("agent", true);
  for (const seg of ["Frase uno:", " hoy vamos a probar cómo suena un comentario de la pantalla.Frase dos:", " esta frase debería oírse entera, ", "hasta el punto final.Frase tres:", " si oyes esta frase, "]) e.played(seg);
  const b = e.relay.reply();
  for (const s of LONG) b.write(s + " ");
  b.end();
  e.played("la cola no se ha descartado.Frase cuatro: esta tampoco debería oírse cuando llega un comentario.");
  e.played("Frase uno:");
  assert.equal(a.heard, LONG.slice(0, 4).join(" ") + " —", "Frase cinco was dropped");
  assert.equal(b.heard, undefined, "the new reply is playing");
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
  c.playAll();
  await p;
  assert.deepEqual(c.tokens(), ["Déjame mirarlo.", "|", "Ya la veo.", "|"]);
  assert.equal(c.preempted.length, 0);

  // No tokensPlayed text on this call: it can't follow the audio, so it never cuts.
  const d = fakeCall({ greeting: false });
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
  c.played("x.");
  await tick();
  assert.deepEqual(c.tokens(), []);
  c.speaking("client", false);
  const r = c.relay.reply(); // their question, within quietMs
  r.write("Son cuarenta euros. Te ");
  c.next(); // its audio starts
  await tick(50);
  assert.ok(!c.tokens().includes("Ya tengo tu factura."), "the model is still writing");
  r.write("lo cobramos mañana. ");
  r.end();
  c.next(); // "Son cuarenta euros." played: the last segment is on
  await p;
  assert.equal(r.stopped, false);
  // Its last segment is playing: the comment follows it with no gap, without waiting for agentSpeaking "off" (on
  // a real call it never came while messages played back to back).
  assert.deepEqual(c.tokens().slice(-2), ["Ya tengo tu factura.", "|"]);
  c.playAll();
  assert.deepEqual(c.heard, ["Son cuarenta euros.", " Te lo cobramos mañana.", "Ya tengo tu factura."]);
  assert.equal(r.heard, undefined, "all of it played");
});

await check("say preempt: a second comment waits behind the first instead of replacing it", async () => {
  const c = fakeCall();
  const r = c.relay.reply();
  r.write("Uno. Dos. Tres. ");
  r.end();
  c.next(); // "Uno." is playing
  const results: boolean[] = [];
  const a = c.relay.say("Comentario A.", { preempt: true }).then((ok) => results.push(ok));
  const b = c.relay.say("Comentario B.", { preempt: true }).then((ok) => results.push(ok));
  await a;
  assert.deepEqual(c.tokens().slice(4), ["Comentario A.", "|"], "A replaces Dos and Tres; B isn't sent with it");
  c.next(2);
  assert.deepEqual(c.heard, ["Uno.", "Comentario A."]);
  assert.equal(r.heard, "Uno. —");
  await tick();
  assert.equal(c.tokens().length, 8, "A played whole, then B");
  await b;
  assert.deepEqual(c.tokens().slice(6), ["Comentario B.", "|"]);
  c.playAll();
  assert.deepEqual(c.heard, ["Uno.", "Comentario A.", "Comentario B."]);
  assert.deepEqual(results, [true, true]);
});

await check("say preempt: if the caller cuts in first, that's what they heard, and the comment goes after them", async () => {
  const c = fakeCall();
  const r = c.relay.reply();
  r.write("Uno. Dos. ");
  r.end();
  c.next(); // "Uno." is playing
  let played: number | undefined;
  const p = c.relay.say("Comentario.", { preempt: true, onPlay: (at) => (played = at) });
  assert.equal(await p, true, "sent: it would follow Uno.");
  c.twilio({ type: "interrupt", utteranceUntilInterrupt: "Uno" }); // Twilio drops everything, the comment too
  assert.equal(r.heard, "Uno —");
  assert.equal(c.interrupts[0]!.reply, r);
  c.speaking("client", true);
  c.speaking("client", false);
  await tick();
  assert.deepEqual(c.tokens().slice(-4), ["Comentario.", "|", "Comentario.", "|"], "said again once they're done");
  assert.equal(played, undefined);
  c.next();
  assert.ok(played! > 0, "onPlay follows it");
  assert.equal(c.preempted.length, 0);
});

await check("say preempt: a question after the tap releases it; a later interrupt stops the new reply, not the old one", async () => {
  const c = fakeCall({ quietMs: 30 });
  const r = c.relay.reply();
  r.write("Uno. Dos. ");
  r.end();
  c.next();
  c.speaking("client", true); // a "vale" over the agent: no interrupt (ignoreBackchannel)
  const p = c.relay.say("Comentario.", { preempt: true });
  c.next(); // the sentence end passes while they speak: held
  c.next();
  c.speaking("client", false);
  const r2 = c.relay.reply(); // they ask something, within quietMs
  assert.equal(r.heard, undefined, "all of it played");
  assert.equal(c.preempted.length, 0);
  r2.write("Son cuarenta euros. Y además ");
  c.next();
  c.twilio({ type: "interrupt", utteranceUntilInterrupt: "Son cuar" });
  assert.equal(r2.stopped, true, "the reply they cut in on stops");
  assert.equal(r2.heard, "Son cuar —");
  assert.equal(c.interrupts[0]!.reply, r2);
  assert.equal(r.heard, undefined, "the old reply is untouched");
  r2.write("el envío es gratis. ");
  assert.ok(!c.tokens().some((t) => t.includes("envío")), "nothing more goes out over the caller");
  c.speaking("client", true);
  c.speaking("client", false);
  await p;
  assert.deepEqual(c.tokens().slice(-2), ["Comentario.", "|"]);
});

await check("say preempt: a comment waiting for a sentence end, then a newer reply: the reply first, then the comment", async () => {
  // On the call the comment never played: agentSpeaking stays on while messages play back to back, and it hung up
  // before the newer reply ended.
  const c = fakeCall();
  const r1 = c.relay.reply();
  r1.write("Uno, dos, tres. Cuatro. ");
  r1.end();
  c.next(); // "Uno," is playing
  const p = c.relay.say("Ya la veo.", { preempt: true });
  await tick();
  assert.deepEqual(c.tokens(), ["Uno, dos, tres.", "Cuatro.", "|"], "waits for a sentence end");
  const r2 = c.relay.reply();
  assert.equal(r1.stopped, true, "the comment had stopped it");
  r2.write("Respuesta nueva. ");
  r2.end();
  c.next(2); // Twilio finishes "Uno," and plays the new reply, with no agentSpeaking off between them
  assert.deepEqual(c.heard, ["Uno,", "Respuesta nueva."]);
  assert.equal(r1.heard, "Uno, —");
  assert.deepEqual(c.preempted.map((x) => x.reply), [r1]);
  await p;
  assert.deepEqual(c.tokens().slice(-2), ["Ya la veo.", "|"], "the agent went quiet: now the comment");
  c.playAll();
  assert.deepEqual(c.heard.at(-1), "Ya la veo.");
});

await check("reply: a newer reply drops what the previous one hadn't played; onPreempted says what was heard", async () => {
  const c = fakeCall();
  const r1 = c.relay.reply();
  r1.write("Te mando el enlace. Llega en un minuto. ");
  r1.end();
  c.next(); // "Te mando el enlace." is playing
  const r2 = c.relay.reply(); // the follow-up after a tool call, while r1 still plays
  assert.equal(r1.stopped, false, "an ended reply that's still playing isn't marked stopped");
  const p = c.relay.say("Ya la veo.", { preempt: true });
  assert.equal(r2.stopped, false, "none of r2 is playing: it isn't cut");
  r2.write("Ya está en camino. ");
  r2.end();
  c.playAll();
  await p;
  assert.deepEqual(c.heard, ["Te mando el enlace.", "Ya está en camino.", "Ya la veo."], "Twilio dropped Llega en un minuto");
  assert.equal(r1.heard, "Te mando el enlace. —");
  assert.deepEqual(c.preempted, [{ heard: r1.heard, reply: r1 }]);
  assert.deepEqual(c.tokens(), ["Te mando el enlace.", "Llega en un minuto.", "|", "Ya está en camino.", "|", "Ya la veo.", "|"]);
});

await check("say preempt: heard keeps a sentence said twice when only the second copy is dropped", async () => {
  const c = fakeCall();
  const r = c.relay.reply();
  r.write("Vale. Lo miro. Vale. ");
  r.end();
  c.next();
  await c.relay.say("Ya está.", { preempt: true });
  c.playAll();
  assert.deepEqual(c.heard, ["Vale.", "Ya está."]);
  assert.equal(r.heard, "Vale. —", "Lo miro and the second Vale were replaced");
  const d = fakeCall();
  const s2 = d.relay.reply();
  s2.write("Vale. Vale. Lo miro. ");
  s2.end();
  d.next(2);
  await d.relay.say("Ya está.", { preempt: true });
  d.playAll();
  assert.deepEqual(d.heard, ["Vale.", " Vale.", "Ya está."]);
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
