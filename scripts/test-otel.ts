// @ui-calling/otel: screen steps become spans in the agent turn's trace, even from another runtime instance, with
// errors marked and no payloads. In-process, on an in-memory exporter.
// Run: npx tsx -C ui-calling-source scripts/test-otel.ts
import assert from "node:assert/strict";
import { z } from "zod";
import { SpanStatusCode, context, trace } from "@opentelemetry/api";
import { AsyncLocalStorageContextManager } from "@opentelemetry/context-async-hooks";
import { BasicTracerProvider, InMemorySpanExporter, SimpleSpanProcessor, type ReadableSpan } from "@opentelemetry/sdk-trace-base";
import { MemoryStore, SurfaceError, createUiCalling, defineSurface, event, implement } from "@ui-calling/core";
import { otelTrace, toolDefinitions, toolDefinitionsProcessor, withToolDefinitions, wokenContext } from "@ui-calling/otel";

const exporter = new InMemorySpanExporter();
const provider = new BasicTracerProvider({ spanProcessors: [toolDefinitionsProcessor(), new SimpleSpanProcessor(exporter)] });
context.setGlobalContextManager(new AsyncLocalStorageContextManager().enable());
trace.setGlobalTracerProvider(provider);
const tracer = trace.getTracer("test-agent");

const seat = defineSurface({
  name: "seat",
  description: "Books seats.",
  input: z.object({}),
  data: z.object({ left: z.number() }),
  events: { booked: event(z.object({ seats: z.number(), card_holder: z.string() }), { describe: (p) => `Booked ${p.seats}`, wake: true }) },
});
let left = 1;
const store = new MemoryStore();
const make = () =>
  createUiCalling({
    baseUrl: "https://ui.example.com",
    store,
    ...otelTrace(),
    surfaces: [
      implement(seat, {
        resolve: async () => ({ left }),
        summarize: (d) => `${d.left} left.`,
        on: {
          booked: async ({ seats }, ctx) => {
            if (seats > left) throw new SurfaceError("sold_out", "Sold out", { refused: true });
            left -= seats;
            return ctx.resolve();
          },
        },
      }),
    ],
  });

// The agent's turn: the tool call runs inside its span.
const ui = make();
const { link, turn } = await tracer.startActiveSpan("agent turn", async (span) => {
  const link = await ui.call("show_seat", {}, { conversationId: "c1", subject: "u1" });
  span.end();
  return { link, turn: span.spanContext() };
});
const t = new URL(link.url).pathname.split("/").pop()!;

// Minutes later, on another instance, inside the screen's own HTTP request span.
const other = make();
await tracer.startActiveSpan("POST /events", async (req) => {
  await other.emit(t, "opened");
  await other.emit(t, "booked", { seats: 1, card_holder: "Ana Pérez" }, { key: "tap-otel-1" });
  await assert.rejects(other.emit(t, "booked", { seats: 1, card_holder: "Ana Pérez" }, { key: "tap-otel-2" }));
  req.end();
});
await new Promise((r) => setTimeout(r, 10));

const spans = exporter.getFinishedSpans();
const byName = (n: string) => spans.filter((s) => s.name === n);
const parentOf = (s: ReadableSpan) => s.parentSpanContext?.spanId;
const ours = spans.filter((s) => s.name.startsWith("ui-calling"));
const request = byName("POST /events")[0]!;

assert.ok(ours.every((s) => s.spanContext().traceId === turn.traceId), "every screen span is in the agent turn's trace");
assert.ok(ours.every((s) => s.attributes["ui_calling.session_id"] === link.sessionId && s.attributes["ui_calling.surface"] === "seat"));

const created = byName("ui-calling link seat")[0]!;
assert.equal(parentOf(created), turn.spanId, "the link is a child of the tool call");

const opened = byName("ui-calling event opened")[0]!;
assert.equal(parentOf(opened), turn.spanId, "events hang off the turn");
assert.equal(opened.links[0]?.context.spanId, request.spanContext().spanId, "and link to the request they arrived in");

