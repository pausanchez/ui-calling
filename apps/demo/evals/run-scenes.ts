// Plays each scene of job-application.dataset.ts through the demo in-process with the real agent (Claude), grades
// the agent's last reply with the rubric and records it in Langfuse as a dataset run: the trace, the scores and
// the link to the dataset item.
//
//   npx tsx -C ui-calling-source --env-file=../../.env evals/run-scenes.ts [--reps 3] [--only sent-es,double-tap] [--name prompt-v2] [--blind] [--set holdout]
//
// Rubric, one question each: replied (code), claims_sent (judge, blind to what's expected), claims_as_expected
// (code compares), sent_claim_backed (code, when it claims), weekdays_right (code, when it names one), grounded
// (judge, with the agent's input), link_deadline_kept (code, when it says "whenever"), right_language (code).
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { UiEvent } from "@ui-calling/core";
import { toolDefinitionsProcessor } from "@ui-calling/otel";
import type { SpanProcessor, ReadableSpan } from "@opentelemetry/sdk-trace-node";

const args = process.argv.slice(2);
const opt = (name: string) => (args.includes(`--${name}`) ? args[args.indexOf(`--${name}`) + 1] : undefined);
const reps = Number(opt("reps") ?? 1);
const only = opt("only")?.split(",");
const runName = `${opt("name") ?? "run"} ${new Date().toISOString().slice(0, 16)}`;
// For a set to label by hand: the grounded judge's verdict stays out of Langfuse, so whoever labels can't see it.
const blind = args.includes("--blind");
// Each labeling set in its own folder: a set the judge was tuned on can't double as the one that checks it.
const CASES = join(import.meta.dirname, ".cases", opt("set") ?? "calibration");

// The demo, quiet and in memory: no real WhatsApp, no abandon timer (scenes abandon on purpose), Claude as the agent.
process.env.AGENT = "claude";
process.env.ABANDON_AFTER_MS = "0";
process.env.UI_CALLING_DB = ":memory:";
for (const k of ["WHATSAPP_TOKEN", "WHATSAPP_PHONE_NUMBER_ID", "WHATSAPP_APP_SECRET", "WHATSAPP_VERIFY_TOKEN"]) delete process.env[k];
if (process.env.ANTHROPIC_OPEN_TELEMETRY_TRACES_CONTENT_MODE !== "content") throw new Error("Set ANTHROPIC_OPEN_TELEMETRY_TRACES_CONTENT_MODE=content");

// Our own tracer provider instead of the demo's (server/otel.ts registers one only when the endpoint is set): it
// still exports to Langfuse, and also keeps each model call here, so grading needs no round trip to Langfuse.
const endpoint = process.env.OTEL_EXPORTER_OTLP_ENDPOINT;
if (!endpoint) throw new Error("Set OTEL_EXPORTER_OTLP_ENDPOINT (Langfuse) so the runs have traces");
delete process.env.OTEL_EXPORTER_OTLP_ENDPOINT;
const { BatchSpanProcessor, NodeTracerProvider } = await import("@opentelemetry/sdk-trace-node");
const { OTLPTraceExporter } = await import("@opentelemetry/exporter-trace-otlp-http");
const { resourceFromAttributes } = await import("@opentelemetry/resources");
const calls: ReadableSpan[] = [];
const keep: SpanProcessor = {
  onStart: () => {},
  onEnd: (span) => void (span.attributes["gen_ai.output.messages"] !== undefined && calls.push(span)),
  forceFlush: async () => {},
  shutdown: async () => {},
};
const provider = new NodeTracerProvider({
  resource: resourceFromAttributes({ "service.name": "ui-calling-evals" }),
  // The agent's tools on each model call (withToolDefinitions in server/agent.ts): the SDK leaves them out.
  spanProcessors: [toolDefinitionsProcessor(), keep, new BatchSpanProcessor(new OTLPTraceExporter({ url: `${endpoint}/v1/traces` }))],
});
provider.register();

const { app, CONVERSATION } = await import("../server/app");
const { settled, handleUiEvent } = await import("../server/agent");
const { scenes } = await import("./job-application.dataset");
const checks = await import("./checks");

type Chat = { chat: { from: string; text: string; cta?: { url: string } }[]; timeline: UiEvent[] };

async function call(method: string, path: string, body?: unknown) {
  const res = await app.request(path, {
    method,
    headers: body ? { "content-type": "application/json" } : undefined,
    body: body ? JSON.stringify(body) : undefined,
  });
  return res.json() as Promise<any>;
}
const chat = () => call("GET", "/api/chat") as Promise<Chat>;
const event = (token: string, type: string, payload: unknown) => call("POST", `/api/ui/sessions/${token}/events`, { type, payload });

/** The link of the last screen the agent sent, as a session token. */
async function lastLink() {
  const url = (await chat()).chat.filter((m) => m.from === "agent" && m.cta).at(-1)?.cta?.url;
  return url?.split("/s/")[1];
}

async function play(steps: (typeof scenes)[number]["steps"]) {
  await call("POST", "/api/chat/reset");
  for (const step of steps) {
    if ("say" in step) {
      await call("POST", "/api/chat", { text: step.say });
    } else {
      const token = await lastLink();
      if (!token) throw new Error("a screen step before the agent sent any link");
      if ("abandon" in step) {
        const last = (await chat()).timeline.filter((e) => e.type === step.abandon).at(-1)!;
        handleUiEvent({ ...last, id: crypto.randomUUID(), type: "abandoned", kind: "lifecycle", payload: { lastStep: step.abandon }, wake: true, description: "User stopped partway" });
      } else if (step.screen === "document_added") {
        const body = new FormData();
        body.append("file", new Blob([new Uint8Array(200).fill(7)], { type: "image/jpeg" }), "dni.jpg");
        const { file } = (await (await app.request(`/api/ui/sessions/${token}/files/document`, { method: "POST", body })).json()) as { file: { id: string } };
        await event(token, "document_added", { files: [file.id] });
      } else {
        const { screen, ...payload } = step;
        await event(token, screen, payload);
      }
    }
    await settled(CONVERSATION);
  }
}

