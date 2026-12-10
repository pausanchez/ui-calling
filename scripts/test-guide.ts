// Runs the agent loops GUIDE.md shows, as written: each block is cut out of the guide, typechecked and run against a
// fake model. People and coding agents copy them, so a mistake there is a mistake in their product.
// Run: npx tsx -C ui-calling-source scripts/test-guide.ts
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { z } from "zod";
import Anthropic from "@anthropic-ai/sdk";
import type { ModelMessage } from "ai";
import { MockLanguageModelV4 } from "ai/test";
import { STAY_SILENT, createUiCalling, defineSurface, event, implement, type SurfaceLink } from "@ui-calling/core";

const root = resolve(import.meta.dirname, "..");
const tmp = join(root, ".tmp-guide-test");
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

const ui = createUiCalling({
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

/** What the fake model answers, one per call. "down" fails. */
type Step = "open" | "quiet" | "down" | (string & {});
const toolOf = (s: Step) => (s === "open" ? { name: "show_ticket", input: { ticket_id: "T-1" } } : s === "quiet" ? { name: STAY_SILENT, input: { reason: "nothing to add" } } : undefined);

type Turn = { convo: { messages: any[]; items: any[] }; woken: boolean; client?: unknown; openai?: unknown; bedrock?: unknown };
type Fragment = (t: Turn) => Promise<{ links: SurfaceLink[]; silent: boolean }>;

// ------------------------------------------------------------ cut the blocks out

const fragments = {
  runner: { code: block("client.beta.messages.toolRunner("), history: "messages" },
  manual: { code: block("client.messages.create({", "anthropicToolResult("), history: "messages" },
  openai: { code: block("openai.responses.create({", "runResponsesFunctionCall("), history: "items" },
  bedrock: { code: block("new ConverseCommand({", "bedrockToolResult("), history: "messages" },
} as const;

rmSync(tmp, { recursive: true, force: true });
mkdirSync(tmp);
try {
  for (const [name, { code }] of Object.entries(fragments)) {
    writeFileSync(
      join(tmp, `${name}.ts`),
      `import type Anthropic from "@anthropic-ai/sdk";
import type { SurfaceLink, UiCalling } from "@ui-calling/core";
import { anthropicRunnableTools, anthropicTools, anthropicToolResult } from "@ui-calling/anthropic";
import { openaiResponsesTools, runResponsesFunctionCall } from "@ui-calling/openai";
import { bedrockTools, bedrockToolResult } from "@ui-calling/bedrock";
type ContentBlock = any; // @aws-sdk and openai aren't installed here: their clients are loosely typed
class ConverseCommand { constructor(readonly input: any) {} }
const SYSTEM_PROMPT = "Help.", modelId = "m", conversationId = "c1", subject = "user-1";
${name === "manual" ? "" : "const filter = (_name: string) => true;"}
export const uses = [anthropicRunnableTools, anthropicTools, anthropicToolResult, openaiResponsesTools, runResponsesFunctionCall, bedrockTools, bedrockToolResult, ConverseCommand, SYSTEM_PROMPT, modelId];
export async function turn(ui: UiCalling, { convo, woken, client, openai, bedrock }: { convo: { messages: any[]; items: any[] }; woken: boolean; client: Anthropic; openai: { responses: { create(body: any): Promise<{ output: any[] }> } }; bedrock: any }) {
${code}
  return { links, silent: typeof silent === "undefined" ? false : silent };
}
`,
    );
  }
  // The whole agent module, with its `declare`d database and channel, and its model, coming from the test.
  const agent = block("async function runTurn(conversationId", "generateText({")
    .replace('import { anthropic } from "@ai-sdk/anthropic";', "const fake = (globalThis as any).guideTest; const anthropic = (_: string) => fake.model as import(\"ai\").LanguageModel;")
    .replace(/^declare const (\w+): (.*?);( \/\/.*)?$/gm, "const $1: $2 = fake.$1;")
    .replace(/^declare function (\w+)(\(.*\)): (.*);$/gm, "const $1: $2 => $3 = fake.$1;");
  writeFileSync(join(tmp, "agent.ts"), agent);
  writeFileSync(join(tmp, "ui.ts"), 'import type { UiCalling } from "@ui-calling/core";\nexport const ui = (globalThis as any).guideTest.ui as UiCalling;\n');
  writeFileSync(join(tmp, "tsconfig.json"), JSON.stringify({ extends: "../tsconfig.json", include: ["./*.ts"] }));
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
        assert.ok(step, `${name}: asked the model ${requests.length} times, after the turn was over`);
        if (step === "down") throw new Error("model down");
        return { step, tool: toolOf(step), id: `call_${requests.length}` };
      };
      const anthropicReply = (body: { messages: any[] }) => {
        const { step, tool, id } = next(body.messages);
        const content = tool ? [{ type: "tool_use", id, ...tool }] : [{ type: "text", text: step }];
        return { id: "m", type: "message", role: "assistant", model: "m", usage: { input_tokens: 1, output_tokens: 1 }, stop_reason: tool ? "tool_use" : "end_turn", content };
      };
      const client = new Anthropic({
        apiKey: "test",
        maxRetries: 0,
        fetch: async (_url, init) => {
          try {
            return Response.json(anthropicReply(JSON.parse(String(init!.body))));
          } catch (err) {
            if (err instanceof assert.AssertionError) tooMany = err;
            return Response.json({ type: "error", error: { type: "api_error", message: "down" } }, { status: 500 });
          }
        },
      });
      let tooMany: Error | undefined;
      const openai = {
        responses: {
          create: async ({ input }: { input: any[] }) => {
            const { step, tool, id } = next(input);
            return { output: tool ? [{ type: "function_call", call_id: id, name: tool.name, arguments: JSON.stringify(tool.input) }] : [{ type: "message", role: "assistant", content: [{ type: "output_text", text: step }] }] };
          },
        },
      };
      const bedrock = {
        send: async ({ input }: { input: { messages: any[] } }) => {
          const { step, tool, id } = next(input.messages);
          return { stopReason: tool ? "tool_use" : "end_turn", output: { message: { role: "assistant", content: tool ? [{ toolUse: { toolUseId: id, name: tool.name, input: tool.input } }] : [{ text: step }] } } };
        },
      };
      const first = { role: "user", content: name === "bedrock" ? [{ text: "hello" }] : "hello" };
      const convo = { messages: [first] as any[], items: [first] as any[] };
      const result = await turn(ui, { convo, woken, client, openai, bedrock }).then((r) => ({ ...r, failed: false }), () => ({ links: [], silent: false, failed: true }));
      if (tooMany) throw tooMany;
      return { ...result, requests, kept: convo[history] };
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

    await check(`${name}: stay_silent on a woken turn ends it, with its result in the history`, async () => {
      const r = await run(["quiet"], true);
      assert.ok(!r.failed);
      assert.equal(r.requests.length, 1, "no extra model call");
      assert.equal(r.silent, true, "the code that sends the reply can tell");
      assert.equal(r.links.length, 0);
      assert.equal(r.kept.length, 3, `user, call, result: ${JSON.stringify(r.kept)}`);
      assert.match(JSON.stringify(r.kept[2]), /call_1/);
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
      assert.doesNotMatch(JSON.stringify(r.kept.at(-1)), /"(tool_use|toolUse|function_call)"/, "never a tool call without its result");
    });
  }

  await check("runner: awaited, as the guide says for agents without woken turns, its params hold the final reply too", async () => {
    assert.match(guide, /`await runner` in place of the `for` loop, then `convo\.messages = runner\.params\.messages`/);
    const client = new Anthropic({
      apiKey: "test",
      fetch: async () => Response.json({ id: "m", type: "message", role: "assistant", model: "m", usage: { input_tokens: 1, output_tokens: 1 }, stop_reason: "end_turn", content: [{ type: "text", text: "Hi!" }] }),
    });
    const runner = client.beta.messages.toolRunner({ model: "claude-opus-5-5", max_tokens: 100, messages: [{ role: "user", content: "hello" }], tools: [] });
    await runner;
    assert.deepEqual(runner.params.messages.map((m) => m.role), ["user", "assistant"]);
  });

  // ------------------------------------------------------------ the module of "Running the agent on events"

  const saved = new Map<string, any>();
  const sent: { text: string; links: SurfaceLink[] }[] = [];
  const requests: ModelMessage[][] = [];
  let script: Step[] = [];
  const usage = { inputTokens: { total: 1, noCache: 1, cacheRead: 0, cacheWrite: 0 }, outputTokens: { total: 1, text: 1, reasoning: 0 } };
  const model = new MockLanguageModelV4({
    doGenerate: async ({ prompt }) => {
      requests.push(structuredClone(prompt) as ModelMessage[]);
      const step = script.shift();
      assert.ok(step, "asked the model after the turn was over");
      if (step === "down") throw new Error("model down");
      const tool = toolOf(step);
      return {
        content: tool ? [{ type: "tool-call", toolCallId: `call_${requests.length}`, toolName: tool.name, input: JSON.stringify(tool.input) }] : [{ type: "text", text: step }],
        finishReason: { unified: tool ? "tool-calls" : "stop", raw: undefined },
        usage,
        warnings: [],
      } as never;
    },
  });
  Object.assign(globalThis, {
    guideTest: {
      ui,
      model,
      SYSTEM_PROMPT: "Help.",
      // A real database: what isn't saved is lost.
      db: { get: (id: string) => structuredClone(saved.get(id)), save: (c: { id: string }) => void saved.set(c.id, structuredClone(c)) },
      send: async (_id: string, text: string, links: SurfaceLink[]) => void sent.push({ text, links: [...links] }),
    },
  });
  const { onUserMessage } = (await load("agent")) as { onUserMessage: (c: string, s: string, text: string) => Promise<void> };
  const { error } = console;
  const say = async (conversationId: string, text: string, steps: Step[]) => {
    script = steps;
    sent.length = requests.length = 0;
    console.error = () => {}; // the module logs the failure it's given
    await onUserMessage(conversationId, "user-1", text).catch(() => {});
    console.error = error;
  };
  /** Opens a screen, then taps on it: the tap wakes the agent. */
  const tap = async (conversationId: string, steps: Step[]) => {
    const link = await ui.call("show_ticket", { ticket_id: "T-1" }, { conversationId, subject: "user-1" });
    script = steps;
    sent.length = requests.length = 0;
    console.error = () => {};
    await ui.emit(link.url.split("/s/")[1]!, "closed", {});
    await ui.turn(conversationId, async () => {}); // queued after the woken turn
    console.error = error;
  };
  const roles = () => requests.at(-1)!.filter((m) => m.role !== "system").map((m) => m.role);
  const read = () => JSON.stringify(requests.at(-1));

  await check("agent module: a turn replies with its links, and the next one sees it", async () => {
    await say("ok", "where is it?", ["open", "Here you go"]);
    assert.deepEqual(sent.map((s) => [s.text, s.links.length]), [["Here you go", 1]]);
    await say("ok", "thanks", ["Any time"]);
    assert.deepEqual(roles(), ["user", "assistant", "tool", "assistant", "user"]);
  });

  await check("agent module: the user's words survive a model that fails, and the next turn answers both", async () => {
    await say("fails", "my order is late", ["down", "down", "down"]);
    assert.equal(sent.length, 1, "they aren't left on read");
    assert.equal(sent[0]!.links.length, 0);
    await say("fails", "hello?", ["Looking into it"]);
    assert.match(read(), /my order is late/);
    assert.match(read(), /hello\?/);
    assert.deepEqual(roles(), ["user"], "one user message: some APIs refuse two in a row");
    assert.deepEqual(sent.map((s) => s.text), ["Looking into it"]);
  });

  await check("agent module: a screen opened before the model failed still reaches the user", async () => {
    await say("half", "where is it?", ["open", "down", "down", "down"]);
    assert.equal(sent.length, 1);
    assert.equal(sent[0]!.links.length, 1);
  });

  await check("agent module: what a screen reported survives a woken turn that fails", async () => {
    await tap("woken", ["down", "down", "down"]);
    assert.equal(sent.length, 0, "they didn't write: no apology out of nowhere");
    await say("woken", "did it work?", ["Yes"]);
    assert.match(read(), /User closed the ticket/);
    assert.deepEqual(roles(), ["user"]);
    await say("woken", "great", ["Bye"]);
    assert.equal(read().split("User closed the ticket").length - 1, 1, "read once, not again");
  });

  await check("agent module: stay_silent ends a woken turn with nothing sent, and the next message follows on", async () => {
    await tap("quiet", ["quiet"]);
    assert.equal(requests.length, 1);
    assert.equal(sent.length, 0);
    await say("quiet", "thanks", ["Any time"]);
    assert.deepEqual(sent.map((s) => s.text), ["Any time"]);
    assert.deepEqual(roles(), ["user", "assistant", "tool", "user"]);
  });
} finally {
  rmSync(tmp, { recursive: true, force: true });
}

console.log(`\n${passed} checks passed`);
