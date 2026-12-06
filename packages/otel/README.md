# @ui-calling/otel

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

## To grade the agent from traces

The ui-calling spans above never carry content, and by default neither do your agent SDK's spans: you get the model, the token counts and the timings, but not what the model read or replied. That's enough to debug a screen. It isn't enough to grade the agent: an eval or an LLM judge reading Langfuse needs the prompt and the reply.

With the Anthropic SDK, turn the content on with an environment variable, read when the client is constructed:

```bash
ANTHROPIC_OPEN_TELEMETRY_TRACES_CONTENT_MODE=content
```

Or in code: `new Anthropic({ openTelemetry: { traces: { contentMode: "content" } } })`. A client created with this option ignores the environment variables. Each span then carries the messages the model read and its reply, up to `maxContentBytes`. Other agent SDKs have their own switch.

That sends what your users wrote, and what the agent read about them, to your tracing backend. Turn it on where you grade (a staging run, the evals), or check that your backend may hold it before turning it on in production.

Even then, the model call's span leaves out the tools, and the model reads them: a screen's description ("asks for a photo of their ID") is where some of what the agent says comes from. A judge that doesn't see it fails replies that are right. Put them on the span with `withToolDefinitions` and a span processor:

```ts
import { toolDefinitionsProcessor, withToolDefinitions } from "@ui-calling/otel";

new NodeTracerProvider({ spanProcessors: [toolDefinitionsProcessor(), new BatchSpanProcessor(exporter)] }).register();

const tools = anthropicTools(ui);
const res = await withToolDefinitions(tools, () => client.messages.create({ model, tools, messages }));
```

Every model call inside gets `gen_ai.tool.definitions`, the OpenTelemetry attribute for them, and Langfuse shows them in the call's input next to the messages. It takes Anthropic's, OpenAI's, the AI SDK's and MCP's tool shapes. For a span of your own, `toolDefinitions(tools)` returns the attribute. Tool definitions are your code, not what users wrote, so they need no content switch; they do repeat on every call.

Pass `otelTrace({ tracer })` to use your own tracer instead of the global one. The full recipe, with a local Jaeger to try it: `npx ui-calling guide trace-an-interaction`.
