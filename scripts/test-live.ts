// The adapters against the real thing (UIC-176): one turn per adapter on the provider's API, and smoke tests on the
// real SDKs for those we have no key for. Not part of `npm test`: it costs money and needs keys. The nightly
// workflow (.github/workflows/live-adapters.yml) runs it, with the lockfile's SDKs and with each SDK's @latest.
//
// Run: npx tsx -C ui-calling-source scripts/test-live.ts
//   ANTHROPIC_API_KEY  anthropic and ai-sdk (with @ai-sdk/anthropic)   ANTHROPIC_LIVE_MODEL (default claude-haiku-5-5;
//     another must accept `effort` and a forced tool_choice: not Haiku 4.5, nor Opus 5.5 or Sonnet 5.5)
//   OPENAI_API_KEY     openai (Responses API)                          OPENAI_LIVE_MODEL (default gpt-5.4-nano)
//   LIVE_REPORT=<file> writes a Markdown report of what failed, for the alert issue
//   LIVE_REQUIRE=ANTHROPIC_API_KEY,OPENAI_API_KEY  keys whose absence fails (the nightly run): a secret that went missing
//     must not read as a passing night
// Otherwise a missing key skips that adapter: it fails nothing.
import assert from "node:assert/strict";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { z } from "zod";
import Anthropic from "@anthropic-ai/sdk";
import OpenAI from "openai";
import { createAnthropic } from "@ai-sdk/anthropic";
import { generateText, stepCountIs, type ModelMessage } from "ai";
import { BedrockRuntimeClient, ConverseCommand, type ContentBlock, type Message } from "@aws-sdk/client-bedrock-runtime";
import { Client } from "@modelcontextprotocol/sdk/client";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { createUiCalling, defineSurface, event, implement, SurfaceError, type SurfaceLink, type UiEvent } from "@ui-calling/core";
import { anthropicContent, anthropicToolResult, anthropicTools } from "@ui-calling/anthropic";
import { aiSdkContent, aiSdkTools } from "@ui-calling/ai-sdk";
import { openaiResponsesContent, openaiResponsesTools, runResponsesFunctionCall } from "@ui-calling/openai";
import { bedrockContent, bedrockToolResult, bedrockTools } from "@ui-calling/bedrock";
import { createUiCallingMcpServer } from "@ui-calling/mcp";

/**
 * A booking the user tries to confirm on the screen, and the restaurant's booking system is down. A failure is the
 * case where the woken turn must speak: the library tells the model to stay silent after a success the screen already
 * showed, and a refusal (`refused: true`) doesn't wake it at all.
 */
const booking = defineSurface({
  name: "booking",
  description: "Shows the user's table booking, where they can confirm it.",
  input: z.object({ booking_id: z.string() }),
  data: z.object({ id: z.string(), time: z.string() }),
  events: { confirmed: event(z.object({}), { describe: () => "User tried to confirm the booking", wake: true, reasons: ["booking_system_down"] }) },
});

const SYSTEM = "You help people with their table bookings. To show a booking, call show_booking with its ID.";
const ASK = "Please show me booking B-7 so I can confirm it.";

/** One runtime per adapter: the screen's event goes to that adapter's woken turn only. */
function makeUi() {
  const woken: UiEvent[] = [];
  const ui = createUiCalling({
    baseUrl: "https://ui.example.com",
    onEvent: (e) => void (e.wake && woken.push(e)),
    surfaces: [
      implement(booking, {
        resolve: async ({ booking_id }) => ({ id: booking_id, time: "21:00" }),
        summarize: (d) => `Booking ${d.id}, a table at ${d.time}, waiting for the user to confirm it.`,
        on: {
          confirmed: async () => {
            throw new SurfaceError("booking_system_down", "The restaurant's booking system didn't answer", { retryable: true });
          },
        },
      }),
    ],
  });
  const who = { conversationId: "live-1", subject: "user-1" };
  /** What the screen does: open the link and confirm, which fails. Returns the events the woken turn reads. */
  const confirmOnScreen = async (link: SurfaceLink | undefined) => {
    assert.ok(link, "the model's tool call made a link");
    const token = link.url.split("/s/")[1]!;
    await ui.open(token);
    await ui.emit(token, "opened");
    await assert.rejects(ui.emit(token, "confirmed", {}), (err: Error & { code?: string }) => err.code === "upstream_error", "the screen hears the failure");
    // Once: an error wakes the agent once per code and link.
    assert.equal(woken.length, 1, "the failure woke the agent, once");
    return woken.splice(0);
  };
  return { ui, who, confirmOnScreen };
}

