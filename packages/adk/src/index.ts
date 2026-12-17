import { BaseTool, BaseToolset, type Context, type ReadonlyContext, type RunAsyncToolRequest } from "@google/adk";
import type { AgentPart, SurfaceLink, ToolSpec, UiCalling, Who } from "@ui-calling/core";

/**
 * Pass as `stateDelta` on a turn a screen event started: `runner.runAsync({ userId, sessionId, newMessage, stateDelta: WOKEN_TURN })`.
 * `stay_silent` is listed on every turn and only works on these. A `temp:` key lasts only that turn.
 */
export const WOKEN_TURN = { "temp:ui_calling_woken": true } as const;

export type AdkAdapterOptions = {
  /**
   * Who the tools run for. Defaults to ADK's own session: `{ conversationId: ctx.sessionId, subject: ctx.userId }`,
   * so an event's `conversationId` and `subject` are the `sessionId` and `userId` to run the woken turn with.
   */
  who?: (ctx: ReadonlyContext) => Who;
  /**
   * Offer only some surfaces, e.g. hide everything but an account-linking screen until the user is known. It removes the
   * others from the tool list, so the list changes when its answer does: with models that keep their reasoning, or to
   * keep the prompt cached, use `allow` instead.
   */
  filter?: (toolName: string, ctx: ReadonlyContext) => boolean;
  /** Like `filter`, but the list stays whole: a tool it excludes is refused when the model calls it. */
  allow?: (toolName: string, ctx: ReadonlyContext) => boolean;
  /** Called with every link a tool call creates: deliver it on your channel (e.g. as a WhatsApp button). */
  onLink?: (link: SurfaceLink, ctx: Context) => void;
  /**
   * Called when the model calls `stay_silent`. The turn ends there: send nothing for it, whatever text came before.
   * Unless `onLink` got a link in the same turn: send that link, with the text that came before or a line of your own.
   */
  onSilent?: (reason: string, ctx: Context) => void;
};

/**
 * Surfaces as an ADK toolset. One agent serves every user: the tools read who they run for from the session.
 *
 *   const agent = new LlmAgent({ name: "shop", model: "gemini-3.5-flash-lite", instruction,
 *     tools: [adkToolset(ui, { onLink: (link, ctx) => links.get(ctx.sessionId)?.push(link) })] });
 */
export function adkToolset(ui: UiCalling, opts: AdkAdapterOptions = {}): BaseToolset {
  return new UiCallingToolset(ui, opts);
}

const defaultWho = (ctx: ReadonlyContext): Who => ({ conversationId: ctx.sessionId, subject: ctx.userId });
const isWoken = (ctx?: ReadonlyContext) => ctx?.state.get(Object.keys(WOKEN_TURN)[0]!) === true;

class UiCallingToolset extends BaseToolset {
  constructor(
    private ui: UiCalling,
    private opts: AdkAdapterOptions,
  ) {
    super();
  }

  // Asked on every model call. stay_silent is always listed, so the list doesn't change between turns (models with
  // preserved thinking reject earlier reasoning when it does); a user's turn refuses it when it's called.
  async getTools(ctx?: ReadonlyContext): Promise<BaseTool[]> {
    const filter = ctx && this.opts.filter ? (name: string) => this.opts.filter!(name, ctx) : undefined;
    return this.ui.tools({ woken: isWoken(ctx), filter }).map((spec) => new SurfaceTool(this.ui, spec, this.opts, filter));
  }

  async close() {}
}

class SurfaceTool extends BaseTool {
  constructor(
    private ui: UiCalling,
    private spec: ToolSpec,
    private opts: AdkAdapterOptions,
    private filter?: (toolName: string) => boolean,
  ) {
    super({ name: spec.name, description: spec.description });
  }

  // `parametersJsonSchema` takes JSON Schema as is; `parameters` is Gemini's narrower OpenAPI subset.
  override _getDeclaration() {
    return { name: this.name, description: this.description, parametersJsonSchema: this.spec.input_schema };
  }

