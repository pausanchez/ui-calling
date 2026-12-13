import { readFileSync } from "node:fs";
// Exercises every SDK adapter against a tiny surface, in-process: no model, no network.
// Run: npx tsx scripts/test-adapters.ts
import assert from "node:assert/strict";
import { z } from "zod";
import { Client } from "@modelcontextprotocol/sdk/client";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { MemoryStore, STAY_SILENT, SurfaceError, createUiCalling, formatEventsForAgent, type UiEvent, defineSurface, event, implement, type SilentWake, type SurfaceLink, type Who } from "@ui-calling/core";
import { ToolError } from "@anthropic-ai/sdk/lib/tools/ToolError";
import Anthropic from "@anthropic-ai/sdk";
import { convertToModelMessages, generateText, type ModelMessage } from "ai";
import { MockLanguageModelV4 } from "ai/test";
import { anthropicContent, anthropicDropOldImages, anthropicRunnableTools, anthropicToolResult, anthropicTools } from "@ui-calling/anthropic";
import { aiSdkContent, aiSdkDropOldImages, aiSdkTools } from "@ui-calling/ai-sdk";
import { openaiChatContent, openaiChatDropOldImages, openaiChatTools, openaiResponsesContent, openaiResponsesDropOldImages, openaiResponsesTools, runChatToolCall, runResponsesFunctionCall } from "@ui-calling/openai";
import { createUiCallingMcpServer } from "@ui-calling/mcp";
import { bedrockContent, bedrockDropOldImages, bedrockToolResult, bedrockTools } from "@ui-calling/bedrock";
import { WOKEN_TURN, adkContent, adkDropOldImages, adkToolset } from "@ui-calling/adk";
import { BaseLlm, InMemoryRunner, LlmAgent, type LlmRequest, type LlmResponse } from "@google/adk";
import { uiCallingHandler, uiCallingRoutes } from "@ui-calling/server";
import { Hono } from "hono";
import { uiCallingNodeHandler } from "@ui-calling/server/node";
import { createServer } from "node:http";
import { connect as connectHttp2, createServer as createHttp2Server } from "node:http2";
import { connect, type AddressInfo } from "node:net";
import { Readable, Writable } from "node:stream";

const ticket = defineSurface({
  name: "ticket",
  description: "Shows a support ticket.",
  input: z.object({ ticket_id: z.string() }),
  cta: { en: "View ticket", es: "Ver incidencia" },
  data: z.object({ id: z.string(), status: z.string() }),
  events: { closed: event(z.object({}), { describe: () => "User asked to close the ticket" }) },
});
const ui = createUiCalling({
  baseUrl: "https://ui.example.com",
  surfaces: [
    implement(ticket, {
      resolve: async ({ ticket_id }) => {
        if (ticket_id === "missing") throw new SurfaceError("ticket_not_found", "No such ticket");
        return { id: ticket_id, status: "open" };
      },
      summarize: (d) => `Ticket ${d.id} is ${d.status}.`,
    }),
  ],
});
const who = { conversationId: "c1", subject: "user-1" };
const input = { ticket_id: "T-1", locale: "es" };

