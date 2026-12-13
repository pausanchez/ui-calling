# @ui-calling/otel

> **Experimental.** This package is tested in CI but may change in any preview or minor release, without the deprecation path the core packages get. Pin its version. [What that means](https://github.com/pausanchez/ui-calling/blob/main/packages/cli/GUIDE.md#whats-stable).

What happens on a ui-calling screen, as OpenTelemetry spans in the same trace as the agent's turn: the link, the user opening it minutes later, each tap, its handler and how it failed.

## When to use it

- Your agent already sends traces to OpenTelemetry (Langfuse, Logfire, Sentry, Jaeger, Honeycomb, any OTLP backend), and you want to see what happened between "the agent sent a link" and "the agent got an event".
- You're debugging "I tapped it and nothing happened", or measuring where a screen loses people, in the tool you already use for the agent.

No OpenTelemetry setup? You don't need this package: `onTrace` in `createUiCalling` hands the same steps to any logger.

## Use it

```bash
npm install @ui-calling/otel @opentelemetry/api
```

```ts
import { otelTrace } from "@ui-calling/otel";

const ui = createUiCalling({ surfaces, baseUrl, store, ...otelTrace() });
```

That's all, if two things are already true, as they are with any standard OpenTelemetry setup (`NodeSDK`, or your platform's SDK):

1. **A tracer provider is registered**, with a context manager (Node's `AsyncLocalStorage` one is the default in `NodeSDK`). Without one, the spans are no-ops and nothing is sent.
2. **The tool call runs inside the agent turn's span.** Agent SDKs that emit OpenTelemetry do this; otherwise wrap your turn in `tracer.startActiveSpan("agent turn", …)`. The link saves that span's `traceparent`, which is how a tap minutes later, on any instance, lands in the same trace. With no span active, each step is a root span of its own.

To keep the turn a screen event wakes in the same trace, run it in `wokenContext(event)`:

```ts
import { context } from "@opentelemetry/api";
import { wokenContext } from "@ui-calling/otel";

ui.onEvent((e) => e.wake && context.with(wokenContext(e), () => runTurn(e)));
```

## What you get

| Span | Carries |
|---|---|
| `ui-calling link <surface>` | child of the tool call |
| `ui-calling event <type>` | `ui_calling.event.key`, `.event.id`, `ui_calling.wake`, `ui_calling.repeat`; on failure, error status and `ui_calling.failure.kind`, `.code`, `.reason` |
| `ui-calling handler <type>` | child of its event: `ui_calling.handler.ms`, `.outcome`; error status when it threw |

Every span has `ui_calling.surface`, `ui_calling.session_id` and `ui_calling.conversation_id`. Spans carry IDs, types and timings, never payloads, so nothing the user typed reaches your tracing backend.

Pass `otelTrace({ tracer })` to use your own tracer instead of the global one. The full recipe, with a local Jaeger to try it: `npx ui-calling guide trace-an-interaction`.