/**
 * The woken turn told the user it didn't work. `how`: what the model did on the way (tools called, why it
 * stopped), so an empty reply says why it was empty.
 */
const explainsFailure = ({ text, how }: { text: string; how: string[] }) => {
  const said = `it said: ${JSON.stringify(text.slice(0, 300))} (${how.join(", ") || "nothing else"})`;
  assert.ok(!how.includes("called stay_silent"), `the woken turn replies to a failure, never stay_silent; ${said}`);
  assert.match(text, /booking system|system (is |was )?(down|unavailable)|(system|restaurant).{0,40}(respond|answer|unavailable|not available)|didn.?t (go through|work)|(couldn.?t|could not|can.?t|cannot|unable to|(wasn.?t|not) able to) (be )?(confirm|complete)|(isn.?t|not|wasn.?t|hasn.?t been) (yet )?confirmed|confirm\w*.{0,30}fail|fail\w*.{0,30}confirm/i, `the woken turn's reply says the confirmation didn't go through; ${said}`);
};

type Outcome = { adapter: string; sdk: string; status: "ok" | "skip" | "fail"; step?: string; error?: string; why?: string };
const outcomes: Outcome[] = [];
/** The installed version of a package: the repo's node_modules, where npm hoists the SDKs. */
const versionOf = (pkg: string) => (JSON.parse(readFileSync(new URL(`../node_modules/${pkg}/package.json`, import.meta.url), "utf8")) as { version: string }).version;
/**
 * The adapter's own folder must resolve the SDK to that same copy: when the root gets a version a workspace's range
 * doesn't accept (a new major), npm nests the old one there, and the adapter would be tested on it while the report
 * names the new one.
 */
function oneCopy(adapter: string, pkg: string) {
  const nested = new URL(`../packages/${adapter}/node_modules/${pkg}/package.json`, import.meta.url);
  if (!existsSync(nested)) return;
  const v = (JSON.parse(readFileSync(nested, "utf8")) as { version: string }).version;
  if (v !== versionOf(pkg)) throw new Error(`packages/${adapter} resolves ${pkg}@${v}, not the ${versionOf(pkg)} under test: widen its devDependency range`);
}

/** What a provider's error says, readable in an issue: its HTTP status and type, not just "Error". */
function describe(err: unknown) {
  // The AI SDK wraps the last attempt's error after its retries, and calls the status `statusCode`.
  const e = ((err as { lastError?: unknown }).lastError ?? err) as { status?: number; statusCode?: number; code?: string; message?: string; error?: { error?: { type?: string }; type?: string } };
  const status = e.status ?? e.statusCode;
  const type = e.error?.error?.type ?? e.error?.type ?? e.code;
  // The provider was down or busy after the SDK's own retries: not a break in the adapter or the SDK.
  const down = status === 429 || (status !== undefined && status >= 500) || type === "overloaded_error";
  // A 401 can quote a masked key: keep even that out of a public issue.
  const message = (e.message ?? String(err)).replace(/\b(sk|key)-[\w*-]+/gi, "[key]");
  return [down && "provider unavailable", status && `HTTP ${status}`, type, message].filter(Boolean).join(" · ");
}

