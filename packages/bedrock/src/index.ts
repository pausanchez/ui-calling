import type { AgentImageType, AgentPart, ToolRun, UiCalling, Who } from "@ui-calling/core";

type Filter = (toolName: string) => boolean;
// The SDK types schemas as JSON values (its DocumentType), so `Record<string, unknown>` would need a cast.
type Json = string | number | boolean | null | Json[] | { [key: string]: Json };
/**
 * `woken`: set on every turn if your agent runs on screen events (`true` when a screen started it, `false` when the
 * user wrote). `stay_silent` is then always offered, so the tool list never changes; pass the same turn in `who`
 * (`{ ...who, woken }`) to the run helpers, which refuse it on the user's turns and return `run.silent` on woken ones.
 */
type Turn = { woken?: boolean };

/** Tools for the Converse API: `new ConverseCommand({ modelId, messages, toolConfig: { tools: bedrockTools(ui) } })`. */
export function bedrockTools(ui: UiCalling, filter?: Filter, turn: Turn = {}) {
  return ui
    .tools({ ...turn, filter })
    .map((t) => ({ toolSpec: { name: t.name, description: t.description, inputSchema: { json: t.input_schema as { [key: string]: Json } } } }));
}

/**
 * Run one `toolUse` block from a Converse response. Returns the `toolResult` block to send back in the next
 * user message, and the run: deliver `run.link` when `run.ok`, send nothing this turn when `run.silent` and no link
 * was made.
 * Never throws: a failure is a result whose JSON says `"status": "error"` and why.
 * Pass the `filter` you gave `bedrockTools`, so a tool the model wasn't offered is refused.
 */
export async function bedrockToolResult(
  ui: UiCalling,
  // The SDK types every field as optional, so its blocks pass as they are.
  toolUse: { toolUseId?: string; name?: string; input?: unknown },
  who: Who,
  filter?: Filter,
): Promise<{ result: { toolResult: { toolUseId: string; content: { text: string }[] } }; run: ToolRun }> {
  const run = await ui.runTool(toolUse.name ?? "", toolUse.input ?? {}, who, filter);
  // Text, not `json` content or `status: "error"`: only some models (Claude, Nova) accept those, every model reads text.
  return { result: { toolResult: { toolUseId: toolUse.toolUseId ?? "", content: [{ text: run.content }] } }, run };
}

/** A Converse user-message content block, as `@aws-sdk/client-bedrock-runtime` types it (`ContentBlock`'s text and image members). */
export type BedrockContentBlock = { text: string } | { image: { format: BedrockImageFormat; source: { bytes: Uint8Array } } };
type BedrockImageFormat = "jpeg" | "png" | "webp" | "gif";

// Every type agentContent sends, by name: a new one is a type error here until Converse's name for it is added.
const FORMATS: Record<AgentImageType, BedrockImageFormat> = {
  "image/jpeg": "jpeg",
  "image/png": "png",
  "image/webp": "webp",
  "image/gif": "gif",
};

function fromBase64(data: string) {
  const s = atob(data);
  const bytes = new Uint8Array(s.length);
  for (let i = 0; i < s.length; i++) bytes[i] = s.charCodeAt(i);
  return bytes;
}

/**
 * `ui.agentContent(events)` as the content of a Converse user message:
 * `messages.push({ role: "user", content: bedrockContent(parts) })`. Images become image blocks with their bytes
 * (the SDK base64-encodes them for you). Converse takes at most 20 images of 3.75 MB each per request; `agentContent`
 * describes larger files as text, and sends 4 at most by default. Put it in a user message of its own, never inside a
 * `toolResult`: events aren't tool results. Before each request, pass your messages through `bedrockDropOldImages`
 * so earlier photos aren't sent again.
 */
export function bedrockContent(parts: AgentPart[]): BedrockContentBlock[] {
  return parts.map((p): BedrockContentBlock => {
    switch (p.type) {
      case "text":
        return { text: p.text };
      case "image":
        return { image: { format: FORMATS[p.mediaType], source: { bytes: fromBase64(p.data) } } };
      default:
        return unknownPart(p);
    }
  });
}

/** A new kind of `AgentPart` must be handled above: this is a type error until it is. */
function unknownPart(p: never): never {
  throw new Error(`bedrockContent: unknown part ${JSON.stringify((p as { type?: unknown }).type)}`);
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
 * Your Converse messages with the images kept only in the newest user message that has any, and at most the last
 * `keep` (default 4, as `maxImages`) in it; older image blocks become a short text note. Every request resends the
 * whole history, so without this each photo is paid for on every later turn, and requests end up over Converse's
 * 20-image limit for good. Returns a new array; use it as the history:
 *
 *   messages = bedrockDropOldImages(messages);
 *   await bedrock.send(new ConverseCommand({ modelId, messages, toolConfig }));
 *
 * With `removed` (from `ui.removedImages(history)`), an image whose file is gone (the user removed the photo, or it
 * was deleted) becomes a note saying so, even in the newest message, and doesn't count toward `keep`.
 */
// `content?: unknown`: the SDK types a message's role and content as optional, so its messages pass as they are.
export function bedrockDropOldImages<M extends { role?: string; content?: unknown }>(messages: M[], { keep = 4, removed }: DropOptions = {}): M[] {
  const isImage = (b: unknown) => (b as { image?: unknown } | null)?.image !== undefined;
  if (!Number.isInteger(keep) || keep < 0) throw new TypeError(`bedrockDropOldImages: keep must be a whole number, 0 or more (got ${keep})`);
  const gone = new Set(removed ?? []);
  const isGone = (blocks: unknown[], j: number) => gone.size > 0 && gone.has(labelFileId(blocks[j - 1]) ?? "");
  const hasImage = (m: M) => m.role === "user" && Array.isArray(m.content) && m.content.some(isImage);
  const newest = messages.findLastIndex(hasImage);
  // Counted back from the end of the newest image message: after a failed request the next turn's content joins that
  // same message, so batches can pile up inside it too.
  let left = keep;
  return messages.map((m, i) => {
    if (!hasImage(m)) return m;
    const blocks = m.content as unknown[];
    const kept = new Set<number>();
    if (i === newest) for (let j = blocks.length - 1; j >= 0 && left > 0; j--) if (isImage(blocks[j]) && !isGone(blocks, j)) kept.add(j), left--;
    return { ...m, content: blocks.map((b, j) => (!isImage(b) ? b : isGone(blocks, j) ? { text: IMAGE_NO_LONGER_AVAILABLE } : kept.has(j) ? b : { text: IMAGE_SHOWN_EARLIER })) };
  });
}
