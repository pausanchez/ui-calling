import type { AgentPart, ToolRun, UiCalling, Who } from "@ui-calling/core";

type Filter = (toolName: string) => boolean;
/**
 * `woken`: set on every turn if your agent runs on screen events (`true` when a screen started it, `false` when the
 * user wrote). `stay_silent` is then always offered, so the tool list never changes; pass the same turn in `who`
 * (`{ ...who, woken }`) to the run helpers, which refuse it on the user's turns and return `run.silent` on woken ones.
 */
type Turn = { woken?: boolean };

/** Function tools for the Responses API: `client.responses.create({ tools })`. */
export function openaiResponsesTools(ui: UiCalling, filter?: Filter, turn: Turn = {}) {
  return ui
    .tools({ ...turn, filter })
    .map((t) => ({ type: "function" as const, name: t.name, description: t.description, parameters: t.input_schema, strict: false }));
}

/** Function tools for Chat Completions: `client.chat.completions.create({ tools })`. */
export function openaiChatTools(ui: UiCalling, filter?: Filter, turn: Turn = {}) {
  return ui
    .tools({ ...turn, filter })
    .map((t) => ({
      type: "function" as const,
      function: { name: t.name, description: t.description, parameters: t.input_schema },
    }));
}

/**
 * Run a Responses API `function_call` output item. Returns the `function_call_output` item to add to
 * the next request's input, and the run: deliver `run.link` when `run.ok`, send nothing this turn when `run.silent`
 * and no link was made.
 */
export async function runResponsesFunctionCall(
  ui: UiCalling,
  call: { call_id: string; name: string; arguments: string },
  who: Who,
  /** The filter you gave `openaiResponsesTools`: a tool the model wasn't offered is refused. */
  filter?: Filter,
): Promise<{ item: { type: "function_call_output"; call_id: string; output: string }; run: ToolRun }> {
  const run = await runWithArguments(ui, call.name, call.arguments, who, filter);
  return { item: { type: "function_call_output", call_id: call.call_id, output: run.content }, run };
}

/** Run a Chat Completions tool call. Returns the `tool` message to append, and the run. */
export async function runChatToolCall(
  ui: UiCalling,
  call: { id: string; function: { name: string; arguments: string } },
  who: Who,
  /** The filter you gave `openaiChatTools`: a tool the model wasn't offered is refused. */
  filter?: Filter,
): Promise<{ message: { role: "tool"; tool_call_id: string; content: string }; run: ToolRun }> {
  const run = await runWithArguments(ui, call.function.name, call.function.arguments, who, filter);
  return { message: { role: "tool", tool_call_id: call.id, content: run.content }, run };
}

// OpenAI sends arguments as a JSON string; malformed JSON becomes an error result the model can fix.
async function runWithArguments(ui: UiCalling, name: string, args: string, who: Who, filter?: Filter): Promise<ToolRun> {
  let input: unknown;
  try {
    input = JSON.parse(args || "{}");
  } catch {
    const error = { code: "invalid_arguments", message: "Tool arguments were not valid JSON" };
    return { ok: false, content: JSON.stringify({ status: "error", ...error }), error };
  }
  return ui.runTool(name, input, who, filter);
}

/** A Responses API user-message content part, as the `openai` SDK types it (`ResponseInputText` / `ResponseInputImage`). */
export type OpenAIResponsesContentPart =
  | { type: "input_text"; text: string }
  | { type: "input_image"; image_url: string; detail: "auto" };
/** A Chat Completions user-message content part (`ChatCompletionContentPartText` / `ChatCompletionContentPartImage`). */
export type OpenAIChatContentPart = { type: "text"; text: string } | { type: "image_url"; image_url: { url: string } };

const dataUrl = (p: AgentPart & { type: "image" }) => `data:${p.mediaType};base64,${p.data}`;

/**
 * `ui.agentContent(events)` as the content of a Responses API user message:
 * `input.push({ role: "user", content: openaiResponsesContent(parts) })`. Images become `input_image` parts with a
 * base64 data URL. Put it in a user message, never in a `function_call_output`: events aren't tool results. Before each
 * request, pass your input items through `openaiResponsesDropOldImages` so earlier photos aren't sent again.
 */
export function openaiResponsesContent(parts: AgentPart[]): OpenAIResponsesContentPart[] {
  return parts.map((p): OpenAIResponsesContentPart => {
    switch (p.type) {
      case "text":
        return { type: "input_text", text: p.text };
      case "image":
        return { type: "input_image", image_url: dataUrl(p), detail: "auto" };
      default:
        return unknownPart("openaiResponsesContent", p);
    }
  });
}