  async runAsync({ args, toolContext }: RunAsyncToolRequest) {
    const who = { ...(this.opts.who ?? defaultWho)(toolContext), woken: isWoken(toolContext) };
    const { allow } = this.opts;
    const run = await this.ui.runTool(this.name, args, who, (name) => (this.filter?.(name) ?? true) && (allow?.(name, toolContext) ?? true));
    if (run.ok && run.silent) {
      // End the turn here: no extra model call to hear it say nothing.
      toolContext.actions.skipSummarization = true;
      this.opts.onSilent?.(run.reason, toolContext);
    } else if (run.ok) this.opts.onLink?.(run.link, toolContext);
    // The model reads this object as the tool output; failures say why instead of throwing, under `error`: Gemini
    // takes a response with an `error` key as a failed call.
    const output = JSON.parse(run.content) as Record<string, unknown>;
    return run.ok ? output : { error: output };
  }
}

/** A `@google/genai` `Part`, as `adkContent` makes it: text, or an image's base64 bytes inline. */
export type AdkContentPart = { text: string } | { inlineData: { mimeType: string; data: string } };

/**
 * `ui.agentContent(events)` as the parts of the `newMessage` that runs a woken turn:
 * `runner.runAsync({ userId, sessionId, newMessage: { role: "user", parts: adkContent(parts) }, stateDelta: WOKEN_TURN })`.
 * Images become `inlineData` parts. They go in that user message, never in a tool's response: events aren't tool
 * results. ADK sends the session's whole history on every model call, so add `adkDropOldImages` as the agent's
 * `beforeModelCallback` to keep earlier photos from being sent again.
 */
export function adkContent(parts: AgentPart[]): AdkContentPart[] {
  return parts.map((p): AdkContentPart => {
    switch (p.type) {
      case "text":
        return { text: p.text };
      case "image":
        return { inlineData: { mimeType: p.mediaType, data: p.data } };
      default:
        return unknownPart(p);
    }
  });
}

/** A new kind of `AgentPart` must be handled above: this is a type error until it is. */
function unknownPart(p: never): never {
  throw new Error(`adkContent: unknown part ${JSON.stringify((p as { type?: unknown }).type)}`);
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
 * The contents of a model request with the images kept only in the newest user content that has any, and at most the
 * last `keep` (default 4, as `maxImages`) in it; older image parts (`inlineData` or `fileData`) become a short text note. ADK sends the session's
 * whole history on every model call, so without this each photo is paid for on every later turn, and requests end up
 * over the model's limits for good. Returns a new array and leaves the session as it is. Set it before each model call:
 *
 *   new LlmAgent({ ..., beforeModelCallback: ({ request }) => void (request.contents = adkDropOldImages(request.contents)) });
 *
 * With `removed` (from `ui.removedImages(history)`), an image whose file is gone (the user removed the photo, or it
 * was deleted) becomes a note saying so, even in the newest message, and doesn't count toward `keep`.
 */
// `parts?: unknown`: genai types a content's role and parts as optional, so `request.contents` passes as it is.
export function adkDropOldImages<C extends { role?: string; parts?: unknown }>(contents: C[], { keep = 4, removed }: DropOptions = {}): C[] {
  // Inline bytes, as adkContent makes them, or a file reference you added yourself: both are billed on every call.
  const isImage = (p: unknown) => {
    const part = p as { inlineData?: { mimeType?: unknown }; fileData?: { mimeType?: unknown } } | null;
    const type = (part?.inlineData ?? part?.fileData)?.mimeType;
    return typeof type === "string" && type.startsWith("image/");
  };
  if (!Number.isInteger(keep) || keep < 0) throw new TypeError(`adkDropOldImages: keep must be a whole number, 0 or more (got ${keep})`);
  const gone = new Set(removed ?? []);
  const isGone = (blocks: unknown[], j: number) => gone.size > 0 && gone.has(labelFileId(blocks[j - 1]) ?? "");
  const hasImage = (c: C) => c.role === "user" && Array.isArray(c.parts) && c.parts.some(isImage);
  const newest = contents.findLastIndex(hasImage);
  // Counted back from the end of the newest image content, so `keep` holds even when one content carries several batches.
  let left = keep;
  return contents.map((c, i) => {
    if (!hasImage(c)) return c;
    const parts = c.parts as unknown[];
    const kept = new Set<number>();
    if (i === newest) for (let j = parts.length - 1; j >= 0 && left > 0; j--) if (isImage(parts[j]) && !isGone(parts, j)) kept.add(j), left--;
    return { ...c, parts: parts.map((p, j) => (!isImage(p) ? p : isGone(parts, j) ? { text: IMAGE_NO_LONGER_AVAILABLE } : kept.has(j) ? p : { text: IMAGE_SHOWN_EARLIER })) };
  });
}
