# Know when the user has the screen open

Use it when the agent's next move depends on whether the user is looking at the screen: it shouldn't keep saying "open the link", send a reminder, or send the link again once they have it. By default the agent learns about `opened` only on the user's next message; with this it learns at once, and stays silent.

Full example: `wakeOnOpen` in the demo's `server/ui.ts`, and the woken turn in `handleUiEvent` in `server/agent.ts`.

## Setup

Off by default. Turn it on for every channel:

```ts
export const ui = createUiCalling({
  // ...
  wakeOnOpen: true,
});
```

The first `opened` of each link is then recorded with `wake: true`, so `onEvent` runs a woken turn exactly as for a tap (GUIDE.md, "Running the agent on events"). Nothing else changes in your loop.

## What the agent gets

| What the user did | Wakes the agent? | What the woken prompt says |
|---|---|---|
| Opened the link for the first time | Yes, once per link | "They just opened the screen and haven't done anything on it yet: call `stay_silent`" |
| Opened it in a second tab, or came back to it (`returned`) | No | Read on the next turn |
| Left it (`left`) | No | Read on the next turn |
| Opened it and acted before the turn ran (a step, a submit, an error) | The action decides | The usual woken guidance: no "just opened" |
| Opened it while another link took a step that didn't wake the agent (a quiet step, a submit past `maxWakesPerMinute`) | Yes, for the open | "Just opened", then the usual guidance for the other screen: reply if they reported a problem, otherwise `stay_silent` |

The open never counts toward `maxWakesPerMinute`: a link opens once, so it adds at most one turn per link, and a real action right after it still wakes the agent. A load counts as the first open until an `opened` event is stored: if storing it fails, the next load (a reload, opening the link again; the screen doesn't resend it) is recorded as the first `opened`, with its snapshot and its wake. If they acted on the screen before that, it's stored without waking the agent (`payload.late`), since the agent already heard about those actions.

## Prompt

Send the batch with `formatEventsForAgent(events, { woken: true })` and offer `stay_silent` on every turn (`woken` on the adapter, GUIDE.md, "A woken turn may say nothing"). That line tells the model to stay silent on an open: in a chat a message only to say "I see you opened it" is noise. What matters is that the open is now in its history, with what the screen showed (`state`), so its next reply fits what they're looking at.

```ts
ui.onEvent(async (e) => {
  if (!e.wake) return;
  await ui.turn(e.conversationId, async ({ signal }) => {
    const events = await unreadEvents(e.conversationId);           // the cursor, as in GUIDE.md
    // signal: pass it to the model call. It aborts if the turn runs past timeoutMs (3 min) or loses its lease.
    const { text, links } = await runAgent(e.conversationId, formatEventsForAgent(events, { woken: true }), { woken: true, signal });
    // Nothing only when it called stay_silent and opened no screen: a link it opened still needs a message (in their language).
    if ((text || links.length) && !signal.aborted) await sendToUser(e.conversationId, text || "You can continue here:", links);
  });
});
```

Count the opens that ended silent with `ui.onSilentWake`: they're expected here, one per link. If you also want a reply on an open in some flow (say, "start with the invoice"), say so in your system prompt for that surface.

## On a phone call

`speakScreenEvents` (`@ui-calling/twilio/voice`) runs the same woken turn when `createUiCalling`'s `wakeOnOpen` is on, or for one call only with `speakScreenEvents(ui, relay, { wakeOnOpen: true, ... })`. There the prompt asks for one short spoken line that only acknowledges the open instead of silence, and the line never cuts the agent's reply off: it's said only into silence. If the agent is still speaking when it's ready (its reply may end in a question), or the caller is speaking or answering, it's dropped rather than said in the caller's time to answer (`dropOpenLineIfBusy`, on by default), and so it is if the caller speaks before it plays. Your `onInterrupt` gets `""` for a dropped line. See the recipe `voice-agent` (`npx ui-calling guide voice-agent`).

## Watch out

- **One model call per link.** It's cheap, but it's a call: leave it off when the agent has nothing to do differently once the screen is open.
- **Don't reply by default.** A woken turn that writes "I see you opened it" on every link trains users to ignore the agent.
- **Off, the open still reaches the agent**, with the user's next message: the events that didn't wake it go before it (GUIDE.md, "Running the agent on events").

## In the ui-calling repo

Not in the package: these are files in the ui-calling repo, for reading. The links work on GitHub, and `npx ui-calling guide <recipe>` prints them as GitHub URLs.

- Setting: `wakeOnOpen` in [`ui.ts`](../../../apps/demo/server/ui.ts) (`WAKE_ON_OPEN=0` turns it off)
- The woken turn: `handleUiEvent` in [`agent.ts`](../../../apps/demo/server/agent.ts); with it off, `opened` waits in `c.pending` and goes before the user's next message (`handleUserMessage`)
- Proof: "opening the link wakes the agent once, which stays silent" in [`smoke.ts`](../../../apps/demo/server/smoke.ts); "core: wakeOnOpen wakes on a link's first opened only" in [`test-adapters.ts`](../../../scripts/test-adapters.ts); "createUiCalling's wakeOnOpen wakes the call too" and "by default the open's line is dropped while the agent asks a question" in [`test-twilio.ts`](../../../scripts/test-twilio.ts)