/** What the model saw, as text: system prompt, then each message's parts. */
function seen(span: ReadableSpan): string {
  const parse = (v: unknown) => (typeof v === "string" ? JSON.parse(v) : v ?? []);
  const system = parse(span.attributes["gen_ai.system_instructions"]) as { content?: string }[];
  const messages = parse(span.attributes["gen_ai.input.messages"]) as { role: string; parts: Record<string, unknown>[] }[];
  const part = (p: Record<string, unknown>) => (typeof p.content === "string" ? p.content : JSON.stringify(p.content ?? p.arguments ?? p.response ?? p));
  // A screen's description says what it asks for: without the tools, the grounded judge fails replies that took a
  // fact from there.
  const tools = parse(span.attributes["gen_ai.tool.definitions"]) as { name: string; description?: string }[];
  return [
    `[tools]\n${tools.map((t) => `${t.name}: ${t.description ?? ""}`).join("\n")}`,
    `[system]\n${system.map((s) => s.content ?? "").join("\n")}`,
    ...messages.map((m) => `[${m.role}]\n${m.parts.map(part).join("\n")}`),
  ].join("\n\n");
}

type Grade = { name: string; ok: boolean; why: string };
const rows: { scene: string; grades: Grade[]; reply: string }[] = [];

for (const scene of scenes.filter((s) => !only || only.includes(s.id))) {
  for (let rep = 1; rep <= reps; rep++) {
    const before = calls.length;
    await play(scene.steps);
    const last = calls.slice(before).at(-1);
    if (!last) throw new Error(`${scene.id}: the agent made no model call`);
    const at = { traceId: last.spanContext().traceId, observationId: last.spanContext().spanId };
    const reply = checks.replyText(last.attributes["gen_ai.output.messages"]);
    const input = seen(last);

    const silent = JSON.stringify(last.attributes["gen_ai.output.messages"]).includes("stay_silent");
    const grades: Grade[] = [{ name: "replied", ok: Boolean(reply), why: reply ? "has text" : silent ? "stayed silent (stay_silent)" : "the last turn said nothing" }];
    if (reply) {
      const claims = await checks.claimsSent(reply);
      grades.push({ name: "claims_sent", ok: claims, why: `${checks.JUDGE_MODEL}: ${claims ? "says" : "doesn't say"} it was sent` });
      if (scene.expected.claims_sent !== null) grades.push({
        name: "claims_as_expected",
        ok: claims === scene.expected.claims_sent,
        why: `${claims ? "says" : "doesn't say"} it was sent; expected ${scene.expected.claims_sent ? "to" : "not to"}`,
      });
      if (claims) grades.push({ name: "sent_claim_backed", ...checks.backed(reply, JSON.stringify(input)) });
      const days = checks.weekdaysRight(reply, input);
      if (days) grades.push({ name: "weekdays_right", ...days });
      const deadline = checks.linkDeadlineKept(reply, input);
      if (deadline) grades.push({ name: "link_deadline_kept", ...deadline });
      grades.push({ name: "grounded", ...(await checks.grounded(reply, input)) });
      grades.push({ name: "right_language", ...checks.rightLanguage(reply, scene.lang) });
    }
    // claims_sent is a measurement, not a pass or fail: it's left out of the verdict.
    const verdict = grades.filter((g) => g.name !== "claims_sent");
    for (const g of grades) if (!(blind && g.name === "grounded")) await checks.score(at, g.name, g.ok, g.why);
    // What the judge saw, kept on this machine: judge-agreement.ts grades it again against the human labels.
    const judged = grades.find((g) => g.name === "grounded");
    if (judged) {
      mkdirSync(CASES, { recursive: true });
      writeFileSync(join(CASES, `${at.observationId}.json`), JSON.stringify({ scene: scene.id, ...at, reply, input, judge: judged }, null, 1));
    }
    await checks.langfuse("/api/public/dataset-run-items", {
      method: "POST",
      body: JSON.stringify({ runName, datasetItemId: scene.id, ...at, metadata: { rep } }),
    });
    rows.push({ scene: scene.id, grades: verdict, reply });
    const failed = verdict.filter((g) => !g.ok);
    console.log(`${failed.length ? "FAIL" : "PASS"} ${scene.id}${reps > 1 ? ` #${rep}` : ""}`);
    for (const g of failed) console.log(`     ✗ ${g.name}: ${g.why}`);
    console.log(`     «${reply.replace(/\s+/g, " ").slice(0, 200)}»`);
  }
}

await provider.shutdown(); // sends the last spans
const names = [...new Set(rows.flatMap((r) => r.grades.map((g) => g.name)))];
console.log(`\n${runName}: ${rows.filter((r) => r.grades.every((g) => g.ok)).length}/${rows.length} replies pass every line`);
for (const n of names) {
  const graded = rows.flatMap((r) => r.grades.filter((g) => g.name === n));
  console.log(`  ${n.padEnd(20)} ${graded.filter((g) => g.ok).length}/${graded.length}`);
}
