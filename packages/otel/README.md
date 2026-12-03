# @ui-calling/otel

What happens on a ui-calling screen, as OpenTelemetry spans in the same trace as the agent's turn: the link, the user opening it minutes later, each tap, its handler and how it failed.

```ts
import { otelTrace } from "@ui-calling/otel";

const ui = createUiCalling({ surfaces, baseUrl, store, ...otelTrace() });
```

It depends only on `@opentelemetry/api`: your own OpenTelemetry setup decides where spans go (Langfuse, Logfire, Sentry, Jaeger or any OTLP backend). Spans carry IDs, types and timings, never payloads. Run the turn a screen event wakes in `wokenContext(event)` to keep it in the trace. The recipe: `npx ui-calling guide trace-an-interaction`.