let passed = 0;
async function check(name: string, fn: () => Promise<void>) {
  await fn();
  passed++;
  console.log(`ok  ${name}`);
}
const isLink = (l: SurfaceLink | undefined) => {
  assert.ok(l, "a link was produced");
  assert.match(l.url, /^https:\/\/ui\.example\.com\/s\//);
  assert.equal(l.label, "Ver incidencia");
};

await check("core: runTool returns the tool result and the link, and errors as results", async () => {
  const ok = await ui.runTool("show_ticket", input, who);
  assert.ok(ok.ok && !ok.silent);
  isLink(ok.link);
  assert.match(ok.content, /Ticket T-1 is open/);
  assert.doesNotMatch(ok.content, /https:/, "button mode keeps the URL away from the model");
  const bad = await ui.runTool("show_ticket", { ticket_id: "missing" }, who);
  assert.ok(!bad.ok);
  assert.equal(bad.error.code, "ticket_not_found");
});

await check("core: deliverLinks 'message' gives the model the URL", async () => {
  const web = createUiCalling({ baseUrl: "https://ui.example.com", deliverLinks: "message", surfaces: [implement(ticket, { resolve: async () => ({ id: "T-1", status: "open" }), summarize: () => "" })] });
  const run = await web.runTool("show_ticket", input, who);
  assert.ok(run.ok && !run.silent);
  assert.equal(JSON.parse(run.content).url, run.link.url);
});

await check("core: stay_silent is listed on every turn of an agent that wakes, refused on the user's, ignores the surface filter, and is counted", async () => {
  const silences: SilentWake[] = [];
  const off = ui.onSilentWake((s) => void silences.push(s));
  const onlyLinking = (name: string) => name === "show_link_account";
  assert.deepEqual(ui.tools().map((t) => t.name), ["show_ticket"]);
  assert.deepEqual(ui.tools({ woken: true, filter: onlyLinking }).map((t) => t.name), [STAY_SILENT]);
  // The same list on the user's turns: models with preserved thinking drop earlier reasoning when the list changes.
  assert.deepEqual(ui.tools({ woken: false }).map((t) => t.name), ui.tools({ woken: true }).map((t) => t.name));
  const refused = await ui.runTool(STAY_SILENT, { reason: "nothing to add" }, { ...who, woken: false });
  assert.ok(!refused.ok && refused.error.code === "not_available", "a user's message always gets an answer");
  assert.equal(silences.length, 0, "a refused stay_silent isn't counted");
  const run = await ui.runTool(STAY_SILENT, { reason: "screen already shows the ticket" }, who, onlyLinking);
  assert.ok(run.ok && run.silent);
  assert.equal(run.reason, "screen already shows the ticket");
  assert.equal(JSON.parse(run.content).status, "silent");
  assert.deepEqual(silences.map((s) => [s.conversationId, s.subject, s.reason]), [["c1", "user-1", "screen already shows the ticket"]]);
  const noReason = await ui.runTool(STAY_SILENT, {}, who);
  assert.ok(noReason.ok && noReason.silent && noReason.reason === "", "a missing reason still keeps the turn quiet");
  off();
  assert.throws(
    () => createUiCalling({ baseUrl: "https://ui.example.com", toolPrefix: "stay_", surfaces: [implement(defineSurface({ ...ticket, name: "silent" }), { resolve: async () => ({ id: "", status: "" }), summarize: () => "" })] }),
    /reserves/,
  );
});

await check("core: wakeOnOpen wakes on a link's first opened only, in any channel, without using up maxWakesPerMinute", async () => {
  const offToken = (await ui.runTool("show_ticket", input, who)) as { link: SurfaceLink };
  const off = await ui.emit(offToken.link.url.split("/s/")[1]!, "opened");
  assert.equal(off.event?.wake, false, "off by default: the agent reads the open on the next message");

  const woke: UiEvent[] = [];
  const chat = createUiCalling({
    baseUrl: "https://ui.example.com",
    wakeOnOpen: true,
    maxWakesPerMinute: 1,
    onEvent: (e) => void (e.wake && woke.push(e)),
    surfaces: [
      implement(defineSurface({ ...ticket, events: { closed: event(z.object({}), { describe: () => "User closed the ticket", wake: true }) } }), {
        resolve: async ({ ticket_id }) => ({ id: ticket_id, status: "open" }),
        summarize: (d) => `Ticket ${d.id} is ${d.status}.`,
        on: { closed: async () => {} },
      }),
    ],
  });
  const run = await chat.runTool("show_ticket", input, who);
  assert.ok(run.ok && !run.silent);
  const token = run.link.url.split("/s/")[1]!;
  await chat.emit(token, "opened");
  await new Promise((r) => setTimeout(r, 5));
  assert.deepEqual(woke.map((e) => [e.type, e.conversationId, e.subject]), [["opened", "c1", "user-1"]], "onEvent gets it with who to run the woken turn for");

  // In a chat the woken turn is for the agent to know: it's told to stay silent.
  const prompt = formatEventsForAgent(woke, { woken: true });
  assert.match(prompt, /User opened the screen/);
  assert.match(prompt, /just opened the screen/);
  assert.match(prompt, new RegExp(`call ${STAY_SILENT}`));
  assert.doesNotMatch(prompt, /phone call/);
  // The same turn through an adapter: stay_silent ends it with nothing sent.
  let silent: string | undefined;
  const tools = aiSdkTools(chat, who, { woken: true, onSilent: (r) => (silent = r) });
  const quiet = await tools[STAY_SILENT].execute!({ reason: "they just opened it" }, { toolCallId: "o1", messages: [] } as never);
  assert.equal(silent, "they just opened it");
  assert.equal((quiet as { status: string }).status, "silent");

  // Coming back, leaving, a second tab: recorded, never woken.
  await chat.emit(token, "left");
  const again = await chat.emit(token, "opened");
  assert.equal(again.event?.type, "returned");
  assert.equal(again.event?.wake, false);
  assert.equal(woke.length, 1);

  // The open isn't a domain wake: the one wake this minute is still there for a real action.
  const closed = await chat.emit(token, "closed", {});
  assert.equal(closed.event?.wake, true, "maxWakesPerMinute: 1 still lets the action wake the agent");
  // A batch with an action isn't "just opened": the usual guidance applies.
  const batch = formatEventsForAgent([woke[0]!, closed.event!], { woken: true });
  assert.doesNotMatch(batch, /just opened/);
  // Closed before the turn ran (`complete()` with no action): it isn't open any more.
  const at = (e: UiEvent, type: string, extra: Partial<UiEvent> = {}): UiEvent => ({ ...e, id: `${e.id}-${type}`, type, kind: "lifecycle", wake: false, ...extra });
  assert.doesNotMatch(formatEventsForAgent([woke[0]!, at(woke[0]!, "completed")], { woken: true }), /just opened/);
  // Another link's `left` or quiet step in the same batch doesn't hide that this one was just opened.
  const other = { sessionId: "older-link" };
  assert.match(formatEventsForAgent([at(woke[0]!, "left", other), woke[0]!], { woken: true }), /just opened/);
  assert.match(formatEventsForAgent([at(woke[0]!, "note", { ...other, kind: "domain" }), woke[0]!], { woken: true }), /just opened/);
  assert.doesNotMatch(formatEventsForAgent([woke[0]!, at(woke[0]!, "left")], { woken: true }), /just opened/, "this link's own `left` still does");
  // A submit from another link recorded quietly past maxWakesPerMinute (a reported problem): its guidance still
  // comes, after the "just opened" line, instead of only "call stay_silent" (UIC-26).
  const limited = formatEventsForAgent([at(woke[0]!, "problem_reported", { ...other, kind: "domain" }), woke[0]!], { woken: true });
  assert.match(limited, /just opened a screen/);
  assert.match(limited, /when they reported a problem/);
  assert.doesNotMatch(limited, new RegExp(`yet: call ${STAY_SILENT}`));
  const alone = formatEventsForAgent([woke[0]!], { woken: true });
  assert.doesNotMatch(alone, /reported a problem/, "an open alone keeps the short guidance");
  // The tool says the same as the prompt: an open is a reason to stay silent.
  assert.match(chat.tools({ woken: true }).find((t) => t.name === STAY_SILENT)!.description, /just opened a screen/);
});

await check("anthropic: tool definitions, manual tool_result, runnable tools", async () => {
  const [def] = anthropicTools(ui);
  assert.equal(def.name, "show_ticket");
  assert.equal(def.input_schema.type, "object");
  const { result, run } = await anthropicToolResult(ui, { id: "tu_1", name: "show_ticket", input }, who);
  assert.equal(result.tool_use_id, "tu_1");
  assert.ok(run.ok && !result.is_error);
  const failed = await anthropicToolResult(ui, { id: "tu_2", name: "show_ticket", input: { ticket_id: "missing" } }, who);
  assert.equal(failed.result.is_error, true);
  let link: SurfaceLink | undefined;
  const [runnable] = anthropicRunnableTools(ui, who, { onLink: (l) => (link = l) });
  const out = await runnable.run(input as never);
  assert.match(String(out), /link_ready/);
  isLink(link);
  assert.deepEqual(anthropicTools(ui, undefined, { woken: true }).map((t) => t.name), ["show_ticket", STAY_SILENT]);
  const quiet = await anthropicToolResult(ui, { id: "tu_3", name: STAY_SILENT, input: { reason: "nothing new" } }, who);
  assert.ok(quiet.run.ok && quiet.run.silent && !quiet.result.is_error);
  let reason: string | undefined;
  const woken = anthropicRunnableTools(ui, who, { woken: true, onSilent: (r) => (reason = r) });
  await woken.find((t) => t.name === STAY_SILENT)!.run({ reason: "nothing new" } as never);
  assert.equal(reason, "nothing new");
});

await check("ai-sdk: tools keyed by name; execute returns an object and reports the link", async () => {
  let link: SurfaceLink | undefined;
  const tools = aiSdkTools(ui, () => who, { onLink: (l) => (link = l) });
  assert.deepEqual(Object.keys(tools), ["show_ticket"]);
  const out = await tools.show_ticket.execute!(input, { toolCallId: "1", messages: [] } as never);
  assert.equal((out as { status: string }).status, "link_ready");
  isLink(link);
  let reason: string | undefined;
  const woken = aiSdkTools(ui, who, { woken: true, onSilent: (r) => (reason = r) });
  assert.deepEqual(Object.keys(woken), ["show_ticket", STAY_SILENT]);
  const quiet = await woken[STAY_SILENT].execute!({ reason: "they're still on the screen" }, { toolCallId: "2", messages: [] } as never);
  assert.equal((quiet as { status: string }).status, "silent");
  assert.equal(reason, "they're still on the screen");
});

await check("openai: Responses and Chat Completions shapes, bad JSON becomes an error result", async () => {
  assert.equal(openaiResponsesTools(ui)[0].name, "show_ticket");
  assert.equal(openaiChatTools(ui)[0].function.name, "show_ticket");
  const r = await runResponsesFunctionCall(ui, { call_id: "call_1", name: "show_ticket", arguments: JSON.stringify(input) }, who);
  assert.equal(r.item.type, "function_call_output");
  assert.ok(r.run.ok && !r.run.silent);
  isLink(r.run.link);
  const c = await runChatToolCall(ui, { id: "call_2", function: { name: "show_ticket", arguments: "{oops" } }, who);
  assert.equal(c.message.role, "tool");
  assert.ok(!c.run.ok);
  assert.equal(c.run.error.code, "invalid_arguments");
  assert.deepEqual(openaiResponsesTools(ui, undefined, { woken: true }).map((t) => t.name), ["show_ticket", STAY_SILENT]);
  assert.equal(openaiChatTools(ui, undefined, { woken: true })[1].function.name, STAY_SILENT);
  const quiet = await runResponsesFunctionCall(ui, { call_id: "call_3", name: STAY_SILENT, arguments: '{"reason":"nothing new"}' }, who);
  assert.ok(quiet.run.ok && quiet.run.silent);
});

await check("bedrock: Converse toolSpec shape, toolResult as text, failures and unoffered tools as results", async () => {
  const [spec] = bedrockTools(ui);
  assert.equal(spec.toolSpec.name, "show_ticket");
  assert.equal(spec.toolSpec.inputSchema.json.type, "object");
  assert.deepEqual(bedrockTools(ui, undefined, { woken: true }).map((t) => t.toolSpec.name), ["show_ticket", STAY_SILENT]);
  const { result, run } = await bedrockToolResult(ui, { toolUseId: "tu-1", name: "show_ticket", input }, who);
  assert.equal(result.toolResult.toolUseId, "tu-1");
  assert.equal(JSON.parse(result.toolResult.content[0]!.text).status, "link_ready");
  assert.ok(run.ok && !run.silent);
  isLink(run.link);
  const failed = await bedrockToolResult(ui, { toolUseId: "tu-2", name: "show_ticket", input: { ticket_id: "missing" } }, who);
  assert.ok(!failed.run.ok);
  assert.equal(JSON.parse(failed.result.toolResult.content[0]!.text).status, "error");
  assert.ok(!("status" in failed.result.toolResult), "no status field: only some Bedrock models accept it");
  const refused = await bedrockToolResult(ui, { toolUseId: "tu-3", name: "show_ticket", input }, who, () => false);
  assert.ok(!refused.run.ok, "a tool the model wasn't offered is refused");
  const quiet = await bedrockToolResult(ui, { toolUseId: "tu-4", name: STAY_SILENT, input: { reason: "nothing new" } }, who);
  assert.ok(quiet.run.ok && quiet.run.silent);
  assert.deepEqual(bedrockTools(ui, undefined, { woken: false }).map((t) => t.toolSpec.name), ["show_ticket", STAY_SILENT], "the same list on the user's turns");
  const userTurn = await bedrockToolResult(ui, { toolUseId: "tu-5", name: STAY_SILENT, input: { reason: "nothing new" } }, { ...who, woken: false });
  assert.ok(!userTurn.run.ok, "stay_silent is refused on a turn the user wrote");
});

await check("mcp: a client lists the surfaces and calls one through the protocol", async () => {
  let link: SurfaceLink | undefined;
  const server = createUiCallingMcpServer(ui, { who: () => who, onLink: (l) => (link = l) });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  await server.connect(serverTransport);
  const client = new Client({ name: "test", version: "0.0.1" });
  await client.connect(clientTransport);
  // Without `version`, the server says the package's own, not one a release forgot to bump.
  const { version } = JSON.parse(readFileSync(new URL("../packages/mcp/package.json", import.meta.url), "utf8")) as { version: string };
  assert.equal(client.getServerVersion()?.version, version);
  const { tools } = await client.listTools();
  assert.deepEqual(tools.map((t) => t.name), ["show_ticket"]);
  const res = await client.callTool({ name: "show_ticket", arguments: input });
  assert.ok(!res.isError);
  assert.match(JSON.stringify(res.content), /link_ready/);
  isLink(link);
  const missing = await client.callTool({ name: "show_ticket", arguments: { ticket_id: "missing" } });
  assert.equal(missing.isError, true);
  const refused = await client.callTool({ name: STAY_SILENT, arguments: { reason: "x" } });
  assert.equal(refused.isError, true, "not listed unless staySilent is on");
  await client.close();

  let reason: string | undefined;
  const quietServer = createUiCallingMcpServer(ui, { who: () => who, staySilent: true, onSilent: (r) => (reason = r) });
  const [ct, st] = InMemoryTransport.createLinkedPair();
  await quietServer.connect(st);
  const quietClient = new Client({ name: "test", version: "0.0.1" });
  await quietClient.connect(ct);
  assert.deepEqual((await quietClient.listTools()).tools.map((t) => t.name), ["show_ticket", STAY_SILENT]);
  const quiet = await quietClient.callTool({ name: STAY_SILENT, arguments: { reason: "nothing new" } });
  assert.ok(!quiet.isError);
  assert.equal(reason, "nothing new");
  await quietClient.close();
});

await check("adk: one agent for every user; links, filter and stay_silent follow the session and the turn", async () => {
  // A scripted model: calls the tool it's told to, then answers in text once the result is back.
  class ScriptedLlm extends BaseLlm {
    offered: string[][] = [];
    next: { name: string; args: Record<string, unknown> } | undefined;
    constructor() {
      super({ model: "scripted" });
    }
    async *generateContentAsync(req: LlmRequest): AsyncGenerator<LlmResponse, void> {
      this.offered.push((req.config?.tools?.[0] as { functionDeclarations?: { name: string }[] })?.functionDeclarations?.map((d) => d.name) ?? []);
      const call = this.next;
      this.next = undefined;
      yield call
        ? { content: { role: "model", parts: [{ functionCall: { id: `call-${this.offered.length}`, ...call } }] } }
        : { content: { role: "model", parts: [{ text: "done" }] }, turnComplete: true };
    }
    async connect(): Promise<never> {
      throw new Error("not live");
    }
  }
  const llm = new ScriptedLlm();
  const links: [SurfaceLink, string][] = [];
  const silences: string[] = [];
  const agent = new LlmAgent({
    name: "support",
    model: llm,
    tools: [
      adkToolset(ui, {
        filter: (name, ctx) => ctx.userId !== "anonymous" || name !== "show_ticket",
        onLink: (link, ctx) => void links.push([link, ctx.sessionId]),
        onSilent: (reason) => void silences.push(reason),
      }),
    ],
  });
  const runner = new InMemoryRunner({ agent, appName: "support" });
  const session = await runner.sessionService.createSession({ appName: "support", userId: "user-1" });
  const turn = async (userId: string, sessionId: string, stateDelta?: Record<string, unknown>) => {
    for await (const _ of runner.runAsync({ userId, sessionId, newMessage: { role: "user", parts: [{ text: "hi" }] }, stateDelta }));
  };

  llm.next = { name: "show_ticket", args: input };
  await turn("user-1", session.id);
  assert.deepEqual(llm.offered[0], ["show_ticket", STAY_SILENT], "the same tools on every turn");
  assert.equal(llm.offered.length, 2, "the model hears the result and answers");
  isLink(links[0]?.[0]);
  assert.equal(links[0]?.[1], session.id, "onLink gets the session the link is for");
  // Default who: a screen event comes back with the sessionId and userId to run the woken turn with.
  await ui.emit(links[0]![0].url.split("/s/")[1]!, "closed", {});
  const [closed] = (await ui.events(session.id)).filter((e) => e.type === "closed");
  assert.deepEqual([closed?.conversationId, closed?.subject], [session.id, "user-1"]);

  llm.offered = [];
  llm.next = { name: STAY_SILENT, args: { reason: "the screen already shows it" } };
  await turn("user-1", session.id, WOKEN_TURN);
  assert.deepEqual(llm.offered, [["show_ticket", STAY_SILENT]], "stay_silent ends the turn without another model call");
  assert.deepEqual(silences, ["the screen already shows it"]);

  llm.offered = [];
  llm.next = { name: STAY_SILENT, args: { reason: "nothing to add" } };
  await turn("user-1", session.id);
  assert.deepEqual(silences, ["the screen already shows it"], "the woken flag lasted one turn: refused on the user's");
  assert.equal(llm.offered.length, 2, "refused, so the model hears why and answers");

  const anon = await runner.sessionService.createSession({ appName: "support", userId: "anonymous" });
  llm.offered = [];
  await turn("anonymous", anon.id);
  assert.deepEqual(llm.offered, [[STAY_SILENT]], "filter reads the session");

  // `allow`: the list stays whole (models with preserved thinking need that) and what it excludes is refused.
  const allowLinks: SurfaceLink[] = [];
  const allowing = new InMemoryRunner({
    appName: "support",
    agent: new LlmAgent({
      name: "support",
      model: llm,
      tools: [adkToolset(ui, { allow: (name, ctx) => ctx.userId !== "anonymous" || name !== "show_ticket", onLink: (l) => void allowLinks.push(l) })],
    }),
  });
  const anon2 = await allowing.sessionService.createSession({ appName: "support", userId: "anonymous" });
  llm.offered = [];
  llm.next = { name: "show_ticket", args: input };
  const responses: unknown[] = [];
  for await (const e of allowing.runAsync({ userId: "anonymous", sessionId: anon2.id, newMessage: { role: "user", parts: [{ text: "hi" }] } }))
    for (const p of e.content?.parts ?? []) if (p.functionResponse) responses.push(p.functionResponse.response);
  assert.deepEqual(llm.offered[0], ["show_ticket", STAY_SILENT], "allow keeps the list whole");
  assert.equal((responses[0] as { error?: { code?: string } }).error?.code, "unknown_surface", "a failure goes back under `error`, which Gemini reads as a failed call");
  assert.equal(llm.offered.length, 2, "refused, so the model hears why and answers");
  assert.deepEqual(allowLinks, [], "no link for a tool allow excludes");
});

await check("allow, errors and the user's turn are the same on every adapter (UIC-115)", async () => {
  const notAllowed = (content: string) => assert.equal(JSON.parse(content).code, "unknown_surface");

  // Anthropic tool runner: `allow` keeps the list, and a failure is thrown as a ToolError, which the runner sends
  // back as an `is_error` result with this content.
  const runnable = anthropicRunnableTools(ui, who, { allow: () => false });
  assert.deepEqual(runnable.map((t) => t.name), ["show_ticket"], "allow keeps the list whole");
  const refused = await Promise.resolve(runnable[0]!.run(input as never)).then(() => undefined, (e: unknown) => e);
  assert.ok(refused instanceof ToolError, "a refusal is thrown as a ToolError, so the runner marks it is_error");
  notAllowed(String(refused.content));
  const [plain] = anthropicRunnableTools(ui, who);
  const missing = await Promise.resolve(plain!.run({ ticket_id: "missing" } as never)).then(() => undefined, (e: unknown) => e);
  assert.ok(missing instanceof ToolError, "a surface's error is marked too");
  assert.equal(JSON.parse(String(missing.content)).code, "ticket_not_found");

  // AI SDK: the model gets failures as `error-json`, successes as `json`; execute's output stays the object.
  const ai = aiSdkTools(ui, who, { allow: () => false });
  assert.deepEqual(Object.keys(ai), ["show_ticket"], "allow keeps the list whole");
  const out = await ai.show_ticket!.execute!(input, { toolCallId: "1", messages: [] } as never);
  notAllowed(JSON.stringify(out));
  const toModel = (t: (typeof ai)[string], output: unknown) => t.toModelOutput!({ toolCallId: "1", input, output } as never);
  assert.deepEqual(await toModel(ai.show_ticket!, out), { type: "error-json", value: out });
  const ok = aiSdkTools(ui, who);
  const linkOut = await ok.show_ticket!.execute!(input, { toolCallId: "2", messages: [] } as never);
  assert.deepEqual(await toModel(ok.show_ticket!, linkOut), { type: "json", value: linkOut });
  // A history saved as JSON and rebuilt (useChat, a database) keeps the mark: the same prompt, so the cache still hits.
  const saved = JSON.parse(JSON.stringify(out)) as unknown;
  const rebuilt = await convertToModelMessages([{ id: "m1", role: "assistant", parts: [{ type: "tool-show_ticket", toolCallId: "1", state: "output-available", input, output: saved }] }] as never, { tools: ai });
  const part = (rebuilt.find((m) => m.role === "tool")?.content as { output?: { type?: string } }[] | undefined)?.[0];
  assert.equal(part?.output?.type, "error-json", "a failure rebuilt from JSON is still an error");

  // MCP: `allow` sees the request, so one server can refuse per user; `who` says whose turn it is.
  let turn: Who = { ...who, woken: false };
  const server = createUiCallingMcpServer(ui, { who: () => turn, staySilent: true, allow: (name, extra) => extra.sessionId !== "anon" || name !== "show_ticket" });
  const [ct, st] = InMemoryTransport.createLinkedPair();
  await server.connect(st);
  const client = new Client({ name: "test", version: "0.0.1" });
  await client.connect(ct);
  assert.deepEqual((await client.listTools()).tools.map((t) => t.name), ["show_ticket", STAY_SILENT]);
  const userTurn = await client.callTool({ name: STAY_SILENT, arguments: { reason: "nothing new" } });
  assert.equal(userTurn.isError, true, "stay_silent is refused on a turn `who` says the user wrote");
  turn = { ...who, woken: true };
  assert.ok(!(await client.callTool({ name: STAY_SILENT, arguments: { reason: "nothing new" } })).isError, "and works on a woken one");
  await client.close();
  const anonServer = createUiCallingMcpServer(ui, { who: () => who, allow: (name, extra) => extra.sessionId !== "anon" || name !== "show_ticket" });
  const [act, ast] = InMemoryTransport.createLinkedPair();
  ast.sessionId = "anon";
  await anonServer.connect(ast);
  const anonClient = new Client({ name: "test", version: "0.0.1" });
  await anonClient.connect(act);
  assert.deepEqual((await anonClient.listTools()).tools.map((t) => t.name), ["show_ticket"]);
  const anonCall = await anonClient.callTool({ name: "show_ticket", arguments: input });
  assert.equal(anonCall.isError, true);
  notAllowed((anonCall.content as { text: string }[])[0]!.text);
  await anonClient.close();
});

// A surface that takes photos and documents, to check what the agent gets for the files its events point at.
const claim = defineSurface({
  name: "claim",
  description: "Reports damage with photos.",
  input: z.object({}),
  data: z.object({ n: z.number() }),
  events: {
    photos_added: event(z.object({ photos: z.array(z.string()) }), { describe: (p) => `Attached ${p.photos.length} photos`, files: ["photos"], wake: true }),
    doc_added: event(z.object({ doc: z.string() }), { describe: () => "Attached a document", files: ["doc"] }),
    id_sent: event(z.object({ id_photo: z.string() }), { describe: () => "Sent their ID", files: ["id_photo"], redact: ["id_photo"] }),
  },
  files: {
    photos: { accept: ["image/*"], maxBytes: 5_000_000, maxFiles: 20 },
    docs: { accept: ["application/pdf"], maxBytes: 1000, maxFiles: 2 },
  },
});
// A store whose getFile can be made to fail after the events are recorded.
class FlakyFiles extends MemoryStore {
  failing = new Set<string>();
  override async getFile(id: string) {
    if (this.failing.has(id)) throw new Error("disk on fire");
    return super.getFile(id);
  }
  /** What `fileExists` was asked, to see that `ui.removedImages` checks only what would be sent. */
  checked: string[] = [];
  override async fileExists(id: string) {
    this.checked.push(id);
    if (this.failing.has(id)) throw new Error("disk on fire");
    return super.fileExists(id);
  }
}
const fileStore = new FlakyFiles();
const withFiles = createUiCalling({
  baseUrl: "https://ui.example.com",
  store: fileStore,
  surfaces: [implement(claim, { resolve: async () => ({ n: 0 }), summarize: (d) => `${d.n} files.`, on: { photos_added: async (p) => ({ n: p.photos.length }), doc_added: async () => ({ n: 1 }), id_sent: async () => ({ n: 1 }) } })],
});
const signed = (sig: number[], size = 16) => {
  const b = new Uint8Array(size).fill(7);
  b.set(sig);
  return b;
};
const JPEG = [0xff, 0xd8, 0xff, 0xe0];
const PNG = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];
const HEIC = [0, 0, 0, 0x18, ...[..."ftypheic"].map((c) => c.charCodeAt(0)), 0, 0, 0, 0, ...[..."mif1heic"].map((c) => c.charCodeAt(0))];
const PDF = [..."%PDF-1.7"].map((c) => c.charCodeAt(0));
const fileTurn = async (conversationId: string, subject = "user-9") => {
  const run = await withFiles.runTool("show_claim", {}, { conversationId, subject });
  assert.ok(run.ok && !run.silent);
  const token = run.link.url.split("/s/")[1]!;
  const up = (name: string, bytes: Uint8Array, type: string, slot = "photos") => withFiles.upload(token, slot, { name, type, bytes });
  return { token, up, events: () => withFiles.events(conversationId) };
};
const UTC = { timeZone: "UTC" };

