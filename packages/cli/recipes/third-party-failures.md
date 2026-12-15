# A system behind the screen fails

Use it whenever a screen loads from or writes to something you don't control: an orders API, a carrier, a scheduling system, a payment provider. Both the user and the agent should learn what failed, and "try again" should only appear when it can work.

Full example: the demo's outage switches (`server/failures.ts`), used by `order_status`, `shift_picker` and `order_return`.

## Server

Throw `SurfaceError` with a code, a message for the agent, and `retryable` when trying again can help. The same call works in `resolve` (the screen can't load) and in handlers (an action failed).

```ts
resolve: async ({ order_id }, ctx) => {
  const res = await ordersApi.get(order_id).catch(() => null);
  if (!res) throw new SurfaceError("orders_api_unavailable", "Orders API responded 503 Service Unavailable", { retryable: true });
  return toData(res);
},
on: {
  reschedule_delivery: async (slot, ctx) => {
    try {
      return await carrier.book(slot);
    } catch {
      throw new SurfaceError("carrier_timeout", "Carrier API timed out after 10s while booking the new slot", { retryable: true });
    }
  },
},
```

List the codes each handler can throw on its event, so the screen can't miss one:

```ts
reschedule_delivery: event(slotPayload, { describe: (p) => `Asked to move delivery to ${p.date}`, reasons: ["carrier_timeout", "slot_taken"] }),
```

A code the event doesn't list still works, and the server logs a warning.

When only one part of the screen depends on the third party (pickup slots on step 4 of a return), don't throw in `resolve`: that takes the whole screen down, draft included. Catch it, return data that says the part isn't available, and tell the agent with `ctx.reportError`:

```ts
resolve: async ({ order_id }, ctx) => {
  const r = await loadReturn(order_id, ctx.subject);
  const slots = await carrier.slots(r.address).catch(async (err) => {
    await ctx.reportError(new SurfaceError("carrier_unavailable", "Carrier API timed out listing pickup slots", { retryable: true }), "loading pickup slots");
    return null;
  });
  return { ...r, pickupOptions: slots ?? [], pickupUnavailable: !slots };
},
```

The screen shows that step's own "can't load pickup times, your return is saved" with a "Try again" (`reload()`). The agent is woken once for that code, however often `resolve` runs, and not again when a later action fails with the same code.

What happens next, without more code:
- The agent gets an `error` event with the code and message, worded as "did NOT go through. Attempted: …" from your `describe`. The first error with each code wakes it (a load, a partial load and an action failing with the same code count as one), unless it's a refusal (`refused: true`): the screen explains those while the user is still on it, and the agent reads them on its next turn.
- The screen gets `errorCode` and `errorReason` (load) or a `SurfaceActionError` with `reason` and `retryable` (action). `errorReason` and `reason` are your `SurfaceError` code.
- A failed load returns 502 with `error: "upstream_error"`.

## Screen

`SurfaceReason<typeof contract>` is the union of the codes the contract declares: type your messages with it, and adding a code to the contract stops the build until the screen has a message for it.

```tsx
type Reason = SurfaceReason<typeof orderStatus>;
const MESSAGES = {
  en: { errors: { carrier_timeout: "The carrier didn't answer.", slot_taken: "That slot just went." } satisfies Record<Reason, string>, /* … */ },
  es: { errors: { carrier_timeout: "El transportista no ha respondido.", slot_taken: "Esa franja se acaba de ocupar." } satisfies Record<Reason, string>, /* … */ },
};

const { status, errorCode, returnUrl } = useSurface(orderStatus);
if (status === "error" && errorCode === "upstream_error") {
  // The agent was told: send the user back to the chat instead of a dead end.
  return <Card>{t.unavailable} <a href={returnUrl}>{t.backToChat}</a></Card>;
}

try {
  await emit("reschedule_delivery", slot);
} catch (err) {
  const e = err instanceof SurfaceActionError ? err : null;
  const known = e?.reason ? (t.errors as Record<string, string | undefined>)[e.reason] : undefined; // in the user's language
  const offline = !e || e.code === "network";
  setProblem({
    message: known ?? (offline ? t.offline : t.actionFailed),
    retry: !known && (!e || e.retryable) ? () => void reschedule(slot) : undefined,
  });
}
```

## Prompt

```text
Events of type "error" mean something failed on the screen, usually a system behind it. Never say an action happened if it failed. Tell the customer plainly what didn't work, without technical jargon or internal codes, and offer a way forward.
```

## Outages and refusals

An outage (the API is down, a timeout) is `upstream_error` (502), and can be `retryable`. A refusal (the slot filled up, the code was wrong) isn't an outage: throw it with `{ refused: true }` and the screen gets 422 `refused`, so your monitoring only alerts on real failures. The screen handles both the same way: by `reason`, with "try again" only when `retryable`.

## Try each state

In your app, with its dev server running, `link` opens a screen in each state with no code of yours. It works in development only, on that link only. The commands below use the demo's surfaces to show the shape (a real input, an event and one of its `reasons`); the demo itself doesn't serve the dev routes `link` needs, so run them against your own surfaces, with a test user your `resolve` accepts (`--subject`, GUIDE.md "Click through it"):

```bash
npx ui-calling link order-status order_id=A-1042 --fail orders_api_unavailable --retryable   # the screen can't load
npx ui-calling link shift-picker worker_id=W-207 --fail shift_selected:shift_full --refused   # picking a shift is refused
npx ui-calling link shift-picker worker_id=W-207 --state expired                             # past its expiry
npx ui-calling link shift-picker worker_id=W-207 --state completed                           # already done
```

- `--fail <reason>`: when the screen loads, `resolve` throws `SurfaceError(reason)` instead of running. Making the link still runs your real `resolve` once, so the input must be one it accepts.
- `--fail <event>:<reason>`: that event's handler throws it, and other events run as usual. The reason must be one the event's `reasons` lists, since those are the ones the screen has messages for.
- `--retryable`: the screen offers "try again", which fails again on this link.
- `--refused`: 422 `refused` rather than 502 `upstream_error`. Not with `--retryable`: a refusal doesn't work on a second try.
- `--state completed` only changes what the screen shows: the agent isn't told the screen was completed.

The agent reads the failure as it would a real one, with a note that `link --fail` forced it: `npx ui-calling events` shows what it would say. For a state that depends on your data (every slot taken, an order already returned), pass the input that produces it, or keep an outage switch in development as the demo does.

## Watch out

- **The message goes to the agent as written.** No secrets, tokens or stack traces in it.
- **`retryable` only when it can work:** a timeout or a 503 yes; "slot full" or "not returnable" no.
- **Keep the user's work.** A failed submit in a [multistep form](multistep-form.md) keeps the saved draft; say "your return is saved, try again in a minute".
- **Test it.** Open the screen with `link --fail` for each reason (above), and check that the agent's reply never claims success. For your own end-to-end tests, an outage switch per third party, as the demo has, covers the same states.

## In the ui-calling repo

Not in the package: these are files in the ui-calling repo, for reading. The links work on GitHub, and `npx ui-calling guide <recipe>` prints them as GitHub URLs.

- Switches: [`failures.ts`](../../../apps/demo/server/failures.ts), toggled by `POST /api/demo/failures`
- Server: [`order-status.server.ts`](../../../apps/demo/server/order-status.server.ts), [`order-return.server.ts`](../../../apps/demo/server/order-return.server.ts) (`resolve` reports the carrier listing no slots with `ctx.reportError`)
- Screen: `next()` in [`order-return.tsx`](../../../apps/demo/src/components/ui-calling/order-return.tsx); messages typed by the contract's `reasons` in [`job-application.tsx`](../../../apps/demo/src/components/ui-calling/job-application.tsx)
- Proof: "a failing action is an error event with a reason", "a failing data source makes the page say so", "a failed pickup keeps the draft" and "with the carrier down, the screen opens without pickup times" in [`smoke.ts`](../../../apps/demo/server/smoke.ts)
