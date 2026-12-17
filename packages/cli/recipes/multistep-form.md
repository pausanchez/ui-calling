# A form with several steps

Use it when the user has to give several answers in order (a return, a claim, an application) and may stop halfway and come back. It's one surface with the steps inside the screen, not one surface per step.

Start from the template. It writes a working three-step screen (details, a choice, review) with everything below, and compiles as-is:

```bash
npx ui-calling new claim --template steps
```

Then change the steps to yours. The demo's `order_return` (items, reasons, photos, pickup, review) is the same pattern with five steps; it's in the ui-calling repo, not the package (links at the end).

## Contract

One quiet event per step saves a draft. Only the last step wakes the agent. `data` holds the draft, including the furthest step reached.

```ts
export const claimSteps = ["details", "choice", "review"] as const;

export const claim = defineSurface({
  name: "claim",
  description: "...",
  input: z.object({
    id: z.string().describe("The record this is about"),
    choice: z.string().optional().describe("The option to preselect, if the user already named one"),
  }),
  data: z.object({
    id: z.string(),
    options: z.array(z.object({ id: z.string(), label: z.string() })),
    draft: z.object({ step: z.enum(claimSteps), details: z.string(), choice: z.string().nullable() }),
    submitted: z.object({ reference: z.string() }).nullable(),
  }),
  events: {
    details_saved: event(z.object({ details: z.string().max(500) }), { describe: (p) => `Step 1 of 3: entered details "${p.details}"` }),
    choice_saved: event(z.object({ choice: z.string() }), { describe: (p) => `Step 2 of 3: chose ${p.choice}` }),
    // `once`: a second tap, a reload or another tab on this link gets `repeat: true` without running the handler.
    submitted: event(z.object({}), { describe: () => "Step 3 of 3: submitted", wake: true, once: true }),
  },
});
```

## Server

Each handler validates its step, saves it, and returns fresh data. The furthest step only moves forward, so going back to edit doesn't lose progress. The last handler checks everything again. `submitted` is `once`, so a second tap, a reload or another tab never reaches it after its event is stored: the runtime answers `repeat: true`, and the agent hears one submission. So when the handler finds the draft already submitted on this link, its outcome was saved but its event wasn't (the instance died, the store failed): it answers as a submit, so the event is recorded and the agent learns of it, after a reload too. It saves the link it was sent from (`ctx.session.id`, `sentIn`), so the same link reloads on "Sent" while a later link for the same record starts a new draft.

```ts
// Your drafts table, in the store `init` wrote (store.ts): store.db is a node:sqlite DatabaseSync. The steps
// template (`new <name> --template steps`) writes readDraft/writeDraft on it, creating the table on first use.
import { store } from "./store";

function save(id: string, subject: string, patch: Partial<Draft>, reached: Step) {
  const d = load(id, subject);
  const step = claimSteps.indexOf(reached) > claimSteps.indexOf(d.draft.step) ? reached : d.draft.step;
  // Spread first: a step saved from another tab after the submit keeps `sentIn`.
  writeDraft(`${subject}:${id}`, { ...readDraft(`${subject}:${id}`), draft: { ...d.draft, ...patch, step }, submitted: d.submitted });
  return load(id, subject);
}

export const claimImpl = implement(claim, {
  // Applies the prefill (see the prefill recipe). A draft sent through another link is done: this link starts a new one.
  resolve: async ({ id, choice }, ctx) => load(id, ctx.subject, { prefill: choice, session: ctx.session.id }),
  summarize: (d) =>
    d.submitted
      ? `Submitted as ${d.submitted.reference}: details "${d.draft.details}", choice ${d.draft.choice}.`
      : `Draft for ${d.id}, reached step ${claimSteps.indexOf(d.draft.step) + 1} of 3. Details: ${d.draft.details || "none yet"}.`,
  on: {
    details_saved: async ({ details }, ctx) => {
      if (!details.trim()) throw new SurfaceError("details_missing", "The details are empty", { refused: true });
      return save(ctx.input.id, ctx.subject, { details: details.trim() }, "choice");
    },
    choice_saved: async ({ choice }, ctx) => save(ctx.input.id, ctx.subject, { choice }, "review"),
    submitted: async (_p, ctx) => {
      const d = load(ctx.input.id, ctx.subject);
      if (d.submitted) {
        // Submitted on this link but its event wasn't stored (a crash, a store failing): answer as a submit, so it's
        // recorded now and the agent learns of it.
        if (readDraft(`${ctx.subject}:${ctx.input.id}`)?.sentIn === ctx.session.id) return d;
        return ctx.unchanged(d); // sent through another link: no second event, no second wake
      }
      if (!d.draft.details || !d.draft.choice) throw new SurfaceError("incomplete", "Details or choice is missing", { refused: true });
      // Your system: send ctx.operationKey as its idempotency key, and throw SurfaceError(..., { retryable: true }) if
      // it fails. Save ctx.session.id (sentIn) with the result.
      return submitClaim(d, ctx.session.id, ctx.operationKey);
    },
  },
});
```

## Screen

Two components. The outer one handles loading and errors; the inner one only renders once `data` is there, so its state can start from the draft. `useSurfaceSteps` keeps the step in the browser's history: the phone's back button goes to the previous step, a reload keeps the step, and a link opened straight onto step 3 gets steps 1 and 2 behind it.

