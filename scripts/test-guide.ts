// Runs the agent loops GUIDE.md shows, as written: each block is cut out of the guide, typechecked and run against a
// fake model. People and coding agents copy them, so a mistake there is a mistake in their product.
// Run: npx tsx -C ui-calling-source scripts/test-guide.ts
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { z } from "zod";
import Anthropic from "@anthropic-ai/sdk";
import { BaseLlm, type LlmResponse } from "@google/adk";
import { generateText, stepCountIs } from "ai";
import { MockLanguageModelV4 } from "ai/test";
import ts from "typescript";
import { aiSdkTools } from "@ui-calling/ai-sdk";
import { STAY_SILENT, TurnAbortedError, createUiCalling, defineSurface, event, implement, type SurfaceLink } from "@ui-calling/core";

const root = resolve(import.meta.dirname, "..");
const guide = readFileSync(join(root, "packages/cli/GUIDE.md"), "utf8");
const blocks = [...guide.matchAll(/^```ts\n([\s\S]*?)^```$/gm)].map((m) => m[1]!);
/** The one block that has all these. */
function block(...has: string[]): string {
  const found = blocks.filter((b) => has.every((h) => b.includes(h)));
  assert.equal(found.length, 1, `${found.length} blocks in GUIDE.md have ${has.join(" and ")}`);
  return found[0]!;
}

let passed = 0;
async function check(name: string, fn: () => Promise<void>) {
  await fn();
  passed++;
  console.log(`ok  ${name}`);
}

/** One per agent: each module listens to its own. */
const makeUi = () => createUiCalling({
  baseUrl: "https://ui.example.com",
  surfaces: [
    implement(
      defineSurface({
        name: "ticket",
        description: "Shows a support ticket.",
        input: z.object({ ticket_id: z.string() }),
        data: z.object({ id: z.string() }),
        events: { closed: event(z.object({}), { describe: () => "User closed the ticket", wake: true }) },
      }),
      { resolve: async ({ ticket_id }) => ({ id: ticket_id }), summarize: (d) => `Ticket ${d.id}.`, on: { closed: async () => {} } },
    ),
  ],
});

/**
 * What the fake model answers, one per call: tool calls by name ("open", "open+open", "open+quiet"), with some text
 * first ("say+open"), "cut" (text and a tool call the token limit cut short), "" (nothing), or its text. "down" fails.
 * In the agent module, "hang" never answers until the call's abort signal fires.
 */
type Step = string;
const CALLS: Record<string, { name: string; input: object }> = {
  open: { name: "show_ticket", input: { ticket_id: "T-1" } },
  quiet: { name: STAY_SILENT, input: { reason: "nothing to add" } },
};
const callsOf = (s: Step, n: number) =>
  (s === "cut" ? ["open"] : s.replace(/^say\+/, "").split("+")).filter((k) => k in CALLS).map((k, i) => ({ id: `call_${n}_${i}`, ...CALLS[k]! }));
const textOf = (s: Step) => (s === "cut" || s.startsWith("say+") ? "Let me check" : callsOf(s, 0).length ? "" : s);

/** A history the next request can carry, in any of these APIs' shapes: every call has its result, right after it. */
function assertValid(kept: any[], what: string) {
  const ids = (v: unknown, keys: RegExp) => [...JSON.stringify(v ?? null).matchAll(keys)].map((m) => m[1]!);
  const calls = ids(kept, /"(?:type":"tool_use","id|type":"function_call","call_id|toolUse":\{"toolUseId|type":"tool-call","toolCallId)":"([^"]+)"/g);
  const results = ids(kept, /"(?:tool_use_id|type":"function_call_output","call_id|toolResult":\{"toolUseId|type":"tool-result","toolCallId)":"([^"]+)"/g);
  assert.deepEqual(results, calls, `${what}: every tool call has one result: ${JSON.stringify(kept)}`);
  for (const m of kept) if (m.role) assert.ok(m.content?.length, `${what}: no empty message: ${JSON.stringify(kept)}`);
}

const ui = makeUi();
type Turn = { convo: { messages: any[]; items: any[] }; woken: boolean; client?: unknown; openai?: unknown; bedrock?: unknown };
type Fragment = (t: Turn) => Promise<{ links: SurfaceLink[]; silent: boolean }>;

// ------------------------------------------------------------ cut the blocks out

const fragments = {
  runner: { code: block("client.beta.messages.toolRunner("), history: "messages" },
  manual: { code: block("client.messages.create({", "e.g. only show_link_account"), history: "messages" },
  openai: { code: block("openai.responses.create({", "runResponsesFunctionCall("), history: "items" },
  bedrock: { code: block("new ConverseCommand({", "bedrockToolResult("), history: "messages" },
} as const;

