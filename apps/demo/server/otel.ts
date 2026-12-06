import { SpanStatusCode, context, trace, type Attributes } from "@opentelemetry/api";
import type { UiEvent } from "@ui-calling/core";
import { toolDefinitionsProcessor, wokenContext } from "@ui-calling/otel";
import { OTLPTraceExporter } from "@opentelemetry/exporter-trace-otlp-http";
import { resourceFromAttributes } from "@opentelemetry/resources";
import { BatchSpanProcessor, NodeTracerProvider } from "@opentelemetry/sdk-trace-node";

// OTEL_EXPORTER_OTLP_ENDPOINT=http://localhost:4318 sends each agent turn, and what the screens did after it, to any
// OTLP backend. Unset, the API is a no-op and nothing is sent.
if (process.env.OTEL_EXPORTER_OTLP_ENDPOINT) {
  new NodeTracerProvider({
    resource: resourceFromAttributes({ "service.name": process.env.OTEL_SERVICE_NAME ?? "ui-calling-demo" }),
    spanProcessors: [toolDefinitionsProcessor(), new BatchSpanProcessor(new OTLPTraceExporter())],
  }).register();
  console.log(`OpenTelemetry: sending traces to ${process.env.OTEL_EXPORTER_OTLP_ENDPOINT}`);
}

const tracer = trace.getTracer("ui-calling-demo");

/**
 * One agent turn as a span: links the agent creates inside it carry its trace, so screen steps join it. A turn a
 * screen event woke joins the trace of the link that event came from.
 */
export function agentTurn<T>(name: string, attributes: Attributes, fn: () => Promise<T>, woke?: UiEvent): Promise<T> {
  const ctx = woke ? wokenContext(woke) : context.active();
  return tracer.startActiveSpan(name, { attributes }, ctx, async (span) => {
    try {
      return await fn();
    } catch (err) {
      span.setStatus({ code: SpanStatusCode.ERROR, message: err instanceof Error ? err.message : String(err) });
      throw err;
    } finally {
      span.end();
    }
  });
}