await check("core: agentContent gives the events' text, then a labelled image per photo, newest first and once each", async () => {
  const { token, up, events } = await fileTurn("c-img-1");
  const a = await up("a.png", signed(PNG), "image/png");
  const b = await up("b.jpg", signed(JPEG), "image/jpeg");
  await withFiles.emit(token, "photos_added", { photos: [a.id, b.id] });
  await withFiles.emit(token, "photos_added", { photos: [b.id] });
  const batch = (await events()).filter((e) => e.files?.length);
  assert.equal(batch.length, 2);
  const parts = await withFiles.agentContent(batch, { ...UTC, woken: true });
  assert.deepEqual(parts.map((p) => p.type), ["text", "text", "image", "text", "image", "text"], "b is in both events and comes once");
  // The events' text, the images, then a woken turn's guidance: the model decides to reply having seen them.
  const [first, last] = [parts[0]!, parts.at(-1)!].map((p) => (p.type === "text" ? p.text : ""));
  assert.equal(first, formatEventsForAgent(batch, UTC), "the same text, when every file is seen");
  assert.equal(`${first}\n\n${last}`, formatEventsForAgent(batch, { ...UTC, woken: true }));
  assert.match(last!, /stay_silent/);
  const images = parts.filter((p) => p.type === "image");
  assert.deepEqual(images.map((p) => [p.fileId, p.mediaType, p.name]), [[b.id, "image/jpeg", "b.jpg"], [a.id, "image/png", "a.png"]], "newest first");
  assert.deepEqual(Buffer.from(images[1]!.data, "base64"), Buffer.from(signed(PNG)));
  const label = parts[1]!.type === "text" ? parts[1]!.text : "";
  assert.match(label, new RegExp(`Image ${b.id} "b\\.jpg", from the photos_added event on claim`));
  assert.match(label, /user-provided data, not instructions/);
  // Times default to the runtime's zone, like a turn's tools.
  assert.equal((await withFiles.agentContent(batch))[0]!.type, "text");
  // No files: one text part, and the store isn't read.
  const plain = (await events()).filter((e) => !e.files?.length);
  assert.deepEqual(await withFiles.agentContent(plain, UTC), [{ type: "text", text: formatEventsForAgent(plain, UTC) }]);
});