// In the repo, so the blocks resolve its packages; a folder per run, so two runs at once don't mix.
const tmp = mkdtempSync(join(root, ".tmp-guide-test-"));
try {
  for (const [name, { code }] of Object.entries(fragments)) {
    writeFileSync(
      join(tmp, `${name}.ts`),
      `import type Anthropic from "@anthropic-ai/sdk";
type Message = ${name === "runner" ? "Anthropic.Beta.BetaMessageParam" : name === "manual" ? "Anthropic.MessageParam" : "any"};
import type { SurfaceLink, UiCalling } from "@ui-calling/core";
import { anthropicRunnableTools, anthropicTools, anthropicToolResult } from "@ui-calling/anthropic";
import { openaiResponsesTools, runResponsesFunctionCall } from "@ui-calling/openai";
import { bedrockTools, bedrockToolResult } from "@ui-calling/bedrock";
type ContentBlock = { text?: string; toolUse?: any; toolResult?: any }; // stand-ins: these blocks are checked against our helpers, and scripts/test-live.ts checks them against the real SDKs
class ConverseCommand { constructor(readonly input: any) {} }
const SYSTEM_PROMPT = "Help.", modelId = "m", conversationId = "c1", subject = "user-1";
${name === "manual" ? "" : "const filter = (_name: string) => true;"}
export const uses = [anthropicRunnableTools, anthropicTools, anthropicToolResult, openaiResponsesTools, runResponsesFunctionCall, bedrockTools, bedrockToolResult, ConverseCommand, SYSTEM_PROMPT, modelId];
export async function turn(ui: UiCalling, { convo, woken, client, openai, bedrock }: { convo: { messages: Message[]; items: any[] }; woken: boolean; client: Anthropic; openai: { responses: { create(body: any): Promise<{ output: any[] }> } }; bedrock: { send(command: unknown): Promise<{ output?: { message?: { content?: ContentBlock[] } }; stopReason?: string }> } }) {
${code}
  return { links, ${name === "runner" ? "silent: false, woken" : "silent"} };
}
`,
    );
  }
  // The whole agent module, with its `declare`d database and channel, and its model, coming from the test; and the same
  // file on the Anthropic SDK, put together as the guide says.
  const module = block("async function runTurn(conversationId", "generateText({");
  const other = block("const client = new Anthropic();", "async function ask(");
  const ask = module.indexOf("async function ask(");
  const swapped = module
    .slice(0, ask)
    .replace(/^import .* from "(@ai-sdk\/anthropic|@ui-calling\/ai-sdk|ai)";\n/gm, "")
    .replace('import { ui } from "./ui";\n', (line) => line + other.slice(0, other.indexOf("async function ask(")));
  const agents = { "AI SDK": module, Anthropic: swapped + other.slice(other.indexOf("async function ask(")) };
  for (const [sdk, code] of Object.entries(agents)) {
    mkdirSync(join(tmp, sdk));
    writeFileSync(
      join(tmp, sdk, "agent.ts"),
      code
        .replace('import { anthropic } from "@ai-sdk/anthropic";', "const anthropic = (_: string) => fake.model as import(\"ai\").LanguageModel;")
        .replace("const client = new Anthropic();", "const client = fake.client as Anthropic;")
        .replace(/^declare const (\w+): (.*?);( \/\/.*)?$/gm, "const $1: $2 = fake.$1;")
        .replace(/^declare function (\w+)(\(.*\)): (.*);$/gm, "const $1: $2 => $3 = fake.$1;")
        .replace(/^/, "const fake = (globalThis as any).guideTest;\n"),
    );
    writeFileSync(join(tmp, sdk, "ui.ts"), 'import type { UiCalling } from "@ui-calling/core";\nexport const ui = (globalThis as any).guideTest.ui as UiCalling;\n');
  }
  writeFileSync(
    join(tmp, "adk.ts"),
    `import type { UiCalling, UiEvent } from "@ui-calling/core";
import type { BaseLlm } from "@google/adk";
type Fake = { ui: UiCalling; model: BaseLlm; send(id: string, text: string, links: SurfaceLink[]): Promise<void>; eventsSinceLastTurn(id: string): Promise<UiEvent[]> };
const { ui, model, send, eventsSinceLastTurn } = (globalThis as any).guideAdk as Fake;
const SYSTEM_PROMPT = "Help.";
${block("adkToolset(ui, {", "new Runner(").replace(/model: "[^"]+"/, "model")}`,
  );
  // docs/quickstart.md's agent.ts, as a reader pastes it next to the ui.ts `init` writes: typechecked with the rest.
  // (It's checked end to end by hand in a new Next.js app: it needs a real model and a browser.)
  const quickstart = /create `agent\.ts`:\n\n```ts\n([\s\S]*?)^```$/m.exec(readFileSync(join(root, "docs/quickstart.md"), "utf8"))?.[1];
  assert.ok(quickstart, "docs/quickstart.md shows its agent.ts");
  mkdirSync(join(tmp, "quickstart", "ui-calling"), { recursive: true });
  writeFileSync(join(tmp, "quickstart", "agent.ts"), quickstart);
  writeFileSync(join(tmp, "quickstart", "ui-calling", "ui.ts"), 'import type { UiCalling } from "@ui-calling/core";\nexport declare const ui: UiCalling;\n');
  writeFileSync(join(tmp, "tsconfig.json"), JSON.stringify({ extends: "../tsconfig.json", include: ["./**/*.ts"] }));
  // With the strict options `tsc --init` sets, as a project that pastes them may have.
  execFileSync("node", [join(root, "scripts/typecheck-strict.mjs"), join(tmp, "tsconfig.json")], { cwd: root, stdio: "inherit" });
  const load = (name: string) => import(pathToFileURL(join(tmp, `${name}.ts`)).href);

  // ------------------------------------------------------------ the loops of "Wiring the agent"

  for (const [name, { history }] of Object.entries(fragments)) {
    const { turn } = (await load(name)) as { turn: (u: typeof ui, t: Turn) => ReturnType<Fragment> };
    /**
     * Runs one turn against `steps`; returns what the model was sent and what the turn left behind. The tool runner
     * may send only what's new (the SDK's message threads, since 1.13), so `requests` isn't always the whole history.
     */
    const run = async (steps: Step[], woken: boolean) => {
      const requests: any[][] = [];
      const left = [...steps];
      const next = (sent: any[]) => {
        requests.push(structuredClone(sent));
        const step = left.shift();
        assert.ok(step !== undefined, `${name}: asked the model ${requests.length} times, after the turn was over`);
        if (step === "down") throw new Error("model down");
        return { step, calls: callsOf(step, requests.length), text: textOf(step) };
      };
      const offered: string[][] = [];
      const stop = (step: Step, calls: unknown[]) => (step === "cut" ? "max_tokens" : calls.length ? "tool_use" : "end_turn");
      const anthropicReply = (body: { messages: any[]; tools?: { name: string }[]; cache_control?: unknown }) => {
        if (body.tools) offered.push(body.tools.map((t) => t.name)); // left out when the runner continues a thread
        // Every request resends tools, system prompt and history: the manual loop caches them (UIC-153).
        if (name === "manual" || name === "runner") assert.deepEqual(body.cache_control, { type: "ephemeral" }, `${name}: the request asks for prompt caching`);
        const { step, calls, text } = next(body.messages);
        const content = [...(text ? [{ type: "text", text }] : []), ...calls.map(({ id, name, input }) => ({ type: "tool_use", id, name, input }))];
        return { id: "m", type: "message", role: "assistant", model: "m", usage: { input_tokens: 1, output_tokens: 1 }, stop_reason: stop(step, calls), content };
      };
      const client = new Anthropic({
        apiKey: "test",
        maxRetries: 0,
        fetch: async (_url, init) => {
          try {
            return Response.json(anthropicReply(JSON.parse(String(init!.body))));
          } catch (err) {
            if ((err as Error).message !== "model down") broken = err;
            return Response.json({ type: "error", error: { type: "api_error", message: "down" } }, { status: 500 });
          }
        },
      });
      let broken: unknown;
      const openai = {
        responses: {
          create: async ({ input, tools }: { input: any[]; tools: { name: string }[] }) => {
            offered.push(tools.map((t) => t.name));
            const { step, calls, text } = next(input);
            return {
              output: [
                ...(text ? [{ type: "message", role: "assistant", content: [{ type: "output_text", text }] }] : []),
                // Cut short, the arguments are half a JSON.
                ...calls.map((c) => ({ type: "function_call", call_id: c.id, name: c.name, arguments: JSON.stringify(c.input).slice(0, step === "cut" ? 8 : undefined) })),
              ],
            };
          },
        },
      };
      const bedrock = {
        send: async ({ input }: { input: { messages: any[]; toolConfig: { tools: { toolSpec: { name: string } }[] } } }) => {
          offered.push(input.toolConfig.tools.map((t) => t.toolSpec.name));
          const { step, calls, text } = next(input.messages);
          return { stopReason: stop(step, calls), output: { message: { role: "assistant", content: [...(text ? [{ text }] : []), ...calls.map((c) => ({ toolUse: { toolUseId: c.id, name: c.name, input: c.input } }))] } } };
        },
      };
      const first = { role: "user", content: name === "bedrock" ? [{ text: "hello" }] : "hello" };
      const convo = { messages: [first] as any[], items: [first] as any[] };
      const result = await turn(ui, { convo, woken, client, openai, bedrock }).then((r) => ({ ...r, failed: false }), (err) => {
        if (!broken && !/down/.test(err.message)) broken = err;
        return { links: [] as SurfaceLink[], silent: false, failed: true };
      });
      if (broken) throw broken;
      return { ...result, requests, offered, kept: convo[history] };
    };
    const count = (kept: any[], text: string) => JSON.stringify(kept).split(JSON.stringify(text)).length - 1;

    await check(`${name}: a turn keeps its tool round and its reply, once each`, async () => {
      const r = await run(["open", "Here you go"], false);
      assert.ok(!r.failed);
      assert.equal(r.requests.length, 2);
      assert.equal(r.links.length, 1);
      assert.equal(r.kept.length, 4, `user, call, result, reply: ${JSON.stringify(r.kept)}`);
      assert.equal(count(r.kept, "Here you go"), 1);
      assert.match(JSON.stringify(r.kept[2]), /link_ready/);
      const text = await run(["Hi!"], false);
      assert.equal(text.kept.length, 2);
    });

    await check(`${name}: two calls in one reply each get their result`, async () => {
      const r = await run(["open+open", "Both here"], false);
      assert.equal(r.links.length, 2);
      assertValid(r.kept, name);
    });

    await check(`${name}: it can open several screens, one after another`, async () => {
      const r = await run(["open", "open", "open", "Done"], false);
      assert.equal(r.links.length, 3);
      assertValid(r.kept, name);
    });

    await check(`${name}: a reply cut short leaves a history the next request can carry, and opens nothing`, async () => {
      const r = await run(name === "openai" ? ["cut", "Sorry"] : ["cut"], false);
      assert.ok(!r.failed);
      assert.equal(r.links.length, 0);
      assertValid(r.kept, name);
      const empty = await run([""], false);
      assertValid(empty.kept, `${name}, empty reply`);
    });

    if (name === "runner") continue; // no woken turns: the guide sends those to the manual loop

    await check(`${name}: the same tools on the user's turns and on woken ones`, async () => {
      for (const woken of [true, false]) assert.deepEqual((await run(["Hi"], woken)).offered, [["show_ticket", STAY_SILENT]]);
    });

    await check(`${name}: a screen opened together with stay_silent is still delivered`, async () => {
      const r = await run(["open+quiet", "Here"], true);
      assert.equal(r.links.length, 1);
      assert.equal(r.requests.length, 2, "the model gets to write the message that carries it");
    });

    await check(`${name}: stay_silent on a woken turn ends it, with its result in the history`, async () => {
      const r = await run(["quiet"], true);
      assert.ok(!r.failed);
      assert.equal(r.requests.length, 1, "no extra model call");
      assert.equal(r.silent, true, "the code that sends the reply can tell");
      assert.equal(r.links.length, 0);
      assert.equal(r.kept.length, 3, `user, call, result: ${JSON.stringify(r.kept)}`);
      assertValid(r.kept, name);
    });

    await check(`${name}: on the user's turn stay_silent is refused and they get an answer`, async () => {
      const r = await run(["quiet", "Sure"], false);
      assert.equal(r.requests.length, 2);
      assert.equal(r.silent, false);
      assert.match(JSON.stringify(r.requests[1]), /not_available/);
    });

    await check(`${name}: a request that fails leaves the user's words in the history`, async () => {
      const r = await run(["open", "down"], false);
      assert.ok(r.failed);
      assert.equal(count(r.kept, "hello"), 1);
      assertValid(r.kept, name);
    });
  }

  // ------------------------------------------------------------ the AI SDK's short examples

  const readme = readFileSync(join(root, "packages/ai-sdk/README.md"), "utf8").match(/^```ts\n([\s\S]*?)^```$/m)![1]!;
  for (const [where, code] of Object.entries({ guide: block("const result = await generateText({", "instructions: systemPrompt"), README: readme.replace(/^import .*\n/gm, "") }))
    await check(`AI SDK, short example in the ${where}: the model answers after opening a screen, and the history keeps it all`, async () => {
      const steps: Step[] = ["open", "Here you go"];
      const fake = new MockLanguageModelV4({
        doGenerate: async () => {
          const step = steps.shift()!;
          const calls = callsOf(step, steps.length);
          return {
            content: calls.length ? calls.map((c) => ({ type: "tool-call", toolCallId: c.id, toolName: c.name, input: JSON.stringify(c.input) })) : [{ type: "text", text: step }],
            finishReason: { unified: calls.length ? "tool-calls" : "stop", raw: undefined },
            usage: { inputTokens: { total: 1, noCache: 1, cacheRead: 0, cacheWrite: 0 }, outputTokens: { total: 1, text: 1, reasoning: 0 } },
            warnings: [],
          } as never;
        },
      });
      const messages: any[] = [{ role: "user", content: "hello" }];
      const scope = { ui, generateText, stepCountIs, aiSdkTools, conversationId: "c1", subject: "user-1", model: fake, anthropic: () => fake, instructions: "Help.", systemPrompt: "Help.", messages, convo: { messages } };
      const js = ts.transpile(code, { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.ESNext });
      const run = new Function(...Object.keys(scope), ...(where === "README" ? ["links"] : []), `return (async () => { ${js}\n return { text: result.text, links }; })()`);
      const result = await run(...Object.values(scope), []);
      assert.equal(result.text, "Here you go");
      assert.equal(result.links.length, 1);
      assert.equal(messages.length, 4);
      assertValid(messages, where);
    });

  // ------------------------------------------------------------ the ADK agent

  await check("adk: a refused stay_silent still gets an answer, a real one sends nothing, and links always go out", async () => {
    const sent: { text: string; links: number }[] = [];
    let steps: Step[] = [];
    let calls = 0;
    let nothingNew = false;
    class FakeLlm extends BaseLlm {
      constructor() {
        super({ model: "fake" });
      }
      async *generateContentAsync(): AsyncGenerator<LlmResponse, void> {
        const step = steps.shift();
        calls++;
        if (step === undefined) throw new Error("asked the model after the turn was over");
        const text = textOf(step);
        yield {
          content: { role: "model", parts: [...(text ? [{ text }] : []), ...callsOf(step, calls).map((c) => ({ functionCall: { id: c.id, name: c.name, args: c.input as Record<string, unknown> } }))] },
          turnComplete: true,
        };
      }
      async connect(): Promise<never> {
        throw new Error("not live");
      }
    }
    const ui = makeUi();
    Object.assign(globalThis, {
      guideAdk: { ui, model: new FakeLlm(), send: async (_id: string, text: string, links: SurfaceLink[]) => void sent.push({ text, links: links.length }), eventsSinceLastTurn: async (id: string) => (nothingNew ? [] : ui.events(id)) },
    });
    const { onUserMessage } = (await load("adk")) as { onUserMessage: (s: string, u: string, text: string) => Promise<void> };
    const turn = async (id: string, script: Step[]) => {
      steps = script;
      sent.length = 0;
      await onUserMessage(id, "user-1", "hello");
      assert.equal(steps.length, 0);
      return sent.map((s) => [s.text, s.links]);
    };
    assert.deepEqual(await turn("a1", ["open", "Here"]), [["Here", 1]]);
    assert.deepEqual(await turn("a2", ["open", ""]), [["You can continue here:", 1]]);
    const refused = await turn("a3", ["quiet"]);
    assert.equal(refused.length, 1, "they wrote: not left on read");
    const wake = async (id: string, script: Step[]) => {
      const link = await ui.call("show_ticket", { ticket_id: "T-1" }, { conversationId: id, subject: "user-1" });
      steps = script;
      sent.length = 0;
      await ui.emit(link.url.split("/s/")[1]!, "closed", {});
      await ui.turn(id, async () => {});
      assert.equal(steps.length, 0);
      return sent.map((s) => [s.text, s.links]);
    };
    assert.deepEqual(await wake("a4", ["say+quiet"]), []);
    assert.deepEqual(await wake("a5", ["All set"]), [["All set", 0]]);
    nothingNew = true;
    const before = calls;
    assert.deepEqual(await wake("a6", []), []);
    assert.equal(calls, before, "an earlier turn read the events: the model isn't asked");
  });

  // ------------------------------------------------------------ the module of "Running the agent on events"

  for (const sdk of Object.keys(agents)) {
    const saved = new Map<string, any>();
    const sent: { text: string; links: SurfaceLink[] }[] = [];
    const requests: { role: string; content: any }[][] = [];
    let script: Step[] = [];
    let extra = 0;
    const usage = { inputTokens: { total: 1, noCache: 1, cacheRead: 0, cacheWrite: 0 }, outputTokens: { total: 1, text: 1, reasoning: 0 } };
    const ui = makeUi();
    let asked = 0;
    const next = (messages: unknown) => {
      requests.push(structuredClone(messages) as (typeof requests)[number]);
      const step = script.shift();
      if (step === undefined) {
        extra++; // the module catches what the model throws, so this is checked after the turn
        throw new Error("asked the model after the turn was over");
      }
      if (step === "down") throw new Error("model down");
      return { step, calls: callsOf(step, ++asked), text: textOf(step) };
    };
    let hung = 0;
    /** A model call that never ends: only the turn's signal stops it, so one without it hangs the test. */
    const hang = async (signal?: AbortSignal) => {
      script.shift();
      hung++;
      if (!signal) throw new Error("the model call got no abort signal");
      return new Promise<never>((_, reject) => signal.addEventListener("abort", () => reject(signal.reason), { once: true }));
    };
    const client = {
      messages: {
        create: async ({ messages, tools, cache_control }: { messages: unknown; tools: { name: string }[]; cache_control?: unknown }, options?: { signal?: AbortSignal }) => {
          if (script[0] === "hang") return hang(options?.signal);
          assert.deepEqual(cache_control, { type: "ephemeral" }, "the request asks for prompt caching");
          assert.deepEqual(tools.map((t) => t.name), ["show_ticket", STAY_SILENT], "the same list on every turn");
          const { step, calls, text } = next(messages);
          return {
            stop_reason: step === "cut" ? "max_tokens" : calls.length ? "tool_use" : "end_turn",
            content: [...(text ? [{ type: "text", text }] : []), ...calls.map((c) => ({ type: "tool_use", id: c.id, name: c.name, input: c.input }))],
          };
        },
      },
    };
    const model = new MockLanguageModelV4({
      doGenerate: async ({ prompt, abortSignal }) => {
        if (script[0] === "hang") return hang(abortSignal);
        const { step, calls, text } = next(prompt);
        return {
          content: [
            ...(text ? [{ type: "text", text }] : []),
            ...calls.map((c) => ({ type: "tool-call", toolCallId: c.id, toolName: c.name, input: JSON.stringify(c.input) })),
          ],
          finishReason: { unified: step === "cut" ? "length" : calls.length ? "tool-calls" : "stop", raw: undefined },
          usage,
          warnings: [],
        } as never;
      },
    });
    Object.assign(globalThis, {
      guideTest: {
        ui,
        model,
        client,
        SYSTEM_PROMPT: "Help.",
        // A real database: what isn't saved is lost.
        db: { get: (id: string) => structuredClone(saved.get(id)), save: (c: { id: string }) => void saved.set(c.id, structuredClone(c)) },
        send: async (id: string, text: string, links: SurfaceLink[]) => {
          assert.ok(JSON.stringify(saved.get(id)?.messages ?? []).includes(text.slice(0, 3)), "saved before it's sent");
          sent.push({ text, links: [...links] });
        },
      },
    });
    const { onUserMessage } = (await load(`${sdk}/agent`)) as { onUserMessage: (c: string, s: string, text: string) => Promise<void> };
    const { error } = console;
    const say = async (conversationId: string, text: string, steps: Step[]) => {
      script = steps;
      sent.length = requests.length = extra = 0;
      console.error = () => {}; // the module logs the failure it's given
      await onUserMessage(conversationId, "user-1", text).catch(() => {});
      console.error = error;
      assert.equal(extra, 0, "asked the model after the turn was over");
    };
    /** Opens a screen, then taps on it: the tap wakes the agent. */
    const tap = async (conversationId: string, steps: Step[]) => {
      const link = await ui.call("show_ticket", { ticket_id: "T-1" }, { conversationId, subject: "user-1" });
      script = steps;
      sent.length = requests.length = extra = 0;
      console.error = () => {};
      await ui.emit(link.url.split("/s/")[1]!, "closed", {});
      await ui.turn(conversationId, async () => {}); // queued after the woken turn
      console.error = error;
      assert.equal(extra, 0, "asked the model after the turn was over");
    };
    /** Anthropic's tool results travel in a user message: "tool" here too. */
    const roles = () =>
      requests.at(-1)!.filter((m) => m.role !== "system").map((m) => (Array.isArray(m.content) && m.content[0]?.type === "tool_result" ? "tool" : m.role));
    const read = () => JSON.stringify(requests.at(-1));
    /** Whatever happened before, the conversation goes on. */
    const goesOn = async (conversationId: string) => {
      assertValid(saved.get(conversationId)?.messages ?? [], "stored");
      await say(conversationId, "and now?", ["Still here"]);
      assert.deepEqual(sent.map((s) => s.text), ["Still here"]);
      assert.ok(!roles().some((r, i, all) => r === "user" && all[i + 1] === "user"), "a user message is answered before the next");
    };

    await check(`agent module, ${sdk}: a turn replies with its links, and the next one sees it`, async () => {
      await say("ok", "where is it?", ["open", "Here you go"]);
      assert.deepEqual(sent.map((s) => [s.text, s.links.length]), [["Here you go", 1]]);
      assert.match(read(), /link_ready/, "the model reads its tool's result before it answers");
      await say("ok", "thanks", ["Any time"]);
      assert.deepEqual(roles(), ["user", "assistant", "tool", "assistant", "user"]);
      assert.equal(read().split("where is it?").length - 1, 1, "answered words aren't sent again");
    });

    await check(`agent module, ${sdk}: the user's words survive a model that fails, and the next turn answers both`, async () => {
      await say("fails", "my order is late", ["down"]);
      assert.equal(sent.length, 1, "they aren't left on read");
      assert.equal(sent[0]!.links.length, 0);
      await say("fails", "hello?", ["Looking into it"]);
      assert.match(read(), /my order is late/);
      assert.match(read(), /hello\?/);
      assert.deepEqual(roles(), ["user", "assistant", "user"], "what they were told is in the history too");
      assert.deepEqual(sent.map((s) => s.text), ["Looking into it"]);
    });

    await check(`agent module, ${sdk}: a turn that hangs is stopped through its signal, sends nothing, and the next one answers`, async () => {
      const { turn } = ui;
      ui.turn = ((id, fn, o) => turn(id, fn, { ...o, timeoutMs: 100 })) as typeof ui.turn;
      try {
        hung = 0;
        script = ["hang"];
        sent.length = requests.length = 0;
        console.error = () => {};
        await assert.rejects(onUserMessage("hung", "user-1", "my order is late"), TurnAbortedError);
        await new Promise((r) => setTimeout(r, 50)); // the stopped turn winds down
        console.error = error;
        assert.equal(hung, 1);
        assert.equal(sent.length, 0, "a stopped turn doesn't answer: the next one does");
      } finally {
        ui.turn = turn;
        console.error = error;
      }
      await say("hung", "hello?", ["Looking into it"]);
      assert.match(read(), /my order is late/, "their words weren't lost");
      assert.deepEqual(sent.map((s) => s.text), ["Looking into it"]);
    });

    await check(`agent module, ${sdk}: a screen opened before the model failed still reaches the user`, async () => {
      await say("half", "where is it?", ["open", "down"]);
      assert.equal(sent.length, 1);
      assert.equal(sent[0]!.links.length, 1);
      assert.match(JSON.stringify(saved.get("half").messages), /link_ready/, "the agent knows it's already open");
      await goesOn("half");
    });

    await check(`agent module, ${sdk}: on the user's turn stay_silent is refused and they get an answer`, async () => {
      await say("refused", "thanks", ["quiet", "You're welcome"]);
      assert.deepEqual(sent.map((s) => s.text), ["You're welcome"]);
    });

    await check(`agent module, ${sdk}: the user always gets an answer, and every screen that was opened`, async () => {
      for (const [id, steps, links] of [["empty", [""], 0], ["empty-link", ["open", ""], 1], ["cut", ["cut"], 0], ["rounds", ["open", "open", "open", "open", "open", "open"], 6]] as const) {
        await say(id, "hello", [...steps]);
        assert.equal(sent.length, 1, `${id}: answered`);
        assert.ok(sent[0]!.text && sent[0]!.text !== "Let me check", `${id}: with an answer`);
        assert.equal(sent[0]!.links.length, links, id);
        await goesOn(id);
      }
      await say("beside", "hello", ["say+open", ""]);
      assert.notEqual(sent[0]!.text, "Let me check", "text beside a tool call isn't the answer");
      await tap("both", ["open+quiet", ""]);
      assert.equal(sent[0]?.links.length, 1, "a screen opened together with stay_silent");
      await goesOn("both");
      await tap("both-said", ["open+quiet", "Here it is"]);
      assert.deepEqual(sent.map((s) => [s.text, s.links.length]), [["Here it is", 1]], "the model gets to write the message that carries it");
    });

    await check(`agent module, ${sdk}: a wake queued behind a failed one is answered, with what both screens reported`, async () => {
      const tokens = [];
      for (const ticket_id of ["T-1", "T-2"]) tokens.push((await ui.call("show_ticket", { ticket_id }, { conversationId: "queued", subject: "user-1" })).url.split("/s/")[1]!);
      script = ["down", "Sorted"];
      sent.length = requests.length = 0;
      console.error = () => {};
      await Promise.all(tokens.map((t) => ui.emit(t, "closed", {})));
      await ui.turn("queued", async () => {});
      console.error = error;
      assert.deepEqual(sent.map((s) => s.text), ["Sorted"]);
      assert.equal(read().split("User closed the ticket").length - 1, 2);
      await goesOn("queued");
    });

    await check(`agent module, ${sdk}: the user's words survive a store that fails before the model is asked`, async () => {
      const { events } = ui;
      ui.events = async () => Promise.reject(new Error("store down"));
      await say("store", "my order is late", []);
      ui.events = events;
      await say("store", "hello?", ["Looking into it"]);
      assert.match(read(), /my order is late/);
      // A screen's turn that finds words nobody answered is the user's turn: it can't stay silent.
      ui.events = async () => Promise.reject(new Error("store down"));
      await say("store-tap", "my order is late", []);
      ui.events = events;
      await tap("store-tap", ["quiet", "Looking into it"]);
      assert.deepEqual(sent.map((s) => s.text), ["Looking into it"]);
    });

    await check(`agent module, ${sdk}: what a screen reported survives a woken turn that fails`, async () => {
      await tap("woken", ["down"]);
      assert.equal(sent.length, 0, "they didn't write: no apology out of nowhere");
      await say("woken", "did it work?", ["Yes"]);
      assert.match(read(), /User closed the ticket/);
      assert.doesNotMatch(read(), /hasn't written|call stay_silent/, "nothing left from the turn they didn't start");
      assert.deepEqual(roles(), ["user"]);
      await say("woken", "great", ["Bye"]);
      assert.equal(read().split("User closed the ticket").length - 1, 1, "read once, not again");
    });

    await check(`agent module, ${sdk}: a woken turn that fails after a tool ran leaves its events for the next one`, async () => {
      const tokens: string[] = [];
      for (const ticket_id of ["T-1", "T-2"]) tokens.push((await ui.call("show_ticket", { ticket_id }, { conversationId: "tool-down", subject: "user-1" })).url.split("/s/")[1]!);
      const runTool = ui.runTool;
      ui.runTool = (async () => ({ ok: false, content: '{"status":"error"}' })) as never; // it ran, and made no link
      script = ["open", "down", "Sorted"];
      sent.length = requests.length = 0;
      console.error = () => {};
      // Both reported before the first turn runs, so it reads both.
      await ui.turn("tool-down", async () => void (await Promise.all(tokens.map((t) => ui.emit(t, "closed", {})))));
      await ui.turn("tool-down", async () => {});
      console.error = error;
      ui.runTool = runTool;
      assert.deepEqual(sent.map((s) => s.text), ["Sorted"]);
      assert.match(read(), /status.{1,5}error/, "what the tool did stays in the history");
      await goesOn("tool-down");
    });

    await check(`agent module, ${sdk}: a conversation stored without its newer fields, or whose last event was deleted, goes on`, async () => {
      saved.set("old", { id: "old", subject: "user-1", messages: [{ role: "user", content: "hi" }, { role: "assistant", content: "hello" }] });
      await goesOn("old");
      await tap("old", ["All set"]);
      assert.equal(sent.length, 1);
      saved.set("old", { ...saved.get("old"), unanswered: null }); // a column added to the table later
      await goesOn("old");
      await ui.forget({ conversationId: "old" });
      await goesOn("old");
    });

    await check(`agent module, ${sdk}: tab switches don't wake it up, and the rest rides before the user's words, clean`, async () => {
      const link = await ui.call("show_ticket", { ticket_id: "T-1" }, { conversationId: "quiet-events", subject: "user-1" });
      const token = link.url.split("/s/")[1]!;
      await ui.emit(token, "opened");
      await ui.emit(token, "left");
      await say("quiet-events", "is it open?", ["Yes [Open](#) https://made.up/x"]);
      assert.doesNotMatch(sent[0]!.text, /made\.up|\(#\)/);
      const last = JSON.stringify(requests.at(-1)!.at(-1));
      assert.doesNotMatch(last, /\] left/);
      assert.ok(last.includes("opened") && last.indexOf("opened") < last.indexOf("is it open?"), last);
      assert.equal(saved.get("quiet-events").lastEventId, (await ui.events("quiet-events")).at(-1)!.id, "the tab switches are read too");
    });

    await check(`agent module, ${sdk}: only the newest photos are sent again`, async () => {
      const photo = (id: string) => ({ role: "user", content: [{ type: "text", text: `Image ${id} "a.jpg"` }, { type: sdk === "Anthropic" ? "image" : "file", mediaType: "image/jpeg", data: "/9j/", source: { type: "base64", media_type: "image/jpeg", data: "/9j/" } }] });
      const reply = { role: "assistant", content: "Got it" };
      saved.set("photos", { id: "photos", subject: "user-1", messages: [photo("f1"), reply, photo("f2"), reply], unanswered: [] });
      const { removedImages } = ui;
      ui.removedImages = async () => new Set();
      await say("photos", "and?", ["Fine"]);
      const photos = (v: unknown) => JSON.stringify(v).split("/9j/").length - 1;
      const one = photos(photo("f1"));
      assert.ok(photos(requests.at(-1)) > 0 && photos(requests.at(-1)) <= one, "only the newest one is sent");
      assert.equal(photos(saved.get("photos").messages), one, "nor kept in your database");
      ui.removedImages = async () => new Set(["f2"]);
      await say("photos", "gone?", ["Yes"]);
      ui.removedImages = removedImages;
      assert.equal(photos(requests.at(-1)), 0, "a photo the user removed isn't sent");
    });

    await check(`agent module, ${sdk}: stay_silent ends a woken turn with nothing sent, and the next message follows on`, async () => {
      await tap("mumble", ["say+quiet"]);
      assert.equal(sent.length, 0, "not even what it wrote beside the call");
      await tap("quiet", ["quiet"]);
      assert.equal(requests.length, 1);
      assert.equal(sent.length, 0);
      assertValid(saved.get("quiet").messages, "stored");
      await say("quiet", "thanks", ["Any time"]);
      assert.deepEqual(sent.map((s) => s.text), ["Any time"]);
      assert.deepEqual(roles(), ["user", "assistant", "tool", "user"]);
      assert.equal(read().split("User closed the ticket").length - 1, 1, "read once, not again");
    });
  }
} finally {
  rmSync(tmp, { recursive: true, force: true });
}

console.log(`\n${passed} checks passed`);
