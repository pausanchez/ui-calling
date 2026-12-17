// @ui-calling/twilio against a simulated ConversationRelay and a fake Twilio REST API: no calls, no network.
// Run: npx tsx -C ui-calling-source scripts/test-twilio.ts
import assert from "node:assert/strict";
import { createHmac } from "node:crypto";
import { createServer } from "node:http";
import { mock } from "node:test";
import { WebSocketServer } from "ws";
import { z } from "zod";
import { createUiCalling, defineSurface, event, formatEventsForAgent, implement, liveInput, type AgentPart, type SurfaceUpdate, type TraceStep, type UiCallingInternal, type UiEvent } from "@ui-calling/core";
import { TwilioError, phoneSubject, validateTwilioSignature, type TwilioCredentials } from "@ui-calling/twilio";
import {
  callSubject,
  conversationRelay,
  conversationRelayTwiml,
  answeredBy,
  heardText,
  machineTwiml,
  speakScreenEvents,
  startCall,
  type OpenerInfo,
  type RelayPacing,
  type RelayReply,
  type SayOptions,
  type ScreenEventsTurn,
  type SpeakScreenEventsOptions,
  type SpokenComment,
} from "@ui-calling/twilio/voice";
import { sendSms } from "@ui-calling/twilio/sms";
import { fakeTwilioApi, simulateCall } from "@ui-calling/twilio/testing";
import { uiCallingHandler } from "@ui-calling/server";

async function check(name: string, fn: () => Promise<void> | void) {
  await fn();
  console.log(`ok  ${name}`);
}
const tick = (ms = 0) => new Promise((r) => setTimeout(r, ms));

/**
 * A call on ConversationRelay: what our side sent, and helpers to play Twilio's side the way the real calls did
 * (CA3fd1…, CA7c07…):
 * - text splits into segments where a comma, colon or sentence end meets a space ("pantalla.Frase dos:" stays one);
 *   each is reported in `tokensPlayed` when it ends. The welcome greeting comes back as one report;
 * - `gaps: true`: after a sentence end Twilio pauses (1.2–1.9 s on the call) before the next segment, and `next()`
 *   ends the pause;
 * - a new message queues behind the others, unless the one before it is `preemptible`: then the segment playing
 *   ends and the rest is dropped, and in a pause the segment that hadn't started is dropped whole;
 * - `stall()` holds the reports (one stopped for 7 s), and `stall(false)` sends them as one, batched;
 * - text sent while the caller speaks, or before an interrupt, is gone.
 * Its events have no times, so the relay keeps two sentences at Twilio (`aheadSentences`) unless `pacing` says
 * otherwise; the default pacing needs `mock.timers` and a tick between events.
 */
