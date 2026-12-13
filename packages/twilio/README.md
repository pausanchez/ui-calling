# @ui-calling/twilio

A voice agent on Twilio opens ui-calling screens the way a chat agent does. The caller gets the link by SMS while the agent keeps talking. What they do on the screen comes back to the agent, and the agent says it out loud: after the caller stops talking, and in place of the rest of its own reply if it was speaking (`speakScreenEvents`).

No Twilio SDK: the REST calls are plain `fetch`. Its only dependency is `@ui-calling/core`.

## When to use it

- Your agent answers the phone with [ConversationRelay](https://www.twilio.com/docs/voice/conversationrelay), and some things are easier on a screen: attaching an invoice, choosing a slot, checking an address.
- You want the call to follow what happens on that screen without making the caller read anything out.

Your model adapter stays the same: `@ui-calling/anthropic`, `/openai`, `/ai-sdk` or any other.

## Use it

```bash
npm install @ui-calling/twilio
```

| Entry | What |
|---|---|
| `@ui-calling/twilio/voice` | `conversationRelay()` takes turns on a call: `reply()` streams the answer sentence by sentence; `say()` speaks unprompted, never over the caller and queued behind the agent's reply, or with `preempt` in place of what the reply hadn't said yet, never mid-sentence; after an interrupt or a preempt, `heard` is what the caller actually heard (`onInterrupt`/`onPreempted` to correct your history, `onInterrupt("", reply)` for a reply that won't play). `speakScreenEvents()` turns screen events into spoken comments (its `onInterrupt(heard, turn)` corrects a comment the caller cut into), and its `unseen()` gives the caller's own turns the events the agent hasn't read yet. Also `conversationRelayTwiml()`, `callSubject()`, `heardText()`, and `startCall()` to call someone: it rings `ringSeconds` (20) before giving up, before most carriers' voicemail picks up, and with `machineDetection` your webhook reads `answeredBy()` and answers a voicemail with `machineTwiml()` instead of the agent |
| `@ui-calling/twilio/sms` | `sendSms()`: the screen's link, to the caller's phone |
| `@ui-calling/twilio` | `validateTwilioSignature()` for webhooks and the WebSocket, `phoneSubject()`, `TwilioError`, and the `TwilioCredentials` type (API key or Auth Token) |
| `@ui-calling/twilio/testing` | `simulateCall()`: Twilio's side of a call against your server (the signed webhook, the WebSocket, the caller's turns, the audio played back), and `fakeTwilioApi()` for `sendSms`'s and `startCall`'s `{ fetch }`, which plays each placed call's outcome (a person, a voicemail, no answer). Check your agent with no phone, no account and no network |

```ts
const ui = createUiCalling({ surfaces, baseUrl, store, deliverLinks: "sms" });

wss.on("connection", (ws) => {
  const relay = conversationRelay({
    send: (json) => ws.send(json),
    onPrompt: async (text) => {
      const reply = relay.reply();
      for await (const delta of yourModel(text)) reply.write(delta);
      reply.end();
    },
  });
  ws.on("message", (data) => relay.receive(String(data)));
  ws.on("close", () => relay.close());
});
```

The whole server, with tool calls, the SMS, screen events and a check that runs it on a simulated call without an API key: `npx ui-calling guide voice-agent`. What changes from a chat: the "A phone call" section of `npx ui-calling guide`.

## License

MIT
