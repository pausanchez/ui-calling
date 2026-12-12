import { z } from "zod";
import { UiCallingError } from "../types";
import type { ErrorInfo, SilentWake, SurfaceLink, ToolRun, ToolSpec, Who } from "../runtime";
import type { RuntimeContext } from "./context";
import { STAY_SILENT } from "./util";

/** Added to every surface's tool schema so the screen speaks the conversation's language. */
export const LOCALE = z
  .string()
  .regex(/^[A-Za-z]{2,3}(-[A-Za-z0-9]{2,8})*$/)
  .describe("Language for the screen as a BCP 47 tag, e.g. es, en-GB, pt-BR. Use the language the user is writing in.");

const STAY_SILENT_SPEC: ToolSpec = {
  name: STAY_SILENT,
  description:
    // "The screen already shows the outcome" read as true for failures too: many models went silent after an error.
    "Ends this turn without sending the user anything. Only for turns a screen started (the user hasn't written). " +
    "Use it only when the screen showed them a successful outcome and a message would just repeat it, " +
    "or when the events only say they just opened a screen (you now know they have it). " +
    "Never use it when an action failed, when the user reported a problem, or when they stopped before finishing: they need a reply then. " +
    "Don't write a reply as well.",
  input_schema: {
    type: "object",
    properties: { reason: { type: "string", description: "Why no message helps, in a few words. For the team's metrics, never shown to the user." } },
    required: ["reason"],
  },
};

/** What `ui.call` returns: what `runTool` turns into the model's tool result. */
type Called = { url: string; sessionId: string; surface: string; locale: string; ctaLabel: string; expiresAt: string; summary: string | undefined };

/** What the tools module needs from the rest of the runtime, until those parts are modules of their own. */
export type ToolsDeps = {
  prefix: string;
  silentListeners: Set<(silent: SilentWake) => void | Promise<void>>;
  /** `ui.call`, looked up when a tool runs (not when the runtime is created). */
  call(toolName: string, input: unknown, who: Who): Promise<Called>;
  toErrorInfo(err: unknown): ErrorInfo;
};

/**
 * The tools a model gets: one per surface (`show_…`) plus `stay_silent` on turns a screen may start, and `runTool`,
 * which runs a call and writes the result the model reads (how the link reaches the user, when it expires).
 */
export function createTools({ opts, time }: RuntimeContext, { prefix, silentListeners, call, toErrorInfo }: ToolsDeps) {
  function surfaceTools(): ToolSpec[] {
    return opts.surfaces.map(({ surface }) => {
      const { $schema, ...schema } = z.toJSONSchema(surface.input.extend({ locale: LOCALE })) as Record<string, unknown>;
      return {
        name: prefix + surface.name,
        description: `Opens a screen for the user. ${surface.description} Returns a secure link for the user plus a summary of what they will see.`,
        input_schema: schema,
      };
    });
  }

  function staySilent(input: unknown, who: Who): ToolRun {
    if (who.woken === false) {
      // Offered on every turn so the tool list never changes (see `tools`), but a user's message always gets an answer.
      const error = { code: "not_available", message: "stay_silent is only for turns a screen started. The user wrote to you: reply to them." };
      return { ok: false, content: JSON.stringify({ status: "error", ...error }), error };
    }
    // Lenient: a missing reason still keeps the turn quiet, which is what the model asked for.
    const raw = (input as { reason?: unknown } | null)?.reason;
    const reason = typeof raw === "string" ? raw.trim().slice(0, 200) : "";
    const silent: SilentWake = { conversationId: who.conversationId, subject: who.subject, reason, at: new Date().toISOString() };
    for (const handler of [opts.onSilentWake, ...silentListeners]) {
      try {
        void Promise.resolve(handler?.(silent)).catch((err) => console.error("[ui-calling] onSilentWake failed", err));
      } catch (err) {
        console.error("[ui-calling] onSilentWake failed", err);
      }
    }
    const content = { status: "silent", note: "Nothing is sent to the user this turn. End the turn without writing a reply." };
    return { ok: true, silent: true, content: JSON.stringify(content), reason };
  }

  /** `ui.tools`. */
  function toolList(turn: { woken?: boolean; filter?: (toolName: string) => boolean } = {}): ToolSpec[] {
    const surfaces = surfaceTools().filter((t) => !turn.filter || turn.filter(t.name));
    return turn.woken !== undefined ? [...surfaces, STAY_SILENT_SPEC] : surfaces;
  }

  /** `ui.runTool`. */
  async function runTool(toolName: string, input: unknown, who: Who, allow?: (toolName: string) => boolean): Promise<ToolRun> {
    // Not a surface, so `allow` (which picks surfaces) doesn't apply. `who.woken === false` refuses it.
    if (toolName === STAY_SILENT) return staySilent(input, who);
    try {
      if (allow && !allow(toolName)) throw new UiCallingError("unknown_surface", `Tool ${toolName} isn't available here`);
      const r = await call(toolName, input, who);
      const link: SurfaceLink = {
        url: r.url,
        label: r.ctaLabel,
        surface: r.surface,
        sessionId: r.sessionId,
        locale: r.locale,
        expiresAt: r.expiresAt,
      };
      // In the business's zone, with its name, and as minutes left: models misread a bare UTC time next to a local "now".
      const expires_in_minutes = Math.round((Date.parse(r.expiresAt) - Date.now()) / 60_000);
      const expires_at = time(r.expiresAt);
      const content =
        opts.deliverLinks === "message"
          ? { status: "link_ready", url: r.url, what_they_will_see: r.summary, expires_at, expires_in_minutes, note: "Include this URL in your reply; don't change it." }
          : opts.deliverLinks === "sms"
            ? {
                status: "link_ready",
                what_they_will_see: r.summary,
                expires_at,
                expires_in_minutes,
                // On a call the model would otherwise read the URL aloud or talk about a button nobody sees.
                note:
                  "The user gets this screen as a link in a text message (SMS) to their phone, sent as you speak; it is not part of what you say. " +
                  "Tell them in words that it's on its way and what they'll do there. Never read out, spell or describe a URL or a button.",
              }
            : {
              status: "link_ready",
              what_they_will_see: r.summary,
              expires_at,
              expires_in_minutes,
              // Without "not part of your text", models draw the button, invent a URL or end on "here:" (evals across model families).
              note:
                `The user gets this screen as a "${r.ctaLabel}" button under your next message; it is not part of your text. ` +
                `You can refer to it in words ("tap ${r.ctaLabel}"), but don't write a URL, a link, brackets, markup or a placeholder for it, and don't end your message with a colon.`,
            };
      return { ok: true, content: JSON.stringify(content), link, summary: r.summary };
    } catch (err) {
      const error =
        err instanceof UiCallingError ? { code: err.code, message: err.message } : (({ code, message }) => ({ code, message }))(toErrorInfo(err));
      return { ok: false, content: JSON.stringify({ status: "error", ...error }), error };
    }
  }

  return { toolList, runTool };
}