function fakeCall(
  opts: { quietMs?: number; audioTimeoutMs?: number; answerWaitMs?: number; greeting?: boolean; gaps?: boolean; pacing?: RelayPacing; joinOpener?: boolean | { maxWords?: number } } = {},
) {
  const sent: any[] = [];
  const prompts: string[] = [];
  const interrupts: { heard: string; reply?: RelayReply }[] = [];
  const preempted: { heard: string; reply: RelayReply }[] = [];
  const openers: OpenerInfo[] = [];
  /** Twilio's messages: their text, segments played, and how many it will play once a newer one dropped the rest. */
  const audio: { text: string; closed: boolean; done: number; limit?: number; preemptible?: boolean }[] = [];
  let agentOn = false;
  let clientOn = false;
  /** In the pause after a sentence end: nothing playing, the agent still "on". */
  let pause = false;
  let held: string[] | undefined;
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
      // After a preemptible message, a new one drops its rest: after the segment playing, or in a pause, all of it.
      if (m?.preemptible) for (const o of audio) o.limit = o === audio[0] && agentOn && !pause ? o.done + 1 : o.done;
      audio.push((m = { text: "", closed: false, done: 0, preemptible: !!msg.preemptible }));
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
    answerWaitMs: opts.answerWaitMs ?? 0,
    joinOpener: opts.joinOpener,
    onOpener: (o) => openers.push(o),
    ...(opts.pacing ?? { aheadSentences: 2 }),
  });
  const twilio = (msg: any) => {
    if (msg.type === "interrupt") (audio.length = 0), (agentOn = false), (pause = false);
    relay.receive(JSON.stringify(msg));
  };
  const speaking = (who: "agent" | "client", on: boolean) => {
    if (who === "agent") agentOn = on;
    else clientOn = on;
    twilio({ type: "info", name: `${who}Speaking`, value: on ? "on" : "off" });
  };
  const tokens = () => sent.filter((m) => m.type === "text").map((m) => m.token.trimEnd() + (m.last ? "|" : ""));
  /** A raw `tokensPlayed`, as Twilio sent it on a real call. */
  const played = (text: string) => (held ? held.push(text) : twilio({ type: "info", name: "tokensPlayed", value: text }));
  /** Reports stop coming; `stall(false)` sends what was held as one report. */
  const stall = (on = true) => {
    const batch = held;
    held = on ? [] : undefined;
    if (!on && batch?.length) played(batch.join(""));
  };
  const heard: string[] = [];
  const prune = () => {
    while (audio[0] && audio[0].done >= segments(audio[0]).length && (audio[0].closed || audio[0].limit !== undefined)) audio.shift();
  };
  /** Twilio's audio moves on: it starts (agentSpeaking on), a pause ends, or the segment playing ends and is reported. */
  function next(times = 1) {
    for (let i = 0; i < times; i++) {
      prune();
      const m = audio[0];
      const ready = !!m && !!segments(m)[m.done];
      if (!agentOn) {
        if (ready) speaking("agent", true);
        continue;
      }
      if (pause) {
        pause = false;
        if (!ready) speaking("agent", false);
        continue;
      }
      const seg = segments(m!)[m!.done]!;
      m!.done++;
      heard.push(seg);
      played(seg);
      prune();
      if (opts.gaps && /[.!?…]["»)]?\s*$/.test(seg)) pause = true;
      else if (!audio[0] || !segments(audio[0])[audio[0].done]) speaking("agent", false);
    }
  }
  /** Plays until the agent is quiet. */
  const playAll = () => {
    for (let n = 0; n < 200 && (agentOn || (audio[0] && segments(audio[0])[audio[0].done])); n++) next();
  };
  // The welcome greeting from the TwiML: one report, though it has a ". " inside (the call didn't split it).
  if (opts.greeting ?? true) {
    speaking("agent", true);
    played("Hola. Esta es la prueba de los comentarios de la pantalla.");
    speaking("agent", false);
  }
  return { relay, sent, prompts, interrupts, preempted, openers, twilio, speaking, tokens, played, stall, next, playAll, heard, toTwilio };
}

/**
 * A reply on a Twilio that takes time: each segment plays for 3.5 ms a character, starts no sooner than 18 ms after
 * its text arrived, and is reported as it ends. Returns the silence before each sentence started.
 */
async function timedCall(sentences: string[]): Promise<number[]> {
  const queue: { text: string; at: number }[] = [];
  let end = 0;
  const starts: number[] = [];
  const ends: number[] = [];
  let r!: RelayReply;
  // Twenty times faster than any voice, so the audio estimate can't time it: two sentences at Twilio instead.
  const relay = conversationRelay({
    aheadSentences: 2,
    send: (json) => {
      const m = JSON.parse(json);
      if (m.type === "text" && m.token) queue.push({ text: m.token, at: performance.now() });
    },
  });
  relay.receive(JSON.stringify({ type: "info", name: "tokensPlayed", value: "Hola." }));
  r = relay.reply();
  for (const s of sentences) r.write(s + " ");
  r.end();
  const t0 = performance.now();
  end = t0;
  for (let i = 0; i < sentences.length; i++) {
    while (!queue[i]) await tick(1);
    const q = queue[i]!;
    const start = Math.max(end, q.at + 18);
    starts.push(start);
    // Its segments, reported as each ends.
    let at = start;
    for (const seg of q.text.split(/(?<=[,:;.!?…])(?=\s)/).filter((x) => x.trim())) {
      at += seg.length * 3.5;
      while (performance.now() < at) await tick(1);
      relay.receive(JSON.stringify({ type: "info", name: "tokensPlayed", value: seg }));
    }
    end = at;
    ends.push(end);
  }
  relay.close();
  return starts.map((s, i) => (i ? s - ends[i - 1]! : 0));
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

await check("reply: each sentence goes out as soon as it's written, not preemptible, then last", () => {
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
  assert.deepEqual(c.tokens(), ["Vaya, lo siento.", "¿De qué importe era?", "|"]);
  // Twilio cuts a preemptible message within ~120 ms of the next one, mid-word: ours queue instead.
  assert.ok(c.sent.filter((m) => m.type === "text").every((m) => m.preemptible === false && m.interruptible === true));
  assert.equal(r.text, "Vaya, lo siento. ¿De qué importe era?");
  // A space after each sentence: Twilio joins tokens as sent, and only splits its audio where a space follows.
  assert.equal(c.sent[0].token, "Vaya, lo siento. ");
});

await check("reply: paced, at most two sentences at Twilio; the next goes when one has played", () => {
  const c = fakeCall();
  const r = c.relay.reply();
  r.write("Uno, dos. Tres. Cuatro. Cinco. ");
  r.end();
  assert.deepEqual(c.tokens(), ["Uno, dos.", "Tres."], "the rest waits here");
  c.next(); // the audio starts
  c.next(); // "Uno," played: the sentence isn't over
  assert.equal(c.tokens().length, 2);
  c.next(); // " dos." played
  assert.deepEqual(c.tokens().at(-1), "Cuatro.");
  c.playAll();
  assert.deepEqual(c.tokens(), ["Uno, dos.", "Tres.", "Cuatro.", "Cinco.", "|"]);
  assert.deepEqual(c.heard, ["Uno,", " dos.", " Tres.", " Cuatro.", " Cinco."]);

  // On a real call's reports (call CA3fd1…): segments run across sentences, and pacing follows them by letters.
  const LONG = [
    "Frase uno: hoy vamos a probar cómo suena un comentario de la pantalla.",
    "Frase dos: esta frase debería oírse entera, hasta el punto final.",
    "Frase tres: si oyes esta frase, la cola no se ha descartado.",
    "Frase cuatro: esta tampoco debería oírse cuando llega un comentario.",
  ];
  const d = fakeCall();
  const long = d.relay.reply();
  for (const s of LONG) long.write(s + " ");
  long.end();
  d.speaking("agent", true);
  assert.equal(d.tokens().length, 2);
  d.played("Frase uno:");
  assert.equal(d.tokens().length, 2);
  d.played(" hoy vamos a probar cómo suena un comentario de la pantalla.Frase dos:");
  assert.equal(d.tokens().at(-1), LONG[2], "Frase uno played: Frase tres goes");
  d.played(" esta frase debería oírse entera, ");
  assert.equal(d.tokens().length, 3);
  d.played("hasta el punto final.Frase tres:");
  assert.deepEqual(d.tokens().slice(-2), [LONG[3], "|"]);

  // Without tokensPlayed text on the call it can't follow the audio: everything goes at once.
  const e = fakeCall({ greeting: false });
  const s = e.relay.reply();
  s.write("Uno. Dos. Tres. ");
  s.end();
  assert.deepEqual(e.tokens(), ["Uno.", "Dos.", "Tres.", "|"]);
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

await check("interrupt: Twilio's real order (agentSpeaking off just before interrupt) still finds the reply cut into (UIC-149)", () => {
  // The first sentence reported before the caller spoke, not at all, or late: between the off and the interrupt.
  for (const reported of ["no", "before", "late"]) {
    const c = fakeCall();
    const r = c.relay.reply();
    r.write("Laura te atenderá en unos seis minutos. ¿De qué importe es el cobro duplicado?");
    r.end();
    c.speaking("agent", true);
    if (reported === "before") c.played("Laura te atenderá en unos seis minutos.");
    c.speaking("client", true);
    c.speaking("agent", false);
    if (reported === "late") c.played("Laura te atenderá en unos seis minutos.");
    c.twilio({ type: "interrupt", utteranceUntilInterrupt: "Laura te atenderá en unos seis minutos", durationUntilInterruptMs: 2500 });
    assert.equal(c.interrupts.length, 1, `reported=${reported}`);
    assert.equal(c.interrupts[0]!.reply, r, `reported=${reported}: onInterrupt gets the reply cut into`);
    assert.equal(c.interrupts[0]!.heard, "Laura te atenderá en unos seis minutos —", `reported=${reported}`);
    assert.equal(r.stopped, true);
    assert.equal(r.heard, "Laura te atenderá en unos seis minutos —", `reported=${reported}: not the question`);
  }
  // A reply that played out while the caller spoke, with no interrupt: the next message still finds it played.
  const d = fakeCall();
  const s = d.relay.reply();
  s.write("Vale. Lo miro.");
  s.end();
  d.speaking("agent", true);
  d.played("Vale.");
  d.speaking("client", true);
  d.speaking("agent", false); // " Lo miro." played with no report
  d.speaking("client", false);
  d.twilio({ type: "interrupt", utteranceUntilInterrupt: "", durationUntilInterruptMs: 0 });
  assert.equal(d.interrupts[0]?.reply, undefined, "a reply that played out isn't cut by a later interrupt");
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

await check("say: never cuts the agent's reply; queues behind it once it's written", async () => {
  const c = fakeCall();
  const r = c.relay.reply();
  r.write("Perfecto, apuntado. ");
  const p = c.relay.say("Ha llegado tu factura.");
  await tick();
  assert.deepEqual(c.tokens(), ["Perfecto, apuntado."], "the reply is still being written");
  r.end();
  await p;
  assert.deepEqual(c.tokens(), ["Perfecto, apuntado.", "|", "Ha llegado tu factura.", "|"], "at Twilio, behind it");
  c.playAll();
  assert.deepEqual(c.heard, ["Perfecto,", " apuntado.", "Ha llegado tu factura."]);
});

await check("say: waits for both sides to stay quiet for quietMs when the audio isn't ours", async () => {
  const c = fakeCall({ quietMs: 40 });
  c.speaking("agent", true);
  const p = c.relay.say("Una cosa más.");
  c.speaking("agent", false);
  await tick(10);
  c.speaking("agent", true);
  await tick(50);
  assert.deepEqual(c.tokens(), []);
  c.speaking("agent", false);
  await p;
  assert.deepEqual(c.tokens(), ["Una cosa más.", "|"]);
});

await check("reply: if sent speech never starts playing, pacing stops waiting after audioTimeoutMs", async () => {
  const c = fakeCall({ audioTimeoutMs: 30 });
  const r = c.relay.reply();
  r.write("Hola. Sigo aquí. Una más. ");
  r.end(); // Twilio never reports agentSpeaking (a TTS error)
  await tick(5);
  assert.equal(c.tokens().length, 2);
  await tick(40);
  assert.deepEqual(c.tokens(), ["Hola.", "Sigo aquí.", "Una más.", "|"]);
});

await check("say: cutIn drops what the reply hasn't sent and goes next; close() resolves pending says with false", async () => {
  const c = fakeCall();
  const r = c.relay.reply();
  r.write("Una frase larga. Otra más. Y otra. ");
  c.next();
  assert.equal(await c.relay.say("Corto.", { cutIn: true }), true);
  assert.equal(r.stopped, true);
  assert.deepEqual(c.tokens(), ["Una frase larga.", "Otra más.", "|", "Corto.", "|"]);
  const d = fakeCall();
  d.speaking("client", true);
  const pending = d.relay.say("Nunca llega.");
  d.relay.close();
  assert.equal(await pending, false);
  assert.ok(!d.tokens().includes("Nunca llega."));
});

await check("say preempt: stops the reply, drops what it hadn't sent, and queues behind what Twilio has", async () => {
  const c = fakeCall();
  const r = c.relay.reply();
  r.write("Tengo tu caso. Laura, la de facturación, te llamará hoy. Mientras tanto, revisa tu correo. Y otra cosa. ");
  c.next(2); // the audio starts; "Tengo tu caso." played, so the third sentence went
  assert.equal(c.tokens().length, 3);
  const p = c.relay.say("Ya veo la factura en la pantalla.", { preempt: true });
  assert.equal(r.stopped, true, "the model stops now: nothing more goes out");
  assert.equal(r.heard, "Tengo tu caso. Laura, la de facturación, te llamará hoy. Mientras tanto, revisa tu correo. —");
  assert.deepEqual(c.preempted, [{ heard: r.heard, reply: r }], "onPreempted: correct the history");
  r.write("Más. ");
  await p;
  assert.deepEqual(c.tokens(), [
    "Tengo tu caso.",
    "Laura, la de facturación, te llamará hoy.",
    "Mientras tanto, revisa tu correo.",
    "|",
    "Ya veo la factura en la pantalla.",
    "|",
  ]);
  c.playAll();
  // Every sentence sent plays whole: nothing is cut mid-word, and nothing held ever plays.
  assert.deepEqual(c.heard, ["Tengo tu caso.", " Laura,", " la de facturación,", " te llamará hoy.", " Mientras tanto,", " revisa tu correo.", "Ya veo la factura en la pantalla."]);
});

await check("joinOpener: a turn's short opener goes with its sentence, so Twilio says it in one go (UIC-17)", async () => {
  // Off by default: the comma stays, and Twilio says "Vale," on its own, then makes the rest. onOpener still says so.
  const off = fakeCall();
  const o = off.relay.reply();
  o.write("Vale, veinte euros de más en tu factura. Lo miro. ");
  o.end();
  off.playAll();
  assert.deepEqual(off.heard.slice(0, 2), ["Vale,", " veinte euros de más en tu factura."]);
  assert.deepEqual(off.openers, [{ opener: "Vale", clauseWords: 7, joined: false, skipped: "off" }]);

  const c = fakeCall({ joinOpener: true });
  const r = c.relay.reply();
  r.write("Vale, veinte euros de ");
  assert.deepEqual(c.tokens(), [], "half a sentence still waits");
  r.write("más en tu factura. Vale, lo miro, un momento. ");
  r.end();
  // Only the turn's first sentence: later ones keep their commas (Twilio has audio to play while it makes them).
  assert.deepEqual(c.tokens(), ["Vale veinte euros de más en tu factura.", "Vale, lo miro, un momento.", "|"]);
  assert.equal(r.text, "Vale, veinte euros de más en tu factura. Vale, lo miro, un momento.", "the model's text keeps its comma");
  assert.deepEqual(c.openers, [{ opener: "Vale", clauseWords: 7, joined: true }]);
  c.playAll();
  assert.equal(c.heard[0], "Vale veinte euros de más en tu factura.", "one segment: no gap after the opener");

  // Two words, opening punctuation, any language; a woken say() starts a turn too.
  const cases: [string, string][] = [
    ["Muy bien, ya lo tengo.", "Muy bien ya lo tengo."],
    ["¡Perfecto, Laura te llama hoy!", "¡Perfecto Laura te llama hoy!"],
    ["Okay, your refund is on its way.", "Okay your refund is on its way."],
    ["«Entendido», te lo devuelvo.", "«Entendido», te lo devuelvo."],
    ["Sure, «Acme Store» has it.", "Sure «Acme Store» has it."],
    ["Hola, María, ya lo tengo.", "Hola María, ya lo tengo."],
    // Unchanged: three words, no comma, a decimal comma, a comma with nothing after it, a one-word sentence.
    ["Lo siento mucho, ya lo miro.", "Lo siento mucho, ya lo miro."],
    ["Tu pedido llega hoy, a las cinco.", "Tu pedido llega hoy, a las cinco."],
    ["Son 1,5 kilos.", "Son 1,5 kilos."],
    ["Vale,", "Vale,"],
    ["Vaya.", "Vaya."],
    // Unchanged, or the meaning changes: the opener's word again ("No no" reads as a double negative), a list of numbers.
    ["No, no te hemos cobrado dos veces.", "No, no te hemos cobrado dos veces."],
    ["Sí, sí, claro.", "Sí, sí, claro."],
    ["12, 13 y 14 de octubre están libres.", "12, 13 y 14 de octubre están libres."],
    ["1, 2 y 3 son tus opciones.", "1, 2 y 3 son tus opciones."],
    ["Opción 2, la más barata.", "Opción 2, la más barata."],
  ];
  for (const [said, sent] of cases) {
    const d = fakeCall({ joinOpener: true });
    await d.relay.say(said);
    assert.equal(d.tokens()[0], sent, said);
  }

  // A long clause after the opener would make the caller wait for all of it: past maxWords (default 10), not joined.
  const LONG = "Vale, he revisado tu factura de octubre y veo que el cobro duplicado ya está anulado.";
  const g = fakeCall({ joinOpener: true });
  await g.relay.say(LONG);
  assert.equal(g.tokens()[0], LONG);
  assert.deepEqual(g.openers, [{ opener: "Vale", clauseWords: 15, joined: false, skipped: "long" }]);
  const h = fakeCall({ joinOpener: { maxWords: 20 } });
  await h.relay.say(LONG);
  assert.equal(h.tokens()[0], LONG.replace("Vale,", "Vale"));
});

await check("joinOpener: only at a turn's start; a follow-up or a comment queued behind our audio keeps its comma", async () => {
  const c = fakeCall({ joinOpener: true });
  const r = c.relay.reply();
  r.write("Vale, lo miro ahora mismo. Un momento. ");
  r.end();
  c.next(); // the audio starts
  // The follow-up after a tool call, and a comment: Twilio has audio to play while it makes them.
  const f = c.relay.reply();
  f.write("Bueno, ya lo tengo. ");
  f.end();
  await c.relay.say("Perfecto, ya veo la foto.");
  assert.deepEqual(c.tokens(), ["Vale lo miro ahora mismo.", "Un momento.", "|", "Bueno, ya lo tengo.", "|", "Perfecto, ya veo la foto.", "|"]);
  assert.deepEqual(c.openers.map((o) => o.opener), ["Vale"], "only the turn's start is reported");
  // Once all of it has played, the next turn starts cold again.
  c.playAll();
  const n = c.relay.reply();
  n.write("Vale, te lo mando. ");
  n.end();
  assert.equal(c.tokens().at(-2), "Vale te lo mando.");
});

await check("joinOpener: preempt, cutIn and interrupts work as without it; heard is what was sent", async () => {
  for (const joinOpener of [false, true]) {
    const c = fakeCall({ joinOpener });
    const r = c.relay.reply();
    r.write("Vale, tengo tu caso. Laura, la de facturación, te llamará hoy. Mientras tanto, revisa tu correo. Y otra cosa. ");
    c.next(joinOpener ? 2 : 3); // the audio starts; the first sentence played (one segment when joined), so the third went
    assert.equal(c.tokens().length, 3);
    const p = c.relay.say("Perfecto, ya veo la factura.", { preempt: true });
    assert.equal(r.stopped, true);
    const first = joinOpener ? "Vale tengo tu caso." : "Vale, tengo tu caso.";
    assert.equal(r.heard, `${first} Laura, la de facturación, te llamará hoy. Mientras tanto, revisa tu correo. —`);
    await p;
    // The comment is queued behind what Twilio has: not a turn's start, so it keeps its comma.
    assert.deepEqual(c.tokens(), [first, "Laura, la de facturación, te llamará hoy.", "Mientras tanto, revisa tu correo.", "|", "Perfecto, ya veo la factura.", "|"]);
    c.playAll();
    assert.equal(c.heard.at(-1), " ya veo la factura.");
    assert.ok(!c.heard.some((h) => h.includes("otra cosa")), "nothing held ever plays");

    const d = fakeCall({ joinOpener });
    const s = d.relay.reply();
    s.write("Vale, una frase larga. Otra más. Y otra. ");
    d.next();
    assert.equal(await d.relay.say("Espera, corto.", { cutIn: true }), true);
    assert.equal(s.stopped, true);
    assert.deepEqual(d.tokens(), [joinOpener ? "Vale una frase larga." : "Vale, una frase larga.", "Otra más.", "|", "Espera, corto.", "|"]);

    // An interrupt in the joined opener: what the caller heard, matched by letters, though Twilio has no comma.
    const e = fakeCall({ joinOpener });
    const t = e.relay.reply();
    t.write("Vale, tengo tu caso. Laura te llamará. ");
    e.speaking("agent", true);
    e.twilio({ type: "interrupt", utteranceUntilInterrupt: joinOpener ? "Vale tengo" : "Vale, tengo", durationUntilInterruptMs: 900 });
    assert.equal(t.heard, joinOpener ? "Vale tengo —" : "Vale, tengo —");
    assert.equal(e.interrupts[0]!.reply, t);
  }
});

await check("say preempt: if the caller cuts into the sentences kept, onInterrupt corrects what onPreempted said", async () => {
  const c = fakeCall();
  const r = c.relay.reply();
  r.write("Tengo tu caso. Laura, la de facturación, te llamará hoy. Mientras tanto, revisa tu correo. Y otra cosa. ");
  c.next(2);
  void c.relay.say("Ya veo la factura en la pantalla.", { preempt: true });
  assert.equal(c.preempted[0]!.heard, "Tengo tu caso. Laura, la de facturación, te llamará hoy. Mientras tanto, revisa tu correo. —");
  c.next(); // " Laura,"
  c.twilio({ type: "interrupt", utteranceUntilInterrupt: "Tengo tu caso.Laura, la de facturación, te llam", durationUntilInterruptMs: 3000 });
  assert.equal(c.interrupts[0]!.reply, r);
  assert.equal(r.heard, "Tengo tu caso. Laura, la de facturación, te llam —");
  assert.equal(c.interrupts[0]!.heard, r.heard, "the same reply, so keepHeard replaces the entry again");
  // Cut into the comment instead: the reply was heard as onPreempted said, and stays so.
  const d = fakeCall();
  const q = d.relay.reply();
  q.write("Uno es corta. Dos también. Tres también. Cuatro no se oye. ");
  d.next(2);
  void d.relay.say("La foto se ve bien.", { preempt: true });
  d.next(2); // the rest of the reply; the comment is playing
  d.twilio({ type: "interrupt", utteranceUntilInterrupt: "La foto se", durationUntilInterruptMs: 500 });
  assert.equal(d.interrupts[0]!.reply, undefined);
  assert.equal(q.heard, "Uno es corta. Dos también. Tres también. —");
  // Cut in on the comment's first word: too short to match on its own, but it's where the reply ended.
  const e = fakeCall();
  const w = e.relay.reply();
  w.write("Uno es corto. Dos. Tres. Cuatro. ");
  e.next(2);
  void e.relay.say("La foto se ve bien.", { preempt: true });
  e.next(2);
  e.twilio({ type: "interrupt", utteranceUntilInterrupt: "Uno es corto.Dos.Tres.La", durationUntilInterruptMs: 500 });
  assert.equal(e.interrupts[0]!.reply, undefined);
  assert.equal(e.interrupts[0]!.heard, "La —");
  assert.equal(w.heard, "Uno es corto. Dos. Tres. —");
  // The same with the reply's last reports late, so it's still listed: still the comment.
  const g = fakeCall();
  const v = g.relay.reply();
  v.write("Uno es corto. Dos. Tres. Cuatro. ");
  g.next(2);
  void g.relay.say("La foto se ve bien.", { preempt: true });
  g.stall();
  g.next(2);
  g.twilio({ type: "interrupt", utteranceUntilInterrupt: "Uno es corto.Dos.Tres.La", durationUntilInterruptMs: 500 });
  assert.equal(g.interrupts[0]!.reply, undefined);
  assert.equal(g.interrupts[0]!.heard, "La —");
  assert.equal(v.heard, "Uno es corto. Dos. Tres. —");
  // The reply played and reported in full, a say() queued behind it hadn't started: "final" doesn't end in its "L".
  const h = fakeCall();
  const x = h.relay.reply();
  x.write("Uno es corto. Hasta el punto final. ");
  x.end();
  void h.relay.say("La foto se ve bien.");
  h.next(3);
  h.twilio({ type: "interrupt", utteranceUntilInterrupt: "Uno es corto.Hasta el punto final.", durationUntilInterruptMs: 2500 });
  // Nothing of the say() was heard (UIC-49): not the reply's text, and the say() goes again whole.
  assert.deepEqual(h.interrupts.map((i) => [i.heard, i.reply]), [["", undefined]]);
  assert.equal(x.heard, undefined, "the reply was heard whole");
  const sent = h.tokens().length;
  h.speaking("client", true);
  h.speaking("client", false);
  await tick();
  assert.deepEqual(h.tokens().slice(sent), ["La foto se ve bien.", "|"]);
});

await check("say preempt: a reply whose audio hasn't started goes first; so does all of it without tokensPlayed text", async () => {
  const c = fakeCall();
  const r = c.relay.reply();
  r.write("Déjame mir");
  const p = c.relay.say("Ya la veo.", { preempt: true });
  assert.equal(r.stopped, false);
  r.write("arlo. ");
  r.end();
  await p;
  c.playAll();
  assert.deepEqual(c.heard, ["Déjame mirarlo.", "Ya la veo."]);
  assert.equal(c.preempted.length, 0);

  const d = fakeCall({ greeting: false });
  const s = d.relay.reply();
  s.write("Su pedido llega mañana. ");
  d.speaking("agent", true);
  const q = d.relay.say("Veo la foto.", { preempt: true });
  s.write("Y el reembolso es de veinte euros. ");
  s.end();
  assert.equal(s.stopped, false);
  await q;
  assert.deepEqual(d.tokens(), ["Su pedido llega mañana.", "Y el reembolso es de veinte euros.", "|", "Veo la foto.", "|"]);
});

await check("say preempt: waits while the caller speaks (Twilio drops text sent then); their next question is answered first", async () => {
  const c = fakeCall({ quietMs: 30 });
  c.speaking("client", true);
  const p = c.relay.say("Ya tengo tu factura.", { preempt: true });
  await tick();
  assert.deepEqual(c.tokens(), []);
  c.speaking("client", false);
  const r = c.relay.reply(); // their question, within quietMs
  r.write("Son cuarenta euros. ");
  r.end();
  await p;
  assert.equal(r.stopped, false);
  assert.deepEqual(c.tokens(), ["Son cuarenta euros.", "|", "Ya tengo tu factura.", "|"]);
});

await check("reply: holds its sentences while the caller speaks over it (a backchannel), then goes on", () => {
  const c = fakeCall();
  const r = c.relay.reply();
  r.write("Uno. Dos. Tres. Cuatro. ");
  r.end();
  c.next(2); // "Uno." played: Tres went
  c.speaking("client", true); // "vale": no interrupt (ignoreBackchannel)
  c.next(); // " Dos." played: Cuatro would be dropped now
  assert.equal(c.tokens().length, 3);
  c.speaking("client", false);
  assert.deepEqual(c.tokens(), ["Uno.", "Dos.", "Tres.", "Cuatro.", "|"]);
});

await check("say preempt: a second comment waits behind the first instead of replacing it", async () => {
  const c = fakeCall();
  const r = c.relay.reply();
  r.write("Uno. Dos. Tres. ");
  r.end();
  c.next();
  const a = c.relay.say("Comentario A.", { preempt: true });
  const b = c.relay.say("Comentario B.", { preempt: true });
  assert.deepEqual(await Promise.all([a, b]), [true, true]);
  assert.equal(r.heard, "Uno. Dos. —");
  c.playAll();
  assert.deepEqual(c.heard, ["Uno.", " Dos.", "Comentario A.", "Comentario B."]);
});

await check("say preempt: if the caller cuts in first, that's what they heard; the comment goes after the answer to them", async () => {
  const c = fakeCall({ answerWaitMs: 30 });
  const r = c.relay.reply();
  r.write("Uno. Dos. Tres. ");
  r.end();
  c.next();
  let played: number | undefined;
  assert.equal(await c.relay.say("Comentario.", { preempt: true, onPlay: (at) => (played = at) }), true);
  c.twilio({ type: "interrupt", utteranceUntilInterrupt: "Uno" }); // Twilio drops everything, the comment too
  assert.equal(r.heard, "Uno —");
  assert.equal(c.interrupts[0]!.reply, r);
  c.speaking("client", true);
  c.speaking("client", false);
  await tick(10);
  assert.equal(c.tokens().filter((t) => t === "Comentario.").length, 1, "their prompt comes ~600 ms after they stop: wait for it");
  c.twilio({ type: "prompt", voicePrompt: "¿Y el reembolso?", last: true });
  await tick(40);
  assert.equal(c.tokens().filter((t) => t === "Comentario.").length, 1, "then for the answer to it");
  const r2 = c.relay.reply();
  r2.write("Llega el lunes. ");
  r2.end();
  await tick();
  assert.deepEqual(c.tokens().slice(-4), ["Llega el lunes.", "|", "Comentario.", "|"], "the answer first, then the comment again");
  assert.equal(played, undefined);
  c.playAll();
  assert.ok(played! > 0, "onPlay follows it");
  assert.deepEqual(c.heard.slice(-2), ["Llega el lunes.", "Comentario."]);

  // No prompt (a cough): it goes once answerWaitMs has passed.
  const d = fakeCall({ answerWaitMs: 30 });
  d.speaking("client", true);
  const p = d.relay.say("Ya está.");
  d.speaking("client", false);
  await tick(10);
  assert.deepEqual(d.tokens(), []);
  await p;
  assert.deepEqual(d.tokens(), ["Ya está.", "|"]);
});

await check("reply: a newer reply queues behind the previous one; the tool follow-up doesn't cut it", async () => {
  const c = fakeCall();
  const r1 = c.relay.reply();
  r1.write("Te mando el enlace. Llega en un minuto. Ya está. ");
  r1.end();
  c.next();
  const r2 = c.relay.reply();
  r2.write("Ya está en camino. ");
  r2.end();
  c.playAll();
  assert.deepEqual(c.heard, ["Te mando el enlace.", " Llega en un minuto.", " Ya está.", "Ya está en camino."]);
  assert.equal(r1.heard, undefined);
  assert.equal(c.preempted.length, 0);
});

await check("fake relay: a preemptible message cuts after the segment playing, or in a pause the next one whole", () => {
  // What the fake does with what we never send, so the tests below check against Twilio, not our assumptions.
  const c = fakeCall({ gaps: true });
  const msg = (token: string, last = false) => c.toTwilio({ type: "text", token, last, preemptible: true });
  msg("Uno, dos. Tres. ", true);
  c.next(2); // "Uno," playing… reported; " dos." playing
  msg("Nuevo. ", true);
  c.playAll();
  assert.deepEqual(c.heard, ["Uno,", " dos.", "Nuevo."], "Tres was dropped after the segment playing");
  const d = fakeCall({ gaps: true });
  const m2 = (token: string, last = false) => d.toTwilio({ type: "text", token, last, preemptible: true });
  m2("Te mando el enlace. Ya está en camino. ", true);
  d.next(2); // "Te mando el enlace." played: the pause after it
  m2("Comentario. ", true); // arrives in the pause (53235 on the call)
  d.playAll();
  assert.deepEqual(d.heard, ["Te mando el enlace.", "Comentario."], "the sentence that hadn't started is dropped whole");
});

await check("pacing: a comment sent in the pause after a sentence never drops the next one (review finding 2)", async () => {
  const c = fakeCall({ gaps: true });
  const r = c.relay.reply();
  r.write("Te mando el enlace. Ya está en camino. ");
  r.end();
  c.next(2); // "Te mando el enlace." played; Twilio pauses
  await c.relay.say("Comentario de la pantalla.");
  c.playAll();
  assert.deepEqual(c.heard, ["Te mando el enlace.", " Ya está en camino.", "Comentario de la pantalla."]);
  assert.equal(c.preempted.length, 0);
});

const LONG_REPLY = [
  "Frase uno: hoy vamos a probar cómo suena un comentario de la pantalla.",
  "Frase dos: esta frase debería oírse entera, hasta el punto final.",
  "Frase tres: si oyes esta frase, la cola no se ha descartado.",
  "Frase cuatro: esta tampoco debería oírse cuando llega un comentario.",
  "Frase cinco: y esta es la última de la respuesta larga.",
];
type RecordedCall = { replyAt: number; sentences: string[]; audioEnds: number[]; events: [number, string, string][] };

/**
 * Test A of a real call (CA3fd1…), replayed at its logged times (ms): Twilio's reports, verbatim, and when each
 * sentence's audio ended in the recording. Reports straddle sentence ends ("…pantalla.Frase dos:"), come up to 2 s
 * after the audio, one came before its audio ended (44084), and from 44084 to 53361 none came at all.
 */
const CALL_A: RecordedCall = {
  replyAt: 29950,
  sentences: [
    "Frase uno: hoy vamos a probar cómo suena un comentario de la pantalla.",
    "Frase dos: esta frase debería oírse entera, hasta el punto final.",
    "Frase tres: si oyes esta frase, la cola no se ha descartado.",
    "Frase cuatro: esta tampoco debería oírse cuando llega un comentario.",
    "Frase cinco: y esta es la última de la respuesta larga.",
  ],
  audioEnds: [34266, 42311, 48451, 52547],
  events: [
    [19108, "agentSpeaking", "on"],
    [22670, "tokensPlayed", "Hola. Esta es la prueba de los comentarios de la pantalla."],
    [26563, "tokensPlayed", " Cuando quieras, escribe uno, dos o tres en el terminal."],
    [26565, "agentSpeaking", "off"],
    [30270, "agentSpeaking", "on"],
    [31281, "tokensPlayed", "Frase uno:"],
    [36410, "tokensPlayed", " hoy vamos a probar cómo suena un comentario de la pantalla.Frase dos:"],
    [38402, "tokensPlayed", " esta frase debería oírse entera, "],
    [42685, "tokensPlayed", "hasta el punto final.Frase tres:"],
    [44084, "tokensPlayed", " si oyes esta frase, "],
    [53361, "tokensPlayed", "la cola no se ha descartado.Frase cuatro: esta tampoco debería oírse cuando llega un comentario."],
    // Not in the log (the call moved on to test C): the report Frase cinco would have had.
    [57000, "tokensPlayed", " Frase cinco: y esta es la última de la respuesta larga."],
  ],
};

/**
 * Test A again, paced (CAdebabe…, the PR at 25c2237), sent with trailing spaces: reports split at sentence ends and
 * came 0.4 s and 1.4 s after their audio; Twilio left 1.0 s between the two sentences queued, 0.5 s at the comma.
 */
const CALL_A_PACED: RecordedCall = {
  replyAt: 240200,
  sentences: LONG_REPLY,
  audioEnds: [244138, 248754],
  events: [
    [229973, "agentSpeaking", "on"],
    [235178, "tokensPlayed", "Hola. Esta es la prueba a. Escucha sin hablar."],
    [235180, "agentSpeaking", "off"],
    [240486, "agentSpeaking", "on"],
    [241517, "tokensPlayed", "Frase uno:"],
    [244537, "tokensPlayed", " hoy vamos a probar cómo suena un comentario de la pantalla."],
    [250157, "tokensPlayed", " Frase dos: esta frase debería oírse entera, hasta el punto final."],
    [251798, "tokensPlayed", "Comentario de la pantalla:"],
    [253617, "tokensPlayed", " ya veo que has subido la factura."],
    [253618, "agentSpeaking", "off"],
  ],
};

/**
 * Replays a call until `until` ms, with `at(ms, relay)` to act at a moment, and checks Twilio's queue every 50 ms
 * against the recorded audio: never more than `most` sentences that haven't played, and (with `fed`) the next always
 * there when one ends. `opts` go to the relay.
 */
function replayCall(
  call: RecordedCall,
  until: number,
  at: Record<number, (relay: ReturnType<typeof conversationRelay>) => void> = {},
  { opts = {}, most = 2, fed = true }: { opts?: Partial<Parameters<typeof conversationRelay>[0]>; most?: number; fed?: boolean } = {},
) {
  const start = Math.floor((call.events[0]![0] - 100) / 50) * 50;
  mock.timers.enable({ apis: ["setTimeout", "Date"], now: start - 50 });
  try {
    const sent: any[] = [];
    const relay = conversationRelay({ ...opts, send: (json) => sent.push(JSON.parse(json)) });
    const reply = () => sent.filter((m) => m.type === "text" && m.token && call.sentences.includes(m.token.trim()));
    const events = [...call.events];
    const acts = Object.entries(at).map(([t, f]) => [Number(t), f] as const);
    const problems: string[] = [];
    for (let t = start; t <= until; t += 50) {
      mock.timers.tick(50);
      while (events[0] && events[0][0] <= t) {
        const [, name, value] = events.shift()!;
        relay.receive(JSON.stringify({ type: "info", name, value }));
      }
      if (t === call.replyAt) {
        const r = relay.reply();
        for (const x of call.sentences) r.write(x + " ");
        r.end();
      }
      for (const [ta, f] of acts) if (ta === t) f(relay);
      const ended = call.audioEnds.filter((e) => e <= t).length;
      if (t >= call.replyAt && reply().length - ended > most) problems.push(`${t}: ${reply().length - ended} sentences at Twilio`);
      // The moment a sentence ends, the next must already be at Twilio (unless the reply was cut short).
      const next = call.audioEnds.findIndex((e) => e > t - 50 && e <= t);
      if (fed && next >= 0 && next + 1 < call.sentences.length && reply().length < next + 2 && !sent.some((m) => m.last)) {
        problems.push(`${t}: sentence ${next + 2} wasn't at Twilio when ${next + 1} ended`);
      }
    }
    relay.close();
    return { sent, problems, tokens: sent.filter((m) => m.type === "text").map((m) => m.token.trimEnd() + (m.last ? "|" : "")) };
  } finally {
    mock.timers.reset();
  }
}

/** The pacing these calls ran with: two sentences at Twilio. */
const TWO = { opts: { aheadSentences: 2 } };

await check("aheadSentences, replayed from a real call: two sentences at Twilio, through late, early and stalled reports", () => {
  let comment: number | undefined = 0;
  const { problems, tokens } = replayCall(CALL_A, 57100, {
    30000: (relay) => void relay.say("Ya veo la foto.", { onPlay: (t) => (comment = t) }),
  }, TWO);
  assert.deepEqual(problems, []);
  // The batched report at 53361 matched, so Frase cinco's at 57000 did too, and the say() behind it started then.
  assert.equal(comment, 57000);
  assert.deepEqual(tokens, [...CALL_A.sentences, "|", "Ya veo la foto.", "|"], "all five went, each once, Frase cinco during the 9 s with no report");
});

await check("aheadSentences, replayed from a real call: the tap at 33272 goes right behind Frase uno and Frase dos", () => {
  const { problems, tokens } = replayCall(CALL_A, 45000, {
    33250: (relay) => void relay.say("Ya veo la foto en la pantalla.", { preempt: true }),
  }, TWO);
  assert.deepEqual(problems, []);
  assert.deepEqual(tokens, [CALL_A.sentences[0], CALL_A.sentences[1], "|", "Ya veo la foto en la pantalla.", "|"]);
});

await check("aheadSentences, replayed from the paced call: the tap at 243491 goes behind uno and dos; nothing more piles up", () => {
  const comment = "Comentario de la pantalla: ya veo que has subido la factura.";
  const tapped = replayCall(CALL_A_PACED, 254000, { 243500: (relay) => void relay.say(comment, { preempt: true }) }, TWO);
  assert.deepEqual(tapped.problems, []);
  assert.deepEqual(tapped.tokens, [LONG_REPLY[0], LONG_REPLY[1], "|", comment, "|"]);
  // Without the tap: Frase tres goes once uno is reported, cuatro once dos is, never three ahead.
  const plain = replayCall(CALL_A_PACED, 250500, {}, TWO);
  assert.deepEqual(plain.problems, []);
  assert.deepEqual(plain.tokens, LONG_REPLY.slice(0, 4));
});

await check("default pacing (aheadMs 2500), replayed from both calls: about 2.5 s of audio at Twilio, never dry", () => {
  const ahead = {};
  assert.deepEqual(replayCall(CALL_A_PACED, 250500, {}, ahead).problems, [], "paced call A");
  // Call 1 spoke slower than the estimate (1.8 s after a comma) and some reports came before their audio, so for
  // a few seconds Twilio held three. Slow speech only makes a comment wait longer; nothing is cut or left silent.
  assert.deepEqual(replayCall(CALL_A, 44000, {}, { ...ahead, most: 3 }).problems, [], "call A");
  // Through the 9 s with no report the clock keeps the queue going, and everything goes.
  const stall = replayCall(CALL_A, 57100, {}, { ...ahead, most: 3 });
  assert.deepEqual(stall.problems, []);
  assert.deepEqual(stall.tokens, [...LONG_REPLY, "|"]);
  // A tap early in Frase dos: Frase tres wasn't at Twilio yet, so the comment follows dos. With two sentences it was.
  const tap = { 245200: (relay: ReturnType<typeof conversationRelay>) => void relay.say("Ya veo la foto.", { preempt: true }) };
  assert.deepEqual(replayCall(CALL_A_PACED, 246000, tap, ahead).tokens, [LONG_REPLY[0], LONG_REPLY[1], "|", "Ya veo la foto.", "|"]);
  assert.deepEqual(replayCall(CALL_A_PACED, 246000, tap, TWO).tokens, [...LONG_REPLY.slice(0, 3), "|", "Ya veo la foto.", "|"]);
});

await check("default pacing: a short sentence playing doesn't hold the next back (test D: its onset stalled 0.5–1.7 s)", async () => {
  mock.timers.enable({ apis: ["setTimeout", "Date"], now: 0 });
  try {
    const sent: string[] = [];
    const relay = conversationRelay({ quietMs: 0, send: (j) => void (JSON.parse(j).token && sent.push(JSON.parse(j).token.trim())) });
    relay.receive(JSON.stringify({ type: "info", name: "tokensPlayed", value: "Hola." }));
    await relay.say("Versión tres.");
    const r = relay.reply();
    for (const x of ["Vale, ya tengo tu pedido delante.", "Lo enviamos ayer desde el almacén de Rapido Express, y llega mañana por la tarde."]) r.write(x + " ");
    r.end();
    // Sent with the announcement, as with two sentences: Twilio has 2 s to make it before it plays.
    assert.deepEqual(sent, ["Versión tres.", "Vale, ya tengo tu pedido delante."]);
    relay.receive(JSON.stringify({ type: "info", name: "agentSpeaking", value: "on" }));
    // The announcement (~0.7 s), a gap and "Vale…" (~1.8 s) end at about 2.9 s: the next goes 2.5 s before.
    mock.timers.tick(300);
    assert.equal(sent.length, 2);
    mock.timers.tick(100);
    assert.equal(sent.length, 3);
    relay.close();
  } finally {
    mock.timers.reset();
  }
});

await check("default pacing counts from when a reported segment's audio ended, not from when the report came (UIC-11)", async () => {
  mock.timers.enable({ apis: ["setTimeout", "Date"], now: 0 });
  try {
    const sent: string[] = [];
    const relay = conversationRelay({ send: (j) => void (JSON.parse(j).token && sent.push(JSON.parse(j).token.trim())) });
    relay.receive(JSON.stringify({ type: "info", name: "tokensPlayed", value: "Hola." }));
    // No commas: the report at the end of the first sentence is the last one until "Lo enviamos…" ends, 4 s later.
    const first = "Vale ya tengo tu pedido delante.";
    const long = "Lo enviamos ayer desde el almacén de Rapido Express y llega mañana por la tarde sin falta.";
    const r = relay.reply();
    for (const x of [first, long, "Te aviso cuando salga del reparto."]) r.write(x + " ");
    r.end();
    assert.deepEqual(sent, [first, long]);
    relay.receive(JSON.stringify({ type: "info", name: "agentSpeaking", value: "on" }));
    // The voice is slower than the estimate: the first sentence is reported at 3 s. Reports come 0.4–1.4 s after
    // their audio (paced call A), so the long one started by 2.6 s; its estimate (55 ms a letter) ends 2.6 s +
    // speech, and the last sentence goes 2.5 s before that (and 1 ms, the timer's).
    mock.timers.tick(3000);
    assert.equal(sent.length, 2, "the test needs the last sentence still waiting here");
    relay.receive(JSON.stringify({ type: "info", name: "tokensPlayed", value: first }));
    const speech = [...long].filter((c) => /[\p{L}\p{N}]/u.test(c)).length * 55;
    const latest = 3000 - 400 + speech - 2500;
    assert.ok(latest > 3000);
    mock.timers.tick(latest - 3000);
    assert.equal(sent.length, 2, "not before");
    mock.timers.tick(1);
    assert.equal(sent.length, 3, `sent at ${latest + 1} ms, counted from when the audio ended at the latest; from the report, 0.4 s later`);
    relay.close();
  } finally {
    mock.timers.reset();
  }
});

/** Runs `fn` on a mocked clock; `play(c)` moves Twilio's audio on by a segment, 1.5 s later. */
async function onClock(fn: (play: (c: ReturnType<typeof fakeCall>, times?: number) => void) => Promise<void> | void) {
  mock.timers.enable({ apis: ["setTimeout", "Date"], now: 1_000_000 });
  try {
    await fn((c, times = 1) => {
      for (let i = 0; i < times; i++) mock.timers.tick(1500), c.next();
    });
  } finally {
    mock.timers.reset();
  }
}
const longReply = (c: ReturnType<typeof fakeCall>) => {
  const r = c.relay.reply();
  for (const x of LONG_REPLY) r.write(x + " ");
  r.end();
  return r;
};
const longSent = (c: ReturnType<typeof fakeCall>) => c.tokens().filter((t) => LONG_REPLY.includes(t));

await check("default pacing: a preempt stops the reply; what Twilio has plays whole, then the comment; nothing after", () =>
  onClock(async (play) => {
    const c = fakeCall({ pacing: {} });
    const r = longReply(c);
    play(c, 2); // the audio starts; "Frase uno:" played
    const had = longSent(c);
    assert.ok(had.length >= 1 && had.length < LONG_REPLY.length, "the rest waits here");
    await c.relay.say("Ya veo la foto.", { preempt: true });
    assert.equal(r.stopped, true);
    assert.equal(c.preempted.length, 1);
    assert.equal(c.preempted[0]!.reply, r);
    assert.equal(c.preempted[0]!.heard, heardText(had.join(" ")));
    assert.deepEqual(c.tokens(), [...had, "|", "Ya veo la foto.", "|"]);
    // A pacing timer still pending sends nothing once the reply has stopped.
    mock.timers.tick(30_000);
    c.playAll();
    assert.deepEqual(c.tokens(), [...had, "|", "Ya veo la foto.", "|"]);
    assert.ok(c.heard.at(-1) === "Ya veo la foto.");
  }),
);

await check("default pacing with joinOpener: the joined opener paces, and a preempt lands after it, as without", () =>
  onClock(async (play) => {
    const c = fakeCall({ pacing: {}, joinOpener: true });
    const r = c.relay.reply();
    const said = ["Vale, vamos a probar cómo suena un comentario de la pantalla.", ...LONG_REPLY.slice(1)];
    for (const x of said) r.write(x + " ");
    r.end();
    const first = "Vale vamos a probar cómo suena un comentario de la pantalla.";
    assert.equal(c.tokens()[0], first);
    play(c, 2); // the audio starts; the joined first sentence played as one segment
    assert.equal(c.heard[0], first);
    const had = c.tokens().filter((t) => t === first || said.includes(t));
    assert.ok(had.length >= 2 && had.length < said.length, "the rest waits here");
    await c.relay.say("Perfecto, ya veo la foto.", { preempt: true });
    assert.equal(r.stopped, true);
    assert.equal(c.preempted[0]!.heard, heardText(had.join(" ")));
    // Queued behind what Twilio has: it keeps its comma.
    assert.deepEqual(c.tokens(), [...had, "|", "Perfecto, ya veo la foto.", "|"]);
    mock.timers.tick(30_000);
    c.playAll();
    assert.deepEqual(c.tokens(), [...had, "|", "Perfecto, ya veo la foto.", "|"], "the pacing timer sends nothing after");
    assert.equal(c.heard.at(-1), " ya veo la foto.");
  }),
);

await check("default pacing: an interrupt keeps what the caller heard; the pacing timer sends nothing after it or after close()", () =>
  onClock(async (play) => {
    const c = fakeCall({ pacing: {} });
    const r = longReply(c);
    play(c, 2);
    const had = longSent(c).length;
    c.twilio({ type: "interrupt", utteranceUntilInterrupt: "Frase uno: hoy vamos a", durationUntilInterruptMs: 2000 });
    assert.equal(r.stopped, true);
    assert.equal(c.interrupts[0]!.heard, "Frase uno: hoy vamos a —");
    mock.timers.tick(30_000);
    assert.equal(longSent(c).length, had, "nothing more of the reply");

    const d = fakeCall({ pacing: {} });
    longReply(d);
    play(d);
    const sent = d.sent.length;
    d.relay.close();
    mock.timers.tick(30_000);
    assert.equal(d.sent.length, sent, "nothing after close()");
    assert.equal(await d.relay.say("Una cosa más."), false);
  }),
);

for (const [name, pacing] of [["default pacing", {}], ["aheadSentences 2", { aheadSentences: 2 }]] as const) {
  await check(`${name}: a preempt stops the reply playing even when a newer one has started (review finding 1)`, () =>
    onClock(async (play) => {
      const c = fakeCall({ pacing });
      const r1 = longReply(c);
      play(c, 2);
      const had = longSent(c);
      assert.ok(had.length < LONG_REPLY.length);
      // The follow-up after a tool call: it waits behind the first, which still has sentences here.
      const r2 = c.relay.reply();
      r2.write("Y otra cosa más. ");
      let said = false;
      const p = c.relay.say("Ya veo la foto.", { preempt: true }).then((ok) => (said = ok));
      assert.equal(r1.stopped, true, "the reply playing stops");
      assert.equal(c.preempted[0]?.reply, r1);
      assert.equal(r2.stopped, false, "the newer one, not playing yet, goes first, as by default");
      r2.end();
      for (let i = 0; i < 20 && !said; i++) play(c), await Promise.resolve();
      await p;
      assert.deepEqual(c.tokens(), [...had, "|", "Y otra cosa más.", "|", "Ya veo la foto.", "|"]);
    }),
  );
}

await check("pacing options: aheadSentences below 1, aheadMs negative or not finite, or both, are refused", () => {
  const send = () => {};
  assert.throws(() => conversationRelay({ send, aheadSentences: 0 }), RangeError);
  // @ts-expect-error: one or the other, never both.
  assert.throws(() => conversationRelay({ send, aheadMs: 2500, aheadSentences: 2 }), TypeError);
  assert.doesNotThrow(() => conversationRelay({ send, aheadSentences: 1 }));
  for (const aheadMs of [-1, NaN, Infinity]) assert.throws(() => conversationRelay({ send, aheadMs }), RangeError, String(aheadMs));
  assert.doesNotThrow(() => conversationRelay({ send, aheadMs: 0 }));
});

await check("pacing: a message queued behind ours counts its audio timeout from the front, not from the send", () => {
  mock.timers.enable({ apis: ["setTimeout", "Date"], now: 1_000_000 });
  try {
    const at = (ms: number) => mock.timers.tick(ms - (Date.now() - 1_000_000));
    const c = fakeCall({ audioTimeoutMs: 5000 });
    const r1 = c.relay.reply();
    r1.write("Uno es la primera frase. Dos es la segunda frase y es larga. ");
    r1.end();
    c.next(); // on
    at(3000);
    c.next(); // "Uno es la primera frase." reported; then reports stall
    at(3100);
    const r2 = c.relay.reply(); // the follow-up, queued behind "Dos…"
    for (const s of ["Tres es una frase de longitud normal.", "Cuatro es otra frase normal.", "Cinco es otra frase normal.", "Seis es la última frase."]) r2.write(s + " ");
    r2.end();
    let played: number | undefined = 0;
    void c.relay.say("La foto se ve bien.", { onPlay: (t) => (played = t) });
    // 5 s after r2's first sentence was sent it still hasn't reached the front: it isn't given up on, all at once.
    at(8200);
    assert.ok(!c.tokens().includes("Seis es la última frase."), "the rest of the reply stays paced");
    assert.equal(played, 0, "the comment behind it hasn't timed out either");
  } finally {
    mock.timers.reset();
  }
});

await check("interrupt: with chained replies, goes to the one the caller cut into, though reports are late", () => {
  for (const utterance of ["Ya está", "Te mando el enlace.Llega en un minuto.Ya está"]) {
    const c = fakeCall();
    const r1 = c.relay.reply();
    r1.write("Te mando el enlace. Llega en un minuto. ");
    r1.end();
    c.next(2); // on, "Te mando el enlace." reported
    const r2 = c.relay.reply();
    r2.write("Ya está enviado. Mira tu móvil. Y algo más. ");
    r2.end();
    c.stall(); // " Llega en un minuto." plays, but its report is late
    c.twilio({ type: "interrupt", utteranceUntilInterrupt: utterance, durationUntilInterruptMs: 4000 });
    assert.equal(c.interrupts[0]!.reply, r2, utterance);
    assert.equal(r2.heard, "Ya está —", utterance);
    assert.equal(r1.heard, undefined, "the first reply was heard whole");
  }
});

await check("interrupt right after a reply played out: the next reply, not started, gets \"\" (UIC-49)", () => {
  // Reported whole (the first reply left the list), or its last report late (still listed): the same.
  for (const late of [false, true]) {
    const c = fakeCall();
    const r1 = c.relay.reply();
    r1.write("Te mando el enlace. Llega en un minuto. ");
    r1.end();
    const r2 = c.relay.reply();
    r2.write("Ya está enviado. Mira tu móvil. ");
    r2.end();
    c.next(2); // on, "Te mando el enlace." reported
    if (late) c.stall(); // " Llega en un minuto." plays, but its report is late
    else c.next(); // " Llega en un minuto." reported: the first reply is over
    c.twilio({ type: "interrupt", utteranceUntilInterrupt: "Te mando el enlace.Llega en un minuto.", durationUntilInterruptMs: 3000 });
    assert.deepEqual(c.interrupts.map((i) => [i.heard, i.reply]), [["", r2]], `late ${late}: not the first reply's text`);
    assert.equal(r2.heard, "");
    assert.equal(r1.heard, undefined, `late ${late}: the first reply was heard whole`);
  }
});

await check("interrupt: a message a report reached keeps what was heard, though its text doesn't line up (PR #57 review)", async () => {
  // An earlier line with no final punctuation, glued on with no space; or Twilio's text differs from ours.
  for (const [text, report, utterance] of [
    ["Llega en un minuto. ", "Llega en", "Te lo mandoLlega en"],
    ["Son 10 euros al mes. ", "Son 10", "Son diez euros"],
  ] as const) {
    const c = fakeCall();
    const cut: string[] = [];
    let played = 0;
    void c.relay.say(text, { onInterrupt: (h) => cut.push(h), onPlay: () => played++ });
    c.speaking("agent", true);
    c.played(report);
    assert.equal(played, 1);
    c.twilio({ type: "interrupt", utteranceUntilInterrupt: utterance, durationUntilInterruptMs: 1500 });
    assert.deepEqual(cut, [heardText(utterance)], `${utterance}: the comment's hook, with what was heard`);
    const sent = c.tokens().length;
    c.speaking("client", true);
    c.speaking("client", false);
    await tick();
    assert.equal(c.tokens().length, sent, `${utterance}: heard in part, so not said again`);
    // A reply in the same spot keeps it too.
    const d = fakeCall();
    const r = d.relay.reply();
    r.write(text);
    r.end();
    d.speaking("agent", true);
    d.played(report);
    d.twilio({ type: "interrupt", utteranceUntilInterrupt: utterance, durationUntilInterruptMs: 1500 });
    assert.deepEqual(d.interrupts.map((i) => [i.heard, i.reply]), [[heardText(utterance), r]], utterance);
  }
});

await check("interrupt: a reply that repeats the end of the one before, with no report, isn't heard twice", () => {
  const c = fakeCall();
  const r1 = c.relay.reply();
  r1.write("Hola. Te llamo luego. ");
  r1.end();
  const r2 = c.relay.reply();
  r2.write("Te llamo luego. ");
  r2.end();
  c.next(2); // on, "Hola." reported
  c.stall(); // " Te llamo luego." plays, but its report is late
  c.next();
  assert.ok(c.tokens().filter((t) => t === "Te llamo luego.").length === 2, "both at Twilio");
  c.twilio({ type: "interrupt", utteranceUntilInterrupt: "Hola.Te llamo luego.", durationUntilInterruptMs: 2000 });
  assert.deepEqual(c.interrupts.map((i) => [i.heard, i.reply]), [["", r2]]);
  assert.equal(r1.heard, undefined, "the first reply was heard whole");
});

await check("interrupt: a reply that repeats the end of one reported whole, gone from the list, isn't heard twice (UIC-51)", () => {
  for (const [first, steps, utterance] of [
    ["Hola. Te llamo luego. ", 3, "Hola.Te llamo luego."],
    ["Vale. ", 2, "Vale."],
  ] as const) {
    const c = fakeCall();
    const r1 = c.relay.reply();
    r1.write(first);
    r1.end();
    const r2 = c.relay.reply();
    r2.write(first.split(". ").at(-2) + ". ");
    r2.end();
    c.next(steps); // on, then every sentence of the first reported: it leaves the list
    c.stall(); // the second one's audio, had it started, would be reported late
    c.twilio({ type: "interrupt", utteranceUntilInterrupt: utterance, durationUntilInterruptMs: 2000 });
    assert.deepEqual(c.interrupts.map((i) => [i.heard, i.reply]), [["", r2]], first);
    assert.equal(r1.heard, undefined, `${first}: the first reply was heard whole`);
  }
});

await check("interrupt: after a reply reported whole, the next one that really started keeps what was heard (UIC-51)", () => {
  // Cut mid-word into the repeat, or after the repeat with a report on it: it had started.
  for (const [second, report, utterance, heard] of [
    ["Te llamo luego. ", undefined, "Hola.Te llamo luego.Te llamo lue", "Te llamo lue —"],
    ["Te llamo luego. Un abrazo. ", "Te llamo luego.", "Hola.Te llamo luego.Te llamo luego.", "Te llamo luego. —"],
  ] as const) {
    const c = fakeCall();
    const r1 = c.relay.reply();
    r1.write("Hola. Te llamo luego. ");
    r1.end();
    const r2 = c.relay.reply();
    r2.write(second);
    r2.end();
    c.next(3); // on, "Hola." and " Te llamo luego." reported: the first reply is over
    if (report) c.next();
    c.stall();
    c.twilio({ type: "interrupt", utteranceUntilInterrupt: utterance, durationUntilInterruptMs: 3000 });
    assert.deepEqual(c.interrupts.map((i) => [i.heard, i.reply]), [[heard, r2]], utterance);
    assert.equal(r1.heard, undefined, `${utterance}: the first reply was heard whole`);
  }
});

await check("interrupt: a cut into the tail of a reply reported whole too early goes to that reply, not the next (UIC-52)", () => {
  for (const [second, utterance, heard] of [
    ["Te llamo luego. ", "Hola.Te llamo lue", "Hola. Te llamo lue —"],
    ["Adiós. ", "Hola.Te ll", "Hola. Te ll —"],
  ] as const) {
    const c = fakeCall();
    const r1 = c.relay.reply();
    r1.write("Hola. Te llamo luego. ");
    r1.end();
    const r2 = c.relay.reply();
    r2.write(second);
    r2.end();
    c.next(3); // on, "Hola." and " Te llamo luego." reported, though its audio hasn't ended: the first reply leaves the list
    c.stall();
    c.twilio({ type: "interrupt", utteranceUntilInterrupt: utterance, durationUntilInterruptMs: 2000 });
    assert.deepEqual(c.interrupts.map((i) => [i.heard, i.reply]), [[heard, r1], ["", r2]], utterance);
    assert.equal(r1.heard, heard, utterance);
    assert.equal(r2.heard, "", utterance);
  }
  // Heard whole, then cut into the start of the next one that begins like it: the next one's.
  const c = fakeCall();
  const r1 = c.relay.reply();
  r1.write("Te llamo luego. ");
  r1.end();
  const r2 = c.relay.reply();
  r2.write("Te llamo mañana. ");
  r2.end();
  c.next(2);
  c.stall();
  c.twilio({ type: "interrupt", utteranceUntilInterrupt: "Te llamo luego.Te llamo", durationUntilInterruptMs: 2000 });
  assert.deepEqual(c.interrupts.map((i) => [i.heard, i.reply]), [["Te llamo —", r2]]);
  assert.equal(r1.heard, undefined);
  // Cut into the next one that begins like it, with none of the first in the utterance (Twilio was idle between them),
  // or after a whole copy of the first that ends as it begins: the next one's.
  for (const [first, second, utterance, heard] of [
    ["Hola. Te llamo luego. ", "Hola, ¿me oyes? ", "Hola", "Hola —"],
    ["Sí, sí, claro que sí. ", "Sí, te lo confirmo. ", "Sí, sí, claro que sí.Sí", "Sí —"],
    // The next one had started, its report late: the cut's last letters begin the first only by chance.
    ["Sí. Gracias. ", "Perfecto, sí, lo apunto. ", "Sí.Gracias.Perfecto, sí", "Perfecto, sí —"],
    ["Hola. Te llamo luego. ", "Bueno, hasta mañana. ", "Hola.Te llamo luego.Bueno, h", "Bueno, h —"],
  ] as const) {
    const d = fakeCall();
    const q1 = d.relay.reply();
    q1.write(first);
    q1.end();
    const q2 = d.relay.reply();
    q2.write(second);
    q2.end();
    d.next(first.split(/(?<=[,.]) /).filter(Boolean).length + 1); // on, then every segment of the first reported
    d.stall();
    d.twilio({ type: "interrupt", utteranceUntilInterrupt: utterance, durationUntilInterruptMs: 2000 });
    assert.deepEqual(d.interrupts.map((i) => [i.heard, i.reply]), [[heard, q2]], utterance);
    assert.equal(q1.heard, undefined, utterance);
  }
});

await check("interrupt: a reply that played out in an earlier turn doesn't hide the next turn's first sentence (UIC-51 review)", () => {
  // Reported whole; played out with no report (agentSpeaking off); or several prompts back.
  for (const [first, second, how] of [
    ["Vale.", "Vale. Te digo una cosa.", "reported"],
    ["De acuerdo.", "De acuerdo. Lo miro ahora.", "agentSpeaking off"],
    ["Perfecto.", "Perfecto. Sigo.", "three prompts"],
  ] as const) {
    const c = fakeCall();
    const r1 = c.relay.reply();
    r1.write(first + " ");
    r1.end();
    if (how === "agentSpeaking off") c.stall();
    c.next(2); // on, then the sentence plays; agentSpeaking off
    for (let i = 0; i < (how === "three prompts" ? 3 : 1); i++) c.twilio({ type: "prompt", voicePrompt: "Ajá.", last: true });
    const r2 = c.relay.reply();
    r2.write(second + " ");
    r2.end();
    c.stall();
    c.next(); // on: its first sentence plays, the report is late
    c.twilio({ type: "interrupt", utteranceUntilInterrupt: first, durationUntilInterruptMs: 1500 });
    assert.deepEqual(c.interrupts.map((i) => [i.heard, i.reply]), [[`${first} —`, r2]], how);
  }
});

await check("interrupt: \"heard to its end\" starts at a word (\"Vale.\" isn't the end of \"equivale\")", () => {
  const c = fakeCall();
  const r1 = c.relay.reply();
  r1.write("Vale. ");
  r1.end();
  const r2 = c.relay.reply();
  r2.write("Te llamo luego. ");
  r2.end();
  c.stall(); // no reports
  c.next(); // on
  // Only "vale" of it is ours, and not at a word start: not "Vale. heard whole, cut before the next".
  c.twilio({ type: "interrupt", utteranceUntilInterrupt: "Eso equivale", durationUntilInterruptMs: 1500 });
  assert.deepEqual(c.interrupts.map((i) => [i.heard, i.reply]), [["Eso equivale —", r1], ["", r2]]);
});

await check("interrupt into a comment: its onInterrupt gets what was heard; replies that won't play get onInterrupt with \"\"", () => {
  for (const joinOpener of [false, true]) {
    const c = fakeCall({ joinOpener });
    const cut: string[] = [];
    void c.relay.say("Perfecto, ya veo que has elegido hora. Queda reservada la visita.", { onInterrupt: (h) => cut.push(h) });
    // On, then "Perfecto," and " ya veo que has elegido hora."; joined, Twilio has no comma to split at.
    c.next(joinOpener ? 2 : 3);
    // The answer to something the caller said meanwhile: at Twilio behind the comment.
    const r = c.relay.reply();
    r.write("Vale, te escucho. ");
    r.end();
    assert.deepEqual(c.tokens().slice(-2), ["Vale, te escucho.", "|"], `${joinOpener}: sent behind the comment`);
    // And a follow-up still being written.
    const r2 = c.relay.reply();
    r2.write("Y otra cosa");
    const sent = c.tokens().length;
    const opener = joinOpener ? "Perfecto ya" : "Perfecto, ya";
    c.twilio({ type: "interrupt", utteranceUntilInterrupt: `${opener} veo que has elegido hora.Queda rese`, durationUntilInterruptMs: 4000 });
    const heard = `${opener} veo que has elegido hora. Queda rese —`;
    assert.deepEqual(cut, [heard], `${joinOpener}: the comment's own hook, with what was heard of it`);
    assert.deepEqual(
      c.interrupts.map((i) => [i.heard, i.reply]),
      [[heard, undefined], ["", r], ["", r2]],
      `${joinOpener}: the relay's hook as before, then each reply that won't play`,
    );
    assert.equal(r.heard, "");
    assert.ok(r.stopped && r2.stopped && r2.heard === "");
    r2.write(". Más. ");
    r2.end();
    c.speaking("client", true);
    c.speaking("client", false);
    assert.equal(c.tokens().length, sent, `${joinOpener}: a comment heard in part doesn't go again; stopped replies send nothing`);
  }
});

await check("interrupt into a comment after a reply played out whole: the reply gets no call (keepHeard would drop it)", async () => {
  // Cut into its second sentence, before its audio, and after all of it played (nothing of ours is left).
  for (const [utterance, steps] of [["Ya veo que has elegido hora.Queda res", 2], ["", 0], ["Ya veo que has elegido hora.Queda reservada la visita.", 3]] as const) {
    const c = fakeCall();
    const r = c.relay.reply();
    r.write("Tu pedido llega mañana. ");
    r.end();
    c.playAll(); // played and reported whole, agentSpeaking off
    const cut: string[] = [];
    void c.relay.say("Ya veo que has elegido hora. Queda reservada la visita.", { onInterrupt: (h) => cut.push(h) });
    c.next(steps);
    c.twilio({ type: "interrupt", utteranceUntilInterrupt: utterance, durationUntilInterruptMs: 3000 });
    const heard = heardText(utterance);
    assert.deepEqual(c.interrupts.map((i) => [i.heard, i.reply]), [[heard, undefined]], `${utterance || "before audio"}: one call`);
    assert.equal(r.heard, undefined, "heard whole");
    assert.deepEqual(cut, steps === 2 ? [heard] : [], "heard in part: the comment's hook; before audio or heard whole: none");
  }
});

await check("interrupt into a comment while the reply before it has late reports: heard in part, so not said again", async () => {
  const c = fakeCall();
  const r = c.relay.reply();
  r.write("Uno es corto. ");
  r.end();
  const cut: string[] = [];
  let played: (number | undefined)[] = [];
  void c.relay.say("Comentario largo de prueba.", { onInterrupt: (h) => cut.push(h), onPlay: (at) => played.push(at) });
  c.stall(); // reports stop coming
  c.next(3); // on, "Uno es corto.", then the comment starts playing
  c.twilio({ type: "interrupt", utteranceUntilInterrupt: "Uno es corto.Comentario lar", durationUntilInterruptMs: 2500 });
  assert.deepEqual(c.interrupts.map((i) => [i.heard, i.reply]), [["Comentario lar —", undefined]]);
  assert.deepEqual(cut, ["Comentario lar —"], "the comment's hook, though no report said it started");
  assert.equal(played.length, 1, "onPlay still comes once");
  const sent = c.tokens().length;
  c.speaking("client", true);
  c.speaking("client", false);
  await tick();
  assert.equal(c.tokens().length, sent, "not said again");
});

await check("interrupt into a comment before its audio started: it goes again whole, with no onInterrupt of its own", async () => {
  const c = fakeCall();
  const cut: string[] = [];
  let played: number | undefined;
  const p = c.relay.say("Ya veo la factura.", { onInterrupt: (h) => cut.push(h), onPlay: (at) => (played = at) });
  assert.equal(await p, true);
  c.twilio({ type: "interrupt", utteranceUntilInterrupt: "", durationUntilInterruptMs: 0 });
  assert.deepEqual(cut, []);
  assert.deepEqual(c.interrupts.map((i) => [i.heard, i.reply]), [["", undefined]]);
  c.speaking("client", true);
  c.speaking("client", false);
  await tick();
  assert.deepEqual(c.tokens(), ["Ya veo la factura.", "|", "Ya veo la factura.", "|"]);
  c.next(); // its audio starts
  // `agentSpeaking` on alone isn't heard: Twilio may still drop it with an interrupt of "" (UIC-159).
  assert.equal(played, undefined, "not yet");
  // Cut into the second time, now playing: its hook carries over.
  c.twilio({ type: "interrupt", utteranceUntilInterrupt: "Ya veo la", durationUntilInterruptMs: 600 });
  assert.ok(played! > 0, "heard in part: onPlay with when its audio started");
  assert.deepEqual(cut, ["Ya veo la —"]);
});

await check("interrupt into a reply with a comment queued behind it: the reply gets what was heard, the comment goes again", async () => {
  const c = fakeCall();
  const r = c.relay.reply();
  r.write("Uno es corto. Dos también. ");
  r.end();
  const cut: string[] = [];
  void c.relay.say("Comentario.", { onInterrupt: (h) => cut.push(h) });
  assert.deepEqual(c.tokens(), ["Uno es corto.", "Dos también.", "|", "Comentario.", "|"]);
  c.next(2); // on, "Uno es corto."
  c.twilio({ type: "interrupt", utteranceUntilInterrupt: "Uno es corto.Dos tam", durationUntilInterruptMs: 1500 });
  assert.deepEqual(c.interrupts.map((i) => [i.heard, i.reply]), [["Uno es corto. Dos tam —", r]], "one call: no other reply was lost");
  assert.equal(r.heard, "Uno es corto. Dos tam —");
  assert.deepEqual(cut, [], "the comment hadn't started");
  c.speaking("client", true);
  c.speaking("client", false);
  await tick();
  assert.deepEqual(c.tokens().slice(-2), ["Comentario.", "|"]);
});

await check("pacing: follows reports by letters, one character at a time (İ, Σ), and by message", () => {
  const c = fakeCall();
  const r = c.relay.reply();
  r.write("İstanbul es bonita. ΟΔΟΣ ΚΑΛΗ. Tercera. ");
  r.end();
  assert.equal(c.tokens().length, 2);
  c.next(2); // "İstanbul es bonita." reported: matched, so Tercera goes
  assert.equal(c.tokens().at(-2), "Tercera.");
  c.next();
  assert.deepEqual(c.heard, ["İstanbul es bonita.", " ΟΔΟΣ ΚΑΛΗ."]);
  // A follow-up that opens with the words the first reply had left: messages play in order, so it isn't mixed up.
  const d = fakeCall();
  const a = d.relay.reply();
  a.write("Perfecto. Vale, te mando el enlace ahora mismo. ");
  a.end();
  d.next();
  const b = d.relay.reply();
  b.write("Vale, ya está enviado. Mira tu móvil. ");
  b.end();
  d.playAll();
  assert.deepEqual(d.heard, ["Perfecto.", " Vale,", " te mando el enlace ahora mismo.", "Vale,", " ya está enviado.", " Mira tu móvil."]);
  assert.equal(a.heard, undefined);
});

await check("aheadSentences: no gap between sentences on a timed Twilio, unless a sentence is shorter than its text to speech", async () => {
  // Scaled 1/20: 3.5 ms per character spoken (~14 a second), 18 ms from text to audio (~350 ms).
  const gaps = await timedCall([
    "Frase uno: hoy vamos a probar cómo suena un comentario de la pantalla.",
    "Frase dos: esta frase debería oírse entera, hasta el punto final.",
    "Frase tres: si oyes esta frase, la cola no se ha descartado.",
    "Frase cuatro: esta tampoco debería oírse cuando llega un comentario.",
    "Vale.",
    "Ok.",
    "Frase cinco: y esta es la última de la respuesta larga.",
  ]);
  console.log(`    gaps before each sentence (ms, scaled back): ${gaps.map((g) => Math.round(g * 20)).join(", ")}`);
  assert.ok(gaps.slice(1, 5).every((g) => g < 3), "long sentences follow each other");
});

await check("say onPlay: once some of its audio was heard, with when it started; or undefined after audioTimeoutMs", async () => {
  const c = fakeCall();
  let at: number | undefined = 0;
  await c.relay.say("Hola.", { onPlay: (t) => (at = t) });
  assert.equal(at, 0);
  const before = Date.now();
  c.next(); // agentSpeaking on: Twilio may still drop it, with an interrupt of "" (UIC-159)
  assert.equal(at, 0, "not on agentSpeaking alone");
  c.next(); // "Hola." reported
  assert.ok(at! >= before, "when its audio started");
  c.playAll();
  // Behind a reply that was playing (a preempt), its tokensPlayed says when it started.
  let at2: number | undefined = 0;
  const r = c.relay.reply();
  r.write("Algo largo. Y más. ");
  c.next();
  await c.relay.say("La foto se ve bien.", { preempt: true, onPlay: (t) => (at2 = t) });
  c.next(); // "Algo largo." played
  assert.equal(at2, 0);
  c.next(); // " Y más." played: the comment, already at Twilio, follows
  assert.equal(at2, 0, "following isn't heard yet");
  c.next(); // its first segment reported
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

await check("startCall rings 20 s unless told otherwise, and asks Twilio to tell a machine from a person", async () => {
  const twilio = fakeTwilioApi();
  const call = { to: "+34600000001", from: "+15550000000", url: "https://x.example.com/voice" };
  await startCall(creds, call, { fetch: twilio.fetch });
  assert.equal(twilio.calls[0]!.params.Timeout, "20", "short enough to hang up before the carrier's voicemail picks up");
  assert.equal(twilio.calls[0]!.params.MachineDetection, undefined, "detection is opt-in: it costs extra and delays the person");
  await startCall(creds, { ...call, ringSeconds: 25, machineDetection: "hang-up" }, { fetch: twilio.fetch });
  assert.equal(twilio.calls[1]!.params.Timeout, "25");
  assert.equal(twilio.calls[1]!.params.MachineDetection, "Enable");
  assert.equal(twilio.calls[1]!.params.AsyncAmd, undefined, "synchronous: Twilio requests the webhook once it knows, so the agent never starts on a machine");
  await startCall(creds, { ...call, machineDetection: "leave-message", params: { MachineDetectionTimeout: "10" } }, { fetch: twilio.fetch });
  assert.equal(twilio.calls[2]!.params.MachineDetection, "DetectMessageEnd", "waits for the beep before the webhook says the message");
  assert.equal(twilio.calls[2]!.params.MachineDetectionTimeout, "10", "any other Create a Call parameter goes through as Twilio names it");
  await assert.rejects(startCall(creds, { ...call, ringSeconds: 3 }, { fetch: twilio.fetch }), /ringSeconds/);
  await assert.rejects(startCall(creds, { ...call, ringSeconds: 601 }, { fetch: twilio.fetch }), /ringSeconds/);
  assert.equal(twilio.calls[0]!.sid.startsWith("CA"), true);
  assert.deepEqual(
    { to: twilio.calls[0]!.to, from: twilio.calls[0]!.from, url: twilio.calls[0]!.url },
    call,
  );
});

await check("answeredBy reads Twilio's verdict; machineTwiml leaves the message and hangs up", () => {
  assert.equal(answeredBy({ AnsweredBy: "human" }), "human");
  for (const v of ["machine_start", "machine_end_beep", "machine_end_silence", "machine_end_other"]) assert.equal(answeredBy({ AnsweredBy: v }), "machine");
  assert.equal(answeredBy(new URLSearchParams({ AnsweredBy: "fax" })), "fax");
  assert.equal(answeredBy({ AnsweredBy: "unknown" }), "unknown");
  assert.equal(answeredBy({ CallSid: "CA1" }), undefined, "no detection asked (an inbound call)");
  assert.equal(machineTwiml(), `<?xml version="1.0" encoding="UTF-8"?>\n<Response>\n  <Hangup />\n</Response>`);
  assert.match(machineTwiml({ message: "Te llamaba de Acme <demo>", language: "es-ES", voice: "Polly.Lucia" }), /<Say language="es-ES" voice="Polly.Lucia">Te llamaba de Acme &lt;demo&gt;<\/Say>\n  <Hangup \/>/);
});

await check("callSubject on a call we placed is the person called, not our number", () => {
  // A webhook form without Direction (a hand-made request) loses the hint, not the call.
  assert.doesNotMatch(conversationRelayTwiml({ url: "wss://x.example.com/ws", parameters: { direction: undefined, empty: "" } }), /<Parameter/);
  assert.equal(callSubject({ from: "+15550000000", to: "+34600000001", callSid: "CA1", direction: "outbound-api" }), phoneSubject("+34600000001"));
  assert.equal(callSubject({ from: "+34600000001", to: "+15550000000", callSid: "CA1", direction: "inbound" }), phoneSubject("+34600000001"));
  // The webhook's Direction is documented for placed calls; the setup's isn't: the webhook passes it on, and it wins.
  assert.equal(callSubject({ from: "+15550000000", to: "+34600000001", callSid: "CA1", customParameters: { direction: "outbound-api" } }), phoneSubject("+34600000001"));
  assert.equal(callSubject({ from: "+15550000000", to: "+34600000001", callSid: "CA1", direction: "OUTBOUND", customParameters: {} }), phoneSubject("+34600000001"));
  assert.equal(callSubject({ from: "+34600000001", to: "+15550000000", callSid: "CA1", direction: "outbound-api", customParameters: { direction: "inbound" } }), phoneSubject("+34600000001"));
});

/** A server that places calls: its voice webhook starts the agent for a person only, and its status callback records how each call ended. */
async function outboundApp(machineDetection?: "hang-up" | "leave-message") {
  const authToken = "outbound";
  const twilio = fakeTwilioApi({ authToken });
  const status = new Map<string, string>();
  const prompts: string[] = [];
  const read = (req: import("node:http").IncomingMessage) =>
    new Promise<string>((resolve) => {
      let body = "";
      req.on("data", (c) => (body += c)).on("end", () => resolve(body));
    });
  let base = "";
  const server = createServer(async (req, res) => {
    const params = Object.fromEntries(new URLSearchParams(await read(req)));
    if (!(await validateTwilioSignature(authToken, base + req.url, params, req.headers["x-twilio-signature"] as string))) return void res.writeHead(403).end();
    if (req.url === "/status") {
      // A machine's call completes too: keep what the webhook learned.
      if (status.get(params.CallSid!) !== "machine") status.set(params.CallSid!, params.CallStatus!);
      return void res.end();
    }
    res.setHeader("content-type", "text/xml");
    const by = answeredBy(params);
    if (by === "machine" || by === "fax") {
      status.set(params.CallSid!, "machine");
      return void res.end(machineTwiml(machineDetection === "leave-message" ? { message: "Hola, te llamaba de Acme. Vuelve a probar en la web.", language: "es-ES" } : {}));
    }
    status.set(params.CallSid!, "in-progress");
    res.end(conversationRelayTwiml({ url: `${base.replace(/^http/, "ws")}/ws`, language: "es-ES", welcomeGreeting: "Hola, soy el agente de Acme.", parameters: { direction: params.Direction! } }));
  });
  const wss = new WebSocketServer({ server });
  const subjects: string[] = [];
  wss.on("connection", (ws) => {
    const relay = conversationRelay({
      send: (json) => ws.send(json),
      // As if Twilio's setup carried no direction (it's documented for calls to you only): the parameter decides.
      onSetup: (setup) => void subjects.push(callSubject({ ...setup, direction: undefined })),
      onPrompt: (text) => {
        prompts.push(text);
        const reply = relay.reply();
        reply.write("Te escucho.");
        reply.end();
      },
    });
    ws.on("message", (data) => relay.receive(String(data)));
    ws.on("close", () => relay.close());
  });
  await new Promise<void>((resolve) => server.listen(0, resolve));
  base = `http://localhost:${(server.address() as import("node:net").AddressInfo).port}`;
  const place = async (to = "+34600000001") => {
    await startCall(creds, { to, from: "+15550000000", url: `${base}/voice`, statusCallback: `${base}/status`, machineDetection }, { fetch: twilio.fetch });
    return twilio.calls.at(-1)!;
  };
  return { twilio, status, prompts, subjects, place, close: () => (wss.close(), new Promise((r) => server.close(r))) };
}

await check("a call nobody answers within the ring limit: the app is told no-answer, and the agent never starts", async () => {
  const app = await outboundApp("hang-up");
  try {
    const call = await app.place();
    await call.unanswered();
    assert.equal(app.status.get(call.sid), "no-answer");
    const busy = await app.place();
    await busy.unanswered("busy");
    assert.equal(app.status.get(busy.sid), "busy");
    assert.deepEqual(app.prompts, []);
    assert.deepEqual(app.subjects, [], "no ConversationRelay session was opened");
  } finally {
    await app.close();
  }
});

await check("a person answers: Twilio says human, the agent starts, and its subject is the person called", async () => {
  const app = await outboundApp("hang-up");
  try {
    const placed = await app.place("+34600000002");
    const call = await placed.answer({ quietMs: 50 });
    assert.equal(call.heard[0], "Hola, soy el agente de Acme.");
    assert.equal(await call.say("¿Sí?"), "Te escucho.");
    assert.equal(call.setup.from, "+15550000000", "on a call we placed, Twilio's From is our number");
    assert.deepEqual(app.subjects, [phoneSubject("+34600000002")]);
    assert.equal(app.status.get(placed.sid), "in-progress");
    await call.hangUp();
    assert.equal(app.status.get(placed.sid), "completed", "hanging up sends the status callback");
  } finally {
    await app.close();
  }
});

await check("a machine answers: no agent turn, the app is told machine, and with leave-message it says its message and hangs up", async () => {
  const app = await outboundApp("hang-up");
  try {
    const placed = await app.place();
    const machine = await placed.answerByMachine();
    assert.equal(machine.connected, false, "the TwiML doesn't connect ConversationRelay");
    assert.deepEqual(machine.said, []);
    assert.equal(app.status.get(placed.sid), "machine");
    assert.deepEqual(app.prompts, []);
    assert.deepEqual(app.subjects, []);
  } finally {
    await app.close();
  }
  const leave = await outboundApp("leave-message");
  try {
    const placed = await leave.place();
    const machine = await placed.answerByMachine();
    assert.equal(machine.answeredBy, "machine_end_beep", "DetectMessageEnd answers once the greeting ends");
    assert.deepEqual(machine.said, ["Hola, te llamaba de Acme. Vuelve a probar en la web."]);
    assert.equal(machine.hungUp, true);
    assert.equal(leave.status.get(placed.sid), "machine");
  } finally {
    await leave.close();
  }
  // Without detection Twilio can't tell: a voicemail gets the agent. That's the bug machineDetection fixes.
  const blind = await outboundApp();
  try {
    const machine = await (await blind.place()).answerByMachine();
    assert.equal(machine.answeredBy, undefined);
    assert.equal(machine.connected, true);
  } finally {
    await blind.close();
  }
});

await check("simulateCall's interrupt sends Twilio's order (clientSpeaking on, agentSpeaking off, interrupt), and the relay gets the reply cut (UIC-149)", async () => {
  const cuts: { heard: string; reply?: string }[] = [];
  let base = "";
  const server = createServer((_req, res) => {
    res.setHeader("content-type", "text/xml");
    res.end(conversationRelayTwiml({ url: `${base.replace(/^http/, "ws")}/ws`, language: "es-ES" }));
  });
  const wss = new WebSocketServer({ server });
  wss.on("connection", (ws) => {
    const relay = conversationRelay({
      send: (json) => ws.send(json),
      onPrompt: () => {
        const r = relay.reply();
        r.write("Laura te atenderá en unos seis minutos. ¿De qué importe es el cobro duplicado?");
        r.end();
      },
      onInterrupt: (heard, reply) => cuts.push({ heard, reply: reply?.text }),
    });
    ws.on("message", (data) => relay.receive(String(data)));
    ws.on("close", () => relay.close());
  });
  await new Promise<void>((resolve) => server.listen(0, resolve));
  base = `http://localhost:${(server.address() as import("node:net").AddressInfo).port}`;
  const log: string[] = [];
  try {
    const call = await simulateCall({
      webhook: `${base}/voice`,
      msPerChar: 10,
      quietMs: 50,
      onMessage: (m, dir) => dir === "out" && m.type !== "text" && log.push(m.type === "info" ? `${m.name} ${m.value}` : String(m.type)),
    });
    void call.say("Tengo un cobro duplicado");
    await call.speaking();
    // The first sentence plays (39 letters at 10 ms), then the caller cuts in before the question ends.
    while (!call.heard.some((s) => s.includes("minutos"))) await tick(5);
    await call.interrupt("Treinta euros", { timeoutMs: 2000 });
    const at = log.indexOf("interrupt");
    assert.deepEqual(log.slice(at - 2, at + 1), ["clientSpeaking on", "agentSpeaking off", "interrupt"]);
    assert.equal(cuts.length, 1);
    assert.equal(cuts[0]!.reply, "Laura te atenderá en unos seis minutos. ¿De qué importe es el cobro duplicado?");
    assert.ok(!cuts[0]!.heard.includes("importe"), cuts[0]!.heard);
    assert.ok(cuts[0]!.heard.startsWith("Laura te atenderá en unos seis minutos."), cuts[0]!.heard);
    await call.hangUp();
  } finally {
    for (const ws of wss.clients) ws.terminate();
    wss.close();
    await new Promise((r) => server.close(r));
  }
});

await check("a voice agent fills in the case while the caller talks: the open screen shows each field as it's said", async () => {
  // The screen on the caller's phone: what the agent has written down so far, and a button to confirm it.
  const caseScreen = defineSurface({
    name: "case",
    description: "Shows the caller their billing case as you write it down, to check it and confirm.",
    input: z.object({}),
    cta: { en: "See my case", es: "Ver mi caso" },
    data: z.object({
      invoice: z.string().nullable().describe("Invoice number, e.g. F-2231"),
      amount: z.number().nullable().describe("Amount in dispute, in euros"),
      request: z.string().nullable().describe("What the caller wants, in their words"),
      confirmed: z.boolean(),
    }),
    events: { confirmed: event(z.object({}), { describe: () => "Confirmed the case", wake: true }) },
    live: ["invoice", "amount", "request"],
  });
  const ui = createUiCalling({
    baseUrl: "https://ui.example.com",
    deliverLinks: "sms",
    surfaces: [
      implement(caseScreen, {
        resolve: async () => ({ invoice: null, amount: null, request: null, confirmed: false }),
        summarize: (d) => `Case: invoice ${d.invoice ?? "not given yet"}, amount ${d.amount ?? "not given yet"}, request ${d.request ?? "not given yet"}.`,
      }),
    ],
  });
  // The agent's own tool, with the schema taken from the contract: only the fields the agent may set.
  const noteCase = {
    name: "note_case",
    description: "Write down what the caller just told you on their case screen. Pass only the fields you learned.",
    input_schema: z.toJSONSchema(liveInput(caseScreen)),
  };
  assert.deepEqual(Object.keys((noteCase.input_schema as { properties: object }).properties), ["invoice", "amount", "request"]);
  const runNoteCase = (input: unknown, callSid: string): Promise<{ status: string; screens?: number; code?: string; message?: string }> =>
    // No session kept anywhere: every case screen of this call, on whichever instance gets the tool call.
    ui.update(caseScreen, { conversationId: callSid }, input as SurfaceUpdate<typeof caseScreen>).then(
      ({ updated }) => ({ status: "shown", screens: updated.length }),
      (err) => ({ status: "error", code: err.code, message: err.message }),
    );

  // The call: Twilio connects, the agent opens the screen (SMS), and the screen starts waiting for changes.
  const call = fakeCall();
  call.twilio({ type: "setup", callSid: "CA7", from: "+34600000007", to: "+15550000000", sessionId: "VX7" });
  const who = { conversationId: "CA7", subject: "tel:+34600000007" };
  const run = await ui.runTool("show_case", { locale: "es" }, who);
  assert.ok(run.ok && !run.silent);
  const token = new URL(run.link.url).pathname.split("/").pop()!;
  const opened = await ui.open(token);
  assert.deepEqual(opened.live, { revision: 0, data: {} });
  const seen: unknown[] = [];
  const screen = (async () => {
    for (let after = 0; after < 2; ) {
      const next = await (ui as unknown as Record<symbol, UiCallingInternal>)[Symbol.for("ui-calling.internal")]!.waitForUpdate(token, after, { waitMs: 2000 });
      if (next.data) seen.push({ ...(opened.data as object), ...next.data });
      after = next.revision;
    }
  })();

  // Each turn: the caller says something, the model notes it while its spoken reply is already going out.
  const turns = [
    { said: "Es la factura F-2231, de 89,90.", note: { invoice: "F-2231", amount: 89.9 }, reply: ["Apuntado, factura F-2231.", "¿Qué quieres que hagamos?"] },
    { said: "Que me devuelvan el cargo duplicado.", note: { request: "Que me devuelvan el cargo duplicado" }, reply: ["Lo tienes en la pantalla.", "Confírmalo cuando quieras."] },
  ];
  for (const t of turns) {
    call.twilio({ type: "prompt", voicePrompt: t.said, last: true });
    const r = call.relay.reply();
    r.write(t.reply[0] + " ");
    assert.deepEqual(await runNoteCase(t.note, "CA7"), { status: "shown", screens: 1 });
    r.write(t.reply[1]);
    r.end();
    call.playAll();
    await tick(20); // the caller's next sentence: the screen has shown this one by then
  }
  await screen;
  assert.deepEqual(call.prompts, turns.map((t) => t.said));
  // The voice is untouched by the screen: every sentence went out and played, in order.
  assert.equal(call.heard.map((x) => x.trim()).join(" "), turns.flatMap((t) => t.reply).join(" "));
  assert.deepEqual(seen, [
    { invoice: "F-2231", amount: 89.9, request: null, confirmed: false },
    { invoice: "F-2231", amount: 89.9, request: "Que me devuelvan el cargo duplicado", confirmed: false },
  ]);
  // A field the model got wrong is refused with a reason it can read, not shown; so is one that isn't the agent's.
  const wrong = await runNoteCase({ amount: "ochenta" }, "CA7");
  assert.equal(wrong.code, "invalid_payload");
  assert.match(String(wrong.message), /amount/);
  assert.equal((await runNoteCase({ confirmed: true }, "CA7")).code, "invalid_payload");
  // No screen on another call.
  assert.equal((await runNoteCase({ invoice: "F-1" }, "CA8")).code, "not_found");
  // Opened again later (the SMS link tapped twice), it shows the whole case.
  assert.deepEqual((await ui.open(token)).data, seen.at(-1));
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
  // Woken only by the open: "just opened". With a step on the screen, even a quiet one, the usual wording.
  const opened: UiEvent = { ...e, id: "e0", type: "opened", kind: "lifecycle", description: "User opened the screen", wake: false };
  const quiet: UiEvent = { ...e, id: "e2", type: "note_typed", description: "Typed a note", wake: false };
  assert.match(formatEventsForAgent([opened], { woken: true, channel: "voice" }), /just opened the screen/);
  assert.doesNotMatch(formatEventsForAgent([opened, quiet], { woken: true, channel: "voice" }), /just opened the screen/);
  assert.doesNotMatch(formatEventsForAgent([opened, e], { woken: true, channel: "voice" }), /just opened the screen/);
  // Opened and left again: not "you have it open"; back on it: it is.
  const left: UiEvent = { ...opened, id: "e3", type: "left", description: "User left the screen" };
  const returned: UiEvent = { ...opened, id: "e4", type: "returned", description: "User came back to the screen" };
  assert.doesNotMatch(formatEventsForAgent([opened, left], { woken: true, channel: "voice" }), /just opened the screen/);
  assert.match(formatEventsForAgent([opened, left, returned], { woken: true, channel: "voice" }), /just opened the screen/);
  // The line on the opening: only an acknowledgement, said after the agent's reply, so it replaces nothing (UIC-25).
  const greeting = formatEventsForAgent([opened], { woken: true, channel: "voice" });
  assert.doesNotMatch(greeting, /what to look at|replaces what you hadn't finished/);
  assert.match(greeting, /say only, in one short sentence, that you see they have it open/);
  assert.match(greeting, /doesn't replace any of it/);
  assert.match(formatEventsForAgent([opened, e], { woken: true, channel: "voice" }), /replaces what you hadn't finished/, "a tap still preempts");
  // Another link's submit, recorded quietly past maxWakesPerMinute, still gets its guidance after the open (UIC-26).
  const limited: UiEvent = { ...e, id: "e5", sessionId: "s0", type: "problem_reported", description: "Reported a duplicate charge", wake: false };
  const both = formatEventsForAgent([limited, opened], { woken: true, channel: "voice" });
  assert.match(both, /just opened the screen/);
  assert.match(both, /Another screen reported steps too: .*what went wrong/);
  assert.doesNotMatch(greeting, /Another screen/);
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
  assert.equal(spoken.length, 0, "started isn't heard: Twilio may still drop it (UIC-159)");
  c.next(); // its first segment reported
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

await check("speakScreenEvents wakeOnOpen: the first opened of a link wakes one turn; off by default; returned never", async () => {
  const form = defineSurface({
    name: "case_form",
    description: "Lets the caller attach the invoice of their billing problem.",
    input: z.object({}),
    data: z.object({}),
    events: { note_typed: event(z.object({}), { describe: () => "Typed a note" }) },
  });
  const ui = createUiCalling({
    baseUrl: "https://ui.example.com",
    deliverLinks: "sms",
    surfaces: [implement(form, { resolve: async () => ({}), summarize: () => "A form to attach the invoice.", on: { note_typed: async () => {} } })],
  });
  const open = async (conversationId: string) => {
    const link = await ui.call("show_case_form", { locale: "es" }, { conversationId, subject: "tel:+34600000001" });
    return new URL(link.url).pathname.split("/").pop()!;
  };

  // Off (the default): opening the link says nothing.
  const quiet = fakeCall();
  const quietTurns: ScreenEventsTurn[] = [];
  const stopQuiet = speakScreenEvents(ui, quiet.relay, { conversationId: "CA1", turn: (t) => void quietTurns.push(t) });
  await ui.emit(await open("CA1"), "opened");
  await tick(20);
  assert.equal(quietTurns.length, 0, "off by default");
  stopQuiet();

  // On: the first opened runs one turn, said once the caller is quiet (opted out of dropping it while they speak).
  const c = fakeCall();
  const turns: ScreenEventsTurn[] = [];
  const spoken: SpokenComment[] = [];
  const stop = speakScreenEvents(ui, c.relay, {
    conversationId: "CA2",
    wakeOnOpen: true,
    dropOpenLineIfBusy: false,
    turn: async (t) => (turns.push(t), "Ya veo que lo tienes abierto."),
    onSpoken: (s) => spoken.push(s),
  });
  const token = await open("CA2");
  c.speaking("client", true);
  await ui.emit(token, "opened");
  await tick(20);
  assert.equal(turns.length, 1);
  assert.deepEqual(turns[0]!.events.map((e) => e.type), ["opened"]);
  assert.match(turns[0]!.prompt, /User opened the screen/);
  assert.match(turns[0]!.prompt, /just opened the screen/);
  assert.deepEqual(c.tokens(), [], "waits for the caller");
  c.speaking("client", false);
  await tick();
  assert.deepEqual(c.tokens(), ["Ya veo que lo tienes abierto.", "|"]);
  c.speaking("agent", true);
  c.speaking("agent", false); // played out
  await tick(5);
  assert.equal(spoken.length, 1);
  assert.equal(spoken[0]!.events[0]!.type, "opened");

  // A second open (another tab) is recorded as returned, and leaving and coming back don't wake it either.
  await ui.emit(token, "opened");
  await ui.emit(token, "left");
  await ui.emit(token, "opened");
  await tick(20);
  assert.equal(turns.length, 1, "only the first opened wakes");
  assert.equal(c.tokens().length, 2);
  stop();
});

await check("speakScreenEvents onInterrupt: the caller cuts into a comment; the host corrects the entry its turn saved", async () => {
  const form = defineSurface({
    name: "visit_form",
    description: "Lets the caller pick a time for the visit.",
    input: z.object({}),
    data: z.object({}),
    events: { time_picked: event(z.object({}), { describe: () => "Picked a time", wake: true }) },
  });
  const ui = createUiCalling({
    baseUrl: "https://ui.example.com",
    deliverLinks: "sms",
    surfaces: [implement(form, { resolve: async () => ({}), summarize: () => "A form to pick a time.", on: { time_picked: async () => {} } })],
  });
  const c = fakeCall();
  const history: { role: string; content: string }[] = [];
  const entries = new Map<object, { role: string; content: string }>();
  const spoken: SpokenComment[] = [];
  const stop = speakScreenEvents(ui, c.relay, {
    conversationId: "CA1",
    turn: (t) => {
      const text = "Perfecto, ya veo que has elegido hora. Queda reservada la visita.";
      const entry = { role: "assistant", content: text };
      history.push({ role: "user", content: t.prompt }, entry);
      entries.set(t, entry);
      return text;
    },
    onSpoken: (s) => spoken.push(s),
    // As the recipe's keepHeard does for replies.
    onInterrupt: (heard, t) => {
      const entry = entries.get(t)!;
      if (heard) entry.content = heard;
      else history.splice(history.indexOf(entry), 1);
    },
  });
  const link = await ui.call("show_visit_form", { locale: "es" }, { conversationId: "CA1", subject: "tel:+34600000001" });
  await ui.emit(new URL(link.url).pathname.split("/").pop()!, "time_picked", {});
  await tick(20);
  c.next(3); // on, "Perfecto,", " ya veo que has elegido hora."
  await tick();
  assert.equal(spoken.length, 1, "onSpoken came first");
  c.twilio({ type: "interrupt", utteranceUntilInterrupt: "Perfecto, ya veo que has elegido hora.Queda rese", durationUntilInterruptMs: 4000 });
  assert.equal(history.at(-1)!.content, "Perfecto, ya veo que has elegido hora. Queda rese —");
  assert.equal(history.length, 2);
  stop();
});

await check("say dropIfAnswered: a line not yet sent when the caller's answer starts is dropped, not said after it (UIC-158)", async () => {
  const c = fakeCall();
  const cut: string[] = [];
  let played: number | undefined = -1;
  c.speaking("client", true); // the caller speaks before the comment is ready: it waits for their answer
  const p = c.relay.say("Veo la factura.", { dropIfAnswered: true, onInterrupt: (h) => cut.push(h), onPlay: (at) => (played = at) });
  const kept = c.relay.say("Te llega un SMS.");
  c.twilio({ type: "prompt", voicePrompt: "¿La ves?", last: true });
  c.speaking("client", false);
  const r = c.relay.reply();
  assert.equal(await Promise.race([p, tick(50).then(() => "still waiting")]), false, "dropped when the answer started");
  assert.deepEqual(cut, [""], "onInterrupt(\"\") takes it out of the history");
  assert.equal(played, undefined);
  r.write("Sí, la veo. ");
  r.end();
  c.playAll();
  await tick();
  assert.equal(await kept, true, "a line without it still goes after the answer");
  assert.ok(!c.tokens().includes("Veo la factura."));
  assert.deepEqual(c.tokens().filter((t) => t !== "|"), ["Sí, la veo.", "Te llega un SMS."]);

  // Into silence, with nobody answering, it's said as any line.
  const q = fakeCall();
  assert.equal(await q.relay.say("Veo la factura.", { dropIfAnswered: true }), true);
  assert.equal(q.tokens()[0], "Veo la factura.");
});

await check("speakScreenEvents: a comment the caller spoke before is dropped once they're answered, never said after the answers (UIC-158)", async () => {
  const { ui, token, c, turns, start } = await openCall("CA-158", "Veo la cuota de cuarenta y nueve con noventa cobrada dos veces. ¿Qué te gustaría que hicieran?", false);
  const cut: string[] = [];
  const spoken: SpokenComment[] = [];
  const stop = start({ onInterrupt: (h) => cut.push(h), onSpoken: (s) => spoken.push(s) });
  await tick(20);
  // The real call (CAd951e14d…): the photo wakes the agent, and the caller asks «¿La ves?» before the comment plays.
  await ui.emit(token, "invoice_attached", {});
  c.speaking("client", true);
  await tick(20);
  assert.equal(turns.length, 1, "the woken turn ran");
  c.twilio({ type: "prompt", voicePrompt: "La ves, la ves.", last: true });
  c.speaking("client", false);
  const r1 = c.relay.reply();
  r1.write("Sí, la veo. ¿Qué solución te gustaría, que te devuelvan el cargo repetido? ");
  r1.end();
  c.next(2); // on, "Sí, la veo."
  // The caller cuts in, then the agent answers again.
  c.speaking("client", true);
  c.twilio({ type: "interrupt", utteranceUntilInterrupt: "Sí, la veo", durationUntilInterruptMs: 900 });
  c.twilio({ type: "prompt", voicePrompt: "Sí, es la factura.", last: true });
  c.speaking("client", false);
  const r2 = c.relay.reply();
  r2.write("Sí, es la factura, y Laura la tendrá. ");
  r2.end();
  c.playAll();
  await tick(20);
  assert.ok(!c.tokens().some((t) => t.startsWith("Veo la cuota")), `never sent behind an answer: ${JSON.stringify(c.tokens())}`);
  assert.deepEqual(cut, [""], "the host takes it out of the history");
  assert.equal(spoken.length, 0, "nothing reached the call");
  stop();
});

await check("speakScreenEvents: a comment sent behind a reply, cut before it played and then answered, is dropped with no onSpoken (UIC-158)", async () => {
  const { ui, token, c, start } = await openCall("CA-158b", "Veo la factura adjunta.", false);
  const cut: string[] = [];
  const spoken: SpokenComment[] = [];
  const stop = start({ onInterrupt: (h) => cut.push(h), onSpoken: (s) => spoken.push(s) });
  await tick(20);
  const r0 = c.relay.reply();
  r0.write("Primera frase larga de la respuesta. Segunda frase de la respuesta. Tercera frase. ");
  r0.end();
  c.next(2); // on, the first sentence played
  await ui.emit(token, "invoice_attached", {});
  await tick(30);
  assert.ok(c.tokens().includes("Veo la factura adjunta."), "sent behind what Twilio has of the reply");
  // The caller cuts into the reply before the comment's audio, and is answered.
  c.speaking("client", true);
  c.twilio({ type: "interrupt", utteranceUntilInterrupt: "Primera frase larga de la respuesta. Segunda", durationUntilInterruptMs: 2000 });
  c.twilio({ type: "prompt", voicePrompt: "Espera.", last: true });
  c.speaking("client", false);
  const r1 = c.relay.reply();
  r1.write("Dime. ");
  r1.end();
  c.playAll();
  await tick(50);
  assert.equal(c.tokens().filter((t) => t === "Veo la factura adjunta.").length, 1, "never sent again");
  assert.deepEqual(cut, [""]);
  assert.equal(spoken.length, 0, "never heard, so not reported as spoken");
  stop();
});

await check("speakScreenEvents: a comment Twilio dropped when the caller cut in goes again if nobody answers them (UIC-158)", async () => {
  const { ui, token, c, start } = await openCall("CA-158c", "Veo la factura adjunta.", false);
  const cut: string[] = [];
  const spoken: SpokenComment[] = [];
  const stop = start({ onInterrupt: (h) => cut.push(h), onSpoken: (s) => spoken.push(s) });
  await tick(20);
  const r0 = c.relay.reply();
  r0.write("Primera frase larga de la respuesta. Segunda frase de la respuesta. Tercera frase. ");
  r0.end();
  c.next(2);
  await ui.emit(token, "invoice_attached", {});
  await tick(30);
  // A cough: Twilio cuts the audio, but no prompt and no answer follow.
  c.speaking("client", true);
  c.twilio({ type: "interrupt", utteranceUntilInterrupt: "Primera frase larga de la respuesta. Segunda", durationUntilInterruptMs: 2000 });
  c.speaking("client", false);
  await tick(20);
  c.playAll();
  await tick(50);
  assert.equal(c.tokens().filter((t) => t === "Veo la factura adjunta.").length, 2, "said again");
  assert.deepEqual(cut, []);
  assert.equal(spoken.length, 1);
  stop();
});

// Two real calls (UIC-159, CA0075…, CA49ac…): a comment sent into silence that the caller talks over before any of
// it plays. Twilio drops it and says so: `interrupt` with an empty utterance, whether its audio hadn't started
// (0 ms) or had just started (214 ms). A cough is no speech to Twilio: nothing is reported, and the comment plays.
await check("speakScreenEvents: a comment the caller talks over before any of it plays is dropped, never reported spoken (UIC-159)", async () => {
  for (const started of [false, true]) {
    // Twilio's prompt comes 1-3 ms after `clientSpeaking` off: well within the relay's wait for an answer.
    const { ui, token, c, start } = await openCall(`CA-159-${started}`, "Veo la factura adjunta.", false, false, { answerWaitMs: 200 });
    const cut: string[] = [];
    const spoken: SpokenComment[] = [];
    const stop = start({ onInterrupt: (h) => cut.push(h), onSpoken: (s) => spoken.push(s) });
    await tick(20);
    await ui.emit(token, "invoice_attached", {});
    await tick(30);
    assert.ok(c.tokens().includes("Veo la factura adjunta."), "sent into silence");
    // In the calls' order. Not started (CA0075…, 85454–87109): the caller already on, `interrupt` (0 ms), then off.
    // Started (CA49ac…, 55431–55643): `agentSpeaking` on; `clientSpeaking` on and off in the same ms, `agentSpeaking`
    // off, and `interrupt` 2 ms later (214 ms).
    if (started) {
      c.speaking("agent", true);
      c.speaking("client", true);
      c.speaking("client", false);
      c.speaking("agent", false);
      c.twilio({ type: "interrupt", utteranceUntilInterrupt: "", durationUntilInterruptMs: 214 });
    } else {
      c.speaking("client", true);
      c.twilio({ type: "interrupt", utteranceUntilInterrupt: "", durationUntilInterruptMs: 0 });
      c.speaking("client", false);
    }
    c.twilio({ type: "prompt", voicePrompt: "Hola.", last: true });
    const r = c.relay.reply();
    r.write("Hola, dime. ");
    r.end();
    c.playAll();
    await tick(50);
    assert.equal(c.tokens().filter((t) => t === "Veo la factura adjunta.").length, 1, `not said after the answer (started: ${started})`);
    assert.deepEqual(cut, [""], "taken out of the history");
    assert.equal(spoken.length, 0, `never heard, so never reported spoken (started: ${started})`);
    stop();
  }

  // A cough while it's about to play: no events at all, and it plays whole.
  const { ui, token, c, start } = await openCall("CA-159-cough", "Veo la factura adjunta.", false);
  const spoken: SpokenComment[] = [];
  const stop = start({ onSpoken: (s) => spoken.push(s) });
  await tick(20);
  await ui.emit(token, "invoice_attached", {});
  await tick(30);
  c.playAll();
  await tick(50);
  assert.equal(c.heard.join(""), "Veo la factura adjunta.");
  assert.equal(spoken.length, 1);
  stop();
});

await check("say onPlay: audio that started and goes unreported gets its start, not undefined, from audioTimeoutMs (UIC-159)", async () => {
  const c = fakeCall({ audioTimeoutMs: 20 });
  let at: number | undefined = 0;
  await c.relay.say("Una frase bastante larga, con una coma.", { onPlay: (t) => (at = t) });
  const before = Date.now();
  c.next(); // agentSpeaking on
  c.stall(); // and no report for longer than audioTimeoutMs
  await tick(40);
  assert.equal(at, 0, "still waiting to be heard");
  c.stall(false);
  c.next(); // its first segment, reported late
  assert.ok(at! >= before, `when its audio started, got ${at}`);
});

await check("interrupt: a comment taken to follow a reply that the cut ended inside was never heard, and goes again (UIC-159)", async () => {
  const c = fakeCall();
  const r = c.relay.reply();
  r.write("Hola. Te llamo luego. ");
  r.end();
  let played: number | undefined = 0;
  const cut: string[] = [];
  void c.relay.say("Vale, veo la factura.", { onPlay: (t) => (played = t), onInterrupt: (h) => cut.push(h) });
  c.next(3); // on, "Hola.", " Te llamo luego." reported: the comment is taken to follow
  c.twilio({ type: "interrupt", utteranceUntilInterrupt: "Hola.Te llamo lue", durationUntilInterruptMs: 1500 });
  assert.equal(played, 0, "not heard");
  assert.deepEqual(cut, []);
  c.speaking("client", true);
  c.speaking("client", false);
  await tick();
  assert.equal(c.tokens().filter((t) => t === "Vale, veo la factura.").length, 2, "said again whole");
  c.playAll();
  assert.ok(played! > 0, "heard the second time");
});

await check("agentSpeaking off right after a blip of the caller, with no interrupt: it played out", async () => {
  const c = fakeCall();
  let played: number | undefined = 0;
  void c.relay.say("Ya veo la factura.", { onPlay: (t) => (played = t) });
  c.speaking("agent", true);
  c.speaking("client", true);
  c.speaking("client", false);
  c.speaking("agent", false);
  assert.equal(played, 0, "waits for an interrupt");
  await tick(150);
  assert.ok(played! > 0, "none came: played out");
});

/** A call with a case form whose `invoice_attached` wakes the agent, and `speakScreenEvents` with `wakeOnOpen`. */
async function openCall(conversationId: string, answer = "Ya veo que lo tienes abierto.", wakeOnOpen = true, coreWakeOnOpen = false, relay: Parameters<typeof fakeCall>[0] = {}) {
  const form = defineSurface({
    name: "case_form",
    description: "Lets the caller attach the invoice of their billing problem.",
    input: z.object({}),
    data: z.object({}),
    events: {
      invoice_attached: event(z.object({}), { describe: () => "Attached the invoice", wake: true }),
      note_typed: event(z.object({}), { describe: () => "Typed a note" }),
    },
  });
  const ui = createUiCalling({
    baseUrl: "https://ui.example.com",
    deliverLinks: "sms",
    wakeOnOpen: coreWakeOnOpen,
    surfaces: [
      implement(form, { resolve: async () => ({}), summarize: () => "A form to attach the invoice.", on: { invoice_attached: async () => {}, note_typed: async () => {} } }),
    ],
  });
  const link = await ui.call("show_case_form", { locale: "es" }, { conversationId, subject: "tel:+34600000001" });
  const token = new URL(link.url).pathname.split("/").pop()!;
  const c = fakeCall(relay);
  const turns: ScreenEventsTurn[] = [];
  const start = (more: Partial<SpeakScreenEventsOptions> = {}) =>
    speakScreenEvents(ui, c.relay, { conversationId, wakeOnOpen, turn: (t) => (turns.push(t), answer), ...more });
  /** Holds the conversation's turn, as the caller's own turn would, until the returned function is called. */
  const hold = () => {
    let release!: () => void;
    void ui.turn(conversationId, () => new Promise<void>((r) => (release = r)));
    return () => release();
  };
  return { ui, token, c, turns, start, hold };
}

await check("speakScreenEvents wakeOnOpen: an SMS link's preview (iMessage renders the page) wakes no turn; the caller's open does (UIC-144)", async () => {
  // Both ways of turning it on: speakScreenEvents' own option for this call, and createUiCalling's.
  for (const [wakeOnOpen, coreWakeOnOpen] of [[true, false], [false, true]] as const) {
    const id = `CA-preview-${wakeOnOpen}`;
    const { ui, token, c, turns, start } = await openCall(id, "Ya veo que lo tienes abierto.", wakeOnOpen, coreWakeOnOpen);
    // Said even on a call that hasn't spoken yet, so what's tested is whether the turn ran (as the checks below).
    const stop = start({ dropOpenLineIfBusy: false });
    const http = uiCallingHandler(ui);
    const url = `https://ui.example.com/api/ui/sessions/${token}`;
    const as = (ua: string, path = "", body?: unknown) =>
      http(new Request(url + path, { method: body ? "POST" : "GET", headers: { "user-agent": ua, ...(body ? { "content-type": "application/json" } : {}) }, body: body ? JSON.stringify(body) : undefined }));
    // The SMS reached an iPhone: its preview loads the page, which asks for the session and posts `opened`.
    const imessage = "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_11_1) AppleWebKit/601.2.4 (KHTML, like Gecko) Version/9.0.1 Safari/601.2.4 facebookexternalhit/1.1 Facebot Twitterbot/1.0";
    for (const res of [await as(imessage), await as(imessage, "/events", { type: "opened" })]) {
      assert.equal(res.status, 403);
      assert.equal(((await res.json()) as { error: string }).error, "link_preview", "refused as a preview, before the session");
    }
    await tick(20);
    assert.equal(turns.length, 0, "the preview woke no turn");
    assert.deepEqual(c.tokens(), [], "and nothing was said on the call");
    assert.deepEqual(await ui.events(id), [], "nor recorded");
    // The caller opens it in Safari: that's the first opened, and it wakes the call's turn.
    const safari = "Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.0 Mobile/15E148 Safari/604.1";
    assert.equal((await as(safari)).status, 200);
    assert.equal((await as(safari, "/events", { type: "opened" })).status, 200);
    await tick(20);
    assert.equal(turns.length, 1, `the caller's open wakes it (wakeOnOpen ${wakeOnOpen ? "on the call" : "in createUiCalling"})`);
    assert.deepEqual(turns[0]!.events.map((e) => e.type), ["opened"]);
    await tick();
    assert.deepEqual(c.tokens(), ["Ya veo que lo tienes abierto.", "|"]);
    stop();
  }
});

await check("speakScreenEvents wakeOnOpen, dropOpenLineIfBusy: false: the open's line waits for the end of the agent's reply, never preempts it", async () => {
  const { ui, token, c, turns, start } = await openCall("CA3");
  const stop = start({ dropOpenLineIfBusy: false });
  const r = c.relay.reply();
  r.write("Te he enviado un enlace por SMS. Ahí verás tu caso. ");
  c.next(2); // the reply is playing
  await ui.emit(token, "opened");
  await tick(20);
  assert.equal(turns.length, 1);
  assert.equal(r.stopped, false, "the reply goes on");
  assert.deepEqual(c.preempted, []);
  r.write("Cuando lo abras, empieza por la factura. ");
  r.end();
  await tick(5);
  c.playAll();
  await tick(5);
  assert.deepEqual(c.tokens(), [
    "Te he enviado un enlace por SMS.",
    "Ahí verás tu caso.",
    "Cuando lo abras, empieza por la factura.",
    "|",
    "Ya veo que lo tienes abierto.",
    "|",
  ]);
  stop();
});

await check("speakScreenEvents wakeOnOpen: the open's line, cut before it played, is dropped, not said after the answer (UIC-25)", async () => {
  const { ui, token, c, turns, start } = await openCall("CA3d");
  const cut: string[] = [];
  const spoken: SpokenComment[] = [];
  const stop = start({
    dropOpenLineIfBusy: false, // queued behind the reply, as before UIC-50, so the caller can cut in before it plays
    onInterrupt: (h, t) => (assert.equal(t, turns[0]), cut.push(h)),
    onSpoken: (s) => spoken.push(s),
  });
  const r = c.relay.reply();
  r.write("Te he enviado un enlace por SMS. ¿Qué factura es? ");
  r.end();
  c.next(1); // the reply is playing
  await ui.emit(token, "opened");
  await tick(20);
  assert.equal(turns.length, 1);
  // The prompt asks only for an acknowledgement, said after the reply: nothing is replaced.
  assert.match(turns[0]!.prompt, /say only, in one short sentence, that you see they have it open/);
  assert.doesNotMatch(turns[0]!.prompt, /what to look at|replaces what you hadn't finished/);
  assert.match(turns[0]!.prompt, /doesn't replace any of it/);
  assert.equal(c.tokens().at(-2), "Ya veo que lo tienes abierto.", "queued at Twilio behind the reply");
  // The caller answers the question before the line plays: Twilio drops it, and it isn't sent again.
  c.twilio({ type: "interrupt", utteranceUntilInterrupt: "Te he enviado un enlace por SMS. ¿Qué factura", durationUntilInterruptMs: 2500 });
  assert.deepEqual(cut, [""], "the host takes it out of its history");
  const before = c.tokens().length;
  c.speaking("client", true);
  c.speaking("client", false);
  await tick(20);
  const answer = c.relay.reply();
  answer.write("Vale, la de marzo. ");
  answer.end();
  await tick(5);
  c.playAll();
  await tick(5);
  assert.deepEqual(c.tokens().slice(before), ["Vale, la de marzo.", "|"], "only the answer: no stale line after it");
  await tick(20);
  assert.deepEqual(spoken, [], "never heard: no onSpoken");
  stop();
});

await check("say dropIfCut: a line still waiting for its moment is dropped too; one without it goes after the caller", async () => {
  const c = fakeCall();
  const r = c.relay.reply();
  r.write("Uno es corto. ");
  r.end();
  c.next(1);
  c.speaking("client", true); // the caller starts talking over the reply: nothing more goes to Twilio
  const cut: string[] = [];
  let played: number | undefined = -1;
  const p = c.relay.say("Ya veo que lo tienes abierto.", { dropIfCut: true, onInterrupt: (h) => cut.push(h), onPlay: (at) => (played = at) });
  const kept = c.relay.say("Ya veo la factura.");
  await tick();
  c.twilio({ type: "interrupt", utteranceUntilInterrupt: "Uno es", durationUntilInterruptMs: 500 });
  assert.equal(await p, false, "never sent");
  assert.deepEqual(cut, [""]);
  assert.equal(played, undefined, "onPlay says it never played");
  c.speaking("client", false);
  await tick(1600); // no prompt came: after answerWaitMs it goes
  assert.equal(await kept, true);
  assert.ok(!c.tokens().includes("Ya veo que lo tienes abierto."));
  assert.equal(c.tokens().at(-2), "Ya veo la factura.");
});

await check("say dropIfBusy: dropped behind a reply still playing, over the caller, or before their answer; said into silence", async () => {
  const outcome = (c: ReturnType<typeof fakeCall>, opts: { dropIfBusy?: true | { quietMs?: number } } = {}) => {
    const cut: string[] = [];
    let played: number | undefined = -1;
    const p = c.relay.say("Ya veo que lo tienes abierto.", { dropIfBusy: true, onInterrupt: (h) => cut.push(h), onPlay: (at) => (played = at), ...opts });
    return { p, cut, played: () => played };
  };

  // The agent's reply, ending in a question, is still playing: the line would land in the caller's time to answer.
  const a = fakeCall();
  const r = a.relay.reply();
  r.write("Te he enviado un enlace por SMS. ¿Qué factura es? ");
  r.end();
  a.next(1);
  const busy = outcome(a);
  assert.equal(await busy.p, false, "never sent");
  assert.deepEqual(busy.cut, [""], "never heard: the host takes it out of its history");
  assert.equal(busy.played(), undefined);
  a.playAll();
  await tick(5);
  assert.deepEqual(a.tokens(), ["Te he enviado un enlace por SMS.", "¿Qué factura es?", "|"], "only the reply");

  // A reply still being written (the model is answering the caller) counts too.
  const w = fakeCall();
  w.relay.reply().write("Vale");
  const writing = outcome(w);
  assert.equal(await writing.p, false);

  // The caller is speaking, or has just spoken and their answer is due.
  const b = fakeCall({ answerWaitMs: 500 });
  b.speaking("client", true);
  const over = outcome(b);
  assert.equal(await over.p, false);
  assert.deepEqual(over.cut, [""]);
  b.speaking("client", false);
  const due = outcome(b);
  assert.equal(await due.p, false, "answerWaitMs: their prompt may still come");
  const p2 = fakeCall();
  p2.twilio({ type: "prompt", voicePrompt: "La de marzo.", last: true });
  assert.equal(await outcome(p2).p, false, "their prompt came: the answer to it goes first");

  // Audio we can't follow (the welcome greeting).
  const g = fakeCall({ greeting: false });
  g.speaking("agent", true);
  assert.equal(await outcome(g).p, false);

  // Silence: it goes once both sides have been quiet for quietMs.
  const d = fakeCall();
  await tick(30);
  const quiet = outcome(d, { dropIfBusy: { quietMs: 60 } });
  await tick(5);
  assert.deepEqual(d.tokens(), [], "waits for the moment");
  await tick(60);
  assert.equal(await quiet.p, true);
  assert.deepEqual(d.tokens(), ["Ya veo que lo tienes abierto.", "|"]);
  assert.deepEqual(quiet.cut, []);

  // The caller starts while it waits for its moment: dropped at once, not said after them.
  const e = fakeCall();
  const waiting = outcome(e, { dropIfBusy: { quietMs: 60 } });
  await tick(5);
  e.speaking("client", true);
  assert.equal(await waiting.p, false);
  assert.deepEqual(waiting.cut, [""]);
  e.speaking("client", false);
  await tick(100);
  assert.deepEqual(e.tokens(), []);

  // Sent, then cut before it played: dropped too (dropIfBusy implies dropIfCut).
  const f = fakeCall();
  const sentLine = outcome(f, { dropIfBusy: { quietMs: 0 } });
  assert.equal(await sentLine.p, true);
  f.twilio({ type: "interrupt", utteranceUntilInterrupt: "", durationUntilInterruptMs: 100 });
  assert.deepEqual(sentLine.cut, [""]);
  f.speaking("client", false);
  await tick(20);
  assert.deepEqual(f.tokens(), ["Ya veo que lo tienes abierto.", "|"], "not sent again");

  // A type error, and a TypeError for JavaScript.
  // @ts-expect-error not with preempt
  assert.throws(() => d.relay.say("x", { dropIfBusy: true, preempt: true }), TypeError);
});

await check("say dropIfBusy: after a question the caller hasn't answered, dropped however long the silence; after a statement, said", async () => {
  const quietly = { dropIfBusy: { quietMs: 20 } } as const;
  // The agent asked, its audio ended, and the caller is reading the screen: the silence is theirs to answer.
  const c = fakeCall();
  const r = c.relay.reply();
  r.write("Te he enviado un enlace por SMS. ¿Qué factura es? ");
  r.end();
  c.playAll();
  await tick(60);
  const cut: string[] = [];
  assert.equal(await c.relay.say("Ya veo que lo tienes abierto.", { ...quietly, onInterrupt: (h) => cut.push(h) }), false);
  assert.deepEqual(cut, [""]);
  // Once the caller has spoken, a line may go again.
  c.speaking("client", true);
  c.speaking("client", false);
  await tick(5);
  const after = c.relay.say("Ya veo la factura.", quietly);
  await tick(40);
  assert.equal(await after, true);
  assert.equal(c.tokens().at(-2), "Ya veo la factura.");

  // A statement: said once the pause is over.
  const s2 = fakeCall();
  const r2 = s2.relay.reply();
  r2.write("Te he enviado un enlace por SMS. ");
  r2.end();
  s2.playAll();
  const p = s2.relay.say("Ya veo que lo tienes abierto.", quietly);
  await tick(40);
  assert.equal(await p, true);
  assert.equal(s2.tokens().at(-2), "Ya veo que lo tienes abierto.");
});

await check("say dropIfBusy: the caller starts speaking after it was sent, before its audio: dropped, not left in the history", async () => {
  const c = fakeCall();
  const cut: string[] = [];
  let played: number | undefined = -1;
  const p = c.relay.say("Ya veo que lo tienes abierto.", { dropIfBusy: { quietMs: 0 }, onInterrupt: (h) => cut.push(h), onPlay: (at) => (played = at) });
  assert.equal(await p, true, "sent at the end of its pause");
  // Twilio drops it silently: no `interrupt`, since nothing of ours was playing.
  c.speaking("client", true);
  assert.deepEqual(cut, [""]);
  assert.equal(played, undefined);
  c.speaking("client", false);
  await tick(20);
  assert.deepEqual(c.tokens(), ["Ya veo que lo tienes abierto.", "|"], "not sent again");
  // A line whose audio had started isn't touched: the caller's interrupt says what they heard.
  const d = fakeCall();
  const heard: string[] = [];
  await d.relay.say("Ya veo que lo tienes abierto.", { dropIfBusy: { quietMs: 0 }, onInterrupt: (h) => heard.push(h) });
  d.next(1);
  d.speaking("client", true);
  assert.deepEqual(heard, []);
});

await check("say dropIfBusy: an onInterrupt that says something else is called once", async () => {
  const c = fakeCall();
  c.speaking("client", true);
  const cut: string[] = [];
  const p = c.relay.say("Ya veo que lo tienes abierto.", {
    dropIfBusy: true,
    onInterrupt: (h) => {
      cut.push(h);
      void c.relay.say("Otra cosa.");
    },
  });
  assert.equal(await p, false);
  assert.deepEqual(cut, [""]);
});

await check("speakScreenEvents wakeOnOpen: by default the open's line is dropped while the agent asks a question, said into silence (UIC-50)", async () => {
  // The agent is still speaking a question when the line is ready: dropped, and the host hears it was never heard.
  {
    const { ui, token, c, turns, start } = await openCall("CA3e");
    const cut: string[] = [];
    const spoken: SpokenComment[] = [];
    const stop = start({ onInterrupt: (h, t) => (assert.equal(t, turns[0]), cut.push(h)), onSpoken: (s) => spoken.push(s) });
    const r = c.relay.reply();
    r.write("Te he enviado un enlace por SMS. ¿Qué factura es? ");
    r.end();
    c.next(1);
    await ui.emit(token, "opened");
    await tick(20);
    assert.equal(turns.length, 1);
    assert.deepEqual(cut, [""], "the host takes it out of its history");
    c.playAll();
    await tick(20);
    assert.deepEqual(c.tokens(), ["Te he enviado un enlace por SMS.", "¿Qué factura es?", "|"], "only the reply");
    assert.equal(r.stopped, false);
    assert.deepEqual(spoken, [], "never heard: no onSpoken");
    stop();
  }
  // The caller is speaking when it's ready: dropped.
  {
    const { ui, token, c, turns, start } = await openCall("CA3f");
    const cut: string[] = [];
    const stop = start({ onInterrupt: (h) => cut.push(h) });
    c.speaking("client", true);
    await ui.emit(token, "opened");
    await tick(20);
    assert.equal(turns.length, 1);
    assert.deepEqual(cut, [""]);
    c.speaking("client", false);
    await tick(20);
    assert.deepEqual(c.tokens(), []);
    stop();
  }
  // Both quiet: said, once they have been for quietMs (default 1500 ms).
  {
    const { ui, token, c, turns, start } = await openCall("CA3g");
    const cut: string[] = [];
    const spoken: SpokenComment[] = [];
    const stop = start({ onInterrupt: (h) => cut.push(h), onSpoken: (s) => spoken.push(s) });
    await ui.emit(token, "opened");
    await tick(20);
    assert.equal(turns.length, 1);
    assert.deepEqual(c.tokens(), [], "the caller gets a moment first");
    await tick(1600);
    assert.deepEqual(c.tokens(), ["Ya veo que lo tienes abierto.", "|"]);
    c.next(2); // its audio starts, and its first segment is reported
    await tick(5);
    assert.equal(spoken.length, 1);
    assert.deepEqual(cut, []);
    stop();
  }  // Sent at the end of its pause, then the caller starts speaking before its audio: never heard, no onSpoken.
  {
    const { ui, token, c, turns, start } = await openCall("CA3h");
    const cut: string[] = [];
    const spoken: SpokenComment[] = [];
    const stop = start({ dropOpenLineIfBusy: { quietMs: 0 }, onInterrupt: (h) => cut.push(h), onSpoken: (s) => spoken.push(s) });
    await ui.emit(token, "opened");
    await tick(20);
    assert.equal(turns.length, 1);
    assert.deepEqual(c.tokens(), ["Ya veo que lo tienes abierto.", "|"]);
    c.speaking("client", true);
    await tick(20);
    assert.deepEqual(cut, [""]);
    assert.deepEqual(spoken, []);
    stop();
  }
});

await check("speakScreenEvents: createUiCalling's wakeOnOpen wakes the call too, with the same rules (no preempt, first open only)", async () => {
  const { ui, token, c, turns, start } = await openCall("CA3b", undefined, false, true);
  const stop = start({ dropOpenLineIfBusy: false });
  const r = c.relay.reply();
  r.write("Te he enviado un enlace por SMS. ");
  c.next(1);
  await ui.emit(token, "opened");
  await tick(20);
  assert.equal(turns.length, 1, "on for every channel, this call included");
  assert.equal(turns[0]!.events[0]!.wake, true, "core recorded the open as a wake");
  assert.match(turns[0]!.prompt, /just opened the screen/);
  assert.equal(r.stopped, false, "an open that wakes through core never preempts either");
  r.end();
  await tick(5);
  c.playAll();
  await tick(5);
  assert.deepEqual(c.tokens(), ["Te he enviado un enlace por SMS.", "|", "Ya veo que lo tienes abierto.", "|"]);
  await ui.emit(token, "left");
  await ui.emit(token, "opened");
  await tick(20);
  assert.equal(turns.length, 1, "returned and left never wake");
  stop();
});

await check("speakScreenEvents: both wakeOnOpen options on still run one turn per open", async () => {
  const { ui, token, turns, start } = await openCall("CA3c", undefined, true, true);
  const stop = start();
  await ui.emit(token, "opened");
  await tick(20);
  assert.equal(turns.length, 1);
  assert.deepEqual(turns[0]!.events.map((e) => e.type), ["opened"]);
  stop();
});

await check("speakScreenEvents wakeOnOpen: an open and a tap in one batch are one turn, which preempts as a tap does", async () => {
  const { ui, token, c, turns, start, hold } = await openCall("CA4", "Ya veo la factura.");
  const stop = start();
  const release = hold();
  await ui.emit(token, "opened");
  await ui.emit(token, "invoice_attached", {});
  await tick(20);
  assert.equal(turns.length, 0, "waits for the turn in progress");
  const r = c.relay.reply();
  r.write("Uno. Dos. Tres. Cuatro. ");
  c.next(2);
  release();
  await tick(20);
  assert.equal(turns.length, 1, "the second wake finds nothing new");
  assert.deepEqual(turns[0]!.events.map((e) => e.type), ["opened", "invoice_attached"]);
  assert.doesNotMatch(turns[0]!.prompt, /just opened the screen/, "they did something on it");
  assert.equal(r.stopped, true, "the tap preempts");
  assert.equal(c.tokens().at(-2), "Ya veo la factura.");
  stop();
});

await check("speakScreenEvents wakeOnOpen: a quiet step taken while the open waited isn't 'hasn't done anything yet'", async () => {
  const { ui, token, turns, start, hold } = await openCall("CA5");
  const stop = start();
  const release = hold();
  await ui.emit(token, "opened");
  await ui.emit(token, "note_typed", {});
  release();
  await tick(20);
  assert.equal(turns.length, 1, "the open still wakes it");
  assert.deepEqual(turns[0]!.events.map((e) => e.type), ["opened", "note_typed"]);
  assert.match(turns[0]!.prompt, /Typed a note/);
  assert.doesNotMatch(turns[0]!.prompt, /just opened the screen/);
  stop();
});

await check("speakScreenEvents wakeOnOpen: an open from before it started doesn't wake, nor ride along with a later tap", async () => {
  const { ui, token, c, turns, start } = await openCall("CA6", "Ya veo la factura.");
  await ui.emit(token, "opened");
  await tick(5);
  const stop = start();
  await tick(20);
  assert.equal(turns.length, 0);
  await ui.emit(token, "invoice_attached", {});
  await tick(20);
  assert.equal(turns.length, 1);
  assert.deepEqual(turns[0]!.events.map((e) => e.type), ["invoice_attached"]);
  assert.deepEqual(c.tokens(), ["Ya veo la factura.", "|"]);
  stop();
});

await check("speakScreenEvents wakeOnOpen: stop() while the open's turn waits for the lock runs nothing", async () => {
  const { ui, token, c, turns, start, hold } = await openCall("CA7");
  const stop = start();
  const release = hold();
  await ui.emit(token, "opened");
  await tick(5);
  stop();
  release();
  await tick(20);
  assert.equal(turns.length, 0);
  assert.deepEqual(c.tokens(), []);
});

await check("speakScreenEvents unseen(): an open before the caller speaks is in their turn, and not again in the next wake", async () => {
  const { ui, token, turns, start } = await openCall("CA8", "Ya veo la factura.", false);
  const screen = start();
  assert.equal(await screen.unseen(), "", "nothing yet");
  await ui.emit(token, "opened");
  await ui.emit(token, "left");
  await tick(20);
  assert.equal(turns.length, 0, "an open doesn't wake it without wakeOnOpen");
  const pending = await screen.unseen();
  assert.match(pending, /<ui_events/);
  assert.match(pending, /User opened the screen/);
  assert.match(pending, /\] left:/, "the caller's turn hears they left it too");
  assert.doesNotMatch(pending, /phone call|stay_silent/, "not a woken turn");
  assert.equal(await screen.unseen(), "", "read once");
  await ui.emit(token, "invoice_attached", {});
  await tick(20);
  assert.equal(turns.length, 1);
  assert.deepEqual(turns[0]!.events.map((e) => e.type), ["invoice_attached"], "the wake doesn't read the open again");
  screen.stop();
});

await check("speakScreenEvents unseen(): what a wake read isn't returned, and what the caller's turn read doesn't wake", async () => {
  const { ui, token, turns, start, hold } = await openCall("CA9", "Ya veo la factura.", false);
  const screen = start();
  await ui.emit(token, "opened");
  await ui.emit(token, "invoice_attached", {});
  await tick(20);
  assert.equal(turns.length, 1);
  assert.deepEqual(turns[0]!.events.map((e) => e.type), ["opened", "invoice_attached"]);
  assert.equal(await screen.unseen(), "", "the wake read them");

  // The caller's turn holds the conversation, the tap's wake waits for it, and unseen() inside it reads the tap.
  const release = hold();
  await ui.emit(token, "note_typed", {});
  await ui.emit(token, "invoice_attached", {});
  await tick(5);
  const pending = await screen.unseen();
  assert.match(pending, /Typed a note/);
  assert.match(pending, /Attached the invoice/);
  assert.doesNotMatch(pending, /User opened the screen/, "the wake read it");
  release();
  await tick(20);
  assert.equal(turns.length, 1, "the waiting wake finds nothing new: the caller's turn already told the agent");
  screen.stop();
});

await check("speakScreenEvents unseen(): leaves out events from before the call; stop() works as before", async () => {
  const { ui, token, c, turns, start } = await openCall("CA10", "Ya veo la factura.", false);
  await ui.emit(token, "opened");
  await tick(5);
  const screen = start();
  assert.equal(typeof screen, "function", "still callable as the stop function");
  assert.equal(await screen.unseen(), "", "the open was before the call");
  await ui.emit(token, "note_typed", {});
  screen(); // the old way
  assert.equal(await screen.unseen(), "", "nothing once stopped");
  await ui.emit(token, "invoice_attached", {});
  await tick(20);
  assert.equal(turns.length, 0);
  assert.deepEqual(c.tokens(), []);
  screen.stop(); // twice is fine
});

await check("speakScreenEvents unseen(): a wake whose tap the caller's turn read leaves the events after it unread", async () => {
  const { ui, token, turns, start, hold } = await openCall("CA11", "Ya veo la factura.", false);
  const screen = start();
  await ui.emit(token, "opened");
  await tick(5);
  const release = hold(); // the caller's turn
  await ui.emit(token, "invoice_attached", {}); // its wake waits for the caller's turn
  await tick(5);
  assert.match(await screen.unseen(), /Attached the invoice/, "the caller's turn reads the tap");
  await ui.emit(token, "note_typed", {});
  await ui.emit(token, "left");
  release();
  await tick(20);
  assert.equal(turns.length, 0, "the queued wake finds nothing that wakes");
  const pending = await screen.unseen();
  assert.match(pending, /Typed a note/, "and doesn't skip past what it found");
  assert.match(pending, /\] left:/);
  assert.equal(await screen.unseen(), "");
  screen.stop();
});

await check("speakScreenEvents: a woken turn reads leaving and coming back too, so unseen() has nothing left over", async () => {
  const { ui, token, turns, start } = await openCall("CA12", "Ya veo la factura.", false);
  const screen = start();
  await ui.emit(token, "opened");
  await ui.emit(token, "left");
  await ui.emit(token, "opened"); // recorded as returned
  await ui.emit(token, "invoice_attached", {});
  await tick(20);
  assert.equal(turns.length, 1);
  assert.deepEqual(turns[0]!.events.map((e) => e.type), ["opened", "left", "returned", "invoice_attached"]);
  assert.equal(await screen.unseen(), "", "nothing skipped, nothing read twice");
  screen.stop();
});

await check("speakScreenEvents: a woken turn that throws leaves its events unread", async () => {
  const { ui, token, c } = await openCall("CA13", "", false);
  const errors: unknown[] = [];
  let fail = true;
  const turns: ScreenEventsTurn[] = [];
  const screen = speakScreenEvents(ui, c.relay, {
    conversationId: "CA13",
    turn: (t) => {
      turns.push(t);
      if (fail) throw new Error("model down");
      return "Ya veo la factura.";
    },
    onError: (err) => void errors.push(err),
  });
  await ui.emit(token, "invoice_attached", {});
  await tick(20);
  assert.equal(errors.length, 1);
  fail = false;
  await ui.emit(token, "note_typed", {});
  await ui.emit(token, "invoice_attached", {});
  await tick(20);
  assert.equal(turns.length, 2);
  assert.deepEqual(turns[1]!.events.map((e) => e.type), ["invoice_attached", "note_typed", "invoice_attached"], "the failed batch is read again");
  assert.equal(await screen.unseen(), "");
  screen.stop();
});

await check("speakScreenEvents: a woken turn that calls unseen() doesn't wait on itself, and a throw after it loses nothing", async () => {
  const { ui, token, c } = await openCall("CA14", "", false);
  const errors: unknown[] = [];
  const inside: string[] = [];
  let fail = true;
  const turns: ScreenEventsTurn[] = [];
  const screen: ReturnType<typeof speakScreenEvents> = speakScreenEvents(ui, c.relay, {
    conversationId: "CA14",
    turn: async (t) => {
      turns.push(t);
      await ui.emit(token, "note_typed", {}); // a step while the model runs
      inside.push(await screen.unseen()); // e.g. a prompt helper shared with the caller's turns
      if (fail) throw new Error("model down");
      return "Ya veo la factura.";
    },
    onError: (err) => void errors.push(err),
  });
  await ui.emit(token, "invoice_attached", {});
  await tick(20);
  assert.equal(turns.length, 1, "it ran, and didn't hang");
  assert.equal(errors.length, 1);
  assert.match(inside[0]!, /Typed a note/, "unseen() inside the turn reads what came after its batch");
  assert.doesNotMatch(inside[0]!, /Attached the invoice/);
  // The caller's next turn isn't stuck behind it, and gets the failed batch back, but not the note it already read.
  const pending = await ui.turn("CA14", () => screen.unseen());
  assert.match(pending, /Attached the invoice/);
  assert.doesNotMatch(pending, /Typed a note/);
  assert.equal(await screen.unseen(), "");
  fail = false;
  await ui.emit(token, "invoice_attached", {});
  await tick(20);
  assert.equal(turns.length, 2);
  assert.deepEqual(turns[1]!.events.map((e) => e.type), ["invoice_attached"]);
  assert.match(inside[1]!, /Typed a note/);
  screen.stop();
});

/** A call with a form that takes a photo (`photo_added` wakes the agent; `photo_kept` doesn't) and a PDF. */
async function photoCall(conversationId: string, opts: { readContent?: boolean; images?: boolean; maxImages?: number } = {}) {
  const form = defineSurface({
    name: "invoice_form",
    description: "Lets the caller send a photo of their invoice.",
    input: z.object({}),
    data: z.object({}),
    events: {
      photo_added: event(z.object({ photo: z.string() }), { describe: () => "Sent a photo of the invoice", files: ["photo"], wake: true }),
      photo_kept: event(z.object({ photo: z.string() }), { describe: () => "Kept a photo for later", files: ["photo"] }),
      pdf_added: event(z.object({ doc: z.string() }), { describe: () => "Attached the invoice as a PDF", files: ["doc"], wake: true }),
      note_typed: event(z.object({}), { describe: () => "Typed a note", wake: true }),
    },
    files: {
      photo: { accept: ["image/png", "image/jpeg"], maxBytes: 100_000, maxFiles: 5 },
      doc: { accept: ["application/pdf"], maxBytes: 100_000, maxFiles: 1 },
    },
  });
  const ui = createUiCalling({
    baseUrl: "https://ui.example.com",
    deliverLinks: "sms",
    surfaces: [implement(form, { resolve: async () => ({}), summarize: () => "A form to send the invoice.", on: { photo_added: async () => {}, photo_kept: async () => {}, pdf_added: async () => {}, note_typed: async () => {} } })],
  });
  // Counts the store reads for files: a batch without them, or a turn that doesn't ask, mustn't make any.
  let contentCalls = 0;
  let failContent = false;
  const agentContent = ui.agentContent.bind(ui);
  ui.agentContent = (...args) => {
    contentCalls++;
    if (failContent) return (failContent = false), Promise.reject(new Error("render failed"));
    return agentContent(...args);
  };
  const link = await ui.call("show_invoice_form", { locale: "es" }, { conversationId, subject: "tel:+34600000001" });
  const token = new URL(link.url).pathname.split("/").pop()!;
  const png = new Uint8Array(32).fill(7);
  png.set([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  const pdf = new TextEncoder().encode("%PDF-1.7 an invoice");
  const upload = (slot: "photo" | "doc", name: string, bytes: Uint8Array, type: string) => ui.upload(token, slot, { name, type, bytes });
  const c = fakeCall();
  const turns: ScreenEventsTurn[] = [];
  const contents: AgentPart[][] = [];
  const errors: unknown[] = [];
  const screen = speakScreenEvents(ui, c.relay, {
    conversationId,
    images: opts.images,
    maxImages: opts.maxImages,
    onError: (err) => void errors.push(err),
    turn: async (t) => {
      turns.push(t);
      if (opts.readContent === false) return "Vale.";
      const parts = await t.content();
      assert.equal(await t.content(), parts, "built once");
      contents.push(parts);
      return parts.some((p) => p.type === "image") ? "Ya veo el cargo de 49,90 dos veces." : "Vale.";
    },
  });
  /** Holds the conversation's turn, as the caller's own turn would, until the returned function is called. */
  const hold = () => {
    let release!: () => void;
    void ui.turn(conversationId, () => new Promise<void>((r) => (release = r)));
    return () => release();
  };
  return { ui, token, c, turns, contents, errors, screen, upload, png, pdf, hold, contentCalls: () => contentCalls, failNextContent: () => void (failContent = true) };
}
const texts = (parts: AgentPart[]) => parts.flatMap((p) => (p.type === "text" ? [p.text] : [])).join("\n");
const IMAGE_LINE = /Of the images above, say in one or two short sentences only what matters.*Never read a document aloud/;
const count = (s: string, re: RegExp) => s.match(new RegExp(re.source, "g"))?.length ?? 0;

await check("speakScreenEvents photo: the woken turn's content carries the image, and the comment on it is said once", async () => {
  const { ui, token, c, turns, contents, screen, upload, png, contentCalls } = await photoCall("CA20");
  // A tap without files: content is the prompt, and the store isn't read for it.
  await ui.emit(token, "note_typed", {});
  await tick(20);
  assert.equal(turns.length, 1);
  assert.deepEqual(contents[0], [{ type: "text", text: turns[0]!.prompt }]);
  assert.equal(contentCalls(), 0, "no files, no agentContent");
  c.playAll();
  await tick(5);

  const photo = await upload("photo", "factura.png", png, "image/png");
  await ui.emit(token, "photo_added", { photo: photo.id });
  await tick(20);
  assert.equal(turns.length, 2);
  const parts = contents[1]!;
  assert.equal(contentCalls(), 1);
  const images = parts.filter((p) => p.type === "image");
  assert.deepEqual(images.map((p) => [p.fileId, p.mediaType, p.name]), [[photo.id, "image/png", "factura.png"]]);
  assert.deepEqual(Buffer.from(images[0]!.data, "base64"), Buffer.from(png));
  // The guidance comes last, after the image, as a voice turn's, with the line for photos once.
  const last = parts.at(-1)!;
  assert.equal(last.type, "text");
  assert.match(last.type === "text" ? last.text : "", /phone call/);
  assert.match(last.type === "text" ? last.text : "", IMAGE_LINE);
  assert.equal(count(texts(parts), /Never read a document aloud/), 1);
  assert.doesNotMatch(turns[1]!.prompt, /Never read a document aloud/, "the text-only prompt has no image to talk about");
  await tick(5);
  c.playAll();
  await tick(20);
  assert.deepEqual(c.tokens(), ["Vale.", "|", "Ya veo el cargo de 49,90 dos veces.", "|"], "the comment on the photo, said once");
  assert.equal(turns.length, 2, "and no turn of its own for anything it already read");
  assert.deepEqual(await screen.unseenContent(), [], "the woken turn read the photo");
  screen.stop();
});

await check("speakScreenEvents photo: the caller's turn that takes a waking photo first gets the image line, and no turn wakes", async () => {
  const { ui, token, turns, screen, upload, png, hold } = await photoCall("CA22");
  // They tap send while still talking: their turn holds the conversation and reads the photo before the wake can.
  const release = hold();
  const photo = await upload("photo", "factura.png", png, "image/png");
  await ui.emit(token, "photo_added", { photo: photo.id });
  await tick(5);
  const parts = await screen.unseenContent();
  release();
  await tick(20);
  assert.equal(turns.length, 0, "the caller's turn answers it");
  assert.deepEqual(parts.filter((p) => p.type === "image").map((p) => p.fileId), [photo.id]);
  const last = parts.at(-1)!;
  assert.match(last.type === "text" ? last.text : "", /phone call/);
  assert.match(last.type === "text" ? last.text : "", IMAGE_LINE, "after the image, as on a woken turn");
  assert.equal(count(texts(parts), /Never read a document aloud/), 1);
  assert.doesNotMatch(texts(parts), /stay_silent/, "not a woken turn's guidance");
  screen.stop();
});

await check("speakScreenEvents photo: unseenContent() carries an image the woken turn didn't read; a refused upload never wakes", async () => {
  const { ui, token, turns, contents, screen, upload, png, pdf } = await photoCall("CA21");
  // A photo with an event that doesn't wake, and an upload the screen refused (bytes that aren't the PNG declared).
  const kept = await upload("photo", "otra.png", png, "image/png");
  await ui.emit(token, "photo_kept", { photo: kept.id });
  await assert.rejects(upload("photo", "fake.png", new TextEncoder().encode("<html>"), "image/png"), /type/);
  await tick(20);
  assert.equal(turns.length, 0, "neither wakes the call");

  const parts = await screen.unseenContent();
  assert.deepEqual(parts.filter((p) => p.type === "image").map((p) => p.fileId), [kept.id], "the caller's turn sees the photo");
  const text = texts(parts);
  assert.match(text, /\[invoice_form\] photo_kept: Kept a photo for later/);
  assert.match(text, /invoice_form\] error: .*file_type_mismatch/, "the refusal reaches the agent here");
  assert.match(text, IMAGE_LINE);
  assert.deepEqual(await screen.unseenContent(), [], "read once");
  assert.equal(await screen.unseen(), "", "the same cursor as unseen()");

  // A PDF wakes a turn whose content is text only, with the note that the agent can't see it.
  const doc = await upload("doc", "factura.pdf", pdf, "application/pdf");
  await ui.emit(token, "pdf_added", { doc: doc.id });
  await tick(20);
  assert.equal(turns.length, 1);
  assert.deepEqual(turns[0]!.events.map((e) => e.type), ["pdf_added"], "not the photo the caller's turn already read");
  assert.deepEqual(contents[0]!.map((p) => p.type), ["text"]);
  assert.match(texts(contents[0]!), /application\/pdf files can't be shown to you; you can't see it/);
  assert.doesNotMatch(texts(contents[0]!), /Of the images above/, "no image, no line about one");

  // Nothing new, or stopped: [] like unseen()'s "".
  screen.stop();
  await ui.emit(token, "note_typed", {});
  assert.deepEqual(await screen.unseenContent(), []);
});

await check("speakScreenEvents photo: content() loads nothing unless called; images and maxImages reach agentContent", async () => {
  const lazy = await photoCall("CA23", { readContent: false });
  const p1 = await lazy.upload("photo", "a.png", lazy.png, "image/png");
  await lazy.ui.emit(lazy.token, "photo_added", { photo: p1.id });
  await tick(20);
  assert.equal(lazy.turns.length, 1);
  assert.equal(lazy.contentCalls(), 0, "a turn that reads only prompt loads no photo");
  lazy.screen.stop();

  const textOnly = await photoCall("CA24", { images: false });
  const p2 = await textOnly.upload("photo", "a.png", textOnly.png, "image/png");
  await textOnly.ui.emit(textOnly.token, "photo_added", { photo: p2.id });
  await tick(20);
  assert.deepEqual(textOnly.contents[0]!.map((p) => p.type), ["text"]);
  assert.match(texts(textOnly.contents[0]!), /images aren't shown to you here/);
  textOnly.screen.stop();

  const one = await photoCall("CA25", { maxImages: 1 });
  const [a, b] = [await one.upload("photo", "a.png", one.png, "image/png"), await one.upload("photo", "b.png", one.png, "image/png")];
  await one.ui.emit(one.token, "photo_kept", { photo: a.id });
  await one.ui.emit(one.token, "photo_kept", { photo: b.id });
  const parts = await one.screen.unseenContent();
  assert.deepEqual(parts.filter((p) => p.type === "image").map((p) => p.fileId), [b.id], "only the newest");
  one.screen.stop();
});

await check("speakScreenEvents photo: unseenContent() that fails to build keeps its events for the next read", async () => {
  const { ui, token, screen, upload, png, errors, failNextContent } = await photoCall("CA26");
  const photo = await upload("photo", "a.png", png, "image/png");
  await ui.emit(token, "photo_kept", { photo: photo.id });
  failNextContent();
  assert.deepEqual(await screen.unseenContent(), []);
  assert.equal(errors.length, 1);
  const again = await screen.unseenContent();
  assert.deepEqual(again.filter((p) => p.type === "image").map((p) => p.fileId), [photo.id], "nothing lost");
  screen.stop();
});
