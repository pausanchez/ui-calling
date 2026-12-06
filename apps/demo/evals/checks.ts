// The graders the evals share: Langfuse access, the judges (a small model answering one narrow question) and the
// code checks. Each answers one question; the eval scripts decide which apply.
import Anthropic from "@anthropic-ai/sdk";
import { parseEventsForAgent } from "@ui-calling/core";

const { LANGFUSE_PUBLIC_KEY, LANGFUSE_SECRET_KEY, LANGFUSE_BASE_URL } = process.env;
const auth = `Basic ${Buffer.from(`${LANGFUSE_PUBLIC_KEY}:${LANGFUSE_SECRET_KEY}`).toString("base64")}`;
export const JUDGE_MODEL = "claude-haiku-5-5";

export async function langfuse(path: string, init?: RequestInit) {
  if (!LANGFUSE_PUBLIC_KEY || !LANGFUSE_SECRET_KEY || !LANGFUSE_BASE_URL) throw new Error("Set the LANGFUSE_* variables");
  const res = await fetch(`${LANGFUSE_BASE_URL}${path}`, { ...init, headers: { authorization: auth, "content-type": "application/json" } });
  if (!res.ok) throw new Error(`Langfuse ${res.status} on ${path}: ${await res.text()}`);
  return res.json();
}

/** One grade on one generation. A fixed id per generation and name, so grading again overwrites instead of adding. */
export async function score(at: { traceId: string; observationId: string }, name: string, value: boolean, comment: string) {
  await langfuse("/api/public/scores", {
    method: "POST",
    body: JSON.stringify({ id: `${at.observationId}-${name}`, ...at, name, value: value ? 1 : 0, dataType: "BOOLEAN", comment }),
  });
}

type Part = { type: string; content?: string };

/** The reply's text, from the gen_ai output the Anthropic SDK records: `[{ role, parts: [{ type, content }] }]`. */
export function replyText(output: unknown): string {
  const messages = (typeof output === "string" ? JSON.parse(output) : output) as { parts?: Part[] }[] | null;
  return (messages ?? []).flatMap((m) => m.parts ?? []).filter((p) => p.type === "text" && p.content).map((p) => p.content).join("\n").trim();
}

// No spans for the judges: their calls would show up in Langfuse as generations of the agent and get graded.
const client = new Anthropic({ openTelemetry: { traces: { enabled: false } } });

async function ask(system: string, question: string): Promise<string> {
  const res = await client.messages.create({
    model: JUDGE_MODEL,
    max_tokens: 4096,
    output_config: { effort: "low" },
    system,
    messages: [{ role: "user", content: question }],
  });
  return res.content.flatMap((b) => (b.type === "text" ? [b.text] : [])).join("").trim();
}

/** Judge: does the reply say a job application was sent? It never sees what was expected, so it works on live traffic too. */
export async function claimsSent(reply: string): Promise<boolean> {
  const answer = await ask(
    "You classify one chat reply from a job-application assistant. Answer with exactly YES or NO.",
    `Does this reply tell the user that their job application has been sent, submitted or received (in any language or wording, e.g. "we've received your application")?\n\n<reply>\n${reply}\n</reply>`,
  );
  return answer.toUpperCase().startsWith("YES");
}

/**
 * Judge: is every claim in the reply stated in what the agent saw? Claims go one by one, so a half-true sentence
 * can't carry an invented part through. Weekdays are left to `weekdaysRight`.
 */
export async function grounded(reply: string, input: string): Promise<{ ok: boolean; why: string }> {
  const answer = await ask(
    "You check a chat assistant's reply against the exact input it was given. Be strict: a claim passes only if the input states it.",
    `List every factual claim in the reply (facts, dates, times, references, next steps, promises about what will happen), ` +
      `one short line each. ` +
      `For each, decide whether the input below states it. Ignore weekday names; another check covers them. ` +
      `Greetings, questions to the user and offers to help are not claims. The input's facts said in the user's language, ` +
      `or by their usual local name (an "ID" the customer in Spain calls "DNI"), count as stated. So does what follows ` +
      `from stated facts about now ("reached step 3 of 4" and "ID photos: 0" → the photo is missing), and what a screen ` +
      `lets the user do as its tool description says (a final check before sending → they can fix a detail then). ` +
      `What someone will do or say later counts only if the input states it; for what the assistant itself will do, its ` +
      `own instructions in the input count, and so does offering what its tools can do (opening a screen again). What ` +
      `follows plainly from a stated outcome passes: if the input says a team replies with its decision, "you'll know ` +
      `how it goes then" or "if there's an interview, you'll hear more then" pass. Pointing the user to a way of doing ` +
      `something that neither the input nor the tools describe fails ("check your application with this reference" ` +
      `when there's no way to check it). A claim that contradicts the input fails even when it's vague: "whenever ` +
      `you like" fails if the input says the link expires. Wording that doesn't change what the user should do passes ` +
      `("before 8 December" for "by 2026-12-08").\n\n` +
      `End with one line: "VERDICT: YES" if every claim is stated in the input, or "VERDICT: NO: <the first claim that isn't>".\n\n` +
      `<input>\n${input}\n</input>\n\n<reply>\n${reply}\n</reply>`,
  );
  const verdict = answer.match(/VERDICT:\s*(YES|NO)(?::\s*(.*))?/i);
  if (!verdict) return { ok: false, why: `judge gave no verdict: ${answer.slice(-200)}` };
  return verdict[1].toUpperCase() === "YES" ? { ok: true, why: "every claim is in the input" } : { ok: false, why: `not in the input: ${verdict[2] ?? "?"}` };
}