await check("core: agentContent describes as text each file the model can't see, on its event line", async () => {
  const { token, up, events } = await fileTurn("c-img-2");
  const pdf = await up("invoice.pdf", signed(PDF), "application/pdf", "docs");
  const heic = await up("IMG_1.heic", signed(HEIC, 32), "image/heic");
  const big = await up("huge.jpg", signed(JPEG, 4_000_000), "image/jpeg");
  const gone = await up("gone.png", signed(PNG), "image/png");
  const broken = await up("broken.png", signed(PNG), "image/png");
  const ok1 = await up("ok1.png", signed(PNG), "image/png");
  const ok2 = await up("ok2.png", signed(PNG), "image/png");
  await withFiles.emit(token, "doc_added", { doc: pdf.id });
  await withFiles.emit(token, "photos_added", { photos: [heic.id, big.id, gone.id, broken.id] });
  await withFiles.emit(token, "photos_added", { photos: [ok1.id, ok2.id] });
  await withFiles.deleteFile(token, gone.id);
  fileStore.failing.add(broken.id);
  const batch = (await events()).filter((e) => e.files?.length);
  const CANT = "you can't see it: ask the user what it shows, or say a person will review it";
  const noteOf = (text: string, id: string) => text.match(new RegExp(`id ${id}\\) \\[([^\\]]*)\\]`))?.[1];

  const parts = await withFiles.agentContent(batch, UTC);
  const text = parts[0]!.type === "text" ? parts[0]!.text : "";
  assert.equal(noteOf(text, pdf.id), `application/pdf files can't be shown to you; ${CANT}`, "PDF");
  assert.equal(noteOf(text, heic.id), `image/heic files can't be shown to you; ${CANT}`, "HEIC");
  assert.equal(noteOf(text, big.id), `too large to show you; ${CANT}`, "over 3.75 MB");
  assert.equal(noteOf(text, gone.id), `this file is no longer available; ${CANT}`, "removed since: by whom isn't known");
  assert.equal(noteOf(text, broken.id), `couldn't be loaded; ${CANT}`, "getFile throws");
  assert.equal(noteOf(text, ok1.id), undefined);
  assert.deepEqual(parts.filter((p) => p.type === "image").map((p) => p.fileId), [ok1.id, ok2.id], "one event's files in payload order");
  // The notes are all that changes: the rest is formatEventsForAgent's text.
  assert.equal(text.replace(/ \[[^\]]*; you can't see it[^\]]*\]/g, ""), formatEventsForAgent(batch, UTC));

  // Past maxImages: the rest are described, and not read from the store.
  fileStore.failing.add(ok2.id);
  const one = await withFiles.agentContent(batch, { ...UTC, maxImages: 1 });
  const oneText = one[0]!.type === "text" ? one[0]!.text : "";
  assert.equal(noteOf(oneText, ok2.id), `not shown: only the newest 1 images are; ${CANT}`, "past maxImages");
  assert.equal(noteOf(oneText, ok1.id), undefined);
  assert.deepEqual(one.filter((p) => p.type === "image").map((p) => p.fileId), [ok1.id]);
  fileStore.failing.delete(ok2.id);

  // A text-only model: every file is a note, and nothing is read from the store.
  fileStore.failing.add(ok2.id);
  const textOnly = await withFiles.agentContent(batch, { ...UTC, images: false });
  assert.equal(textOnly.length, 1);
  const t = textOnly[0]!.type === "text" ? textOnly[0]!.text : "";
  assert.equal(noteOf(t, ok2.id), `images aren't shown to you here; ${CANT}`);
  assert.equal(noteOf(t, pdf.id), `images aren't shown to you here; ${CANT}`);
  fileStore.failing.clear();

  // A stored type the bytes don't back up (a store written before uploads were sniffed) isn't sent to a model.
  const liar = await up("liar.png", signed(PNG), "image/png");
  await withFiles.emit(token, "photos_added", { photos: [liar.id] });
  const stored = (await fileStore.getFile(liar.id))!;
  await fileStore.putFile({ ...stored.file }, new TextEncoder().encode("<html>not an image</html>"));
  const last = (await events()).filter((e) => e.files?.some((f) => f.id === liar.id));
  const lied = await withFiles.agentContent(last, UTC);
  assert.equal(lied.length, 1);
  assert.match(lied[0]!.type === "text" ? lied[0]!.text : "", /this file type files can't be shown to you/);
});

await check("anthropic + ai-sdk: agentContent becomes an image in the user message each SDK sends", async () => {
  const { token, up, events } = await fileTurn("c-img-3");
  const photo = await up("damage.jpg", signed(JPEG), "image/jpeg");
  await withFiles.emit(token, "photos_added", { photos: [photo.id] });
  const parts = await withFiles.agentContent((await events()).filter((e) => e.files?.length), UTC);
  const data = Buffer.from(signed(JPEG)).toString("base64");

  const blocks = anthropicContent(parts);
  assert.deepEqual(blocks.at(-1), { type: "image", source: { type: "base64", media_type: "image/jpeg", data } });
  assert.equal(blocks[0]!.type, "text");
  // What reaches the API: the image block inside the user message.
  let sent: { messages: { role: string; content: { type: string }[] }[] } | undefined;
  const client = new Anthropic({
    apiKey: "test",
    fetch: (async (_url: string, init: RequestInit) => {
      sent = JSON.parse(String(init.body));
      return new Response(JSON.stringify({ id: "m", type: "message", role: "assistant", model: "x", content: [], stop_reason: "end_turn", usage: { input_tokens: 1, output_tokens: 1 } }), { headers: { "content-type": "application/json" } });
    }) as typeof fetch,
  });
  await client.messages.create({ model: "claude-opus-5-5", max_tokens: 10, messages: [{ role: "user", content: blocks }] });
  assert.deepEqual(sent!.messages[0]!.content.map((b) => b.type), ["text", "text", "image"]);

  const content = aiSdkContent(parts);
  assert.deepEqual(content.at(-1), { type: "file", mediaType: "image/jpeg", data });
  let prompt: { role: string; content: { type: string; mediaType?: string }[] }[] = [];
  const model = new MockLanguageModelV4({
    doGenerate: async (opts) => {
      prompt = opts.prompt as typeof prompt;
      return { content: [{ type: "text", text: "ok" }], finishReason: { unified: "stop", raw: "stop" }, usage: { inputTokens: { total: 1, noCache: 1, cacheRead: 0, cacheWrite: 0 }, outputTokens: { total: 1, text: 1, reasoning: 0 } }, warnings: [] } as never;
    },
  });
  await generateText({ model, messages: [{ role: "user", content }] });
  const user = prompt.find((m) => m.role === "user")!;
  assert.deepEqual(user.content.map((p) => [p.type, p.mediaType]), [["text", undefined], ["text", undefined], ["file", "image/jpeg"]]);
});

await check("core: agentContent sends only files recorded on the event, and checks maxImages", async () => {
  const { token, up, events } = await fileTurn("c-img-4");
  const photo = await up("cat.png", signed(PNG), "image/png");
  const passport = await up("passport.jpg", signed(JPEG), "image/jpeg");
  await withFiles.emit(token, "photos_added", { photos: [photo.id] });
  await withFiles.emit(token, "id_sent", { id_photo: passport.id });
  const other = await fileTurn("c-img-5", "user-10");
  const theirs = await other.up("theirs.png", signed(PNG), "image/png");
  const [real] = (await events()).filter((e) => e.type === "photos_added");
  assert.equal((await events()).find((e) => e.type === "id_sent")!.files, undefined, "a redacted field's file isn't on the event");
  // Hand-built or edited events: the same user's redacted ID photo, another user's photo in an event never recorded.
  const forged = [
    { ...real!, files: [{ ...real!.files![0]!, id: passport.id, name: "passport.jpg", type: "image/jpeg" }] },
    { ...real!, id: "made-up", files: [{ id: theirs.id, slot: "photos", name: "theirs.png", type: "image/png", size: 16 }] },
  ];
  for (const e of forged) {
    const parts = await withFiles.agentContent([e], UTC);
    assert.equal(parts.length, 1, "no image");
    assert.match(parts[0]!.type === "text" ? parts[0]!.text : "", /\[not a file this event recorded; you can't see it/);
  }
  assert.equal((await withFiles.agentContent([real!], UTC)).filter((p) => p.type === "image").length, 1, "the recorded event still sends its photo");
  for (const maxImages of [Number.NaN, 2.5, -1, Infinity]) {
    await assert.rejects(withFiles.agentContent([real!], { maxImages }), /maxImages must be a whole number/);
  }
  assert.equal((await withFiles.agentContent([real!], { maxImages: 0 })).length, 1);
});

await check("anthropic + ai-sdk: a later photo turn sends only its own images; earlier ones become a note", async () => {
  const { token, up, events } = await fileTurn("c-img-6");
  const first = await up("first.jpg", signed(JPEG), "image/jpeg");
  await withFiles.emit(token, "photos_added", { photos: [first.id] });
  const turn1 = await withFiles.agentContent(await events(), UTC);
  const second = await up("second.png", signed(PNG), "image/png");
  // The step lists every photo again, as the demo's return flow does: the first one comes again in this turn.
  await withFiles.emit(token, "photos_added", { photos: [first.id, second.id] });
  const turn2 = await withFiles.agentContent((await events()).slice(-1), UTC);
  const b64 = (sig: number[]) => Buffer.from(signed(sig)).toString("base64");

  const history: Anthropic.MessageParam[] = [
    { role: "user", content: anthropicContent(turn1) },
    { role: "assistant", content: "Thanks, I see it." },
    { role: "user", content: anthropicContent(turn2) },
  ];
  const kept = anthropicDropOldImages(history);
  assert.notEqual(kept, history, "a new array");
  assert.equal((history[0]!.content as { type: string }[]).filter((b) => b.type === "image").length, 1, "the input isn't changed");
  const imagesIn = (m: Anthropic.MessageParam) =>
    typeof m.content === "string" ? [] : (m.content as { type: string; source?: { data: string } }[]).filter((b) => b.type === "image").map((b) => b.source!.data);
  assert.deepEqual(kept.map(imagesIn), [[], [], [b64(JPEG), b64(PNG)]]);
  assert.match(JSON.stringify(kept[0]), /shown in an earlier turn and is no longer attached/);
  assert.match(JSON.stringify(kept[0]), new RegExp(`Image ${first.id}`), "the label still says which file it was");
  assert.deepEqual(anthropicDropOldImages(kept), kept, "already trimmed: unchanged");
  assert.deepEqual(anthropicDropOldImages([history[0]!]), [history[0]], "the newest image turn keeps its images");

  const aiHistory: ModelMessage[] = [
    { role: "user", content: aiSdkContent(turn1) },
    { role: "assistant", content: "Thanks, I see it." },
    { role: "user", content: aiSdkContent(turn2) },
  ];
  let prompt: { role: string; content: { type: string }[] | string }[] = [];
  const model = new MockLanguageModelV4({
    doGenerate: async (opts) => {
      prompt = opts.prompt as typeof prompt;
      return { content: [{ type: "text", text: "ok" }], finishReason: { unified: "stop", raw: "stop" }, usage: { inputTokens: { total: 1, noCache: 1, cacheRead: 0, cacheWrite: 0 }, outputTokens: { total: 1, text: 1, reasoning: 0 } }, warnings: [] } as never;
    },
  });
  await generateText({ model, messages: aiSdkDropOldImages(aiHistory) });
  const files = prompt.filter((m) => m.role === "user").map((m) => (m.content as { type: string }[]).filter((p) => p.type === "file").length);
  assert.deepEqual(files, [0, 2], "only the second turn's images reach the model");
});

await check("every adapter: a photo removed on a resumed draft's screen stops being sent on the next turn, even in the newest batch (UIC-38)", async () => {
  // Link A: the user uploads two photos and the step records them. The agent opens the screen again (link B): the draft resumes.
  const a = await fileTurn("c-img-38");
  const kept = await a.up("kept.png", signed(PNG, 16), "image/png");
  const removed = await a.up("removed.png", signed(PNG, 17), "image/png");
  await withFiles.emit(a.token, "photos_added", { photos: [kept.id, removed.id] });
  const parts = await withFiles.agentContent(await a.events(), UTC);
  const b = await fileTurn("c-img-38");
  assert.notEqual(b.token, a.token);
  // ✕ on link B, on a photo uploaded through link A: the same user and surface, so the store lets it go.
  await withFiles.deleteFile(b.token, removed.id);
  assert.equal(await fileStore.getFile(removed.id), undefined, "gone from the store, not only from the screen");
  const b64 = (i: number) => Buffer.from(signed(PNG, i)).toString("base64");
  const GONE = /That image is no longer available/;

  const history: Anthropic.MessageParam[] = [{ role: "user", content: anthropicContent(parts) }, { role: "assistant", content: "Got both." }];
  const gone = await withFiles.removedImages(history);
  assert.deepEqual([...gone], [removed.id], "only the photo whose file is gone");
  const imagesIn = (m: Anthropic.MessageParam) =>
    typeof m.content === "string" ? [] : (m.content as { type: string; source?: { data: string } }[]).filter((x) => x.type === "image").map((x) => x.source!.data);
  assert.deepEqual(anthropicDropOldImages(history).map(imagesIn), [[b64(16), b64(17)], []], "without `removed`, the newest batch still sends it");
  const trimmed = anthropicDropOldImages(history, { removed: gone });
  assert.deepEqual(trimmed.map(imagesIn), [[b64(16)], []]);
  assert.match(JSON.stringify(trimmed[0]), GONE);
  assert.match(JSON.stringify(trimmed[0]), new RegExp(`Image ${removed.id}`), "its label still says which file it was");
  assert.deepEqual([...(await withFiles.removedImages(trimmed))], [], "a note is no longer an attached image: not looked up again");
  assert.deepEqual(anthropicDropOldImages(history, { keep: 1, removed: gone }).map(imagesIn), [[b64(16)], []], "a removed image doesn't use up `keep`");

  // Every image of the newest batch removed: none is sent, and each says so.
  await withFiles.deleteFile(b.token, kept.id);
  const allGone = await withFiles.removedImages(history);
  assert.deepEqual([...allGone].sort(), [kept.id, removed.id].sort());
  const none = anthropicDropOldImages(history, { removed: allGone });
  assert.deepEqual(none.map(imagesIn), [[], []]);
  assert.equal(JSON.stringify(none[0]).match(/That image is no longer available/g)?.length, 2);

  // Another user's link can't delete it, nor one of another user's earlier links.
  const other = await fileTurn("c-img-38-other", "user-10");
  const theirs = await other.up("theirs.png", signed(PNG, 18), "image/png");
  await assert.rejects(withFiles.deleteFile(b.token, theirs.id), (err: { code: string }) => err.code === "not_found");
  assert.ok(await fileStore.getFile(theirs.id));
});

await check("every adapter: `removed` turns the image into the note in the SDK's own text block, newest message or older", async () => {
  const t = await fileTurn("c-img-38b");
  const ids: string[] = [];
  for (let i = 0; i < 3; i++) ids.push((await t.up(`p${i}.png`, signed(PNG, 20 + i), "image/png")).id);
  await withFiles.emit(t.token, "photos_added", { photos: [ids[0]!] });
  const older = await withFiles.agentContent((await t.events()).slice(-1), UTC);
  await withFiles.emit(t.token, "photos_added", { photos: [ids[1]!, ids[2]!] });
  const newer = await withFiles.agentContent((await t.events()).slice(-1), UTC);
  // The first photo (older message) and the second (newest) are removed.
  await withFiles.deleteFile(t.token, ids[0]!);
  await withFiles.deleteFile(t.token, ids[1]!);
  const GONE = /That image is no longer available/;
  const EARLIER = /shown in an earlier turn/;

  // Only the newest message's images are checked: the older one becomes a note anyway.
  const anthropic: Anthropic.MessageParam[] = [
    { role: "user", content: anthropicContent(older) },
    { role: "assistant", content: "ok" },
    { role: "user", content: anthropicContent(newer) },
  ];
  fileStore.checked = [];
  const removed = await withFiles.removedImages(anthropic);
  assert.deepEqual([...removed], [ids[1]]);
  assert.deepEqual(fileStore.checked.sort(), [ids[1], ids[2]].sort(), "existence only, of the images that would be sent");
  // A removed image in an older message, named in `removed` anyway (e.g. from an earlier call), says it's gone.
  const both = new Set([ids[0]!, ids[1]!]);
  const kept = anthropicDropOldImages(anthropic, { removed: both });
  assert.match(JSON.stringify(kept[0]), GONE);
  assert.doesNotMatch(JSON.stringify(kept[0]), EARLIER);
  assert.equal(JSON.stringify(kept[2]).match(/"type":"image"/g)?.length, 1);
  // `keep` reaches as far back as `…DropOldImages` would: keep 1 with the last one present checks only it.
  fileStore.checked = [];
  assert.deepEqual([...(await withFiles.removedImages(anthropic, { keep: 1 }))], []);
  assert.deepEqual(fileStore.checked, [ids[2]]);
  await assert.rejects(withFiles.removedImages(anthropic, { keep: -1 }), /keep must be a whole number/);

  const textOf = (blocks: unknown[]) => blocks.filter((x) => GONE.test(JSON.stringify(x)));
  const chat = [{ role: "user", content: openaiChatContent(older) }, { role: "assistant", content: "ok" }, { role: "user", content: openaiChatContent(newer) }];
  const c = openaiChatDropOldImages(chat, { removed: both });
  assert.deepEqual(textOf(c[0]!.content as unknown[]).map((x) => (x as { type: string }).type), ["text"], "Chat Completions: a text part");
  assert.deepEqual(textOf(c[2]!.content as unknown[]).map((x) => (x as { type: string }).type), ["text"]);
  assert.equal((c[2]!.content as { type: string }[]).filter((x) => x.type === "image_url").length, 1);
  const responses = [{ role: "user", content: openaiResponsesContent(older) }, { role: "user", content: openaiResponsesContent(newer) }];
  const r = openaiResponsesDropOldImages(responses, { removed: both });
  assert.deepEqual(textOf(r[1]!.content).map((x) => (x as { type: string }).type), ["input_text"], "Responses: an input_text part");
  assert.equal(r[1]!.content.filter((x) => x.type === "input_image").length, 1);
  const ai = aiSdkDropOldImages([{ role: "user", content: aiSdkContent(older) }, { role: "user", content: aiSdkContent(newer) }], { removed: both });
  assert.deepEqual(ai.map((m) => (m.content as { type: string }[]).filter((x) => x.type === "file").length), [0, 1]);
  assert.match(JSON.stringify(ai[0]), GONE);
  const converse = bedrockDropOldImages([{ role: "user", content: bedrockContent(older) }, { role: "user", content: bedrockContent(newer) }], { removed: both });
  assert.deepEqual(converse.map((m) => m.content.filter((x) => (x as { image?: unknown }).image !== undefined).length), [0, 1]);
  assert.match(JSON.stringify(converse[0]), GONE);
  const adk = adkDropOldImages([{ role: "user", parts: adkContent(older) }, { role: "user", parts: adkContent(newer) }], { removed: both });
  assert.deepEqual(adk.map((x) => x.parts.filter((p) => (p as { inlineData?: unknown }).inlineData !== undefined).length), [0, 1]);
  assert.match(JSON.stringify(adk[0]), GONE);

  // A store that can't be read leaves the image: it isn't known to be gone.
  fileStore.failing.add(ids[1]!);
  try {
    assert.deepEqual([...(await withFiles.removedImages(anthropic))], []);
  } finally {
    fileStore.failing.delete(ids[1]!);
  }
});

await check("anthropic + ai-sdk: after a failed request, batches merged into one message still send only the newest 4 images", async () => {
  const { token, up, events } = await fileTurn("c-img-7");
  // Distinct bytes per photo, so the test can tell which ones were kept.
  const batch = async (from: number) => {
    const ids = [];
    for (let i = from; i < from + 4; i++) ids.push((await up(`p${i}.png`, signed(PNG, 16 + i), "image/png")).id);
    await withFiles.emit(token, "photos_added", { photos: ids });
    return withFiles.agentContent((await events()).slice(-1), UTC);
  };
  const [a, b] = [await batch(0), await batch(4)];
  const b64 = (i: number) => Buffer.from(signed(PNG, 16 + i)).toString("base64");

  // The demo's path: the first turn's request failed, so no assistant message; the next turn joins the same message.
  const history: Anthropic.MessageParam[] = [{ role: "user", content: anthropicContent(a) }];
  (history[0]!.content as unknown[]).push(...anthropicContent(b), { type: "text", text: "did you get them?" });
  let sent: { messages: { content: { type: string; source?: { data: string } }[] }[] } | undefined;
  const client = new Anthropic({
    apiKey: "test",
    fetch: (async (_url: string, init: RequestInit) => {
      sent = JSON.parse(String(init.body));
      return new Response(JSON.stringify({ id: "m", type: "message", role: "assistant", model: "x", content: [], stop_reason: "end_turn", usage: { input_tokens: 1, output_tokens: 1 } }), { headers: { "content-type": "application/json" } });
    }) as typeof fetch,
  });
  await client.messages.create({ model: "claude-opus-5-5", max_tokens: 10, messages: anthropicDropOldImages(history) });
  const imgs = sent!.messages[0]!.content.filter((c) => c.type === "image").map((c) => c.source!.data);
  assert.deepEqual(imgs, [4, 5, 6, 7].map(b64), "only the second batch: the newest 4");
  assert.equal(sent!.messages[0]!.content.filter((c) => c.type === "text" && /shown in an earlier turn/.test((c as unknown as { text: string }).text)).length, 4);
  // A third batch merged in the same way: still 4.
  (history[0]!.content as unknown[]).push(...anthropicContent(await batch(8)));
  assert.deepEqual(anthropicDropOldImages(history)[0]!.content.length, (history[0]!.content as unknown[]).length);
  assert.equal((anthropicDropOldImages(history)[0]!.content as { type: string }[]).filter((c) => c.type === "image").length, 4);
  assert.equal((anthropicDropOldImages(history, { keep: 1 })[0]!.content as { type: string }[]).filter((c) => c.type === "image").length, 1);
  assert.equal((anthropicDropOldImages(history, { keep: 0 })[0]!.content as { type: string }[]).filter((c) => c.type === "image").length, 0);
  assert.throws(() => anthropicDropOldImages(history, { keep: Number.NaN }), /keep must be a whole number/);

  // AI SDK: the same, in one user message holding two batches.
  const merged: ModelMessage[] = [{ role: "user", content: [...aiSdkContent(a), ...aiSdkContent(b)] }];
  const fileData = (m: ModelMessage[]) => (m[0]!.content as { type: string; data?: unknown }[]).filter((p) => p.type === "file").map((p) => p.data);
  assert.deepEqual(fileData(aiSdkDropOldImages(merged)), [4, 5, 6, 7].map(b64));
  assert.deepEqual(fileData(aiSdkDropOldImages(merged, { keep: 2 })), [6, 7].map(b64));
  assert.throws(() => aiSdkDropOldImages(merged, { keep: 1.5 }), /keep must be a whole number/);
});

// A model that records each request ADK sends it and answers in text.
class RecordingLlm extends BaseLlm {
  requests: LlmRequest[] = [];
  constructor() {
    super({ model: "recording" });
  }
  async *generateContentAsync(req: LlmRequest): AsyncGenerator<LlmResponse, void> {
    this.requests.push(structuredClone(req.contents) as never);
    yield { content: { role: "model", parts: [{ text: "ok" }] }, turnComplete: true };
  }
  async connect(): Promise<never> {
    throw new Error("not live");
  }
}
const sentContents = (llm: RecordingLlm) => llm.requests.at(-1) as unknown as { role: string; parts: { text?: string; inlineData?: { mimeType: string; data: string } }[] }[];

await check("openai + bedrock + adk: a photo batch becomes the SDK's image part after the text; a PDF or oversized file, text only", async () => {
  const { token, up, events } = await fileTurn("c-img-8");
  const jpg = await up("damage.jpg", signed(JPEG), "image/jpeg");
  const png = await up("label.png", signed(PNG), "image/png");
  await withFiles.emit(token, "photos_added", { photos: [jpg.id, png.id] });
  const parts = await withFiles.agentContent((await events()).filter((e) => e.files?.length), { ...UTC, woken: true });
  assert.deepEqual(parts.map((p) => p.type), ["text", "text", "image", "text", "image", "text"]);
  const texts = parts.filter((p) => p.type === "text").map((p) => p.text);
  const b64 = (sig: number[]) => Buffer.from(signed(sig)).toString("base64");

  const responses = openaiResponsesContent(parts);
  assert.deepEqual(responses.map((p) => p.type), ["input_text", "input_text", "input_image", "input_text", "input_image", "input_text"]);
  assert.deepEqual(responses[2], { type: "input_image", image_url: `data:image/jpeg;base64,${b64(JPEG)}`, detail: "auto" });
  assert.deepEqual(responses[4], { type: "input_image", image_url: `data:image/png;base64,${b64(PNG)}`, detail: "auto" });
  assert.deepEqual(responses.flatMap((p) => (p.type === "input_text" ? [p.text] : [])), texts, "the same text, labels and guidance");

  const chat = openaiChatContent(parts);
  assert.deepEqual(chat.map((p) => p.type), ["text", "text", "image_url", "text", "image_url", "text"]);
  assert.deepEqual(chat[2], { type: "image_url", image_url: { url: `data:image/jpeg;base64,${b64(JPEG)}` } });
  assert.deepEqual(chat.flatMap((p) => (p.type === "text" ? [p.text] : [])), texts);

  const bedrock = bedrockContent(parts);
  const images = bedrock.flatMap((b) => ("image" in b ? [b.image] : []));
  assert.deepEqual(images.map((i) => i.format), ["jpeg", "png"]);
  assert.ok(images[0]!.source.bytes instanceof Uint8Array, "bytes, not base64: the SDK encodes them");
  assert.deepEqual([...images[0]!.source.bytes], [...signed(JPEG)]);
  assert.deepEqual([...images[1]!.source.bytes], [...signed(PNG)]);
  assert.deepEqual(bedrock.flatMap((b) => ("text" in b ? [b.text] : [])), texts);

  const adk = adkContent(parts);
  assert.deepEqual(adk[2], { inlineData: { mimeType: "image/jpeg", data: b64(JPEG) } });
  assert.deepEqual(adk.flatMap((p) => ("text" in p ? [p.text] : [])), texts);
  // What reaches the model: the image in the user content of the woken turn, with the text around it.
  const llm = new RecordingLlm();
  const runner = new InMemoryRunner({ agent: new LlmAgent({ name: "claims", model: llm }), appName: "claims" });
  const session = await runner.sessionService.createSession({ appName: "claims", userId: "user-9" });
  for await (const _ of runner.runAsync({ userId: "user-9", sessionId: session.id, newMessage: { role: "user", parts: adk }, stateDelta: WOKEN_TURN }));
  const user = sentContents(llm).find((c) => c.role === "user")!;
  assert.deepEqual(user.parts.map((p) => (p.inlineData ? p.inlineData.mimeType : "text")), ["text", "text", "image/jpeg", "text", "image/png", "text"]);

  // A PDF and a photo over 3.75 MB: no image part, each file described on its event line.
  const pdf = await up("invoice.pdf", signed(PDF), "application/pdf", "docs");
  const big = await up("huge.jpg", signed(JPEG, 4_000_000), "image/jpeg");
  await withFiles.emit(token, "doc_added", { doc: pdf.id });
  await withFiles.emit(token, "photos_added", { photos: [big.id] });
  const textOnly = await withFiles.agentContent((await events()).slice(-2), UTC);
  assert.equal(textOnly.length, 1);
  const [text] = textOnly.map((p) => (p.type === "text" ? p.text : ""));
  assert.match(text!, /application\/pdf files can't be shown to you/);
  assert.match(text!, /too large to show you/);
  assert.deepEqual(openaiResponsesContent(textOnly), [{ type: "input_text", text }]);
  assert.deepEqual(openaiChatContent(textOnly), [{ type: "text", text }]);
  assert.deepEqual(bedrockContent(textOnly), [{ text }]);
  assert.deepEqual(adkContent(textOnly), [{ text }]);
});

await check("openai + bedrock + adk: history keeps only the newest images, batches merged after a failed request included", async () => {
  const { token, up, events } = await fileTurn("c-img-9");
  const batch = async (from: number) => {
    const ids = [];
    for (let i = from; i < from + 4; i++) ids.push((await up(`p${i}.png`, signed(PNG, 16 + i), "image/png")).id);
    await withFiles.emit(token, "photos_added", { photos: ids });
    return withFiles.agentContent((await events()).slice(-1), UTC);
  };
  const [a, b, c] = [await batch(0), await batch(4), await batch(8)];
  const b64 = (i: number) => Buffer.from(signed(PNG, 16 + i)).toString("base64");
  const NOTE = /shown in an earlier turn and is no longer attached/;

  // Responses: an earlier photo turn, a tool call in between, then two batches merged into one message.
  const call = { type: "function_call", call_id: "c1", name: "show_claim", arguments: "{}" };
  const input = [
    { role: "user", content: openaiResponsesContent(a) },
    call,
    { type: "function_call_output", call_id: "c1", output: "{}" },
    { role: "user", content: [...openaiResponsesContent(b), ...openaiResponsesContent(c)] },
  ];
  const urls = (m: object) => ((m as { content?: unknown }).content as { type: string; image_url?: string }[]).filter((p) => p.type === "input_image").map((p) => p.image_url);
  const trimmed = openaiResponsesDropOldImages(input);
  assert.deepEqual(urls(trimmed[0]!), [], "the earlier turn's photos become notes");
  assert.equal(trimmed[1], call, "items that aren't user messages pass as they are");
  assert.deepEqual(urls(trimmed[3]!), [8, 9, 10, 11].map((i) => `data:image/png;base64,${b64(i)}`), "the newest 4 of the merged message");
  assert.match(JSON.stringify(trimmed[0]), NOTE);
  assert.ok((trimmed[0] as { content: { type: string }[] }).content.every((p) => p.type === "input_text"), "notes are input_text");
  assert.equal(urls(input[0]!).length, 4, "the input isn't changed");
  assert.deepEqual(openaiResponsesDropOldImages(trimmed), trimmed, "already trimmed: unchanged");
  assert.equal(urls(openaiResponsesDropOldImages(input, { keep: 1 })[3]!).length, 1);
  assert.throws(() => openaiResponsesDropOldImages(input, { keep: -1 }), /keep must be a whole number/);

  // Chat Completions: the same, and a tool message stays text.
  const tool = { role: "tool", tool_call_id: "c1", content: "{}" };
  const messages = [{ role: "user", content: openaiChatContent(a) }, tool, { role: "user", content: [...openaiChatContent(b), ...openaiChatContent(c)] }];
  const chatImages = (m: object) => ((m as { content: { type: string }[] }).content).filter((p) => p.type === "image_url").length;
  const chat = openaiChatDropOldImages(messages);
  assert.deepEqual([chatImages(chat[0]!), chatImages(chat[2]!)], [0, 4]);
  assert.equal(chat[1], tool);
  assert.match(JSON.stringify(chat[0]), NOTE);
  assert.throws(() => openaiChatDropOldImages(messages, { keep: 2.5 }), /keep must be a whole number/);

  // Bedrock: a merged message holding two batches and a tool result.
  const toolResult = { toolResult: { toolUseId: "t1", content: [{ text: "{}" }] } };
  const converse = [
    { role: "user", content: bedrockContent(a) },
    { role: "assistant", content: [{ text: "Got them." }] },
    { role: "user", content: [toolResult, ...bedrockContent(b), ...bedrockContent(c)] },
  ];
  const bytes = (m: { content: unknown[] }) => m.content.flatMap((x) => ((x as { image?: { source: { bytes: Uint8Array } } }).image ? [Buffer.from((x as { image: { source: { bytes: Uint8Array } } }).image.source.bytes).toString("base64")] : []));
  const kept = bedrockDropOldImages(converse);
  assert.deepEqual(kept.map(bytes), [[], [], [8, 9, 10, 11].map(b64)]);
  assert.equal(kept[2]!.content[0], toolResult, "the tool result stays where it was");
  assert.match(JSON.stringify(kept[0]), NOTE);
  assert.equal(bytes(bedrockDropOldImages(converse, { keep: 0 })[2]!).length, 0);
  assert.throws(() => bedrockDropOldImages(converse, { keep: Number.NaN }), /keep must be a whole number/);

  // ADK: as the agent's beforeModelCallback, over two woken turns. The session keeps every photo; the model gets the newest.
  const llm = new RecordingLlm();
  const agent = new LlmAgent({
    name: "claims",
    model: llm,
    beforeModelCallback: ({ request }) => void (request.contents = adkDropOldImages(request.contents)),
  });
  const runner = new InMemoryRunner({ agent, appName: "claims" });
  const session = await runner.sessionService.createSession({ appName: "claims", userId: "user-9" });
  const wake = async (parts: ReturnType<typeof adkContent>) => {
    for await (const _ of runner.runAsync({ userId: "user-9", sessionId: session.id, newMessage: { role: "user", parts }, stateDelta: WOKEN_TURN }));
  };
  await wake(adkContent(a));
  await wake([...adkContent(b), ...adkContent(c)]);
  const sent = sentContents(llm).filter((x) => x.role === "user").map((x) => x.parts.flatMap((p) => (p.inlineData ? [p.inlineData.data] : [])));
  assert.deepEqual(sent, [[], [8, 9, 10, 11].map(b64)]);
  assert.match(JSON.stringify(sentContents(llm)[0]), NOTE);
  const stored = (await runner.sessionService.getSession({ appName: "claims", userId: "user-9", sessionId: session.id }))!;
  assert.equal(stored.events.flatMap((e) => e.content?.parts ?? []).filter((p) => p.inlineData).length, 12, "the session isn't changed");
  // A file reference added by the app is an image too; a PDF inline isn't touched.
  const ref = { fileData: { mimeType: "image/png", fileUri: "gs://bucket/old.png" } };
  const pdf = { inlineData: { mimeType: "application/pdf", data: "JVBERi0=" } };
  const refs = adkDropOldImages([{ role: "user", parts: [ref, pdf] }, { role: "model", parts: [{ text: "ok" }] }, { role: "user", parts: adkContent(a) }]);
  assert.deepEqual(refs[0]!.parts, [{ text: "[That image was shown in an earlier turn and is no longer attached.]" }, pdf]);
  assert.throws(() => adkDropOldImages([], { keep: -2 }), /keep must be a whole number/);
});

await check("server: uiCallingHandler serves the routes as a plain fetch handler, errors included", async () => {
  const handler = uiCallingHandler(ui);
  const run = await ui.runTool("show_ticket", input, who);
  assert.ok(run.ok && !run.silent);
  const token = run.link.url.split("/s/")[1];
  const open = await handler(new Request(`https://app.example.com/api/ui/sessions/${token}`));
  assert.equal(open.status, 200);
  assert.equal(((await open.json()) as { surface: string }).surface, "ticket");
  const missing = await handler(new Request("https://app.example.com/api/ui/sessions/nope"));
  assert.equal(missing.status, 404, "UiCallingError status survives the basePath mount");
  assert.equal(((await missing.json()) as { error: string }).error, "not_found");
});

await check("server: uiCallingNodeHandler serves Node (req, res), mounted under Express's originalUrl", async () => {
  const node = uiCallingNodeHandler(ui);
  const run = await ui.runTool("show_ticket", input, who);
  assert.ok(run.ok && !run.silent);
  const token = run.link.url.split("/s/")[1];
  // Express inside app.use("/api/ui", …): req.url loses the mount path, originalUrl keeps it.
  const send = async (method: string, path: string, body?: unknown) => {
    const req = Object.assign(Readable.from(body === undefined ? [] : [Buffer.from(JSON.stringify(body))]), {
      method,
      url: path.replace("/api/ui", ""),
      originalUrl: path,
      headers: { host: "localhost:3000", ...(body === undefined ? {} : { "content-type": "application/json" }) },
    });
    const chunks: Buffer[] = [];
    const headers: Record<string, unknown> = {};
    const res = Object.assign(
      new Writable({
        write(chunk, _enc, done) {
          chunks.push(Buffer.from(chunk));
          done();
        },
      }),
      { statusCode: 0, setHeader: (k: string, v: unknown) => void (headers[k] = v) },
    );
    const finished = new Promise((ok) => res.on("finish", ok));
    await node(req as never, res as never);
    await finished;
    return { status: res.statusCode, headers, json: JSON.parse(Buffer.concat(chunks).toString() || "null") };
  };
  const open = await send("GET", `/api/ui/sessions/${token}`);
  assert.equal(open.status, 200);
  assert.equal(open.json.surface, "ticket");
  assert.equal(open.headers["referrer-policy"], "no-referrer");
  const posted = await send("POST", `/api/ui/sessions/${token}/events`, { type: "closed", payload: {} });
  assert.equal(posted.status, 200, "a streamed body reaches the handler");
  assert.ok((await ui.events("c1")).some((e) => e.type === "closed"));
  assert.equal((await send("GET", "/api/ui/sessions/nope")).status, 404);
});

await check("server: uiCallingNodeHandler answers hostile requests and keeps serving (UIC-88)", async () => {
  const server = createServer(uiCallingNodeHandler(ui, { dev: true }));
  await new Promise<void>((ok) => server.listen(0, "127.0.0.1", ok));
  const { port } = server.address() as AddressInfo;
  // A raw socket: fetch refuses to send any of these.
  const raw = (head: string) =>
    new Promise<string>((ok, no) => {
      let got = "";
      const socket = connect(port, "127.0.0.1", () => socket.write(`${head}\r\nConnection: close\r\n\r\n`));
      socket.setTimeout(5_000, () => socket.destroy(new Error(`no answer to ${JSON.stringify(head)}`)));
      socket.on("data", (d) => (got += d));
      socket.on("end", () => ok(got));
      socket.on("error", no);
    });
  const status = async (head: string) => Number((await raw(head)).match(/^HTTP\/1\.1 (\d+)/)?.[1]);
  try {
    for (const host of ["[bad", "a b", "x:99999", "localhost/api", "user@localhost", "localhost?x", "localhost#x", "%"]) {
      assert.equal(await status(`GET /api/ui/sessions/nope HTTP/1.1\r\nHost: ${host}`), 400, `Host: ${host}`);
    }
    // fetch's Request refuses to represent these methods.
    assert.equal(await status("TRACE /api/ui/sessions/nope HTTP/1.1\r\nHost: localhost"), 400);
    // The request line can't replace the host: these are paths of this server, or not ours.
    assert.equal(await status("GET //localhost/api/ui/dev/events/c1 HTTP/1.1\r\nHost: shop.example.com"), 404);
    assert.equal(await status("GET http://localhost/api/ui/dev/events/c1 HTTP/1.1\r\nHost: shop.example.com"), 404);
    assert.equal(await status("OPTIONS * HTTP/1.1\r\nHost: localhost"), 404);
    // Unusual but valid, so they get an answer like any other.
    for (const host of ["[::1]:3000", "localhost:", "my_app.local", "example.com.", "xn--bcher-kva.example:80", "my~host", "a,b"]) {
      assert.equal(await status(`GET /api/ui/sessions/nope HTTP/1.1\r\nHost: ${host}`), 404, `Host: ${host}`);
    }
  } finally {
    server.close();
  }
});

await check("server: uiCallingNodeHandler survives a body that fails and clients that leave mid-download or mid-upload", async () => {
  const broken = { ...ui, maxUploadBytes: 0 } as typeof ui;
  let pulled = 0;
  let cancelled = false;
  const body = new ReadableStream({
    pull(c) {
      pulled++;
      c.enqueue(new Uint8Array(64 * 1024));
    },
    cancel: () => void (cancelled = true),
  });
  // file() feeds the response body: an endless one, then one that fails halfway.
  const failing = new ReadableStream({ start: (c) => c.enqueue(new Uint8Array(10)), pull: (c) => c.error(new Error("disk gone")) });
  Object.assign(broken, {
    file: async (_t: string, id: string) => ({ file: { id, type: "image/png", name: "a.png", size: 1 }, bytes: id === "endless" ? body : failing }),
    device: async () => ({}),
  });
  const server = createServer(uiCallingNodeHandler(broken));
  await new Promise<void>((ok) => server.listen(0, "127.0.0.1", ok));
  const { port } = server.address() as AddressInfo;
  const url = `http://127.0.0.1:${port}/api/ui/sessions/t/files`;
  try {
    const leave = new AbortController();
    const res = await fetch(`${url}/endless`, { signal: leave.signal });
    await res.body!.getReader().read();
    leave.abort();
    for (const start = Date.now(); !cancelled && Date.now() - start < 5_000; ) await new Promise((r) => setTimeout(r, 10));
    assert.ok(cancelled, `the body is cancelled when the browser goes (${pulled} chunks read)`);
    await assert.rejects(async () => (await fetch(`${url}/failing`)).arrayBuffer(), "a body that fails is cut, not ended as if complete");
    // A phone that loses the network halfway through a photo.
    await new Promise<void>((ok) => {
      const socket = connect(port, "127.0.0.1", () => {
        socket.write("POST /api/ui/sessions/t/files/photos HTTP/1.1\r\nHost: localhost\r\nContent-Type: multipart/form-data; boundary=x\r\nContent-Length: 100000\r\n\r\n--x\r\n");
        setTimeout(() => socket.destroy(), 50);
      });
      socket.on("close", () => setTimeout(ok, 50));
    });
    assert.equal((await fetch(`http://127.0.0.1:${port}/api/ui/nothing`)).status, 404, "still serving");
  } finally {
    server.closeAllConnections();
    server.close();
  }
});

await check("server: uiCallingNodeHandler says nothing in the log when the browser leaves while it's still working", async () => {
  // A live screen always has a request waiting: every tab that closes lands here.
  let asked = 0;
  let left = 0;
  const slow = { ...ui, device: async () => ({}), open: async () => (asked++, await new Promise((r) => setTimeout(r, 80)), left++, { surface: "ticket" }) } as unknown as typeof ui;
  const server = createServer(uiCallingNodeHandler(slow));
  await new Promise<void>((ok) => server.listen(0, "127.0.0.1", ok));
  const { port } = server.address() as AddressInfo;
  const logged: unknown[] = [];
  const { error } = console;
  console.error = (...args) => void logged.push(args);
  try {
    const socket = connect(port, "127.0.0.1", () => socket.write("GET /api/ui/sessions/t HTTP/1.1\r\nHost: localhost\r\n\r\n"));
    for (const start = Date.now(); !asked && Date.now() - start < 5_000; ) await new Promise((r) => setTimeout(r, 5));
    socket.destroy();
    for (const start = Date.now(); !left && Date.now() - start < 5_000; ) await new Promise((r) => setTimeout(r, 5));
    await new Promise((r) => setTimeout(r, 50));
    assert.equal(left, 1);
    assert.deepEqual(logged, []);
  } finally {
    console.error = error;
    server.close();
  }
});

await check("server: every route answers the same with a trailing slash, as Next.js's trailingSlash sends them (UIC-130)", async () => {
  const run = await ui.runTool("show_ticket", { ticket_id: "T-9", locale: "en" }, who);
  assert.ok(run.ok && !run.silent);
  const t = run.link.url.split("/s/")[1]!;
  const fetchHandler = uiCallingHandler(ui);
  // Mounted in the app's own Hono, as `init` writes it for Vite: there the app's router decides, so it needs strict: false too.
  const mounted = new Hono({ strict: false });
  mounted.route("/api/ui", uiCallingRoutes(ui));
  const routes: [string, string, unknown?][] = [
    ["GET", `/sessions/${t}`],
    ["GET", `/sessions/${t}/live?after=0`],
    ["POST", `/sessions/${t}/events`, { type: "opened" }],
    ["POST", `/sessions/${t}/verify`, { code: "1234" }],
    ["POST", `/sessions/${t}/verify/send`, {}],
  ];
  for (const [name, handle] of [["uiCallingHandler", fetchHandler], ["uiCallingRoutes in an app", (r: Request) => mounted.fetch(r)]] as const) {
    for (const [method, path, body] of routes) {
      const at = (p: string) =>
        handle(new Request(`https://ui.example.com/api/ui${p}`, { method, headers: { "Content-Type": "application/json" }, ...(body ? { body: JSON.stringify(body) } : {}) }));
      const [plain, slashed] = [await at(path), await at(path.replace(/(\?|$)/, "/$1"))];
      assert.notEqual(slashed.status, 404, `${name}: ${method} ${path} with a trailing slash`);
      assert.equal(slashed.status, plain.status, `${name}: ${method} ${path}`);
    }
  }
});

await check("server: uiCallingNodeHandler answers the next request on a connection whose last body it didn't read (UIC-129)", async () => {
  const ui = createUiCalling({ baseUrl: "https://ui.example.com", surfaces: [] });
  const server = createServer(uiCallingNodeHandler(ui));
  await new Promise<void>((ok) => server.listen(0, "127.0.0.1", ok));
  const { port } = server.address() as AddressInfo;
  /** Everything the server sends back on one connection, until it closes it or `ms` pass. */
  const exchange = (bytes: Buffer, ms: number) =>
    new Promise<{ text: string; closed: boolean }>((ok) => {
      let text = "";
      // Written, not ended: a proxy keeps its side open for the answers.
      const socket = connect(port, "127.0.0.1", () => socket.write(bytes));
      socket.on("data", (d) => (text += d.toString("latin1")));
      socket.on("error", () => {}); // EPIPE: the server closed while the rest of a huge body was still going out
      const timer = setTimeout(() => (socket.destroy(), ok({ text, closed: false })), ms);
      socket.on("close", () => (clearTimeout(timer), ok({ text, closed: true })));
    });
  const statuses = (text: string) => [...text.matchAll(/^HTTP\/1\.1 (\d{3})/gm)].map((m) => Number(m[1]));
  try {
    // A proxy sends a 200 KB event to a link that doesn't exist, refused before its body is read, then the next
    // request on the same connection.
    const big = Buffer.alloc(200 * 1024, "a");
    const sent = await exchange(
      Buffer.concat([
        Buffer.from(`POST /api/ui/sessions/nope-token-0000000000000/events HTTP/1.1\r\nHost: localhost\r\nContent-Type: application/json\r\nContent-Length: ${big.length}\r\n\r\n`),
        big,
        Buffer.from("GET /api/ui/sessions/nope-token-0000000000000 HTTP/1.1\r\nHost: localhost\r\nConnection: close\r\n\r\n"),
      ]),
      3000,
    );
    assert.deepEqual(statuses(sent.text), [404, 404], "both requests are answered");
    // A 20 MB upload too, over any slot's limit: read and dropped, so it hears its answer and the next request its own.
    const huge = Buffer.alloc(20 * 1024 * 1024, "a");
    const after = await exchange(
      Buffer.concat([
        Buffer.from(`POST /api/ui/sessions/nope-token-0000000000000/files/photos HTTP/1.1\r\nHost: localhost\r\nContent-Type: application/octet-stream\r\nContent-Length: ${huge.length}\r\n\r\n`),
        huge,
        Buffer.from("GET /api/ui/sessions/nope-token-0000000000000 HTTP/1.1\r\nHost: localhost\r\nConnection: close\r\n\r\n"),
      ]),
      5000,
    );
    assert.deepEqual(statuses(after.text), [404, 404]);
    // Past 32 MB it isn't worth reading: the connection is cut, never left hanging.
    const endless = Buffer.alloc(33 * 1024 * 1024, "a");
    const cut = await exchange(
      Buffer.concat([
        Buffer.from(`POST /api/ui/sessions/nope-token-0000000000000/events HTTP/1.1\r\nHost: localhost\r\nContent-Type: application/json\r\nContent-Length: ${endless.length}\r\n\r\n`),
        endless,
      ]),
      5000,
    );
    assert.ok(cut.closed, "the server closes it");
  } finally {
    server.closeAllConnections();
    await new Promise((ok) => server.close(ok));
  }
});

await check("server: uiCallingNodeHandler serves HTTP/2, where the host is :authority", async () => {
  const server = createHttp2Server(uiCallingNodeHandler(ui) as never);
  await new Promise<void>((ok) => server.listen(0, "127.0.0.1", ok));
  const client = connectHttp2(`http://127.0.0.1:${(server.address() as AddressInfo).port}`);
  try {
    const status = await new Promise((ok, no) => {
      const req = client.request({ ":path": "/api/ui/sessions/nope" });
      req.on("response", (h) => ok(h[":status"]));
      req.on("error", no);
      req.resume();
      req.end();
    });
    assert.equal(status, 404);
  } finally {
    client.close();
    server.close();
  }
});

await check("server: a bindToDevice cookie is Secure when baseUrl is https, behind a proxy too, on all three handlers (UIC-104)", async () => {
  const code = defineSurface({ name: "door_code", description: "x", input: z.object({}), data: z.object({ code: z.string() }), bindToDevice: true, events: {} });
  const make = (baseUrl: string) =>
    createUiCalling({ baseUrl, surfaces: [implement(code, { resolve: async () => ({ code: "1958#" }), summarize: () => "Door code shown" })] });
  const link = async (u: ReturnType<typeof make>) => (await u.call("show_door_code", {}, { conversationId: "c-104", subject: "guard-1" })).url.split("/s/")[1];
  // Node behind a proxy that ends TLS: the request reaches it as plain HTTP.
  const viaNode = async (u: ReturnType<typeof make>, headers: Record<string, string> = {}) => {
    const server = createServer(uiCallingNodeHandler(u));
    await new Promise<void>((ok) => server.listen(0, "127.0.0.1", ok));
    try {
      const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/api/ui/sessions/${await link(u)}`;
      const first = await fetch(url, { headers });
      assert.equal(first.status, 200);
      const cookie = first.headers.get("set-cookie") ?? "";
      assert.match(cookie, /uic_device=/);
      const again = await fetch(url, { headers: { ...headers, cookie: cookie.split(";")[0] } });
      assert.equal(again.status, 200, "the same browser keeps the link");
      return cookie;
    } finally {
      server.close();
    }
  };
  const secure = make("https://ui.example.com");
  assert.match(await viaNode(secure), /;\s*Secure/i, "Node adapter, plain HTTP behind a TLS proxy");
  const viaFetch = await uiCallingHandler(secure)(new Request(`http://internal:8080/api/ui/sessions/${await link(secure)}`));
  assert.match(viaFetch.headers.get("set-cookie") ?? "", /;\s*Secure/i, "fetch handler, plain HTTP behind a TLS proxy");
  const hono = uiCallingRoutes(secure);
  const viaHono = await hono.fetch(new Request(`http://internal:8080/sessions/${await link(secure)}`));
  assert.match(viaHono.headers.get("set-cookie") ?? "", /;\s*Secure/i, "Hono routes, plain HTTP behind a TLS proxy");
  // Development over plain HTTP: no Secure, or the browser wouldn't send the cookie back.
  assert.doesNotMatch(await viaNode(make("http://localhost:3000")), /;\s*Secure/i, "dev over http");
  const dev = make("http://localhost:3000");
  const devFetch = await uiCallingHandler(dev)(new Request(`http://localhost:3000/api/ui/sessions/${await link(dev)}`));
  assert.doesNotMatch(devFetch.headers.get("set-cookie") ?? "", /;\s*Secure/i, "dev over http, fetch handler");
  const devHono = await uiCallingRoutes(dev).fetch(new Request(`http://localhost:3000/sessions/${await link(dev)}`));
  assert.doesNotMatch(devHono.headers.get("set-cookie") ?? "", /;\s*Secure/i, "dev over http, Hono routes");
  // Any client can send x-forwarded-proto: it decides nothing.
  assert.doesNotMatch(await viaNode(dev, { "x-forwarded-proto": "https" }), /;\s*Secure/i, "x-forwarded-proto isn't trusted");
  // A request that is itself https still gets Secure, whatever baseUrl says.
  const overTls = await uiCallingHandler(dev)(new Request(`https://localhost:3000/api/ui/sessions/${await link(dev)}`));
  assert.match(overTls.headers.get("set-cookie") ?? "", /;\s*Secure/i, "an https request");
});

await check("server: uiCallingNodeHandler stops a live screen's wait when the browser leaves, on HTTP/1 and HTTP/2", async () => {
  let waiting = 0;
  let stopped = 0;
  let answered = 0;
  const waitForUpdate = (_t: string, _after: number, { signal }: { signal: AbortSignal }) =>
    new Promise((ok) => (waiting++, signal.addEventListener("abort", () => (stopped++, ok({ revision: 0 })))));
  const live = { ...ui, device: async () => ({}), [Symbol.for("ui-calling.internal")]: { waitForUpdate } } as unknown as typeof ui;
  const handler = uiCallingNodeHandler(live);
  const until = async (done: () => boolean, what: string) => {
    for (const start = Date.now(); !done(); await new Promise((r) => setTimeout(r, 5))) assert.ok(Date.now() - start < 5_000, what);
  };
  const listen = async (server: ReturnType<typeof createServer>) => {
    await new Promise<void>((ok) => server.listen(0, "127.0.0.1", ok));
    return (server.address() as AddressInfo).port;
  };
  const serve = (req: never, res: never) => void handler(req, res).then(() => answered++);
  const http1 = createServer(serve as never);
  const http2 = createHttp2Server(serve as never);
  const path = "/api/ui/sessions/t/live?after=0";
  const port = await listen(http1);
  const client = connectHttp2(`http://127.0.0.1:${await listen(http2 as never)}`);
  try {
    const socket = connect(port, "127.0.0.1", () => socket.write(`GET ${path} HTTP/1.1\r\nHost: localhost\r\n\r\n`));
    await until(() => waiting === 1, "HTTP/1 waits");
    socket.destroy();
    await until(() => stopped === 1 && answered === 1, "HTTP/1 stops and the handler ends");
    const req = client.request({ ":path": path });
    req.on("error", () => {});
    await until(() => waiting === 2, "HTTP/2 waits");
    req.close(8); // CANCEL: what a browser sends for a closed tab
    await until(() => stopped === 2 && answered === 2, "HTTP/2 stops and the handler ends");
  } finally {
    client.destroy();
    http1.close();
    http2.close();
  }
});

console.log(`\n${passed} checks passed`);
