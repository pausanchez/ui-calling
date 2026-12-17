<h1 align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="docs/brand/banner-dark.svg">
    <img src="docs/brand/banner.svg" width="100%" alt="ui-calling: Send a screen from any chat or phone call. Your agent hears what happens on it.">
  </picture>
</h1>

<div align="center">

**[Docs](https://pausanchez.github.io/ui-calling/)** · **[Demo](#try-the-demo)** · **[Recipes](packages/cli/recipes/README.md)** · **[Guide for agents](packages/cli/GUIDE.md)** · **[For product owners](packages/cli/recipes/plan-for-failure.md)**

[![npm (preview)](https://img.shields.io/npm/v/@ui-calling/core/next?label=npm%20%28preview%29&color=00785f&labelColor=10201a)](https://www.npmjs.com/package/@ui-calling/core) [![CI](https://img.shields.io/github/actions/workflow/status/pausanchez/ui-calling/ci.yml?branch=main&label=CI&labelColor=10201a)](https://github.com/pausanchez/ui-calling/actions/workflows/ci.yml) [![License: MIT](https://img.shields.io/badge/license-MIT-00785f?labelColor=10201a)](LICENSE) [![Contract: frozen](https://img.shields.io/badge/contract-frozen-00785f?labelColor=10201a)](#whats-stable)

</div>

<p align="center"><img src="docs/demo.gif" width="100%" alt="The whole loop in the demo: a customer asks to return a cracked blender, the agent sends a link, they get two steps into the return screen and leave; the abandon wakes the agent, which writes first in the chat"></p>

<div align="center">

**Preview** (`0.1.0-preview` on npm). The contract is frozen: until `1.0` it only changes by adding, and a rename or removal comes with a deprecation first ([what's stable](#whats-stable)). [What's guaranteed](docs/guarantees.md) (restarts, retries, crashes, link security, several instances) names the test behind each promise and what isn't covered yet. The rest (blocks, parts, templates, the files `init` writes, the CLI's messages, the experimental packages) may still change. No product runs it with real users yet, and stable waits for that: [what's left](ROADMAP.md#toward-010-stable) · [release notes](https://github.com/pausanchez/ui-calling/releases).

</div>

Built for the conversations that would otherwise be lost: the user who stops halfway, the payment that fails, the slot that disappears.

Your agent is talking to a customer on WhatsApp. To process a return it needs the items, a reason for each, photos and a pickup slot, and chat is bad at all four. So it calls `show_order_return({ order_id })` like any other tool. The customer gets a link and opens a real screen. They pick the items, give a reason, and stop before the photos. Fifteen minutes later the agent reads:

```
08:20:11 [order_return] opened: User opened the screen
08:20:40 [order_return] items_chosen: Step 1 of 5:
         chose items to return: 1× BL-200
08:21:02 [order_return] reasons_given: Step 2 of 5:
         gave reasons: BL-200 damaged ("jar cracked")
08:36:02 [order_return] abandoned: User stopped partway
         without finishing. Last step: Step 2 of 5
```

It writes back in the chat: "Want to send the photos later? Your progress is saved." The link, or a new one once it expires, opens at the photos. (Abandon is opt-in: nothing wakes the agent until you set `abandonAfterMs`.)

That's ui-calling: tool calling lets an agent call your functions, ui-calling lets it call a screen. A screen's link works in any channel (WhatsApp, SMS, email, a web chat, a phone call), and its whole life comes back into the agent's context (opened, left, came back, each action and its outcome, errors, completed, abandoned). It works with Anthropic, OpenAI, the AI SDK, Bedrock, Google's ADK and MCP. Screens are React, copied into your repo; the runtime is a set of npm packages, and it's self-hosted.

**On a phone call too:** with `@ui-calling/twilio`, a voice agent texts the link and hears what the caller does on the screen while they keep talking. [Recipe](packages/cli/recipes/voice-agent.md).

> **Use it when the agent's channel can't, or shouldn't, show the screen the task needs, but can send a link, and the agent has to learn what happened there (progress, errors, an abandon, the outcome) to carry on the conversation.** The screen opens in the browser, outside the chat, and its events come back to the agent, which replies in the channel the user started in.

Most events are just recorded for the agent's next turn. The ones that matter (a finished task, an abandon, a failure) **wake** the agent: they start a turn on their own, so it can write first, as in the return above. When a follow-up wouldn't help, the agent calls the built-in `stay_silent` tool instead of writing, and `ui.onSilentWake` counts those turns, so you can see which screens wake it for nothing.

<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="docs/brand/loop-dark.svg">
    <img src="docs/brand/loop.svg" width="560" alt="The loop: the agent calls show_order_return({ order_id }) and gets a link, an opaque token bound to this conversation and this user, that expires. The chat shows a Start return button. The user opens it and the server loads only what they may see. Picking items and giving a reason are recorded quietly, step by step. After 15 minutes idle, “User stopped partway… Step 2 of 5” wakes the agent, which writes first: “Want to send the photos later?”">
  </picture>
</p>

## Why ui-calling

Other tools let a bot open screens. ui-calling lets your agent know what happens on them.

- **The agent decides to open a screen,** the way it calls a function, in the middle of any conversation. There's no predesigned flow.
- **Events cover the screen's whole life,** written for the model to read, not one result on close.
- **Users who stall get noticed.** An `abandoned` event wakes the agent and names where they stopped (`abandonAfterMs`); one found a day late is recorded without waking it.
- **Failures are explained, not lost.** When an API is down or the slot is gone, the agent learns what the user tried and why it failed, and can say so in the chat.
- **The agent never answers blind.** `summarize` tells it what the user is looking at.
- **Typed end to end.** One `defineSurface` is the tool schema, the server's validation and the screen's types.
- **No new platform.** It plugs into the agent you have, and the screens are yours: they're copied into your project as source you own and can edit (the way shadcn/ui works). What runs them (the runtime, the routes, `useSurface`) is a dependency you install, `@ui-calling/*`.

## How it compares

| Use | When |
|---|---|
| MCP Apps, or the AI SDK's tool parts | The user is already in a client that renders UI inline: Claude, ChatGPT, your own web chat |
| WhatsApp Flows | A short form whose fields you know in advance; it never leaves WhatsApp |
| LangGraph interrupts, or a durable workflow engine | You need to pause and resume an agent, with no screen of your own |
| **ui-calling** | The user is in a channel that can only carry a link, the screen is your own, and what happens on it (a stall, a failure, partial progress) should change what the agent says next |

They combine: a ui-calling event can resume a paused workflow, and a screen is just a page, so it can also open from a web chat.

## When not to use it

- **A short, fixed form** (a lead, a three-question survey): a native form or reply buttons keep the user in the chat. A link asks them to trust a page.
- **Read-only status:** a text reply is enough. A screen earns its place when the user can act on it.
- **Open-ended support:** the conversation is the interface, and there's no outcome for a screen to report.
- **A quick yes or no:** reply buttons beat opening a page.
- **A channel that can't carry a link:** ui-calling doesn't solve that on its own. Adapt the flow to the channel, or get the screen to the user some other way (an SMS or an email with the link). On a phone call, `@ui-calling/twilio` sends it by SMS.

## What you can build

The fit is a task that is hard in chat (uploads, live availability, a long list, a third-party SDK) and where stalling or failing matters to the follow-up. These five run today, in the demo or as ready-made screens you copy into your project:

| Use case | What the screen does | In this repo |
|---|---|---|
| Returns and exchanges | Items, a reason each, photos, refund and pickup | Demo (`order_return`) |
| Delivery reschedule | Live slots, "that slot is gone", carrier outages | Ready-made: `order-status` |
| Account linking | Verify an email code, link the chat to a customer | Ready-made: `link-account` |
| Shift picking | Open shifts that others may take first; asks for the worker's PIN | Demo (`shift_picker`) |
| Job applications | Four steps with an ID photo, no account needed; a candidate who stops gets a nudge, or a template the next day | Demo (`job_application`) |

A whole app built on these pieces, deployed on Vercel with Supabase and Twilio WhatsApp: [an event concierge](https://github.com/pausanchez/ui-calling-event-concierge) (a ticket behind an SMS code, workshops with limited seats, investor meetings whose abandon the agent follows up), with a README that walks through every part.

The same pieces fit insurance claim intake (the return's steps and photo upload), onboarding paperwork and payslips (`verify: true`), identity verification (abandon at the selfie), appointment booking across locations, and B2B reorders (`quantity-stepper`, `choice-card`).

## Try the demo

**On your phone, nothing to install:** [ui-calling-try.vercel.app](https://ui-calling-try.vercel.app). Ask where your order is, open the screen the agent sends, move the delivery and come back: the agent already knows, and under its reply you see the text it read. Switch on "Carrier down" to watch it hear about an outage. It's a scripted agent with no AI model, and the code is in [`examples/try`](examples/try).

The full demo, with returns, photo uploads, shifts and job applications, runs from a clone, with no API key needed:

```bash
git clone https://github.com/pausanchez/ui-calling && cd ui-calling && npm install
```

```bash
npm run dev
```

Open http://localhost:5173 and ask "¿Dónde está mi pedido?", "The blender arrived cracked, I want to return it" (a five-step return with photo upload), "Are there any shifts open this week?" (PIN `1357`) or "Busco trabajo, ¿tenéis ofertas?" (a job application; switch on "24-hour window closed" to see the next-day template). It's a simulated WhatsApp chat next to an "Under the hood" panel with two tabs:
- **Tool calls** (agent → screen): the tool definitions the model gets, then for each call the params the model passed, what `ui.runTool()` returned, the `tool_result` sent back, and the WhatsApp Cloud API request that would deliver the link.
- **Agent context** (screen → agent): the events coming back from the screen, with what it showed after each one.

**It's the five-minute proof of concept:** a chat, a screen with several steps, a user who stops halfway and gets a nudge, and a link that reopens where they left off. In your own app, `npx ui-calling new <name> --template steps` writes the same kind of screen.

No API key? A scripted agent runs the same loop. Options, resets and running it on a real WhatsApp number: [Getting started](docs/getting-started.md#running-the-demo).

## Get started

Install the packages and the adapter for your agent SDK (here Anthropic's), then set it up in your app and generate your first screen. `init` installs anything else your framework needs (`--no-install` only prints it).

```bash
npm install @ui-calling/core @ui-calling/server @ui-calling/react @ui-calling/sqlite @ui-calling/anthropic ui-calling zod
npx ui-calling init
npx ui-calling new shift-picker
```

New to it? [Five minutes: one screen, one agent](docs/quickstart.md) takes you from an empty Next.js app to an agent that hears what you did on a screen. [Getting started](docs/getting-started.md) has the install command, the words the API uses, what `init` writes for Next.js, Vite, React Router and Express, the packages, and the three primitives (contract, implementation, screen). [GUIDE.md](packages/cli/GUIDE.md) has the patterns and rules, written so coding agents can follow them too.

## Errors reach the agent too

- When something behind the screen fails (an API down when the page loads, a timeout on an action, a crash in the browser), the agent gets an `error` event that says what the user tried. It never claims an action happened.
- The first error with each code wakes the agent, so it can say so in the chat; retries are recorded quietly.
- The user sees a generic message in their language, and raw error messages, which can carry secrets, stay in your server's log.

Where errors come from and how to throw your own: [GUIDE.md](packages/cli/GUIDE.md#errors).

## Retries are safe

- Screens retry: a connection drops, a phone sleeps, a user taps again. Each action carries a key, and a retry of one that already ran gets its result instead of running it twice. A retry while it's still running is told to wait.
- A failed action can be retried; a store that fails after your handler ran never shows the user a false success.
- Handlers still run at least once: after a throw, a crash or a reload, the same action can run again. For a charge or a booking with a third party, make the event `once: true`: the same action sent again from a reload or another tab runs once per link, and the handler gets `ctx.operationKey` to send as the API's idempotency key.
- `completed` means the user is done with the screen, not that the business process finished: that's your own event, like `booked`.

What each state means and exactly what's guaranteed: [GUIDE.md](packages/cli/GUIDE.md#retries-and-failures). [scripts/test-guarantees.ts](scripts/test-guarantees.ts) checks it on every store. Every guarantee, its test and what isn't covered yet: [What ui-calling guarantees](docs/guarantees.md).

## Security, in short

- The link carries only a random token; the server keeps its hash. Data is resolved when the page opens, scoped to the user the link was sent to.
- The token opens the screen for whoever holds it, until it expires or the user finishes; it isn't the user's identity. `subject` says whose data the screen may show: your `resolve` and handlers must check `ctx.subject` for your own data.
- Events reach the agent marked as user data, not instructions, and fields like codes and passwords are never shown to it.
- Links expire, close once the user finishes, and can be bound to one device. Screens with personal data can ask for a PIN or a code first (`verify: true`): nothing loads until it's right.
- A link can wake the agent only a few times a minute.

The whole model, plus persistence, languages and WhatsApp identity: [GUIDE.md](packages/cli/GUIDE.md#security-model).

## Questions people ask

- **WhatsApp's 24-hour window.** Using the screen doesn't reopen it. If the agent wakes more than 24 hours after the user's last message, Meta rejects a free-form reply: check `insideServiceWindow()` and send an approved template instead: `whatsappTemplateMessage()` fills it with a fresh link, and the demo does it for a job application abandoned the day before. [GUIDE.md](packages/cli/GUIDE.md#sending-on-whatsapp)
- **Will people trust a link in a chat?** Only if it looks like you. Screens are served from your own domain, with your brand in the design tokens, and the agent says what the screen is for before sending it. Link previews never load data or count as opening the screen.
- **Serverless hosts.** `sqliteStore()` needs a lasting disk; on hosts without one, use `postgresStore(pool)` from `@ui-calling/postgres` (`npx ui-calling init --store postgres` sets it up), or implement `UiStore` for your database. Abandon timers don't run between requests there: set `abandonTimers: false` and call `ui.sweep()` from a cron. [GUIDE.md](packages/cli/GUIDE.md#serverless) has the rest, and [the event concierge](https://github.com/pausanchez/ui-calling-event-concierge) runs it on Vercel.
- **Several instances.** A screen event and a user message must never run the agent at once, or it answers twice. Run every turn through `ui.turn(conversationId, fn)`: it queues turns per conversation and takes a lease in the store. That holds only across instances that reach the same store: SQLite on one machine (a cluster sharing the file), `postgresStore()` across machines. [GUIDE.md](packages/cli/GUIDE.md#persistence)
- **Seeing what users did on the screen.** If your agent already sends its turns to OpenTelemetry (Langfuse, Logfire, Sentry, Jaeger, any OTLP backend), add `@ui-calling/otel` and spread `otelTrace()` into `createUiCalling`: the link, the user opening it minutes later, each tap, its handler and any failure appear as spans under the turn that sent the link. No OpenTelemetry yet? `onTrace` hands the same steps to your logger. [Recipe](packages/cli/recipes/trace-an-interaction.md)
- **Changing a screen that's already open.** List the fields the agent owns in the contract's `live` and call `ui.update(contract, { conversationId }, { amount: 42 })`: the open screen shows it within a moment, through tunnels and on serverless, and a reload keeps it. On a call, the agent writes down the case while the caller watches it fill in. [Recipe](packages/cli/recipes/live-screen.md)
- **What do I decide before launch?** If you own the product, fill in a one-page plan: what counts as success, what the agent says when the user stops or a system is down, what it must never do, the limits, and the rollout. It says what ui-calling covers and what's yours, and the demo's return screen is filled in as an example. [Plan for failure](packages/cli/recipes/plan-for-failure.md)
- **Why the name?** Tool calling lets an agent call your functions. ui-calling lets it call a screen, and hear back from it.

## What's stable

The contract a product builds on (contracts, `implement`, `createUiCalling`, `useSurface`, the HTTP routes, what the agent reads, `UiStore`) is frozen for the `0.1` previews: until `1.0` it only changes by adding, and a removal comes with a deprecation first. Blocks, parts, templates, the files `init` writes and the CLI's messages aren't frozen. `@ui-calling/openai`, `bedrock`, `adk`, `mcp`, `otel` and `s3` are experimental: tested, but they may change without a deprecation. The full list, in one place: [What's stable](packages/cli/GUIDE.md#whats-stable).

## Roadmap

What's next, with no dates, is in [ROADMAP.md](ROADMAP.md).

## License

MIT. See [LICENSE](LICENSE).