async function live(adapter: string, sdk: string, needs: string | undefined, fn: (step: (name: string) => void) => Promise<void>) {
  const name = `${adapter} (${sdk}@${versionOf(sdk)})`;
  const required = (process.env.LIVE_REQUIRE ?? "").split(",").map((k) => k.trim()).filter(Boolean);
  if (needs && !process.env[needs] && required.includes(needs)) {
    outcomes.push({ adapter, sdk: `${sdk}@${versionOf(sdk)}`, status: "fail", step: "setup", error: `${needs} is required here (LIVE_REQUIRE) but not set: add the repository secret` });
    console.log(`FAIL ${name}: ${needs} not set`);
    return;
  }
  if (needs && !process.env[needs]) {
    outcomes.push({ adapter, sdk: `${sdk}@${versionOf(sdk)}`, status: "skip", why: `${needs} not set` });
    console.log(`skip ${name}: ${needs} not set`);
    return;
  }
  let at = "setup";
  try {
    oneCopy(adapter, sdk);
    await fn((s) => (at = s));
    outcomes.push({ adapter, sdk: `${sdk}@${versionOf(sdk)}`, status: "ok" });
    console.log(`ok   ${name}`);
  } catch (err) {
    outcomes.push({ adapter, sdk: `${sdk}@${versionOf(sdk)}`, status: "fail", step: at, error: describe(err) });
    console.log(`FAIL ${name}, at "${at}": ${describe(err)}`);
  }
}

// The MCP server half of the stdio smoke test: this file, run again as a child process.
if (process.argv[2] === "--mcp-server") {
  const { ui, who } = makeUi();
  await createUiCallingMcpServer(ui, { who: () => who }).connect(new StdioServerTransport());
  // Until the client closes the pipe: then this process is done, and the tests below are the parent's.
  await new Promise((r) => process.stdin.once("close", r));
  process.exit(0);
}

const ANTHROPIC_MODEL = process.env.ANTHROPIC_LIVE_MODEL || "claude-haiku-5-5";
const OPENAI_MODEL = process.env.OPENAI_LIVE_MODEL || "gpt-5.4-nano";

await live("anthropic", "@anthropic-ai/sdk", "ANTHROPIC_API_KEY", async (step) => {
  const client = new Anthropic();
  const { ui, who, confirmOnScreen } = makeUi();
  /** The guide's manual loop, cut to what the test needs: tool calls until a reply. */
  const turn = async (messages: Anthropic.MessageParam[], woken: boolean, force?: string) => {
    let link: SurfaceLink | undefined;
    const how: string[] = [];
    for (let round = 0; round < 4; round++) {
      const reply = await client.messages.create({
        // Haiku 5.5 thinks by default, and thinking counts against max_tokens: 400 cut replies off before the text.
        model: ANTHROPIC_MODEL, max_tokens: 4000, output_config: { effort: "low" }, system: SYSTEM, messages,
        tools: anthropicTools(ui, undefined, { woken }),
        ...(force && round === 0 ? { tool_choice: { type: "tool" as const, name: force } } : {}),
      });
      how.push(`stop_reason ${reply.stop_reason}`);
      if (reply.stop_reason !== "tool_use") return { text: reply.content.flatMap((b) => (b.type === "text" ? [b.text] : [])).join(""), link, how };
      messages.push({ role: "assistant", content: reply.content });
      const results: Anthropic.ToolResultBlockParam[] = [];
      for (const block of reply.content) {
        if (block.type !== "tool_use") continue;
        how.push(`called ${block.name}`);
        const { result, run } = await anthropicToolResult(ui, block, { ...who, woken });
        assert.ok(run.ok, `the tool call ran: ${JSON.stringify(result.content)}`);
        if (!run.silent) link = run.link;
        results.push(result);
      }
      messages.push({ role: "user", content: results });
    }
    throw new Error("no reply after 4 rounds");
  };
  const messages: Anthropic.MessageParam[] = [{ role: "user", content: ASK }];
  step("the user's turn: the model opens the screen");
  const first = await turn(messages, false, "show_booking");
  messages.push({ role: "assistant", content: first.text || "Here it is." });
  step("the confirmation fails on the screen; the woken turn reads it");
  const events = await confirmOnScreen(first.link);
  messages.push({ role: "user", content: anthropicContent(await ui.agentContent(events, { woken: true })) });
  explainsFailure(await turn(messages, true));
});

