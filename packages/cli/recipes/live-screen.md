# The agent changes a screen that's already open

Use it when the agent learns things while the user is looking at the screen, and the screen should show them as they come: on a call, the agent writes down the case (invoice, amount, what the caller wants) and the caller sees it take shape on their phone, then confirms it.

Full example: the "voice agent fills in the case" check in the simulated call ([`test-twilio.ts`](../../../scripts/test-twilio.ts)).

## Contract

`live: true`, and an object `data` with the fields the agent will fill in. Start them as `null`: the screen shows what's known so far.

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
  events: { confirmed: event(z.object({}), { describe: () => "Confirmed the case", wake: true }) },
  live: true,
});
```

## Server

`resolve` returns what your system knows; `ui.update` sets fields over it. The agent writes through a tool of your own, whose schema comes from the contract, so it can only write fields the screen has:

```ts
const noteCase = {
  name: "note_case",
  description: "Write down what the caller just told you on their case screen. Pass only the fields you learned.",
  input_schema: z.toJSONSchema(caseScreen.data.pick({ invoice: true, amount: true, request: true }).partial()),
};

// When show_case runs, keep the link's session for this call:
const run = await ui.runTool(name, input, who);
if (run.ok && !run.silent && run.link.surface === "case") caseSession.set(who.conversationId, run.link.sessionId);

// When the model calls note_case:
async function runNoteCase(input: unknown, who: Who) {
  const sessionId = caseSession.get(who.conversationId);
  if (!sessionId) return JSON.stringify({ status: "error", message: "Open the case screen first (show_case)" });
  try {
    const { revision } = await ui.update(caseScreen, sessionId, input as SurfaceUpdate<typeof caseScreen>);
    return JSON.stringify({ status: "shown", revision });
  } catch (err) {
    // invalid_payload (a field of the wrong type), completed, expired: the model reads why and can say so.
    return JSON.stringify({ status: "error", code: (err as UiCallingError).code, message: (err as Error).message });
  }
}
```

`ui.update` is typed by the contract: a field the data doesn't have, a wrong type, or a surface without `live: true` fails at typecheck. At runtime it's checked again with the contract's Zod schema (`invalid_payload`), since the model's input is only JSON.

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

Long polling: `GET /sessions/:token/live?after=<revision>` waits for the next change (up to `liveWaitMs`, default 25 s) and answers with every field set so far. An update on the same instance answers it at once; one on another instance is found by reading the store every second. We chose it over Server-Sent Events after trying both through a cloudflared tunnel: SSE got its headers and then nothing for a minute (the tunnel buffered the stream), while each long-polled change arrived in 15–100 ms. It needs no pub/sub, works with every store, and each request ends before serverless time limits.

## Watch out

- **The agent's fields win.** A field set with `ui.update` stays over what `resolve` and handlers return, until the agent sets it again: an action's answer can't roll back what the agent just wrote. So update only fields the agent owns. A field the user edits on the screen belongs in your state, saved by an event, not in `ui.update`.
- **Keep the session with the call.** `ui.update` takes the link's `sessionId` (from `runTool`'s `link`), not the token: the token is the user's secret and the server never keeps it.
- **Updates before the screen opens are kept.** The SMS may arrive after the agent has written half the case: opening it shows everything so far. So does a reload, or the link opened again later.
- **A finished or expired link refuses updates** (`completed`, `expired`). Tell the model, so it doesn't say "it's on your screen" when it isn't.
- **Each visible live screen holds a request open.** On serverless that's function time while the user watches. Lower `liveWaitMs` where requests are cut sooner (`0` turns it into polling every few seconds); screens without `live: true` hold nothing.
- **An update counts as activity for abandon.** A caller watching the case fill in isn't abandoning it; the idle time starts again from the last update.

## In the ui-calling repo

Not in the package; for reading if you have the repo.

- `update` and `live` in [`runtime.ts`](../../../packages/core/src/runtime.ts), the route in [`server/index.ts`](../../../packages/server/src/index.ts), the long poll in `SurfaceProvider` ([`react/index.tsx`](../../../packages/react/src/index.tsx))
- Proof: "updates made before the screen opens are kept", "concurrent updates all land" and the rest of the live checks in [`test-guarantees.ts`](../../../scripts/test-guarantees.ts), on every store
- The simulated call: "a voice agent fills in the case while the caller talks" in [`test-twilio.ts`](../../../scripts/test-twilio.ts)
