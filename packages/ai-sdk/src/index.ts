import { jsonSchema, tool, type JSONValue, type ToolSet, type UserContent } from "ai";
import type { AgentPart, SurfaceLink, UiCalling, Who } from "@ui-calling/core";

export type AiSdkAdapterOptions = {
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
 * Surfaces as Vercel AI SDK tools. Build them per request, for the user you're talking to:
 *
 *   const result = await generateText({
 *     model, messages,
 *     tools: aiSdkTools(ui, { conversationId, subject }, { onLink: (l) => links.push(l) }),
 *     stopWhen: stepCountIs(5),
 *   });
 */
const withTurn = (who: Who, woken?: boolean): Who => (woken === undefined ? who : { ...who, woken });

export function aiSdkTools(ui: UiCalling, who: Who | (() => Who), opts: AiSdkAdapterOptions = {}): ToolSet {
  return Object.fromEntries(
    ui
      .tools({ woken: opts.woken, filter: opts.filter })
      .map((t) => [
        t.name,
        tool({
          description: t.description,
          inputSchema: jsonSchema(t.input_schema as Parameters<typeof jsonSchema>[0]),
          execute: async (input: unknown) => {
            const run = await ui.runTool(t.name, input, withTurn(typeof who === "function" ? who() : who, opts.woken), opts.allow);
            if (run.ok && run.silent) opts.onSilent?.(run.reason);
            else if (run.ok) opts.onLink?.(run.link);
            // The model reads this object as the tool output; failures say why instead of throwing.
            return JSON.parse(run.content) as Record<string, unknown>;
          },
          // Failures go to the model as `error-json`, which providers with an error flag set (Anthropic's `is_error`).
          // Read from the output's shape, not kept aside: this also runs on a history rebuilt from JSON
          // (`convertToModelMessages`), and the same result must come out the same, or the prompt cache misses.
          toModelOutput: ({ output }: { output: unknown }) =>
            (output as { status?: unknown } | null)?.status === "error"
              ? { type: "error-json" as const, value: output as JSONValue }
              : { type: "json" as const, value: output as JSONValue },
        }),
      ]),
  );
}

/**
 * `ui.agentContent(events)` as the content of a user message: `{ role: "user", content: aiSdkContent(parts) }`.
 * Images become file parts with their media type and base64 data, which AI SDK v6 and v7 both take (`ImagePart` is
 * deprecated in v7). Put it in a user message, never in a tool result: events aren't tool results. Before each
 * request, pass your history through `aiSdkDropOldImages` so earlier photos aren't sent again.
 */
export function aiSdkContent(parts: AgentPart[]): Exclude<UserContent, string> {
  return parts.map((p): Exclude<UserContent, string>[number] => {
    switch (p.type) {
      case "text":
        return { type: "text", text: p.text };
      case "image":
        return { type: "file", mediaType: p.mediaType, data: p.data };
      default:
        return unknownPart(p);
    }
  });
}

/** A new kind of `AgentPart` must be handled above: this is a type error until it is. */
function unknownPart(p: never): never {
  throw new Error(`aiSdkContent: unknown part ${JSON.stringify((p as { type?: unknown }).type)}`);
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
 * (default 4, as `maxImages`) in it; older image parts (file parts
 * with an image media type, or v6 image parts) become a short text note. Every request resends the whole history,
 * so without this each photo is paid for on every later turn, and requests end up over the provider's limits for good.
 * Returns a new array; use it as the history:
 *
 *   messages = aiSdkDropOldImages(messages);
 *   await generateText({ model, messages });
 *
 * With `removed` (from `ui.removedImages(history)`), an image whose file is gone (the user removed the photo, or it
 * was deleted) becomes a note saying so, even in the newest message, and doesn't count toward `keep`.
 */
export function aiSdkDropOldImages<M extends { role: string; content?: unknown }>(messages: M[], { keep = 4, removed }: DropOptions = {}): M[] {
  const isImage = (b: unknown) => {
    const part = b as { type?: unknown; mediaType?: unknown } | null;
    return part?.type === "image" || (part?.type === "file" && typeof part.mediaType === "string" && part.mediaType.startsWith("image"));
  };
  if (!Number.isInteger(keep) || keep < 0) throw new TypeError(`aiSdkDropOldImages: keep must be a whole number, 0 or more (got ${keep})`);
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