await live("ai-sdk", "ai", "ANTHROPIC_API_KEY", async (step) => {
  const model = createAnthropic()(ANTHROPIC_MODEL);
  const { ui, who, confirmOnScreen } = makeUi();
  const messages: ModelMessage[] = [{ role: "user", content: ASK }];
  let link: SurfaceLink | undefined;
  step("the user's turn: the model opens the screen");
  const first = await generateText({
    model, instructions: SYSTEM, messages, stopWhen: stepCountIs(4), maxOutputTokens: 4000,
    tools: aiSdkTools(ui, who, { onLink: (l) => (link = l) }),
    prepareStep: ({ stepNumber }) => (stepNumber === 0 ? { toolChoice: { type: "tool", toolName: "show_booking" } } : {}),
  });
  messages.push(...first.responseMessages);
  step("the confirmation fails on the screen; the woken turn reads it");
  const events = await confirmOnScreen(link);
  messages.push({ role: "user", content: aiSdkContent(await ui.agentContent(events, { woken: true })) });
  const second = await generateText({
    model, instructions: SYSTEM, messages, stopWhen: stepCountIs(4), maxOutputTokens: 4000,
    tools: aiSdkTools(ui, { ...who, woken: true }, { woken: true }),
  });
  explainsFailure({ text: second.steps.map((st) => st.text).join("\n"), how: [...second.steps.flatMap((st) => st.toolCalls.map((c) => `called ${c.toolName}`)), `finishReason ${second.finishReason}`] });
});

await live("openai", "openai", "OPENAI_API_KEY", async (step) => {
  const client = new OpenAI();
  const { ui, who, confirmOnScreen } = makeUi();
  const turn = async (items: OpenAI.Responses.ResponseInputItem[], woken: boolean, force?: string) => {
    let link: SurfaceLink | undefined;
    const how: string[] = [];
    for (let round = 0; round < 4; round++) {
      const response = await client.responses.create({
        // Reasoning tokens count against max_output_tokens: low effort leaves room for the reply. Only reasoning
        // models take the option; another model (OPENAI_LIVE_MODEL) would refuse it.
        model: OPENAI_MODEL, instructions: SYSTEM, input: items, max_output_tokens: 2000,
        ...(/^(gpt-5|o\d)/.test(OPENAI_MODEL) ? { reasoning: { effort: "low" as const } } : {}),
        tools: openaiResponsesTools(ui, undefined, { woken }),
        ...(force && round === 0 ? { tool_choice: { type: "function" as const, name: force } } : {}),
      });
      // Out of tokens: say so, not "the reply was empty".
      assert.equal(response.status, "completed", `the response ended ${response.status}: ${JSON.stringify(response.incomplete_details)}`);
      // Its own output back, reasoning items included: fine with the default `store: true` (a store-disabled org
      // would need `include: ["reasoning.encrypted_content"]`).
      items.push(...(response.output as OpenAI.Responses.ResponseInputItem[]));
      const calls = response.output.filter((i) => i.type === "function_call");
      if (!calls.length) return { text: response.output_text, link, how };
      for (const call of calls) {
        how.push(`called ${call.name}`);
        const { item, run } = await runResponsesFunctionCall(ui, call, { ...who, woken });
        assert.ok(run.ok, `the tool call ran: ${JSON.stringify(item.output)}`);
        if (!run.silent) link = run.link;
        items.push(item);
      }
    }
    throw new Error("no reply after 4 rounds");
  };
  const items: OpenAI.Responses.ResponseInputItem[] = [{ role: "user", content: ASK }];
  step("the user's turn: the model opens the screen");
  const first = await turn(items, false, "show_booking");
  step("the confirmation fails on the screen; the woken turn reads it");
  const events = await confirmOnScreen(first.link);
  items.push({ role: "user", content: openaiResponsesContent(await ui.agentContent(events, { woken: true })) });
  explainsFailure(await turn(items, true));
});

