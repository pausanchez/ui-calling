import type Anthropic from "@anthropic-ai/sdk";
import { betaTool } from "@anthropic-ai/sdk/helpers/beta/json-schema";
import { ToolError } from "@anthropic-ai/sdk/lib/tools/ToolError";
import type { AgentPart, SurfaceLink, ToolRun, UiCalling, Who } from "@ui-calling/core";

export type AnthropicAdapterOptions = {
  /** Called with every link a tool call creates: deliver it on your channel (e.g. as a WhatsApp button). */
  onLink?: (link: SurfaceLink) => void;
  /**
   * Offer only some surfaces, e.g. hide everything but an account-linking screen until the user is known. It removes the
   * others from the tool list, so the list changes when its answer does: with models that keep their reasoning, or to
   * keep the prompt cached, use `allow` instead.
   */
  filter?: (toolName: string) => boolean;
  /** Like `filter`, but the list stays whole: a tool it excludes is refused when the model calls it. */
  allow?: (toolName: string) => boolean;
  /**
   * Set on every turn if your agent runs on screen events: `true` when a screen started it, `false` when the user wrote.
   * `stay_silent` is then always offered (the tool list never changes) and refused on the user's turns.
   */
  woken?: boolean;
  /**
   * Called when the model calls `stay_silent`: send nothing this turn, whatever text it writes. Unless `onLink` got a
   * link in the same turn: send that link, with the reply's text.
   */
  onSilent?: (reason: string) => void;
};

/**
 * Tool definitions for a manual loop with `client.messages.create({ tools })`. If your agent runs on screen
 * events, pass `{ woken }` on every turn: `stay_silent` is then always in the list, which models with preserved
 * thinking need. Give `anthropicToolResult` the same turn in `who` (`{ ...who, woken }`), so it refuses
 * `stay_silent` on the user's turns and returns `run.silent` on woken ones.
 */
export function anthropicTools(ui: UiCalling, filter?: (toolName: string) => boolean, turn: { woken?: boolean } = {}): Anthropic.Tool[] {
  return ui
    .tools({ ...turn, filter })
    .map((t) => ({ name: t.name, description: t.description, input_schema: t.input_schema as Anthropic.Tool.InputSchema }));
}

/**
 * Run one `tool_use` block from a manual loop. Returns the `tool_result` block to send back and the run: deliver
 * `run.link` when `run.ok`, and send nothing this turn when `run.silent` and no link was made. Failures come back as
 * `is_error` results, never throws.
 * Pass your `filter` here, so a tool it excludes is refused. Give it to `anthropicTools` too only if the list may
 * change mid-conversation: that rewrites the cached prompt, and models that keep their reasoning reject it.
 */
export async function anthropicToolResult(
  ui: UiCalling,
  block: { id: string; name: string; input: unknown },
  who: Who,
  filter?: (toolName: string) => boolean,
): Promise<{ result: Anthropic.ToolResultBlockParam; run: ToolRun }> {
  const run = await ui.runTool(block.name, block.input, who, filter);
  return {
    result: { type: "tool_result", tool_use_id: block.id, content: run.content, ...(run.ok ? {} : { is_error: true }) },
    run,
  };
}

/**
 * Runnable tools for the SDK's tool runner, which loops for you:
 *
 *   const links: SurfaceLink[] = [];
 *   const final = await client.beta.messages.toolRunner({
 *     model, max_tokens, messages,
 *     tools: anthropicRunnableTools(ui, { conversationId, subject }, { onLink: (l) => links.push(l) }),
 *   });
 *   // send the final text, with links[] as buttons
 *
 * A tool's `run` throws a `ToolError` when the call fails (bad input, a refused tool, the surface's own error), so the
 * runner sends its content back marked `is_error`. Calling `run` yourself, catch it: `err.content` is the JSON.
 */
export function anthropicRunnableTools(ui: UiCalling, who: Who | (() => Who), opts: AnthropicAdapterOptions = {}) {
  return ui
    .tools({ woken: opts.woken, filter: opts.filter })
    .map((t) =>
      betaTool({
        name: t.name,
        description: t.description,
        inputSchema: t.input_schema as { type: "object" },
        run: async (input) => {
          const resolved = typeof who === "function" ? who() : who;
          const run = await ui.runTool(t.name, input, opts.woken === undefined ? resolved : { ...resolved, woken: opts.woken }, opts.allow);
          // Thrown as a ToolError, the runner sends this content back marked `is_error`.
          if (!run.ok) throw new ToolError(run.content);
          if (run.silent) opts.onSilent?.(run.reason);
          else opts.onLink?.(run.link);
          return run.content;
        },
      }),
    );
}