/**
 * `ui.agentContent(events)` as the content of a Chat Completions user message:
 * `messages.push({ role: "user", content: openaiChatContent(parts) })`. Images become `image_url` parts with a base64
 * data URL. Only user messages take images: `tool` messages are text only, and events aren't tool results anyway.
 * Before each request, pass your messages through `openaiChatDropOldImages` so earlier photos aren't sent again.
 */
export function openaiChatContent(parts: AgentPart[]): OpenAIChatContentPart[] {
  return parts.map((p): OpenAIChatContentPart => {
    switch (p.type) {
      case "text":
        return { type: "text", text: p.text };
      case "image":
        return { type: "image_url", image_url: { url: dataUrl(p) } };
      default:
        return unknownPart("openaiChatContent", p);
    }
  });
}

/** A new kind of `AgentPart` must be handled above: this is a type error until it is. */
function unknownPart(fn: string, p: never): never {
  throw new Error(`${fn}: unknown part ${JSON.stringify((p as { type?: unknown }).type)}`);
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
 * Your Responses API input items with the images kept only in the newest user message that has any, and at most the
 * last `keep` (default 4, as `maxImages`) in it; older `input_image` parts become a short `input_text` note. Every
 * request resends the whole input, so without this each photo is paid for on every later turn, and requests end up
 * over the API's limits for good. Items that aren't user messages (function calls, outputs, reasoning) pass as they
 * are. Returns a new array; use it as the input:
 *
 *   input = openaiResponsesDropOldImages(input);
 *   await openai.responses.create({ model, input, tools });
 *
 * Not needed with `previous_response_id`: there the API keeps the history, and you send only the new turn.
 *
 * With `removed` (from `ui.removedImages(history)`), an image whose file is gone (the user removed the photo, or it
 * was deleted) becomes a note saying so, even in the newest message, and doesn't count toward `keep`.
 */
export function openaiResponsesDropOldImages<M extends object>(items: M[], opts: DropOptions = {}): M[] {
  return dropOldImages("openaiResponsesDropOldImages", items, opts, "input_image", "input_text");
}

/**
 * Your Chat Completions messages with the images kept only in the newest user message that has any, and at most the
 * last `keep` (default 4, as `maxImages`) in it; older `image_url` parts become a short text note. Every request
 * resends the whole history, so without this each photo is paid for on every later turn. Returns a new array; use it
 * as the history:
 *
 *   messages = openaiChatDropOldImages(messages);
 *   await openai.chat.completions.create({ model, messages, tools });
 *
 * With `removed` (from `ui.removedImages(history)`), an image whose file is gone (the user removed the photo, or it
 * was deleted) becomes a note saying so, even in the newest message, and doesn't count toward `keep`.
 */
export function openaiChatDropOldImages<M extends object>(messages: M[], opts: DropOptions = {}): M[] {
  return dropOldImages("openaiChatDropOldImages", messages, opts, "image_url", "text");
}

function dropOldImages<M extends object>(fn: string, messages: M[], { keep = 4, removed }: DropOptions, imageType: string, textType: string): M[] {
  if (!Number.isInteger(keep) || keep < 0) throw new TypeError(`${fn}: keep must be a whole number, 0 or more (got ${keep})`);
  const gone = new Set(removed ?? []);
  const isGone = (blocks: unknown[], j: number) => gone.size > 0 && gone.has(labelFileId(blocks[j - 1]) ?? "");
  const isImage = (b: unknown) => (b as { type?: unknown } | null)?.type === imageType;
  const blocksOf = (m: M) => {
    const { role, content } = m as { role?: unknown; content?: unknown };
    return role === "user" && Array.isArray(content) && content.some(isImage) ? (content as unknown[]) : undefined;
  };
  const newest = messages.findLastIndex((m) => blocksOf(m) !== undefined);
  // Counted back from the end of the newest image message: after a failed request the next turn's content joins that
  // same message, so batches can pile up inside it too.
  let left = keep;
  return messages.map((m, i) => {
    const blocks = blocksOf(m);
    if (!blocks) return m;
    const kept = new Set<number>();
    if (i === newest) for (let j = blocks.length - 1; j >= 0 && left > 0; j--) if (isImage(blocks[j]) && !isGone(blocks, j)) kept.add(j), left--;
    return { ...m, content: blocks.map((b, j) => (!isImage(b) ? b : isGone(blocks, j) ? { type: textType, text: IMAGE_NO_LONGER_AVAILABLE } : kept.has(j) ? b : { type: textType, text: IMAGE_SHOWN_EARLIER })) };
  });
}