// No AWS account: the Converse request our helpers build goes through the real SDK's types and serializer, and a
// canned reply through bedrockToolResult. A change in the SDK's shapes fails here (and at typecheck).
await live("bedrock", "@aws-sdk/client-bedrock-runtime", undefined, async (step) => {
  const { ui, who, confirmOnScreen } = makeUi();
  const client = new BedrockRuntimeClient({ region: "us-east-1", credentials: { accessKeyId: "AKIDLIVE", secretAccessKey: "live-test" } });
  let body = "";
  client.middlewareStack.add(
    () => async (args) => {
      const sent = (args.request as { body?: unknown }).body;
      body = sent instanceof Uint8Array ? new TextDecoder().decode(sent) : String(sent);
      throw Object.assign(new Error("captured"), { captured: true });
    },
    { step: "finalizeRequest", priority: "low", name: "captureRequest" },
  );
  step("a Converse request with our tools and content");
  const { result, run } = await bedrockToolResult(ui, { toolUseId: "tu-1", name: "show_booking", input: { booking_id: "B-7" } }, who);
  assert.ok(run.ok && !run.silent);
  // The woken turn's content, from a real confirmation on the screen.
  const events = await confirmOnScreen(run.link);
  const messages: Message[] = [
    { role: "user", content: [{ text: ASK }] },
    { role: "assistant", content: [{ toolUse: { toolUseId: "tu-1", name: "show_booking", input: { booking_id: "B-7" } } }] },
    { role: "user", content: [result as ContentBlock, ...bedrockContent(await ui.agentContent(events, { woken: true }))] },
  ];
  await client.send(new ConverseCommand({ modelId: "anthropic.claude-haiku", system: [{ text: SYSTEM }], messages, toolConfig: { tools: bedrockTools(ui, undefined, { woken: true }) } }))
    .catch((err: { captured?: boolean }) => {
      if (!err.captured) throw err;
    });
  step("the SDK serialized it");
  const sent = JSON.parse(body) as { toolConfig: { tools: { toolSpec: { name: string; inputSchema: { json: { type: string } } } }[] }; messages: { content: Record<string, unknown>[] }[] };
  assert.deepEqual(sent.toolConfig.tools.map((t) => t.toolSpec.name), ["show_booking", "stay_silent"]);
  assert.equal(sent.toolConfig.tools[0]!.toolSpec.inputSchema.json.type, "object");
  const [toolResult, ...woken] = sent.messages[2]!.content as [{ toolResult: { toolUseId: string; content: { text: string }[] } }, ...{ text?: string }[]];
  assert.equal(toolResult.toolResult.toolUseId, "tu-1");
  assert.equal((JSON.parse(toolResult.toolResult.content[0]!.text) as { status: string }).status, "link_ready");
  assert.match(woken.map((b) => b.text ?? "").join(""), /booking_system_down|booking system/, "the woken turn's events went out as text");
});

// MCP needs no provider: a real client talks to the server over stdio, in another process, as a desktop client does.
await live("mcp", "@modelcontextprotocol/sdk", undefined, async (step) => {
  step("a client starts the server over stdio and lists the tools");
  const transport = new StdioClientTransport({ command: "npx", args: ["tsx", "-C", "ui-calling-source", fileURLToPath(import.meta.url), "--mcp-server"], stderr: "inherit" });
  const client = new Client({ name: "live-test", version: "1.0.0" });
  await client.connect(transport);
  try {
    const { tools } = await client.listTools();
    assert.ok(tools.some((t) => t.name === "show_booking"));
    step("it calls show_booking");
    const out = (await client.callTool({ name: "show_booking", arguments: { booking_id: "B-7" } })) as { content: { type: string; text?: string }[]; isError?: boolean };
    assert.ok(!out.isError, JSON.stringify(out.content));
    assert.equal((JSON.parse(out.content.map((c) => c.text ?? "").join("")) as { status: string }).status, "link_ready");
  } finally {
    await client.close();
  }
});

const failed = outcomes.filter((o) => o.status === "fail");
if (process.env.LIVE_REPORT) {
  const cell = (s = "") => s.replace(/\|/g, "\\|").replace(/\s*\n\s*/g, " ");
  const rows = outcomes.map((o) => `| ${o.adapter} | \`${o.sdk}\` | ${o.status === "fail" ? `**failed** at "${o.step}": ${cell(o.error)}` : o.status === "skip" ? `skipped (${o.why})` : "ok"} |`);
  writeFileSync(process.env.LIVE_REPORT, ["| Adapter | SDK | Result |", "|---|---|---|", ...rows, ""].join("\n"));
}
console.log(`\n${outcomes.filter((o) => o.status === "ok").length} ok, ${outcomes.filter((o) => o.status === "skip").length} skipped, ${failed.length} failed`);
if (failed.length) process.exit(1);
