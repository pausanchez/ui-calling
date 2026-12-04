import type { ToolRun, UiCalling, Who } from "@ui-calling/core";

type Filter = (toolName: string) => boolean;
// The SDK types schemas as JSON values (its DocumentType), so `Record<string, unknown>` would need a cast.
type Json = string | number | boolean | null | Json[] | { [key: string]: Json };
/** `woken`: a screen event started this turn, not a user message, so `stay_silent` is offered too. The run then has `run.silent`. */
type Turn = { woken?: boolean };

/** Tools for the Converse API: `new ConverseCommand({ modelId, messages, toolConfig: { tools: bedrockTools(ui) } })`. */
export function bedrockTools(ui: UiCalling, filter?: Filter, turn: Turn = {}) {
  return ui
    .tools({ ...turn, filter })
    .map((t) => ({ toolSpec: { name: t.name, description: t.description, inputSchema: { json: t.input_schema as { [key: string]: Json } } } }));
}

/**
 * Run one `toolUse` block from a Converse response. Returns the `toolResult` block to send back in the next
 * user message, and the run: deliver `run.link` when `run.ok`, send nothing this turn when `run.silent`.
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
