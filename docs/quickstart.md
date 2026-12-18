# Five minutes: one screen, one agent

By the end, an agent in your terminal sends you a link, you change something on the screen it opens, and the agent writes about it without you typing anything. You need Node 22.13 or later and an Anthropic API key. The choices are made for you: Next.js, the Anthropic SDK, a ready-made order screen. [Getting started](getting-started.md) covers the other frameworks and agent SDKs.

## 1. An app with ui-calling

```bash
npx create-next-app@latest my-shop --yes
```

```bash
cd my-shop
```

```bash
npm install @ui-calling/core @ui-calling/server @ui-calling/react @ui-calling/sqlite @ui-calling/anthropic @anthropic-ai/sdk ui-calling zod tsx
```

```bash
npx ui-calling init
```

```bash
npx ui-calling add order-status
```

`init` writes the runtime (`ui-calling/ui.ts`), the routes the screen talks to, and the page links open on (`/s/<token>`), and installs any package it still needs (Tailwind, if your app has none) with your package manager; `--no-install` only prints the command. It ends with a list of next steps: none of them is needed for this page. `add` copies a ready-made order screen into your app, with example data so it renders right away, and registers it. The screen's code is now yours to change; the runtime stays in the packages you installed.

Start the app and leave it running:

```bash
npm run dev
```

Links point at `http://localhost:3000`, Next.js's default port. If yours is another, set `PUBLIC_URL` (e.g. `PUBLIC_URL=http://localhost:3001`) when you start the agent below.

## 2. The agent

In a second terminal, in `my-shop`, create `agent.ts`:

```ts
// A chat with a Claude agent in your terminal. It opens your screens and hears what happens on them.
import Anthropic from "@anthropic-ai/sdk";
import { anthropicContent, anthropicToolResult, anthropicTools } from "@ui-calling/anthropic";
import { userText, type UiEvent } from "@ui-calling/core";
import { createInterface } from "node:readline/promises";
import { ui } from "./ui-calling/ui";

const client = new Anthropic(); // reads ANTHROPIC_API_KEY
const who = { conversationId: `terminal-${Date.now()}`, subject: "dev-user" }; // a new conversation each run
const system = "You are the support agent of Acme Store. To show an order, call show_order_status. Keep replies short.";
const messages: Anthropic.MessageParam[] = [];
let lastEventId: string | undefined; // the last screen event a turn has read
const eventsSinceLastTurn = () => ui.events(who.conversationId, lastEventId ? { after: lastEventId } : {});

// One agent turn: the screen events since the last one, then what you wrote (if you did). `signal` aborts it when
// ui.turn gives up on it (it ran past 3 minutes).
async function turn(signal: AbortSignal, events: UiEvent[], text?: string) {
  const woken = text === undefined; // a screen started this turn, not you
  if (woken) console.log(); // off the "you:" prompt
  if (events.length) lastEventId = events.at(-1)!.id;
  // confirmSuccess: after a change on the screen, the agent confirms it in one sentence instead of staying silent.
  const content: Anthropic.ContentBlockParam[] = anthropicContent(await ui.agentContent(events, { woken, confirmSuccess: true }));
  if (text !== undefined) content.push({ type: "text", text: userText(text) });
  const last = messages.at(-1);
  if (last?.role === "user" && Array.isArray(last.content)) last.content.push(...content);
  else messages.push({ role: "user", content });

  let silent = false;
  let linked = false; // a screen opened this turn: its link needs a message, even if the agent chose silence
  for (;;) {
    const reply = await client.messages.create({
      model: "claude-sonnet-5-5", max_tokens: 2000, system, messages,
      tools: anthropicTools(ui, undefined, { woken }),
    }, { signal });
    messages.push({ role: "assistant", content: reply.content });
    const calls = reply.content.filter((b) => b.type === "tool_use");
    const results: Anthropic.ToolResultBlockParam[] = [];
    for (const call of calls) {
      const { result, run } = await anthropicToolResult(ui, call, { ...who, woken });
      results.push(result);
      if (run.ok && run.silent) (silent = true), console.log(`(the agent says nothing: ${run.reason})\n`);
      else if (run.ok) (linked = true), console.log(`\n  ${run.link.label}: ${run.link.url}\n`);
    }
    const said = reply.content.flatMap((b) => (b.type === "text" ? [b.text] : [])).join("");
    if (said && (!silent || linked)) console.log(`agent: ${said}\n`);
    if (!calls.length) return;
    messages.push({ role: "user", content: results });
    if (silent && !linked) return; // the agent chose to say nothing
  }
}

// Every 2 seconds: if a screen event asks to wake the agent, run a turn for it. Quieter events wait for your next
// message. ui.turn keeps the two kinds of turn from running at once. A turn that fails is printed, and the events it
// read go along with your next message.
let checking = false;
setInterval(async () => {
  if (checking) return;
  checking = true;
  await ui.turn(who.conversationId, async ({ signal }) => {
    const events = await eventsSinceLastTurn();
    if (events.some((e) => e.wake)) await turn(signal, events);
  }).catch((err) => console.error(`(that turn failed: ${err.message})`));
  checking = false;
}, 2000);

// Your messages. (A function, not top-level await: a new Next.js app isn't an ES module.)
async function chat() {
  const input = createInterface({ input: process.stdin, output: process.stdout });
  input.on("close", () => process.exit(0)); // Ctrl+D
  for (;;) {
    const text = await input.question("you: ");
    await ui.turn(who.conversationId, async ({ signal }) => turn(signal, await eventsSinceLastTurn(), text))
      .catch((err) => console.error(`(that turn failed: ${err.message})`));
  }
}
chat();
```

