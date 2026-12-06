# Grade what the agent says about a screen

Use it when you want to know whether the agent tells the truth about what happened on a screen: that it says an application was sent only when it was, with the reference the screen showed, and promises nothing the screen didn't. You grade replies from runs you script before shipping, and from real chats after.

Full example: the demo's `apps/demo/evals/`, which grades the job application this way in Langfuse.

## What a grader needs to see

A reply is right or wrong against what the agent read when it wrote it. Your traces must hold all of it:

- **The messages and the reply.** Agent SDKs leave them out of their spans by default. With the Anthropic SDK, set `ANTHROPIC_OPEN_TELEMETRY_TRACES_CONTENT_MODE=content` where you grade. It sends what users wrote to your tracing backend.
- **The tools.** The model reads each screen's description ("asks for a photo of their ID"), and some of what it says comes from there, but the SDK's span leaves the tools out. Wrap the model call in `withToolDefinitions(tools, …)` and register `toolDefinitionsProcessor()`, both from `@ui-calling/otel`: the call's span then carries `gen_ai.tool.definitions`, which Langfuse shows next to the messages.

## Read events, not lines

What the agent knows about a screen comes in `<ui_events>` blocks (`formatEventsForAgent`). An event is a block, not a line: the outcome the user saw, such as a reference or a new date, is on the `→ screen now shows` line under it.

```text
- Thu 26 Nov 21:00:04 CET [job_application] application_sent: Sent the application
  → screen now shows: Application APP-73704 sent; the hiring team replies by Wednesday 9 December 2026
```

A check that reads line by line finds the event without its reference, and fails replies that are right. Read the blocks back with `parseEventsForAgent`:

```ts
import { parseEventsForAgent } from "@ui-calling/core";

/** Every reference the reply gives is the outcome of an application_sent event the agent read. */
function backed(reply: string, input: string) {
  const refs = reply.match(/APP-\d+/g) ?? [];
  const shown = parseEventsForAgent(input).filter((e) => e.type === "application_sent").map((e) => e.state ?? "");
  return refs.length > 0 && refs.every((r) => shown.some((s) => s.includes(r)));
}
```

Give it the messages' text, with real newlines: in a trace's input, take the `content` strings out of the JSON first. Each event comes back with `at`, `surface`, `type`, `line` (description and payload), `state`, the other `→` lines in `notes`, and `text`, the block as written. Inside your own process, in a test, skip the text: `ui.events(conversationId)` gives the events with their `state`.

## Which check for what

- **Code, when the input holds the truth.** A reference that must match an event, a weekday that must match its date, "whenever you like" about a link that expires. Code doesn't drift and costs nothing.
- **A small model for the rest, one narrow question each.** "Does the reply say the application was sent?" is a yes or no a judge gets right. "Is every claim in the input?" needs the claims listed one by one, or a half-true sentence carries an invented part through.
- **Judges that never see what you expected** work on real chats too, where there's no expected answer. A check that needs the scene's answer (it should claim it was sent) only runs on your scripted runs.
- **Calibrate a judge before trusting it.** Label replies by hand, compare, and count the false passes: those are inventions it lets through.

## Scenes

A scene is the state before the reply: what the user wrote, what they did on the screen, what failed. Never the agent's reply, which is what you grade. When a real chat fails, keep its state as a new scene, so the fix stays fixed.

Run each scene several times: one pass says little. 0 failures in 30 runs means under about 10 %, not never.

## Watch out

- **Don't grade from the chat history alone.** The agent read events and tools the user never saw; a judge without them fails right replies.
- **Grade the reply the user got.** A woken turn may end in `stay_silent`; a reply the user never saw can't mislead them.

## In the ui-calling repo

Not in the package; for reading if you have the repo.

- Checks: `backed` (with `parseEventsForAgent`), `weekdaysRight`, `linkDeadlineKept` and the judges in [`checks.ts`](../../../apps/demo/evals/checks.ts)
- Scenes, run several times and graded in Langfuse: [`run-scenes.ts`](../../../apps/demo/evals/run-scenes.ts) and [`job-application.dataset.ts`](../../../apps/demo/evals/job-application.dataset.ts)
- Grading real chats from traces: [`sent-claims.ts`](../../../apps/demo/evals/sent-claims.ts); calibrating the judge against hand labels: [`judge-agreement.ts`](../../../apps/demo/evals/judge-agreement.ts)
- Tools on the model call: `withToolDefinitions` in [`agent.ts`](../../../apps/demo/server/agent.ts), the processor in [`otel.ts`](../../../apps/demo/server/otel.ts)
- Proof: "parseEventsForAgent: reads back what formatEventsForAgent wrote" in [`test-runtime.ts`](../../../scripts/test-runtime.ts)
