import {
  SpanKind,
  SpanStatusCode,
  context,
  createContextKey,
  trace,
  type Attributes,
  type Context,
  type Link,
  type Span,
  type SpanContext,
  type Tracer,
} from "@opentelemetry/api";
import type { TraceStep, UiEvent } from "@ui-calling/core";

export type OtelTraceOptions = {
  /** Default: `trace.getTracer("ui-calling")` from the global provider your OTel setup registers. */
  tracer?: Tracer;
};

/**
 * `onTrace` and `traceContext` for `createUiCalling`, as OpenTelemetry spans: `createUiCalling({ ...otelTrace() })`.
 * The link's span is a child of the agent's tool call; each screen event (opened, a tap, abandoned) is a child of
 * that same turn, however much later it arrives, and links to the request it arrived in. IDs, types, timings and
 * failure kinds only, never payloads. Needs only `@opentelemetry/api`: your own SDK setup decides where spans go.
 */
export function otelTrace(options: OtelTraceOptions = {}) {
  const tracer = () => options.tracer ?? trace.getTracer("ui-calling");
  // Event spans open at `event.received` and close at `event.recorded`, `event.repeat` or `event.failed`, which
  // run in the same request, in order. `event.recorded` carries no key, so they're matched by session and type.
  const open = new Map<string, Span[]>();
  const slot = (s: TraceStep) => `${s.sessionId}\0${s.type}`;

  function start(name: string, s: TraceStep, extra: Attributes = {}, within?: Span, startTime?: number) {
    const attributes = { ...base(s), ...extra };
    if (within) return tracer().startSpan(name, { startTime, attributes }, trace.setSpan(context.active(), within));
    const parent = s.traceparent ? parseTraceparent(s.traceparent) : undefined;
    const here = trace.getSpanContext(context.active());
    // The request the step runs in, when it's a different trace from the agent's turn: link it, so both sides show.
    const links: Link[] = parent && here && here.traceId !== parent.traceId ? [{ context: here }] : [];
    const ctx: Context = parent ? trace.setSpanContext(context.active(), parent) : context.active();
    return tracer().startSpan(name, { kind: SpanKind.INTERNAL, startTime, links, attributes }, ctx);
  }

  function fail(span: Span, s: TraceStep) {
    span.setAttributes(failure(s));
    span.setStatus({ code: SpanStatusCode.ERROR, message: s.reason ?? s.code });
  }

  const onTrace = (s: TraceStep) => {
    switch (s.step) {
      case "link.created":
        start(`ui-calling link ${s.surface}`, s).end();
        return;
      case "event.received": {
        const span = start(`ui-calling event ${s.type}`, s);
        const k = slot(s);
        open.set(k, [...(open.get(k) ?? []), span]);
        return;
      }
      case "handler.finished": {
        // Under the event's span when it's open (it always is unless steps arrive out of order).
        // The SDK's clock, with fractions: a start rounded to the millisecond can land after the span's end.
        const ms = s.ms ?? 0;
        const span = start(`ui-calling handler ${s.type}`, s, {
          "ui_calling.handler.ms": ms,
          "ui_calling.handler.outcome": s.outcome ?? "ok",
        }, open.get(slot(s))?.at(-1), performance.timeOrigin + performance.now() - ms);
        if (s.outcome === "failed") span.setStatus({ code: SpanStatusCode.ERROR, message: "handler failed" });
        span.end();
        return;
      }
      case "event.recorded":
      case "event.repeat":
      case "event.failed": {
        const k = slot(s);
        const pending = open.get(k);
        const span = pending?.shift() ?? start(`ui-calling event ${s.type}`, s);
        if (pending && !pending.length) open.delete(k);
        span.setAttributes(base(s)); // keeps the key from `event.received`
        if (s.step === "event.repeat") span.setAttribute("ui_calling.repeat", true);
        if (s.step === "event.failed") fail(span, s);
        if (s.wake) span.addEvent("ui_calling.wake");
        span.end();
        return;
      }
    }
  };

  const traceContext = () => {
    const sc = trace.getSpanContext(context.active());
    return sc && trace.isSpanContextValid(sc) ? formatTraceparent(sc) : undefined;
  };

  return { onTrace, traceContext };
}

/**
 * The context to run a turn an event woke in, so it joins the trace the link started in:
 * `context.with(wokenContext(event), () => tracer.startActiveSpan("agent turn", …))`. Without a `traceparent`, the
 * active context.
 */
export function wokenContext(event: Pick<UiEvent, "traceparent">): Context {
  const parent = event.traceparent ? parseTraceparent(event.traceparent) : undefined;
  return parent ? trace.setSpanContext(context.active(), parent) : context.active();
}