Run it with your key:

```bash
ANTHROPIC_API_KEY=sk-ant-... npx tsx agent.ts
```

## 3. Try it

1. Type `Where is my order A-1042?`. The agent opens the order screen for you and prints its link (`View order: http://localhost:3000/s/…`).
2. Open the link in your browser. To see it the way a phone does, open your browser's device mode at 375 px.
3. Tap **Change delivery** and pick another slot.
4. Back in the terminal, without typing, the agent confirms the new slot within a few seconds. It read the event: what you saw when you opened the screen, what you did, and what the screen showed after.

That's the loop: the agent calls a screen like a function, and what happens on the screen comes back into its context. Ask it `what did I change?` and it knows.

## What you just used

- **The surface** is `order-status`: a contract (`order-status.surface.ts`, what the agent reads and the events it gets back), a server part (`order-status.server.ts`, where the data comes from) and the screen (`order-status.tsx`). Replace the example data in `resolve` with your orders.
- **The tool** `show_order_status` comes from the contract: `anthropicTools(ui)` turns every surface into one.
- **Waking up:** rescheduling is a `wake` event in the contract, so it starts a turn by itself. Events without `wake` (opening the screen, a tab switch) ride along with your next message. A screen opened and left for 10 minutes without rescheduling or reporting a problem wakes the agent too (`abandonAfterMs` in `ui.ts`), so it can follow up.
- **Saying nothing:** on a turn a screen started, the agent may call `stay_silent` when the screen already said it all. `confirmSuccess: true` makes it confirm a finished change instead; leave it out where the screen is the record.
- **The test user** is `dev-user`. In your product, `subject` is the user you're talking to, and `resolve` returns only their orders.

## Next

- A screen that ends in a booking: `npx ui-calling add appointment` books a made-up appointment end to end. `npx ui-calling link appointment` opens it, and after you book, `npx ui-calling events` shows the booking's reference. The screen and what the agent reads say the data is a sample until you remove `sample: true` from `appointment.server.ts`. Recipe: [pick-from-options](../packages/cli/recipes/pick-from-options.md).
- Your own screen: `npx ui-calling new <name>` writes the three files, with TODOs where your product comes in. `npx ui-calling new <name> --template steps` writes one with several steps and a saved draft.
- The agent in your server, not a terminal: "Running the agent on events" in [the guide](../packages/cli/GUIDE.md#running-the-agent-on-events) has the whole module, for the AI SDK, Anthropic, OpenAI and Bedrock.
- Without an agent: `npx ui-calling link order-status order_id=A-1042` prints a link for the test user, and `npx ui-calling events` prints what the agent would read.
- What it promises when things fail: [guarantees](guarantees.md).