```tsx
import { SurfaceActionError, useSurface, useSurfaceSteps } from "@ui-calling/react";
import { ActionBar } from "./parts/action-bar";
import { StepBar } from "./parts/step-bar";

export function Claim() {
  const { status, data } = useSurface(claim);
  if (status === "loading") return <Skeleton />;
  if (status !== "ready" || !data) return <Unavailable />; // expired, upstream_error...: see the template
  return data.submitted ? <Done reference={data.submitted.reference} /> : <Steps data={data} />;
}

function Steps({ data }: { data: Data }) {
  const { emit, locale } = useSurface(claim);
  const [details, setDetails] = useState(data.draft.details); // answers live here until each step is saved
  const [choice, setChoice] = useState(data.draft.choice);
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState<null | { message: string; retry?: { label: string; onClick: () => void } }>(null);

  const path = [...claimSteps]; // leave out steps that don't apply to this user
  const valid = { details: details.trim().length > 0, choice: Boolean(choice), review: true };
  // How far the user may go: the furthest step saved, but never past a step whose answer is missing now.
  const saved = path.reduce((at, s, i) => (claimSteps.indexOf(s) <= claimSteps.indexOf(data.draft.step) ? i : at), 0);
  const firstMissing = path.findIndex((s) => !valid[s]);
  const reached = firstMissing === -1 ? saved : Math.min(saved, firstMissing);
  const nav = useSurfaceSteps(path, { initial: path[reached] });

  async function next() {
    setBusy(true);
    setProblem(null);
    try {
      if (nav.step === "details") await emit("details_saved", { details });
      if (nav.step === "choice") await emit("choice_saved", { choice: choice! });
      if (nav.step === "review") await emit("submitted", {});
      if (!nav.isLast) {
        nav.next();
        window.scrollTo({ top: 0 });
      }
    } catch (err) {
      const e = err instanceof SurfaceActionError ? err : null;
      // A reason you have a message for is the answer ("that option is gone"): retrying won't change it. Anything
      // else gets "Try again" when it can work: a dropped connection, or an outage marked retryable.
      const known = e?.reason ? t.errors[e.reason] : undefined;
      const retryable = !e || e.retryable;
      setProblem({
        message: known ?? (!e || e.code === "network" ? t.offline : t.failed),
        retry: !known && retryable ? { label: t.tryAgain, onClick: () => void next() } : undefined,
      });
    } finally {
      setBusy(false);
    }
  }

  return (
    <>
      <StepBar steps={path.map((s) => ({ key: s, label: t.steps[s] }))} index={nav.index} reached={reached} onSelect={nav.go} locale={locale} />
      {nav.step === "details" && <textarea value={details} onChange={(e) => setDetails(e.target.value)} />}
      {/* ...one block per step... */}
      <ActionBar
        back={nav.isFirst ? undefined : { label: t.back, onClick: nav.back }}
        primary={{ label: nav.isLast ? t.submit : t.next, onClick: () => void next(), busy }}
        problem={problem}
      />
    </>
  );
}
```

`t` is the screen's messages object in the user's language (`pickLocalized(MESSAGES, locale)`); the template has it in full, in English and Spanish.

## Watch out

- **Skip steps that don't apply** (no photos unless an item is damaged): pass only the steps the user will see, so "Step 2 of 4" is right. Keep at least one: an empty path makes `useSurfaceSteps` throw, and the user gets the generic error screen. If a step drops out while the user is on it, `useSurfaceSteps` shows the one that took its place. The agent counts differently: `describe` and `summarize` name steps by their place in the full order ("Step 4 of 5: chose a pickup"), which stays true whichever steps this user skipped, so don't renumber them per user.
- **`abandoned` treats the waking event as the finish line.** A user who saves two steps and goes quiet gets "User stopped partway without finishing. Last step: …". See [follow-up-abandoned](follow-up-abandoned.md).
- **The furthest step isn't a free pass.** A user can go back and change an answer so a later step is needed again (a reason changed to "damaged" now needs photos). Cap how far they can jump at the first step with a missing answer, as above, and check everything again in the last handler.
- **A skipped step can be the saved one.** If the draft's step dropped out of the path, `path.indexOf` gives -1; count it by its place in the full order, as `saved` does above.
- **Resuming must not re-apply a prefill** over the user's own choice. See [prefill](prefill.md).
- **Photos in a draft:** a draft outlives its link. an event's `files` (and `ctx.files(ids)`) accept this user's uploads from earlier links to the same surface (with a store that has `listSessions`), so the draft's photo IDs still work when the agent opens the screen again. Keep them in the event's `files` fields: once the user submits, a photo listed there before can't be deleted by any link. See [file-upload](file-upload.md).
- **Where drafts live:** in your database. In memory, a restart loses them; in a JSON file inside the project, `next dev` reloads the page on every save.

## In the ui-calling repo

Not in the package: these are files in the ui-calling repo, for reading. The links work on GitHub, and `npx ui-calling guide <recipe>` prints them as GitHub URLs.

- Contract: [`order-return.surface.ts`](../../../apps/demo/src/components/ui-calling/order-return.surface.ts)
- Server: [`order-return.server.ts`](../../../apps/demo/server/order-return.server.ts), drafts in [`returns.ts`](../../../apps/demo/server/returns.ts)
- Screen: [`order-return.tsx`](../../../apps/demo/src/components/ui-calling/order-return.tsx)
- Proof: the `returns:` checks in [`smoke.ts`](../../../apps/demo/server/smoke.ts)
