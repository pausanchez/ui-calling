# Plan for failure before launch

Use it before you ship a screen that an agent opens. It works as a one-page plan for the product spec: what counts as success, what happens when the user stops or a system is down, what the agent must never do, the limits, and how you roll it out. The first half is for the person who owns the product and needs no code. The second half is for whoever builds it (a developer or a coding agent): which setting, event or test covers each line.

Full example: the demo's return screen (`order_return`), whose plan is checked by `apps/demo/server/plan-check.ts`.

## For the product owner

You don't need to read code for this part. A *screen* is the page the agent sends as a link in the chat, a return form for example. An *event* is something the user did on it, which the agent can read: opened it, chose the items, submitted it, left it halfway.

### What ui-calling does, and what you decide

| Topic | What ui-calling does | What you decide |
|---|---|---|
| **Success** | Records each step the user takes on the screen, the outcome, where they stopped and why something failed. Tests can play all of it without a browser | What counts as success, and the share of screens that should reach it |
| **When things go wrong** | Tells the agent when an action fails, saying which system failed and whether trying again can help. If you set a waiting time, it tells the agent once when the user stops partway, naming the step | What the agent says in each case, and when a person takes over |
| **Limits on the agent** | Risky actions can be made to happen only when the user taps them on the screen, with the real data in front of them (as long as the agent has no other way to do them). It can ask for a PIN before showing anything, hide codes from the agent, and make links expire | Which actions need a screen, what the agent must never see, and the topics and tone (those go in the agent's instructions) |
| **Cost and speed** | Times every action on the screen, caps how often one link can make the agent reply, and tells your team each time it woke the agent for nothing | The budget, and the longest a user should wait for a reply |
| **Rollout** | Lets the team offer or refuse each screen per conversation, from your feature flag | The percentages, and what makes you switch it off |

### What it doesn't do

- **It doesn't grade the agent.** No model evaluations, no confidence score, no handover to a person: if you want one, your team builds it.
- **It doesn't count tokens or money.** That comes from the agent's own traces and the model provider's bill.
- **It doesn't split traffic.** Your feature flag picks the percentage. And switching a screen off stops new links only: links already sent keep working until they expire.
- **It doesn't notice when the model is wrong**, like opening the wrong screen or saying something false. A screen limits the damage: the user sees the real data and confirms on it.

### The template

Copy it into your spec and fill in every line. "Not needed" is a fine answer, as long as it's written down.

```text
Screen: ____________ (what the user does on it, in one sentence)

SUCCESS
  Success is when: ____________ (the step that means the user finished)
  Target: __ % of the screens opened reach it

WHEN THINGS GO WRONG
  If the user stops partway: wait __ minutes, then the agent ____________ (or: nothing)
  If ____________ (a system behind the screen) is down: the agent says ____________
  A person takes over when: ____________ (or: never)

LIMITS ON THE AGENT
  The agent must never: ____________
  Only the user can do, on the screen: ____________
  The agent must not see: ____________ (codes, ID numbers…; or: nothing)
  Ask for a PIN or a code first: yes / no
  The link stops working after: __ minutes

COST AND SPEED
  Each tap on the screen answers in under: __ seconds
  One link may wake the agent at most __ times a minute
  Budget: ____________ per conversation (your team measures it)

ROLLOUT
  Steps: __ % → __ % → 100 % of conversations
  Switch it off when: ____________
  Who switches it off: ____________
```

### Example: the return screen

The demo's return screen: the customer picks what to return, gives a reason, adds photos if it's damaged, chooses a refund and a courier pickup, and submits. **The numbers are invented** for the example: pick your own.

```text
Screen: order_return (return a delivered order, step by step)

SUCCESS
  Success is when: the return is submitted (return_submitted)
  Target: 70 % of the screens opened reach it

WHEN THINGS GO WRONG
  If the user stops partway: wait 15 minutes, then the agent writes once, naming the step they stopped at
  If the courier's system is down: the agent says it didn't go through, that what they filled in is saved,
    and that they can try again from the same page. It never says the return was filed
  A person takes over when: never, in the demo (no handover yet)

LIMITS ON THE AGENT
  The agent must never: say a return is filed without its reference (R-…)
  Only the user can do, on the screen: submit the return
  The agent must not see: nothing to hide on this screen
  Ask for a PIN or a code first: no (the chat is already linked to the customer)
  The link stops working after: 60 minutes

COST AND SPEED
  Each tap on the screen answers in under: 2 seconds
  One link may wake the agent at most 2 times a minute
  Budget: set by the team from the agent's traces

ROLLOUT
  Steps: 1 % → 10 % → 100 % of conversations
  Switch it off when: more than 5 % of actions fail because of our systems
  Who switches it off: the on-call engineer, with the feature flag
```

## For the coding agent

Each line of the plan maps to an option of `createUiCalling`, a contract field, an event the agent reads, or a line in the system prompt. Some are your team's job: the table says so. In the demo the scripted agent plays the model: its words are the `SCRIPT` strings in `server/agent.ts`, chosen in `scriptedReply` and `scriptedFollowUp`, while Claude's come from `SYSTEM_PROMPT` in the same file. So the checks prove what ui-calling and the demo's code do, not what a real model says.

### Each line, in code

| Line | Where it lives | Checked by |
|---|---|---|
| Success is when | The finishing event has `wake: true` in the contract (`return_submitted`); every other step is quiet. `onEvent` gets every event with its `sessionId` and `surface`: count sessions with `opened` and with the finishing event in your analytics | Yours: the share is a query on your data |
| If the user stops partway | `abandonAfterMs: 15 * 60_000` in `createUiCalling` (or the contract's own `abandonAfterMs`). The agent gets one `abandoned` event per link, with `payload.lastStep`. What it says: a system prompt line ([`follow-up-abandoned`](follow-up-abandoned.md)) | `plan-check.ts`: no nudge at 14 minutes, one at 16, still one at 45 |
| If a system is down | When an action fails, the handler throws `new SurfaceError("carrier_unavailable", "…", { retryable: true })`, listed in the event's `reasons`. When the screen can't load, `resolve` throws it (`payload.source` `"load"`); when only part of it can't, `ctx.reportError` (`"partial"`), as the return does for pickup slots. The agent gets an `error` event ("Attempted: …"), woken once per code per link (`wakeOnError`, default on). What it says: a system prompt line ([`third-party-failures`](third-party-failures.md)) | `plan-check.ts`: two failed submits, one wake, the draft kept, no "Done" |
| A person takes over | Not in ui-calling. The agent knows it failed; handing over is your code | Yours |
| The agent must never | A system prompt line: confirm only with the reference the event's `→ screen now shows` line gives. The outcome comes from the handler, never from the model | `plan-check.ts` with the scripted agent; for a real model, an evaluation of your own |
| Only the user can do | The action is an event on the screen (`return_submitted`), run by your handler. The agent has no tool that files a return | The contract: there's no such tool |
| Charged or booked once | `once: true` on the finishing event (`return_submitted`): a second tap, a reload or another tab on that link gets `repeat: true` and runs nothing. Send `ctx.operationKey` as the carrier's or payment API's idempotency key, because a handler that threw runs again on the next send, with the same key | `scripts/test-guarantees.ts`: `…: once: …` on every store |
| The agent must not see | `redact: ["code"]` on the event (never stored or shown), or `secret` on the contract's data fields | `scripts/test-runtime.ts` |
| PIN or code first | `verify: true` on the contract and a `verifier` in `createUiCalling` ([`verify-before-showing`](verify-before-showing.md)). The PIN goes to the verifier, never into an event, so the agent never sees it. Too many wrong ones lock the link and wake the agent with `verification_locked` | `smoke.ts` (the shift picker) |
| The link stops working | `ttlSeconds` (default 3600) on the contract, or in `createUiCalling` for every screen. After it, the screen gets 410 `expired`. Data is resolved for `ctx.subject` only | `scripts/test-runtime.ts` |
| Each tap answers in under | `onTrace`: the `handler.finished` step has `ms` for every action. Alert on it in your monitoring ([`trace-an-interaction`](trace-an-interaction.md)) | Yours: the alert |
| Wakes per link per minute | `maxWakesPerMinute: 2` (default 6). Past it, events are recorded quietly. It's one setting for every screen (pick the lowest your plans ask for), and it counts the contract's `wake: true` events only: errors wake once per code, `wakeOnOpen` and the abandon once per link, on top | `scripts/test-runtime.ts` ("the third this minute is recorded quietly") |
| Budget | Not in ui-calling: tokens come from the agent's traces. `onSilentWake` counts woken turns that ended in `stay_silent`, the ones that cost tokens and said nothing | Yours |
| Rollout steps | Your feature flag picks the conversations. Pass the result as `filter` to the run helper (`ui.runTool`, `anthropicToolResult`…), and to the tool list too as long as it can't change mid-conversation (below) | `plan-check.ts`: switched off, the call is refused and an earlier link still works |
| Switch it off when | Count failures from `onTrace` (`event.failed` with `kind` `upstream`, when the handler threw: a `SurfaceError` that isn't `refused`, or any unexpected error; or `infrastructure`, when ui-calling itself failed, the store for example; `refused` and `validation` are the user's, `link` an old link) or the `error` events `onEvent` receives. The threshold and the switch are yours | Yours: the alert |

### Rollout without confusing the model

ui-calling doesn't split traffic: your flag does, per conversation, never per turn. A conversation that changes buckets halfway sees the tool come and go.

```ts
import { createHash } from "node:crypto";

// Your feature flags: the percentage (1, then 10, then 100) and the switch-off (true refuses new links at once).
const percent = await flags.get("return_screen_percent");
const killed = await flags.get("return_screen_off");
// Decide once, when the conversation starts, and keep it with the conversation. One that starts while the screen
// is switched off stays without it, even after you switch it back on.
convo.returnsOn ??= !killed && createHash("sha256").update(convo.id).digest().readUInt32BE(0) % 100 < percent;

const offered = (name: string) => name !== "show_order_return" || convo.returnsOn;    // the same all conversation
const allowed = (name: string) => offered(name) && !(killed && name === "show_order_return");

const reply = await client.messages.create({ model, max_tokens, system, messages, tools: anthropicTools(ui, offered, { woken }) });
// …then, for each tool_use block in the reply:
const { result, run } = await anthropicToolResult(ui, block, { conversationId, subject, woken }, allowed);
```

- **The tool list stays the same for the whole conversation.** Claude models with preserved thinking (Opus 5.5, Sonnet 5.5, Haiku 5.5, Fable 5.x) reject or drop earlier reasoning when the tool list changes mid-conversation (GUIDE.md, "A woken turn may say nothing"). That's why the bucket is stored, and why the switch-off goes only to the run helper: the model may still call the tool, gets "isn't available here", and says so. New conversations after the switch-off don't get it in the list at all.
- **Switching off doesn't close links already sent.** They open and take actions until `ttlSeconds` ends, and their events still reach the agent. To stop those too, remove the surface from `surfaces` in a deploy, not a flag. That also takes the tool out of every conversation's list, the change the point above warns about. Its links then answer 502 "isn't available on this server yet" (retryable, `surface_unavailable`) for 15 minutes after they were created, in case the deploy is still rolling out, and 410 (`surface_removed`) after that.
- The demo does the switch-off only: `returnsOff` in `server/failures.ts`, read by `offeredTo` in `server/agent.ts`, the same filter for the scripted agent and Claude.

### From a filled-in plan to code and tests

Given a plan in the template above:

1. **Contract.** The finishing event gets `wake: true`, every other step stays quiet. Each failure the plan names gets a `SurfaceError` code, listed in that event's `reasons`. What the agent must not see goes in `redact` or `secret`; a PIN is `verify: true`; the link's lifetime is `ttlSeconds`.
2. **Runtime.** `abandonAfterMs` and `maxWakesPerMinute` from the plan; `onTrace` to your monitoring for the speed and failure alerts; `onSilentWake` to count silent wakes.
3. **Agent.** One system prompt line per "the agent says" and "the agent must never". The rollout filter as above.
4. **Tests, one per line that ui-calling enforces,** in-process with no browser, like `plan-check.ts`: the finishing event wakes the agent and the others don't; a partial screen is abandoned once, after the plan's minutes and not before (move `Date.now` and call `ui.sweep()`); each failure returns its `reason` and wakes the agent once; with the flag off the call is refused (`unknown_surface`) and an earlier link still opens.
5. **Everything else** (the target share, the budget, the handover, the switch-off threshold, what a real model says) is a dashboard, an alert or an evaluation: list it for the team, it isn't a ui-calling test.

## Watch out

- **The plan's numbers aren't defaults.** `abandonAfterMs` is off until you set it, `maxWakesPerMinute` is 6 and links last an hour. The demo uses 90 seconds for abandon so you can watch it; `plan-check.ts` runs it with the plan's 15 minutes.
- **On a screen with a PIN, `opened` comes after the PIN.** The screen sends it once the data loads, so the abandon timer starts there: a user who never types the PIN is never "stopped partway". A test sends `opened` after verifying, or gets a 403.
- **A screen people only read needs no nudge.** Set `abandonAfterMs: false` on its contract (a rota, an order's status), whatever the runtime's value.
- **A woken turn without `stay_silent` always writes.** Offer it (`woken` on every turn), or every wake costs a message the user may not want.
- **Try each state on the real screen before launch.** `npx ui-calling link <screen> --state expired`, `--state completed`, `--fail <reason> --refused` and `--fail <event>:<reason> --retryable` open the screen in each state without changing your code; the `appointment` block's check in `test-cli.mjs` runs all four.
- **A refusal isn't a failure.** A full pickup slot (`refused: true`) is the user's to fix on the screen: it doesn't wake the agent and doesn't count against the switch-off threshold.

## In the ui-calling repo

Not in the package: these are files in the ui-calling repo, for reading. The links work on GitHub, and `npx ui-calling guide <recipe>` prints them as GitHub URLs.

- The plan's checks: [`plan-check.ts`](../../../apps/demo/server/plan-check.ts) (abandon after 15 minutes, the courier down, the screen switched off), run by `npm test`
- The switch-off: `returnsOff` in [`failures.ts`](../../../apps/demo/server/failures.ts), `offeredTo` in [`agent.ts`](../../../apps/demo/server/agent.ts), and its checkbox in [`chat.tsx`](../../../apps/demo/src/chat.tsx)
- The failures and their codes: [`order-return.server.ts`](../../../apps/demo/server/order-return.server.ts) and [`order-return.surface.ts`](../../../apps/demo/src/components/ui-calling/order-return.surface.ts)
- The system prompt lines (references, failures, abandons): `SYSTEM_PROMPT` in [`agent.ts`](../../../apps/demo/server/agent.ts)
- Abandon and wake limits in the runtime's own tests: [`test-runtime.ts`](../../../scripts/test-runtime.ts); the filter refusing a tool the model wasn't offered, in every adapter: [`test-adapters.ts`](../../../scripts/test-adapters.ts)