/**
 * A tool as an agent SDK takes it: Anthropic's (`input_schema`), OpenAI's (`parameters`, or inside `function`), the
 * AI SDK's or MCP's (`inputSchema`), and `ui.tools()`.
 */
export type ToolDefinitionInput = {
  name?: string;
  description?: string;
  input_schema?: unknown;
  parameters?: unknown;
  inputSchema?: unknown;
  function?: { name: string; description?: string; parameters?: unknown };
};

const TOOL_DEFINITIONS = "gen_ai.tool.definitions";
const TOOLS_KEY = createContextKey("ui-calling tool definitions");

/**
 * The tools the model was given, as the `gen_ai.tool.definitions` attribute, for any span. Langfuse shows it in the
 * span's input, next to the messages on a model call. Agent SDKs leave it out, so a judge reading the trace never
 * sees the screens' descriptions the model read.
 */
export function toolDefinitions(tools: ToolDefinitionInput[]): Attributes {
  const defs = tools.map((t) => {
    const f = t.function ?? t;
    return { type: "function", name: f.name, description: f.description, parameters: t.input_schema ?? t.parameters ?? t.inputSchema ?? t.function?.parameters };
  });
  return { [TOOL_DEFINITIONS]: JSON.stringify(defs) };
}

/**
 * Runs `fn` with these tools in the context, so `toolDefinitionsProcessor` adds them to each model call started in
 * it: `withToolDefinitions(tools, () => client.messages.create({ tools, … }))`.
 */
export function withToolDefinitions<T>(tools: ToolDefinitionInput[], fn: () => T): T {
  return context.with(context.active().setValue(TOOLS_KEY, toolDefinitions(tools)[TOOL_DEFINITIONS]), fn);
}

/** The part of a span processor this needs, so the package keeps depending only on `@opentelemetry/api`. */
type StartedSpan = { attributes?: Attributes; setAttribute(key: string, value: string): unknown };

/**
 * A span processor that puts the tools from `withToolDefinitions` on the model calls an agent SDK traces (a span
 * with `gen_ai.operation.name` chat, text_completion or generate_content), unless the SDK already did. Register it
 * with your exporter: `new NodeTracerProvider({ spanProcessors: [toolDefinitionsProcessor(), new BatchSpanProcessor(…)] })`.
 */
export function toolDefinitionsProcessor() {
  const MODEL_CALLS = ["chat", "text_completion", "generate_content"];
  return {
    onStart(span: StartedSpan, parent: Context) {
      const defs = parent.getValue(TOOLS_KEY);
      const op = span.attributes?.["gen_ai.operation.name"];
      if (typeof defs === "string" && typeof op === "string" && MODEL_CALLS.includes(op) && span.attributes?.[TOOL_DEFINITIONS] === undefined) {
        span.setAttribute(TOOL_DEFINITIONS, defs);
      }
    },
    onEnd() {},
    forceFlush: () => Promise.resolve(),
    shutdown: () => Promise.resolve(),
  };
}

/** What every span carries: which link, which conversation, which event. */
function base(s: TraceStep): Attributes {
  return {
    "ui_calling.surface": s.surface,
    "ui_calling.session_id": s.sessionId,
    "ui_calling.conversation_id": s.conversationId,
    ...(s.type ? { "ui_calling.event.type": s.type } : {}),
    ...(s.key ? { "ui_calling.event.key": s.key } : {}),
    ...(s.eventId ? { "ui_calling.event.id": s.eventId } : {}),
    ...(s.wake !== undefined ? { "ui_calling.wake": s.wake } : {}),
  };
}

function failure(s: TraceStep): Attributes {
  return {
    ...(s.kind ? { "ui_calling.failure.kind": s.kind } : {}),
    ...(s.code ? { "ui_calling.failure.code": s.code } : {}),
    ...(s.reason ? { "ui_calling.failure.reason": s.reason } : {}),
  };
}

function formatTraceparent(sc: SpanContext) {
  return `00-${sc.traceId}-${sc.spanId}-${(sc.traceFlags & 0xff).toString(16).padStart(2, "0")}`;
}

function parseTraceparent(tp: string): SpanContext | undefined {
  const m = /^([0-9a-f]{2})-([0-9a-f]{32})-([0-9a-f]{16})-([0-9a-f]{2})$/.exec(tp.trim());
  if (!m || m[1] === "ff") return undefined;
  const sc: SpanContext = { traceId: m[2]!, spanId: m[3]!, traceFlags: parseInt(m[4]!, 16), isRemote: true };
  return trace.isSpanContextValid(sc) ? sc : undefined;
}
