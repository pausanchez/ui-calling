# Open a screen from a phone call

Use it when your agent answers the phone and some things are easier to do on a screen than to say: attach an invoice, pick a slot, check an address. It's built on Twilio ConversationRelay: Twilio turns speech into text and text into speech, and your server talks to the model over a WebSocket. The screen is the same one a chat would open. What changes is how the link reaches the caller (SMS), who may speak when, and what goes in the history.

Full example: `scripts/test-twilio.ts` in the repo runs everything below against a simulated call, with no phone and no network.

## TwiML

Point your number's voice webhook at a route that answers with TwiML:

```ts
import { validateTwilioSignature } from "@ui-calling/twilio";
import { conversationRelayTwiml } from "@ui-calling/twilio/voice";

app.post("/voice", async (req, res) => {
  const url = `${PUBLIC_URL}/voice`; // the address Twilio called, not the one behind your tunnel
  if (!(await validateTwilioSignature(AUTH_TOKEN, url, req.body, req.get("x-twilio-signature")))) return res.sendStatus(403);
  res.type("text/xml").send(
    conversationRelayTwiml({
      url: `${PUBLIC_URL.replace(/^http/, "ws")}/ws`,
      language: "es-ES",
      welcomeGreeting: "Hola, ¿en qué te ayudo?",
    }),
  );
});
```

