import { BaseTool, BaseToolset, type Context, type ReadonlyContext, type RunAsyncToolRequest } from "@google/adk";
import type { SurfaceLink, ToolSpec, UiCalling, Who } from "@ui-calling/core";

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
  /** Offer only some surfaces, e.g. hide everything but an account-linking screen until the user is known. */
  filter?: (toolName: string, ctx: ReadonlyContext) => boolean;
  /** Called with every link a tool call creates: deliver it on your channel (e.g. as a WhatsApp button). */
  onLink?: (link: SurfaceLink, ctx: Context) => void;
  /** Called when the model calls `stay_silent`. The turn ends there: send nothing for it, whatever text came before. */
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
    const run = await this.ui.runTool(this.name, args, who, this.filter);
    if (run.ok && run.silent) {
      // End the turn here: no extra model call to hear it say nothing.
      toolContext.actions.skipSummarization = true;
      this.opts.onSilent?.(run.reason, toolContext);
    } else if (run.ok) this.opts.onLink?.(run.link, toolContext);
    // The model reads this object as the tool output; failures say why instead of throwing.
    return JSON.parse(run.content) as Record<string, unknown>;
  }
}