const [ok, refused] = byName("ui-calling event booked");
assert.equal(ok!.attributes["ui_calling.event.key"], "tap-otel-1");
assert.equal(ok!.status.code, SpanStatusCode.UNSET);
assert.equal(refused!.status.code, SpanStatusCode.ERROR, "a failed action is an error span");
assert.equal(refused!.attributes["ui_calling.failure.kind"], "refused");
assert.equal(refused!.attributes["ui_calling.failure.reason"], "sold_out");

const [handled, threw] = byName("ui-calling handler booked");
assert.equal(parentOf(handled!), ok!.spanContext().spanId, "the handler is a child of its event");
assert.equal(handled!.attributes["ui_calling.handler.outcome"], "ok");
assert.equal(typeof handled!.attributes["ui_calling.handler.ms"], "number");
assert.equal(threw!.status.code, SpanStatusCode.ERROR);

// A booking wakes the agent; the refusal is explained on the screen and doesn't.
assert.equal(ok!.attributes["ui_calling.wake"], true);
assert.ok(ok!.events.some((e) => e.name === "ui_calling.wake"));
assert.equal(byName("ui-calling event error")[0]!.attributes["ui_calling.wake"], false);

const everything = JSON.stringify(spans.map((s) => ({ a: s.attributes, e: s.events, n: s.name })));
assert.ok(!everything.includes("Ana") && !everything.includes("card_holder") && !everything.includes("seats"), "no payloads");

// The turn the booking wakes joins the same trace, under the tool call that made the link.
const woke = (await store.listEvents({ sessionId: link.sessionId })).find((e) => e.wake)!;
const resumed = trace.getSpanContext(wokenContext(woke))!;
assert.deepEqual([resumed.traceId, resumed.spanId], [turn.traceId, turn.spanId]);

// No agent span active: no traceparent, and the spans still come out on their own.
exporter.reset();
const bare = await ui.call("show_seat", {}, { conversationId: "c2", subject: "u2" });
await ui.emit(new URL(bare.url).pathname.split("/").pop()!, "opened");
const loose = exporter.getFinishedSpans();
assert.equal(loose.length, 2);
assert.equal(new Set(loose.map((s) => s.spanContext().traceId)).size, 2, "without a turn, each step is its own root");

console.log("ok  otel: link, events and handlers land in the turn's trace, errors marked, no payloads");

// Tool definitions: the screens' descriptions, which agent SDKs leave out of their model-call spans.
const tools = ui.tools();
assert.deepEqual(JSON.parse(toolDefinitions(tools)["gen_ai.tool.definitions"] as string)[0], {
  type: "function", name: "show_seat", description: tools[0]!.description, parameters: tools[0]!.input_schema,
});
assert.deepEqual( // OpenAI's chat shape: the tool inside `function`
  JSON.parse(toolDefinitions([{ function: { name: "f", description: "d", parameters: { type: "object" } } }])["gen_ai.tool.definitions"] as string),
  [{ type: "function", name: "f", description: "d", parameters: { type: "object" } }],
);
exporter.reset();
withToolDefinitions(tools, () => {
  tracer.startSpan("anthropic.messages.create", { attributes: { "gen_ai.operation.name": "chat" } }).end();
  tracer.startSpan("POST /v1/messages").end();
});
tracer.startSpan("chat outside", { attributes: { "gen_ai.operation.name": "chat" } }).end();
const defsOn = (name: string) => exporter.getFinishedSpans().find((s) => s.name === name)!.attributes["gen_ai.tool.definitions"];
assert.ok(String(defsOn("anthropic.messages.create")).includes("Books seats."), "a model call inside gets the tools");
assert.equal(defsOn("POST /v1/messages"), undefined, "other spans don't");
assert.equal(defsOn("chat outside"), undefined, "nor model calls outside");
console.log("ok  otel: model calls inside withToolDefinitions carry gen_ai.tool.definitions");
