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
  let who;
  const relay = conversationRelay({
    send: (json) => ws.send(json),
    onSetup: (setup) => (who = { conversationId: setup.callSid, subject: callSubject(setup) }),
    onPrompt: (text) => answer(text),
  });
  ws.on("message", (data) => relay.receive(String(data)));
  ws.on("close", () => relay.close());

  async function answer(text) {
    history.push({ role: "user", content: text });
    const reply = relay.reply();
    const stream = anthropic.messages.stream({ model, system, tools: anthropicTools(ui), messages: history });
    stream.on("text", (delta) => (reply.stopped ? stream.abort() : reply.write(delta)));
    const message = await stream.finalMessage().catch(() => null); // aborted when the caller cut in
    reply.end();
    // Keep what the caller heard: after an interrupt that's `reply.heard`, not what the model wrote.
    const said = reply.stopped ? reply.heard : reply.text;
    if (said) history.push({ role: "assistant", content: said });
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

An event from the screen (the caller attached the invoice) reaches the agent like in a chat (`ui.onEvent`, `formatEventsForAgent`). What's different is when it may speak: never over the caller, and never over its own reply. `relay.say(text)` waits for that:

```ts
ui.onEvent(async (e) => {
  if (!e.wake || e.conversationId !== who.conversationId) return;
  const text = await runWokenTurn(e); // your model, with the events; may decide to stay silent
  if (text) await relay.say(text);
});
```

`say` goes out once both sides have been quiet for `quietMs` (400 ms by default, longer than the gap between two sentences). `say(text, { cutIn: true })` interrupts instead, for something that can't wait.

## Check it

```bash
npx tsx -C ui-calling-source scripts/test-twilio.ts
```

It plays Twilio's side of a call: the caller speaks while a screen event waits, the agent is cut off mid-sentence, Twilio joins the heard sentences without a space, and a fake REST API takes the SMS.

On a real call, log the time from the last `prompt` to the next `agentSpeaking: on`. Under 1.5 s feels like a conversation.

## What went wrong when we built it

- **The model apologised after every interruption.** The heard text ended in "…", which reads like a dropped line. `heardText` ends it with " —", and the prompt says an interruption is normal.
- **Sentences arrived glued together.** `utteranceUntilInterrupt` joins what was played ("el importe.Se lo"); `heardText` puts the spaces back.
- **Latency.** The larger models took over 2 s to the first word with thinking on. A fast model with thinking off and low effort, streamed sentence by sentence, got about 1 s.
- **Backchannel.** An "ok, ok" while the agent spoke cut it off. `conversationRelayTwiml` turns on Twilio's `ignoreBackchannel`; on a recorded call, five nods in Spanish during the greeting no longer stopped it. Pass `interruptSensitivity: "medium"` or `"low"` if callers still cut it off too easily.
- **Echo filtering ate real answers.** With `echoPromptFiltering` on, "¿no sabes lo que ha pasado?" said over the agent's "no tengo acceso… a lo que haya pasado" was dropped as echo: the agent talked on and never heard it. A phone on speaker recorded no echo at all (phones cancel their own), so it stays off; turn it on only if your callers' devices do echo.

## Watch out

- **Validate the WebSocket too.** The handshake carries `X-Twilio-Signature` for the `wss://` URL: check it with no params and close the socket if it fails, or anyone can talk to your agent for free.
- **SMS needs the country enabled.** Twilio refuses with code 21408 (`TwilioError.code`) until you enable it under Messaging Geographic Permissions, and texting US phones from a US number needs A2P 10DLC registration first. Tell the agent when the SMS fails so it doesn't promise a link that never comes.
- **A withheld number has nowhere to send the link.** `callSubject` falls back to `call:<CallSid>`; give the agent another way (spell a short code, or a callback).

## In the ui-calling repo

Not in the package; for reading if you have the repo.

- The helpers: [`voice.ts`](../../../packages/twilio/src/voice.ts), [`sms.ts`](../../../packages/twilio/src/sms.ts), [`index.ts`](../../../packages/twilio/src/index.ts)
- The simulated call: [`test-twilio.ts`](../../../scripts/test-twilio.ts)
