# The agent changes a screen that's already open

Use it when the agent learns things while the user is looking at the screen, and the screen should show them as they come: on a call, the agent writes down the case (invoice, amount, what the caller wants) and the caller sees it take shape on their phone, then confirms it.

Full example, in the ui-calling repo: the "voice agent fills in the case" check in the simulated call ([`test-twilio.ts`](../../../scripts/test-twilio.ts)).

## Contract

List in `live` the fields of `data` the agent owns. Start them as `null`: the screen shows what's known so far. Fields the user changes (here `confirmed`) stay out of `live`, so nothing the agent writes can hide what the user did.

```ts
export const caseScreen = defineSurface({
  name: "case",
  description: "Shows the caller their billing case as you write it down, to check it and confirm.",
  input: z.object({ case_id: z.string() }),
  cta: { en: "See my case", es: "Ver mi caso" },
  data: z.object({
    caseId: z.string(),
    invoice: z.string().nullable().describe("Invoice number, e.g. F-2231"),
    amount: z.number().nullable().describe("Amount in dispute, in euros"),
    request: z.string().nullable().describe("What the caller wants, in their words"),
    confirmed: z.boolean(),
  }),
  events: {
    confirmed: event(z.object({}), { describe: () => "Confirmed the case", wake: true }),
    amount_corrected: event(z.object({ amount: z.number() }), { describe: (p) => `Corrected the amount to ${p.amount}` }),
  },
  live: ["invoice", "amount", "request"],
});
```

A name in `live` that `data` doesn't have doesn't compile.

## Server

`resolve` returns what your system knows; `ui.update` sets the agent's fields over it. The agent writes through a tool of your own, whose schema is the contract's `live` fields (`liveInput`), so it can only write those:

```ts
const noteCase = {
  name: "note_case",
  description: "Write down what the caller just told you on their case screen. Pass only the fields you learned.",
  input_schema: z.toJSONSchema(liveInput(caseScreen)),
};

// When the model calls note_case:
async function runNoteCase(input: unknown, who: Who) {
  try {
    // Every case screen of this conversation still open (the model may have sent the link twice): nothing to keep
    // between tool calls, so any instance can run it.
    const { updated } = await ui.update(caseScreen, { conversationId: who.conversationId }, input as SurfaceUpdate<typeof caseScreen>);
    return JSON.stringify({ status: "shown", screens: updated.length });
  } catch (err) {
    // not_found (no case screen yet: open it first), invalid_payload (a field of the wrong type), completed, expired:
    // the model reads why and can say so.
    return JSON.stringify({ status: "error", code: (err as UiCallingError).code, message: (err as Error).message });
  }
}
```

`ui.update` is typed by the contract: a field outside `live`, a wrong type, or a surface without `live` fails at typecheck. At runtime it's checked again with the same schema (`invalid_payload`), since the model's input is only JSON. With none open it throws, so the model doesn't say "it's on your screen" when it isn't. Across several links it isn't all-or-nothing: if the store fails midway, links already written keep the change, so on an error retry the same call. To aim at one link, pass its `sessionId` (from `runTool`'s `link`) instead of `{ conversationId }`.

When the user corrects a field the agent set, save their value as yours and hand the field back, so `resolve`'s value shows:

```ts
on: {
  amount_corrected: async ({ amount }, ctx) => {
    await saveAmount(ctx.input.case_id, amount);
    await ctx.release("amount");
    return ctx.resolve();
  },
},
```

The agent can release fields too: `ui.update(caseScreen, link, {}, { release: ["amount"] })`.

## Screen

Nothing new: `useSurface(caseScreen).data` changes when the agent updates it. `SurfaceProvider` keeps a request open while the screen is visible and applies each change as it comes; hidden, it drops it, and back, it catches up on everything set meanwhile.

```tsx
const { data, emit } = useSurface(caseScreen);
return (
  <dl aria-live="polite">
    <Row label={t.invoice} value={data.invoice} />
    <Row label={t.amount} value={data.amount === null ? null : money(data.amount, locale)} />
    <Row label={t.request} value={data.request} />
  </dl>
);
// Row shows t.pending ("…") while value is null.
```

`aria-live="polite"` makes a screen reader announce the change instead of changing it silently.

## How it gets there

Long polling: `GET /sessions/:token/live?after=<revision>` waits for the next change (up to `liveWaitMs`, default 25 s) and answers with every field set so far. An update on the same instance answers it at once; one on another instance is found by reading the session from the store every second. We chose it over Server-Sent Events after trying both through a cloudflared tunnel: SSE got its headers and then nothing for a minute (the tunnel buffered the stream), while each long-polled change arrived in 15–100 ms. It needs no pub/sub, works with every store, and each request ends before serverless time limits.

Each action's answer carries the revision its data was made with, and the screen keeps only the newest: an action that finishes after an update never shows the older fields.

## Watch out

- **What the agent reads is what the user sees.** `summarize` gets the data with the agent's fields over it, in the tool result and in every event's state. An update made while a handler runs is in that handler's answer and state too.
- **The agent's fields win until it lets go.** A field set with `ui.update` stays over what `resolve` and handlers return until the agent sets it again or it's released. So list in `live` only fields the agent owns, and release one when the user corrects it.
- **Updates before the screen opens are kept.** The SMS may arrive after the agent has written half the case: opening it shows everything so far. So does a reload, or the link opened again later.
- **A finished or expired link refuses updates** (`completed`, `expired`). Tell the model, so it doesn't say "it's on your screen" when it isn't. The check and the write aren't one step: an update landing in the same instant the user finishes is stored, and nobody sees it.
- **Several instances.** `{ conversationId }` finds the screens through the store, so the tool call can run anywhere. Concurrent updates all land with `sqliteStore` (processes sharing one file) and `postgresStore`; a custom store needs `mergeLive` for that (GUIDE, "Persistence").
- **Each visible live screen holds a request open,** and while it waits, reads the session from the store once a second: 1,000 screens open at once is about 1,000 reads a second, by primary key. On serverless it's also function time while the user watches. Screens without `live` hold nothing.
- **Hosts that cut requests sooner.** Keep `liveWaitMs` under your platform's limit (`0` turns it into polling every 3 s). If a proxy cuts them anyway (a 502/503/504 after 5 s or more of waiting, or two cuts at about the same length), `SurfaceProvider` asks for shorter waits at once and warns once in the console with the value to set, instead of falling back to slow retries. A flaky network or a restart only retries with backoff, and after three full waits the wait grows back, staying under 90% of the length the host cut at.
- **An update counts as activity for abandon.** A caller watching the case fill in isn't abandoning it; the idle time starts again from the last update.

## In the ui-calling repo

Not in the package: these are files in the ui-calling repo, for reading. The links work on GitHub, and `npx ui-calling guide <recipe>` prints them as GitHub URLs.

- `update` and `waitForUpdate` (internal) in [`runtime.ts`](../../../packages/core/src/runtime.ts), `liveInput` in [`surface.ts`](../../../packages/core/src/surface.ts), the route in [`server/index.ts`](../../../packages/server/src/index.ts), the long poll in `SurfaceProvider` ([`react/index.tsx`](../../../packages/react/src/index.tsx))
- Proof: the live checks in [`test-guarantees.ts`](../../../scripts/test-guarantees.ts) on every store ("concurrent updates", "the user's actions can't be hidden", "an update landing while a handler runs", "a screen that goes away mid-wait"), and "two processes on one file" for SQLite
- The simulated call: "a voice agent fills in the case while the caller talks" in [`test-twilio.ts`](../../../scripts/test-twilio.ts)