`events` defaults to speaker events, which the next part needs to know who is speaking. `ignoreBackchannel` defaults to `true` (Twilio's is `false`), so a "vale" while the agent speaks doesn't cut it off.

## The call

```ts
import { createUiCalling } from "@ui-calling/core";
import { anthropicTools, anthropicToolResult } from "@ui-calling/anthropic";
import { sendSms } from "@ui-calling/twilio/sms";
import { callSubject, conversationRelay } from "@ui-calling/twilio/voice";

const ui = createUiCalling({ surfaces, baseUrl, store, deliverLinks: "sms" });

wss.on("connection", (ws) => {
  const history = [];
  /** Each reply's (and screen comment's) entry in the history, to correct it to what the caller heard. */
  const entries = new Map();
  let who;
  const relay = conversationRelay({
    send: (json) => ws.send(json),
    onSetup: (setup) => (who = { conversationId: setup.callSid, subject: callSubject(setup) }),
    // One turn at a time, with the screen's comments too (below): they never write to the history at once.
    onPrompt: (text) => ui.turn(who.conversationId, () => answer(text)).catch(console.error),
    // The caller cut in, or a comment from the screen replaced the end of a reply, maybe after its turn ended:
    // keep only what they heard.
    onInterrupt: (heard, reply) => keepHeard(reply, heard),
    onPreempted: (heard, reply) => keepHeard(reply, heard),
  });
  ws.on("message", (data) => relay.receive(String(data)));
  ws.on("close", () => relay.close());

  function keepHeard(reply, heard) {
    const entry = reply && entries.get(reply);
    if (!entry) return;
    if (heard) entry.content = heard;
    // They heard none of it: drop the entry (the API refuses an empty assistant message).
    else if (history.includes(entry)) history.splice(history.indexOf(entry), 1);
  }

  async function answer(text) {
    history.push({ role: "user", content: text });
    const reply = relay.reply();
    const stream = anthropic.messages.stream({ model, system, tools: anthropicTools(ui), messages: history });
    stream.on("text", (delta) => (reply.stopped ? stream.abort() : reply.write(delta)));
    const message = await stream.finalMessage().catch(() => null); // aborted when the caller cut in
    reply.end();
    // What the caller heard, if they already cut in; otherwise what was said, corrected later by keepHeard.
    const entry = { role: "assistant", content: reply.heard ?? reply.text };
    if (entry.content) history.push(entry);
    entries.set(reply, entry);
    // Tool calls: run them, text the link, and let the model say it's on its way.
    for (const block of message?.content ?? []) {
      if (block.type !== "tool_use") continue;
      const { result, run } = await anthropicToolResult(ui, block, who);
      if (run.ok && !run.silent && who.subject.startsWith("tel:")) {
        await sendSms(credentials, { to: who.subject.slice(4), from: TWILIO_NUMBER, body: `${run.summary} ${run.link.url}` });
      }
      // ...push the tool_use turn and `result` as in any manual loop, and stream the next reply the same way.
    }
  }
});
```

With `deliverLinks: "sms"` the model reads that the link is on its way by text message, and never sees the URL, so it can't read one out.

## When the screen talks back

The caller attaches the invoice while you talk, and the agent says so on the call: that's what makes the screen and the voice one conversation. `speakScreenEvents` does it. An event that wakes the agent (`wake: true`, an error, an abandon) runs your `turn` inside `ui.turn`, like a woken turn in a chat, and what it returns is said on the call:

```ts
import { STAY_SILENT } from "@ui-calling/core";
import { speakScreenEvents } from "@ui-calling/twilio/voice";

// In onSetup, once you know the call:
const screen = speakScreenEvents(ui, relay, {
  conversationId: setup.callSid,
  turn: async (woken) => {
    const { prompt, who } = woken;
    // `prompt` is formatEventsForAgent(events, { woken: true, channel: "voice" }): one or two sentences to say.
    const turn = { role: "user", content: prompt };
    const tools = anthropicTools(ui, undefined, { woken: true });
    const messages = [...history, turn];
    const message = await anthropic.messages.create({ model, system, tools, messages, max_tokens: 300 });
    // Into the history once the model answered: if the call throws, these events come back in a later turn.
    history.push(turn);
    // stay_silent: say nothing. (Run it with anthropicToolResult(ui, block, who) if you count silent wakes.)
    if (message.content.some((b) => b.type === "tool_use" && b.name === STAY_SILENT)) return;
    const text = message.content.flatMap((b) => (b.type === "text" ? [b.text] : [])).join(" ");
    const entry = { role: "assistant", content: text };
    if (text) history.push(entry), entries.set(woken, entry);
    return text;
  },
  // The caller cut into the comment while it played: keep what they heard of it, as for a reply.
  onInterrupt: (heard, woken) => keepHeard(woken, heard),
});
ws.on("close", () => (screen.stop(), relay.close()));
```

`answer()` above already runs in `ui.turn`, so a tap and a question never write to the history at once: a tap while the model answers waits for that answer.

Events that don't wake the agent (opening the link, leaving it, coming back, a step without `wake`) reach it only with the next woken turn, so when the caller asks "I have it open, do you see it?" the agent doesn't know yet. Give the caller's own turn what happened on the screen since the agent last looked: prepend `await screen.unseen()` to their prompt in `answer()`.

```ts
const events = await screen.unseen(); // "" when nothing new
history.push({ role: "user", content: events ? `${events}\n\n${text}` : text });
```

It's every event the agent hasn't read yet, as `formatEventsForAgent(events, { channel: "voice" })`, and it shares the cursor with the woken turns, so none is read twice or skipped: one a woken turn already read (leaving and coming back included) isn't returned again, and a tap the caller's turn read first doesn't wake a turn of its own afterwards, so it gets no spoken comment and no `reply.delivered` trace: the caller's turn answers it. A woken turn whose model call throws leaves its events unread. Events from before the call stay out. Check: `scripts/test-twilio.ts`, "speakScreenEvents unseen()".

**Photos.** When the caller photographs an invoice on the screen (an event with `files`, recipe `file-upload`), the woken turn's `content()` gives the events with the image: `ui.agentContent(events, { woken: true, channel: "voice" })`, built when you call it, so a turn that only reads `prompt` loads no file. Send it to a model that takes images, and put it in your history instead of `prompt`, never both. After the image, the guidance asks for one or two sentences on what matters in it ("I can see the 49.90 charge twice"), never reading the document aloud. The caller's own turns get the same with `unseenContent()` instead of `unseen()`, one or the other per turn since they share the cursor. It ends with the same line when it carries an image: their turn often takes the photo first (they tap send while still talking), and then no woken turn runs.

```ts
import { anthropicContent, anthropicDropOldImages } from "@ui-calling/anthropic";

turn: async ({ content, who }) => {
  const turn = { role: "user", content: anthropicContent(await content()) }; // in place of `prompt`
  // …the model call and history as above. Once the agent has commented the photo, stop resending it:
  history.splice(0, Infinity, ...anthropicDropOldImages(history, { keep: 0 }));
  return text;
},
// The caller's turn, in place of unseen():
const parts = await screen.unseenContent(); // [] when nothing new
history.push({ role: "user", content: [...anthropicContent(parts), { type: "text", text }] });
// …and after the model answered: history.splice(0, Infinity, ...anthropicDropOldImages(history, { keep: 0 }));
```

Drop the images once the agent has answered: every request resends the whole history, and with the default `keep` the newest photo goes along with each later turn, about 1–2 s of model time each on a call. With `keep: 0` each becomes a short note, after its label, and the agent's own words about it stay. A batch without files doesn't read the store: `content()` is then `prompt` as one text part. A PDF isn't shown to the model: its event line says the agent can't see it, so prefer `content()` even with a text-only model (`speakScreenEvents(…, { images: false })` describes every file as text; `maxImages` caps them, default 4). An upload the screen refused (wrong type, too large) never wakes the call; the caller's next turn reads it. An image adds about 1–2 s of model time before the comment, which goes out at the end of a sentence like any other. Check: `scripts/test-twilio.ts`, "speakScreenEvents photo".

Opening the link doesn't wake the agent by default: in a chat the screen speaks for itself. On a call the caller may wait in silence, or ask "do you see I have it open?". Pass `wakeOnOpen: true` and the first `opened` of each link runs a turn too, with the same rules as a tap (it waits for the caller, one turn at a time), except that it never preempts: the caller usually opens the link while the agent is still explaining, so the line waits for the end of that reply. When nothing else happened on the screen yet, the prompt tells the agent the caller just opened it: it says one short line ("I see you have it open: start with the invoice") or calls `stay_silent`. Coming back to the screen (`returned`) or leaving it never wakes it, and a link opens once, so it adds at most one turn per link. `createUiCalling({ wakeOnOpen: true })` does the same for every channel, this call included (recipe `know-the-screen-is-open`). Check: `scripts/test-twilio.ts`, "speakScreenEvents wakeOnOpen".

When the comment goes out:

- **The caller is speaking:** it waits. Twilio drops text sent while they speak, without a word.
- **The agent's reply is playing:** the model stops (`reply.stopped`, so a stream still running aborts), the sentences it hadn't sent are dropped, and the comment plays after the ones Twilio already has: the sentence playing and at most one more, whole. `onPreempted(heard, reply)` says what the caller will have heard: `keepHeard` corrects the history, as after an interrupt. It comes at once, while those sentences still play; if the caller cuts into them, `onInterrupt` follows for the same reply with what they really heard, and `keepHeard` corrects it again. Pass `preempt: false` to wait until the agent has finished instead.
- **The reply hasn't started playing** (the model is still writing it), **or answers something the caller said after the tap:** it goes first, then the comment. After the caller speaks, the comment waits `answerWaitMs` (1.5 s) for their prompt and, once it has come, for your `reply()`, so it never jumps in before the answer. That holds for a comment Twilio dropped because they cut in, too.
- **A second comment** waits behind the first rather than replacing it.
- **The caller cuts in just after it was sent:** Twilio drops it with the rest, and it goes again once they're done.
- **The caller cuts into it while it plays:** `onInterrupt(heard, woken)` says what they heard of it, after `onSpoken` too, and `keepHeard` corrects the entry. A reply queued behind it (or still being written) won't play: the relay's `onInterrupt` comes for it with `""`, and `keepHeard` drops it. Check: `scripts/test-twilio.ts`, "speakScreenEvents onInterrupt".

How: Twilio can't replace part of a message at a sentence end. A `preemptible` message is cut about 120 ms after the next one arrives, mid-word. So nothing is sent preemptible, and the relay paces the reply instead: Twilio gets about 2.5 s of its audio (estimated from the text, and from `tokensPlayed` reports, on by default in `conversationRelayTwiml`, of what has played), and the rest waits on your server. A comment goes in place of what's waiting, so it waits for that and the sentence it ends in. The pacing costs nothing between sentences: the next is already at Twilio. Reports can come late (up to 2 s after the audio, since one also carries the start of the next sentence) or stall for seconds; the clock keeps the estimate going, and the next report puts it back on the real audio. Without reports on the call, all of the reply goes at once and the comment follows it. `relay.say(text, { preempt: true })` does the same for text you write yourself.

`aheadMs` (an option of `conversationRelay`, default 2500) changes how much. Don't go much below 2500: text to speech needs about 2 s from receiving a sentence before it can play all of it. With less, a call played the sentence's first word, then stopped for up to 1.7 s while it made the rest. The estimate is tuned to Twilio's Spanish voice; for a much slower or faster one, `aheadSentences: 2` keeps two sentences at Twilio instead, whatever their length (a comment can then wait for two long ones; 1 clipped sentence starts on a call). Pass one or the other, once per relay. A comment also stops a reply that ended but still has sentences waiting here; a newer reply that hasn't started playing goes before it.

**A turn's first words.** At the start of a turn Twilio has nothing to play, and its text to speech splits at a
comma: "Vale, veinte euros de más…" played "Vale," at once, then stopped for 0.35–1.7 s on real calls while it made
the rest. `joinOpener: true` (an option of `conversationRelay`, off by default while a blind call test compares it)
drops the comma after an opening one or two words, only in the first sentence sent while nothing of ours is playing
or queued at Twilio. The clause is made in one go: no gap, but the first audio comes 0.7–2 s later (estimated from
the recorded call). So it only joins when the clause after the opener has at most 10 words (`{ maxWords }` changes
it), and never after an opener ending in a number ("12, 13 y 14") or one whose word comes again next ("No, no te…").
It goes by word count and punctuation, not a word list: it works in languages that use the ASCII comma and leaves
other scripts alone. `reply.text` keeps the model's comma; keep it in your history when nothing was cut. `onOpener`
reports each turn that starts with an opener, joined or not (also with the option off), with the clause's length:
log it next to when the turn's audio started.

A newer `reply()` while the previous one still plays (the follow-up after a tool call) queues behind it, so the agent never cuts its own sentence.

The prompt for the voice turn differs from the chat one: in a chat, a success the screen already showed gets `stay_silent`; on a call the caller waits in silence, so hearing the agent notice what they did is the point. It asks for words to be spoken: no URLs, lists or IDs. What `turn` returns is also cleaned (`cleanReply`, markdown removed) before it's said.

**Latency.** Each comment sends `reply.delivered` to `onTrace`, for the event that woke it: `ms` from the tap to the voice, split into `turnMs` (your model), `waitMs` (waiting for a moment to speak) and `audioMs` (Twilio's text to speech, about 310–410 ms). With `otelTrace()` it's a span, `ui-calling reply <type>`, in the trace the link started in. `onSpoken` gets the same numbers.

## Check it

```bash
npx tsx -C ui-calling-source scripts/test-twilio.ts
```

It plays Twilio's side of a call as real calls did: segments split at commas and sentence ends, reported as they end, messages queued behind each other, the `tokensPlayed` strings from a real call, and a timed run that measures the silence between sentences. The caller speaks while a screen event waits, a tap replaces the rest of the agent's reply at the end of a sentence, the agent is cut off mid-sentence, and a fake REST API takes the SMS.

On a real call, log the time from the last `prompt` to the next `agentSpeaking: on`. Under 1.5 s feels like a conversation.

## What went wrong when we built it

- **The model apologised after every interruption.** The heard text ended in "…", which reads like a dropped line. `heardText` ends it with " —", and the prompt says an interruption is normal.
- **Sentences arrived glued together.** `utteranceUntilInterrupt` joins what was played ("el importe.Se lo"); `heardText` puts the spaces back.
- **Latency.** The larger models took over 2 s to the first word with thinking on. A fast model with thinking off and low effort, streamed sentence by sentence, got about 1 s.
- **Backchannel.** An "ok, ok" while the agent spoke cut it off. `conversationRelayTwiml` turns on Twilio's `ignoreBackchannel`; on a recorded call, five nods in Spanish during the greeting no longer stopped it. Pass `interruptSensitivity: "medium"` or `"low"` if callers still cut it off too easily.
- **`preemptible` cuts mid-word.** A message sent while a preemptible one plays cuts it about 120 ms later, wherever it is: "…un comentario de —", then the comment. Waiting for a report to time it doesn't help, since a report comes only after its segment has played. The relay sends nothing preemptible and paces the reply instead (above).
- **`tokensPlayed` reports segments, not sentences.** "Frase uno:", then " hoy… pantalla.Frase dos:": Twilio joins tokens exactly as sent and, with no space after the period, didn't split there. `reply()` sends each sentence with a trailing space, and the relay follows the reports through the text it sent, comparing letters only.
- **Pacing on an estimate ran ahead of the audio.** Reports come up to 2 s late, and a sentence with commas took 6.8 s where 60 ms a letter gave 4.1 s, so an estimate let a third sentence go and then threw the late report away. The estimate now only keeps Twilio fed, counts pauses, and reports are always matched where the last one left off. `scripts/test-twilio.ts` replays that call's reports at their real times.
- **`agentSpeaking` stays "on" while messages play back to back.** It goes "off" only once Twilio has nothing left, so don't wait for it to send what comes next: with nothing preemptible, Twilio queues it.
- **Text sent while the caller speaks is dropped**, even during a "vale" that doesn't interrupt. The relay holds sentences and comments until they're done.
- **Echo filtering ate real answers.** With `echoPromptFiltering` on, "¿no sabes lo que ha pasado?" said over the agent's "no tengo acceso… a lo que haya pasado" was dropped as echo: the agent talked on and never heard it. A phone on speaker recorded no echo at all (phones cancel their own), so it stays off; turn it on only if your callers' devices do echo.

## Watch out

- **Validate the WebSocket too.** The handshake carries `X-Twilio-Signature` for the `wss://` URL: check it with no params and close the socket if it fails, or anyone can talk to your agent for free.
- **SMS needs the country enabled.** Twilio refuses with code 21408 (`TwilioError.code`) until you enable it under Messaging Geographic Permissions, and texting US phones from a US number needs A2P 10DLC registration first. Tell the agent when the SMS fails so it doesn't promise a link that never comes.
- **A withheld number has nowhere to send the link.** `callSubject` falls back to `call:<CallSid>`; give the agent another way (spell a short code, or a callback).

## In the ui-calling repo

Not in the package; for reading if you have the repo.

- The helpers: [`voice.ts`](../../../packages/twilio/src/voice.ts), [`sms.ts`](../../../packages/twilio/src/sms.ts), [`index.ts`](../../../packages/twilio/src/index.ts)
- The simulated call: [`test-twilio.ts`](../../../scripts/test-twilio.ts)