/**
 * `ui.agentContent(events)` as the content of a user message: `{ role: "user", content: anthropicContent(parts) }`.
 * Images become base64 image blocks. Put it in a user message, never in a `tool_result`: events aren't tool results.
 * Before each request, pass your history through `anthropicDropOldImages` so earlier photos aren't sent again.
 */
export function anthropicContent(parts: AgentPart[]): Array<Anthropic.TextBlockParam | Anthropic.ImageBlockParam> {
  return parts.map((p): Anthropic.TextBlockParam | Anthropic.ImageBlockParam => {
    switch (p.type) {
      case "text":
        return { type: "text", text: p.text };
      case "image":
        return { type: "image", source: { type: "base64", media_type: p.mediaType, data: p.data } };
      default:
        return unknownPart(p);
    }
  });
}

/** A new kind of `AgentPart` must be handled above: this is a type error until it is. */
function unknownPart(p: never): never {
  throw new Error(`anthropicContent: unknown part ${JSON.stringify((p as { type?: unknown }).type)}`);
}

/** What replaces an image from an earlier turn. Its label, kept just before it, still says which file it was. */
const IMAGE_SHOWN_EARLIER = "[That image was shown in an earlier turn and is no longer attached.]";

/** What replaces an image whose file is gone (`removed`). The label before it still names the file. */
const IMAGE_NO_LONGER_AVAILABLE =
  "[That image is no longer available, so it is no longer attached: don't rely on what it showed; ask the user if you still need it.]";

/** `…DropOldImages` options: `keep` images in the newest message (default 4); `removed` file IDs, from `ui.removedImages(history)`, become a note. */
type DropOptions = { keep?: number; removed?: Iterable<string> };

/** The file ID in the label `ui.agentContent` puts just before each image (`Image <id> "<name>", …`); core reads the same. */
const labelFileId = (block: unknown) => /^Image ([A-Za-z0-9_-]+) "/.exec(String((block as { text?: unknown } | undefined)?.text ?? ""))?.[1];

/**
 * Your history with the images kept only in the newest user message that has any, and at most the last `keep`
 * (default 4, as `maxImages`) in it; older image blocks become a short
 * text note. Every request resends the whole history, so without this each photo is paid for on every later turn,
 * and requests end up over the API's size or image-count limits for good. Returns a new array; use it as the history:
 *
 *   messages = anthropicDropOldImages(messages);
 *   await client.messages.create({ model, max_tokens, messages });
 *
 * With `removed` (from `ui.removedImages(history)`), an image whose file is gone (the user removed the photo, or it
 * was deleted) becomes a note saying so, even in the newest message, and doesn't count toward `keep`.
 */
export function anthropicDropOldImages<M extends { role: string; content?: unknown }>(messages: M[], { keep = 4, removed }: DropOptions = {}): M[] {
  const isImage = (b: unknown) => (b as { type?: unknown } | null)?.type === "image";
  if (!Number.isInteger(keep) || keep < 0) throw new TypeError(`anthropicDropOldImages: keep must be a whole number, 0 or more (got ${keep})`);
  const gone = new Set(removed ?? []);
  const isGone = (blocks: unknown[], j: number) => gone.size > 0 && gone.has(labelFileId(blocks[j - 1]) ?? "");
  const hasImage = (m: M) => m.role === "user" && Array.isArray(m.content) && m.content.some(isImage);
  const newest = messages.findLastIndex(hasImage);
  // Counted back from the end of the newest image message: after a failed request the next turn's content joins that
  // same message, so batches can pile up inside it too.
  let left = keep;
  const stub = (m: M, i: number): M => {
    if (!hasImage(m)) return m;
    const blocks = m.content as unknown[];
    const kept = new Set<number>();
    if (i === newest) for (let j = blocks.length - 1; j >= 0 && left > 0; j--) if (isImage(blocks[j]) && !isGone(blocks, j)) kept.add(j), left--;
    return { ...m, content: blocks.map((b, j) => (!isImage(b) ? b : isGone(blocks, j) ? { type: "text", text: IMAGE_NO_LONGER_AVAILABLE } : kept.has(j) ? b : { type: "text", text: IMAGE_SHOWN_EARLIER })) };
  };
  return messages.map(stub);
}
