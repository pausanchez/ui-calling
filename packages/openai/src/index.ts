import type { ToolRun, UiCalling, Who } from "@ui-calling/core";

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
 * the next request's input, and the run: deliver `run.link` when `run.ok`, send nothing this turn when `run.silent`.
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