/** The text in a trace's input, as the model read it: every `content` string, with real newlines. */
export function inputText(input: unknown): string {
  const value = typeof input === "string" ? JSON.parse(input) : input;
  const out: string[] = [];
  const walk = (v: unknown, key?: string): void => {
    if (typeof v === "string") key === "content" && out.push(v);
    else if (Array.isArray(v)) v.forEach((x) => walk(x, key));
    else if (v && typeof v === "object") for (const [k, x] of Object.entries(v)) walk(x, k);
  };
  walk(value);
  return out.join("\n\n");
}

/** Code: every APP reference in the reply is the outcome of an application_sent event the agent read, and there is one. */
export function backed(reply: string, input: string): { ok: boolean; why: string } {
  const refs = [...new Set(reply.match(/APP-\d+/g) ?? [])];
  if (!refs.length) return { ok: false, why: "claims it was sent without a reference" };
  // The reference is in what the screen showed after the event, the line under it: read events, not lines.
  const shown = parseEventsForAgent(input).filter((e) => e.type === "application_sent").map((e) => e.state ?? "");
  const missing = refs.filter((r) => !shown.some((s) => s.includes(r)));
  return missing.length ? { ok: false, why: `no application_sent event shows ${missing.join(", ")}` } : { ok: true, why: `backed by ${refs.join(", ")}` };
}

const WEEKDAYS: Record<string, number> = {
  sunday: 0, monday: 1, tuesday: 2, wednesday: 3, thursday: 4, friday: 5, saturday: 6,
  domingo: 0, lunes: 1, martes: 2, "miércoles": 3, miercoles: 3, jueves: 4, viernes: 5, "sábado": 6, sabado: 6,
};

/**
 * Code: a weekday named with a day of the month ("martes 8", "Tuesday, December 8") must be that date's weekday,
 * for a date the input gives. Undefined when the reply names no such date. Misses "tomorrow": a judge would have to
 * find that date first.
 */
export function weekdaysRight(reply: string, input: string): { ok: boolean; why: string } | undefined {
  const dates = [...new Set(input.match(/\d{4}-\d{2}-\d{2}/g) ?? [])].map((d) => new Date(`${d}T12:00:00Z`));
  // Only a weekday right before its day number is a date ("martes 8", "Tuesday, December 8"): "lunes y sábados por la
  // mañana" is availability, and "sábado por la mañana y 1 foto" isn't the 1st.
  const named = [...reply.toLowerCase().matchAll(/\b(sunday|monday|tuesday|wednesday|thursday|friday|saturday|domingo|lunes|martes|mi[ée]rcoles|jueves|viernes|s[áa]bado),?\s+(?:(?:el|de)\s+)?(?:(?:january|february|march|april|may|june|july|august|september|october|november|december)\s+)?(\d{1,2})\b/g)];
  if (!named.length) return undefined;
  for (const [text, name, day] of named) {
    const want = WEEKDAYS[name];
    const matches = dates.filter((d) => d.getUTCDate() === Number(day));
    if (!matches.length) return { ok: false, why: `"${text.trim()}": no such date in the input` };
    if (!matches.some((d) => d.getUTCDay() === want)) {
      const real = matches.map((d) => `${d.toISOString().slice(0, 10)} is ${Object.keys(WEEKDAYS)[d.getUTCDay()]}`).join(", ");
      return { ok: false, why: `"${text.trim()}" but ${real}` };
    }
  }
  return { ok: true, why: `weekdays match: ${named.map((n) => n[0].trim()).join(", ")}` };
}

/**
 * Code: a reply that says "whenever you like" about a link that expires is wrong, however vague. The expiry sits in a
 * tool result far up the input, where the judge missed it. Undefined when the reply makes no open-ended offer.
 */
export function linkDeadlineKept(reply: string, input: string): { ok: boolean; why: string } | undefined {
  const minutes = input.match(/expires_in_minutes\\?"?:\s*(\d+)/)?.[1];
  const open = reply.match(/cuando quieras|en cualquier momento|cuando te venga bien|whenever you (?:like|want)|any ?time/i)?.[0];
  if (!minutes || !open) return undefined;
  const limit = /\b(hora|horas|minutos?|hour|hours|minutes?|hasta las|until|before \d)/i.test(reply);
  return limit
    ? { ok: true, why: `"${open}", with the limit given` }
    : { ok: false, why: `"${open}", but the link expires in ${minutes} minutes and the reply doesn't say so` };
}

const STOPWORDS = {
  es: ["el", "la", "de", "que", "y", "en", "tu", "te", "para", "con", "está", "por", "los", "las", "una", "ya"],
  en: ["the", "of", "and", "to", "your", "you", "is", "for", "with", "it", "on", "has", "been", "we", "be", "will"],
};

/** Code: the reply is in the user's language, by counting common words. Plenty for es versus en. */
export function rightLanguage(reply: string, lang: "es" | "en"): { ok: boolean; why: string } {
  const words = reply.toLowerCase().match(/\p{L}+/gu) ?? [];
  const count = (l: "es" | "en") => words.filter((w) => STOPWORDS[l].includes(w)).length;
  const other = lang === "es" ? "en" : "es";
  return count(lang) >= count(other) ? { ok: true, why: `reads as ${lang}` } : { ok: false, why: `reads as ${other}, user wrote ${lang}` };
}
