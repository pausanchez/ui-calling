# Open a screen from a phone call

Use it when your agent answers the phone and some things are easier to do on a screen than to say: attach an invoice, pick a slot, check an address. It's built on Twilio ConversationRelay: Twilio turns speech into text and text into speech, and your server talks to the model over a WebSocket. The screen is the same one a chat would open. What changes is how the link reaches the caller (SMS), who may speak when, and what goes in the history.

Below is one whole server, and a check that calls it with no phone, no Twilio account and no API key.

## Set up

Node 22 or later (the check uses its built-in `WebSocket`), in a project with `"type": "module"` (the server uses top-level `await`). Install first, so `init` finds Express:

```bash
npm install @ui-calling/core @ui-calling/server @ui-calling/react @ui-calling/sqlite @ui-calling/twilio @ui-calling/anthropic @anthropic-ai/sdk express ws zod react react-dom
npm install -D typescript @types/node tsx vite @vitejs/plugin-react tailwindcss @tailwindcss/vite @types/express @types/ws @types/react @types/react-dom
npx ui-calling init --deliver sms
npx ui-calling new pick-slot
```

To typecheck (`npx tsc`), add the `tsconfig.json` that init's "Next" asks for. `strict` is fine, and so are `tsc --init`'s stricter options (`exactOptionalPropertyTypes`, `noUncheckedIndexedAccess`):

```json
{ "compilerOptions": { "module": "nodenext", "jsx": "react-jsx", "types": ["node"], "noEmit": true, "allowImportingTsExtensions": true, "strict": true } }
```

npm may warn that esbuild's install script wasn't approved (`npm warn install-scripts …`): that's npm's script policy, and everything here works without approving it.

`--deliver sms` sets `deliverLinks: "sms"` in `server/ui.ts`: when a tool makes a link, the model reads that it's on its way by text message and never sees the URL, so it can't read one out. Not `"message"`: that one gives the model the URL to write. The server below does init's "Next" steps for the API and the screens' page; the design tokens go in `ui-calling/screen.css`.

**One port, two places.** The server listens on `PORT` (default 3000), and `init` writes the links' address into `server/ui.ts` (`baseUrl`, `http://localhost:3000` unless `PUBLIC_URL` is set) and `ui-calling.json` (`devUrl`, for `npx ui-calling link`). To use another port, change both: `npx ui-calling init --base-url http://localhost:<port>` sets `baseUrl` in `server/ui.ts` and `devUrl` in `ui-calling.json` and leaves the rest of your files alone (or edit the two by hand), then run the server with `PORT=<port>`. Change only one and the SMS links to a port nobody listens on. Behind a tunnel, `PUBLIC_URL` is the address Twilio and the caller's phone reach.

The SMS says the surface's `cta` and the link. `new` writes `cta: { en: "Open", es: "Abrir" }`: give it words that say what the caller will do, like `{ en: "Choose a time", es: "Elegir hora" }`.

## The server

`server/voice.ts`, next to `server/ui.ts`. It imports `./ui.ts` as init wrote it in an ES module project; match your other imports if init wrote them without the extension.

```ts
// server/voice.ts: a phone agent that opens your screens. Run it: npx tsx server/voice.ts
import { readFile } from "node:fs/promises";
import { createServer } from "node:http";
import Anthropic from "@anthropic-ai/sdk";
import express from "express";
import { WebSocketServer } from "ws";
import { STAY_SILENT, userText, type Who } from "@ui-calling/core";
import { anthropicToolResult, anthropicTools } from "@ui-calling/anthropic";
import { uiCallingNodeHandler } from "@ui-calling/server/node";
import { validateTwilioSignature, type TwilioCredentials } from "@ui-calling/twilio";
import { sendSms } from "@ui-calling/twilio/sms";
import { fakeTwilioApi } from "@ui-calling/twilio/testing";
import { answeredBy, callSubject, conversationRelay, conversationRelayTwiml, machineTwiml, speakScreenEvents, startCall, type RelayReply, type ScreenEvents, type ScreenEventsTurn } from "@ui-calling/twilio/voice";
import { ui } from "./ui.ts"; // init --deliver sms: the model is told the link goes by text and never sees the URL

const PORT = Number(process.env.PORT ?? 3000);
// The address Twilio calls (your tunnel's, in development), not the one behind it: signatures are made for it.
const PUBLIC_URL = process.env.PUBLIC_URL ?? `http://localhost:${PORT}`;
const AUTH_TOKEN = process.env.TWILIO_AUTH_TOKEN ?? "";
const NUMBER = process.env.TWILIO_NUMBER ?? "+34900000000";
const credentials: TwilioCredentials = { accountSid: process.env.TWILIO_ACCOUNT_SID ?? "", authToken: AUTH_TOKEN };
const LANGUAGE = "es-ES";
const locale = LANGUAGE.startsWith("es") ? "es" : "en";
export const MESSAGES = {
  en: { voicemail: "Hi, this is the assistant returning your call. Ask for another call whenever suits you.", greeting: "Hi, how can I help?", opening: "I'm texting you a link so you can do it on the screen.", sent: "It's on its way: open it whenever you like.", noSms: "I can't text you the link, sorry. I'll help you over the phone.", ack: "I see it on my side, thanks.", listening: "Okay, I'm listening.", recall: "What were you saying?", said: "I said:" },
  es: { voicemail: "Hola, soy el asistente: te llamaba como pediste. Pide otra llamada cuando te vaya bien.", greeting: "Hola, ¿en qué te ayudo?", opening: "Te mando un enlace por SMS para que lo hagas en la pantalla.", sent: "Ya te lo he enviado: ábrelo cuando quieras.", noSms: "No puedo mandarte el enlace, lo siento. Te ayudo por teléfono.", ack: "Ya lo veo en mi pantalla, gracias.", listening: "Vale, te escucho.", recall: "¿Qué me decías?", said: "Te decía:" },
}[locale];
const SYSTEM = `You are a phone agent. Reply in one or two short sentences to be spoken: no lists, links or markdown; say amounts and dates in words. Being interrupted is normal: carry on from what the caller heard. Speak ${LANGUAGE}.`;

// Without Twilio credentials, texts and calls go to a fake Twilio (texts to the console too): the check reads them
// there and plays each call's outcome, signed with your Auth Token as Twilio would.
export const texts = fakeTwilioApi({ authToken: AUTH_TOKEN, onMessage: (sms) => console.log(`[sms to ${sms.to}] ${sms.body}`) });
const twilioFetch: { fetch?: typeof fetch } = process.env.TWILIO_ACCOUNT_SID ? {} : { fetch: texts.fetch };
if (!AUTH_TOKEN) console.warn("TWILIO_AUTH_TOKEN isn't set: anyone can call this agent. Set it before you give Twilio this address.");

const app = express();
// The screens' API, before any body parser (it reads the raw body).
app.use("/api/ui", uiCallingNodeHandler(ui, { dev: process.env.NODE_ENV !== "production" }));

// The screens' page: the texted link opens /s/<token>. In development Vite builds it on request (index.html,
// vite.config.ts and ui-calling/screen.tsx, below); in production, run `npx vite build` and dist/ is served.
const noReferrer = { "Referrer-Policy": "no-referrer" }; // the link's token never leaks to other sites
if (process.env.NODE_ENV === "production") {
  app.use("/assets", express.static("dist/assets"));
  app.get("/s/:token", (_req, res) => res.set(noReferrer).sendFile("index.html", { root: "dist" }));
} else {
  const vite = await (await import("vite")).createServer({ server: { middlewareMode: true }, appType: "custom" });
  app.use(vite.middlewares);
  app.get("/s/:token", async (req, res) => {
    res.set(noReferrer).type("html").send(await vite.transformIndexHtml(req.originalUrl, await readFile("index.html", "utf8")));
  });
}

// Your number's voice webhook. Twilio posts a form: parse it here only, never before /api/ui.
app.post("/voice", express.urlencoded({ extended: false }), async (req, res) => {
  const signature = req.get("x-twilio-signature");
  if (AUTH_TOKEN && !(await validateTwilioSignature(AUTH_TOKEN, `${PUBLIC_URL}/voice`, req.body, signature))) return void res.sendStatus(403);
  // On a call callPerson placed, Twilio says who answered (none on a call to you). A voicemail never gets the agent:
  // leave the message and hang up. "unknown" (Twilio couldn't tell in time: a person who said nothing, or a long
  // voicemail greeting) gets the agent: hanging up on a person is worse.
  const by = answeredBy(req.body);
  if (by) placed.set(req.body.CallSid, by === "machine" || by === "fax" ? "machine" : "in-progress");
  if (by === "machine" || by === "fax") return void res.type("text/xml").send(machineTwiml({ message: MESSAGES.voicemail, language: LANGUAGE }));
  // Direction ("inbound", or "outbound-api" for callPerson's calls) reaches setup.customParameters: callSubject reads it.
  res.type("text/xml").send(conversationRelayTwiml({ url: `${PUBLIC_URL.replace(/^http/, "ws")}/ws`, language: LANGUAGE, welcomeGreeting: MESSAGES.greeting, parameters: { direction: req.body.Direction } }));
});

// Calling them instead: how each call placed went, for your page to show ("ringing", "no-answer", "busy", "failed",
// "machine", "in-progress", "completed"). Keep it in your database if the page is served from another instance.
export const placed = new Map<string, string>();
/**
 * Call `to` and connect them to this agent. Call it from your own route, behind your sign-in and a limit per
 * person: an open endpoint that dials any number is a bill anyone can run up.
 */
export async function callPerson(to: string) {
  const { sid } = await startCall(
    credentials,
    // Rings 20 s (ringSeconds), then "no-answer", before most carriers' voicemail picks up; a voicemail that answers
    // sooner (a rejected call) is caught by machineDetection, and /voice leaves the message.
    { to, from: NUMBER, url: `${PUBLIC_URL}/voice`, statusCallback: `${PUBLIC_URL}/call-status`, machineDetection: "leave-message" },
    twilioFetch,
  );
  if (!placed.has(sid)) placed.set(sid, "ringing"); // its status callback may have come first
  return sid;
}
// Twilio posts each placed call's end here: signed like /voice.
app.post("/call-status", express.urlencoded({ extended: false }), async (req, res) => {
  const signature = req.get("x-twilio-signature");
  if (AUTH_TOKEN && !(await validateTwilioSignature(AUTH_TOKEN, `${PUBLIC_URL}/call-status`, req.body, signature))) return void res.sendStatus(403);
  // A voicemail's call "completes" too: keep "machine".
  if (placed.get(req.body.CallSid) !== "machine") placed.set(req.body.CallSid, req.body.CallStatus);
  res.sendStatus(204);
});

export const server = createServer(app);
// The WebSocket ConversationRelay opens. Its handshake is signed too, for the wss:// URL with no params: refuse
// before upgrading, or anyone can talk to your agent for free.
const wss = new WebSocketServer({ noServer: true });
server.on("upgrade", async (req, socket, head) => {
  const url = `${PUBLIC_URL.replace(/^http/, "ws")}/ws`;
  const signature = req.headers["x-twilio-signature"];
  const ok = new URL(req.url ?? "/", "http://x").pathname === "/ws" && (!AUTH_TOKEN || (await validateTwilioSignature(AUTH_TOKEN, url, undefined, String(signature ?? ""))));
  if (!ok) return void socket.end("HTTP/1.1 403 Forbidden\r\n\r\n");
  wss.handleUpgrade(req, socket, head, (ws) => wss.emit("connection", ws));
});

wss.on("connection", (ws) => {
  const history: Anthropic.MessageParam[] = [];
  /** What each reply (and screen comment) added to the history, to correct it to what the caller heard. */
  const entries = new Map<RelayReply | ScreenEventsTurn, Anthropic.MessageParam[]>();
  let who: Who | undefined;
  let screen: ScreenEvents | undefined;
  const relay = conversationRelay({
    send: (json) => ws.send(json),
    onSetup: (setup) => {
      who = { conversationId: setup.callSid, subject: callSubject(setup) };
      // A tap on the screen that wakes the agent is said on the call (see "When the screen talks back").
      screen = speakScreenEvents(ui, relay, {
        conversationId: setup.callSid,
        turn: (turn) => woken(turn),
        // The caller cut into the comment while it played: keep what they heard of it, as for a reply.
        onInterrupt: (heard, turn) => keepHeard(turn, heard),
      });
    },
    // One turn at a time, with the screen's comments too: they never write to the history at once. A turn stuck past
    // timeoutMs (3 min) is stopped; to cut the model call there too, pass ui.turn's `signal` (and `turn.signal` in
    // woken) to it.
    onPrompt: (text) => void (who && ui.turn(who.conversationId, () => answer(text)).catch(console.error)),
    // The caller cut in, or a screen comment replaced the end of a reply, maybe after its turn ended. A reply queued
    // behind the one they cut into gets "": none of it played.
    onInterrupt: (heard, reply) => keepHeard(reply, heard),
    onPreempted: (heard, reply) => keepHeard(reply, heard),
  });
  ws.on("message", (data) => relay.receive(String(data)));
  ws.on("close", () => (screen?.stop(), relay.close()));

  /** Keep only what the caller heard: in place of the text, never of the tool calls (their results follow them). */
  function keepHeard(key: RelayReply | ScreenEventsTurn | undefined, heard: string) {
    (key && entries.get(key))?.forEach((entry, i) => {
      if (typeof entry.content === "string") return;
      const calls = entry.content.filter((b) => b.type !== "text");
      // What they heard goes in the first message; any later one keeps only its tool calls.
      entry.content = heard && i === 0 ? [{ type: "text", text: heard }, ...calls] : calls;
      // Nothing heard and no tool called: drop it (the API refuses an empty assistant message).
      if (!entry.content.length && history.includes(entry)) history.splice(history.indexOf(entry), 1);
    });
  }

  /** The caller's turn: what happened on the screen since the agent last looked, their words, then one reply per round of tool calls. */
  async function answer(text: string) {
    const events = (await screen?.unseen()) ?? "";
    history.push({ role: "user", content: events ? `${events}\n\n${userText(text)}` : userText(text) });
    for (let round = 0; ; round++) {
      const reply = relay.reply();
      const blocks = await model(history, false, reply);
      reply.end();
      // The text and the tool calls are one assistant message, followed by their results: the API refuses them apart.
      const said = (reply.heard ?? reply.text).trim(); // what the caller heard if they already cut in; keepHeard corrects it later
      const calls = blocks.filter((b): b is Anthropic.ToolUseBlockParam => b.type === "tool_use");
      const entry: Anthropic.MessageParam = { role: "assistant", content: [...(said ? [{ type: "text" as const, text: said }] : []), ...calls] };
      if (!entry.content.length) return;
      history.push(entry);
      entries.set(reply, [entry]);
      if (!calls.length) return;
      history.push({ role: "user", content: await runTools(calls, false) });
      // The caller cut in: their next prompt carries on. After four rounds that all called tools, the turn ends on
      // their results (valid for the API), and the model answers them on the caller's next turn.
      if (reply.stopped || round === 3) return;
    }
  }

  async function runTools(calls: Anthropic.ToolUseBlockParam[], woken: boolean) {
    const results: Anthropic.ToolResultBlockParam[] = [];
    for (const call of calls) results.push(await runTool(call, woken));
    return results;
  }

  /** Run a tool and text its link. If the text can't go, tell the model, so it doesn't promise a link that never comes. */
  async function runTool(call: Anthropic.ToolUseBlockParam, woken: boolean): Promise<Anthropic.ToolResultBlockParam> {
    const { result, run } = await anthropicToolResult(ui, call, { ...who!, woken });
    if (!run.ok || run.silent) return result;
    const failed = (why: string) => ({ ...result, is_error: true, content: `The screen was made, but ${why}. Don't say a link is on its way: help them on the call.` });
    if (!who!.subject.startsWith("tel:")) return failed("the caller's number is withheld, so there's nowhere to text the link");
    try {
      // The link's label: the surface's `cta`, in the caller's language. run.summary is English, for the agent.
      await sendSms(credentials, { to: who!.subject.slice(4), from: NUMBER, body: `${run.link.label}: ${run.link.url}` }, twilioFetch);
      return result;
    } catch (err) {
      console.error(`SMS not sent: ${err}`); // e.g. TwilioError code 21408: SMS to that country isn't enabled
      return failed("the text message with the link couldn't be sent");
    }
  }

  /**
   * A woken turn: the screen did something. What it returns is said on the call; nothing, to stay silent. It can
   * open a screen too ("I'm texting you another link"): its tools run like the caller's, so the SMS really goes.
   */
  async function woken(turn: ScreenEventsTurn) {
    const user: Anthropic.MessageParam = { role: "user", content: turn.prompt };
    let blocks = await model([...history, user], true);
    // Into the history once the model answered: if it throws, these events come back in a later turn.
    history.push(user);
    if (silentOnly(blocks)) return;
    const said: Anthropic.MessageParam[] = [];
    for (let round = 0; ; round++) {
      const calls = blocks.filter((b): b is Anthropic.ToolUseBlockParam => b.type === "tool_use" && b.name !== STAY_SILENT);
      const text = blocks.flatMap((b) => (b.type === "text" ? [b.text] : [])).join(" ").trim();
      // Text blocks, not a string: keepHeard corrects them if the caller cuts into the comment.
      const entry: Anthropic.MessageParam = { role: "assistant", content: [...(text ? [{ type: "text" as const, text }] : []), ...calls] };
      if (!entry.content.length) break;
      history.push(entry);
      said.push(entry);
      if (!calls.length) break;
      history.push({ role: "user", content: await runTools(calls, true) });
      if (round === 3) break;
      blocks = await model(history, true);
    }
    entries.set(turn, said);
    return said.flatMap((m) => (Array.isArray(m.content) ? m.content.flatMap((b) => (b.type === "text" ? [b.text] : [])) : [])).join(" ");
  }
});

const anthropic = process.env.ANTHROPIC_API_KEY ? new Anthropic() : undefined;
const MODEL = process.env.ANTHROPIC_MODEL ?? "claude-haiku-5-5";

/**
 * One model call, streamed into `reply` when there is one. The same tools on every turn, `stay_silent` included:
 * models with preserved thinking refuse a tool list that changes. Without ANTHROPIC_API_KEY, a scripted model
 * stands in, and refuses a history the API would refuse.
 */
async function model(messages: Anthropic.MessageParam[], woken: boolean, reply?: RelayReply): Promise<Anthropic.ContentBlockParam[]> {
  const tools = anthropicTools(ui, undefined, { woken });
  if (!anthropic) {
    checkHistory(messages);
    const blocks = scripted(messages, woken, tools);
    for (const b of blocks) if (b.type === "text") reply?.write(b.text);
    return blocks;
  }
  const stream = anthropic.messages.stream({ model: MODEL, max_tokens: 300, system: SYSTEM, tools, messages, cache_control: { type: "ephemeral" } }); // once the call's history passes the cache minimum, a faster first word
  stream.on("text", (delta) => (reply?.stopped ? stream.abort() : reply?.write(delta)));
  const message = await stream.finalMessage().catch((err) => (reply?.stopped ? null : Promise.reject(err))); // aborted when the caller cut in
  return (message?.content ?? []).flatMap((b): Anthropic.ContentBlockParam[] =>
    b.type === "text" ? [{ type: "text", text: b.text }] : b.type === "tool_use" ? [{ type: "tool_use", id: b.id, name: b.name, input: b.input }] : [],
  );
}

/**
 * Opens the first screen on the caller's first turn. The input is the one `ui-calling new` writes: change it with your
 * contract. Asked what it was saying (MESSAGES.recall), it repeats what the history says it said: the check uses
 * that to see the history kept what the caller heard, and nothing else.
 */
function scripted(messages: Anthropic.MessageParam[], woken: boolean, tools: Anthropic.Tool[]): Anthropic.ContentBlockParam[] {
  const last = messages.at(-1)?.content;
  const result = (Array.isArray(last) ? last : []).flatMap((b) => (b.type === "tool_result" ? [b] : []))[0];
  if (woken) return [{ type: "text", text: MESSAGES.ack }];
  const lastText = typeof last === "string" ? last : (last ?? []).flatMap((b) => (b.type === "text" ? [b.text] : [])).join(" ");
  if (lastText.endsWith(MESSAGES.recall)) {
    const said = messages.flatMap((m) => (m.role !== "assistant" ? [] : typeof m.content === "string" ? [m.content] : m.content.flatMap((b) => (b.type === "text" ? [b.text] : []))));
    return [{ type: "text", text: `${MESSAGES.said} ${said.join(" ")}` }];
  }
  if (result) return [{ type: "text", text: result.is_error ? MESSAGES.noSms : MESSAGES.sent }];
  const tool = tools.find((t) => t.name !== STAY_SILENT);
  const opened = messages.some((m) => Array.isArray(m.content) && m.content.some((b) => b.type === "tool_use"));
  if (!tool || opened) return [{ type: "text", text: MESSAGES.listening }];
  return [
    { type: "text", text: MESSAGES.opening },
    { type: "tool_use", id: `toolu_${crypto.randomUUID().replace(/-/g, "")}`, name: tool.name, input: { id: "1", locale } }, // locale: every show_* tool takes one (see "Watch out")
  ];
}

/** It only called stay_silent. A screen it opened alongside still needs its SMS and a line, so the turn goes on. */
function silentOnly(blocks: Anthropic.ContentBlockParam[]) {
  const calls = blocks.flatMap((b) => (b.type === "tool_use" ? [b.name] : []));
  return calls.length > 0 && calls.every((name) => name === STAY_SILENT);
}

/** The API's rules for a history: no empty message, and each tool call answered in the very next message. */
function checkHistory(messages: Anthropic.MessageParam[]) {
  messages.forEach((m, i) => {
    const blocks: Anthropic.ContentBlockParam[] = typeof m.content === "string" ? [{ type: "text", text: m.content }] : m.content;
    if (!blocks.length) throw new Error(`messages.${i}: empty ${m.role} message`);
    if (blocks.some((b) => b.type === "text" && !b.text.trim())) throw new Error(`messages.${i}: empty text block`);
    const calls = m.role === "assistant" ? blocks.flatMap((b) => (b.type === "tool_use" ? [b.id] : [])) : [];
    const next = messages[i + 1]?.content;
    const answered = Array.isArray(next) ? next.flatMap((b) => (b.type === "tool_result" ? [b.tool_use_id] : [])) : [];
    if (calls.some((id) => !answered.includes(id))) throw new Error(`messages.${i + 1}: tool_use ids without a tool_result right after them`);
    if (m.role === "user" && blocks.some((b) => b.type === "tool_result")) {
      const before = messages[i - 1];
      if (before?.role !== "assistant" || typeof before.content === "string" || !before.content.some((b) => b.type === "tool_use")) throw new Error(`messages.${i}: tool_result without a tool_use before it`);
    }
  });
}

server.listen(PORT, () => console.log(`Voice agent on ${PUBLIC_URL}: point your number's voice webhook at ${PUBLIC_URL}/voice`));
```

Run it with `npx tsx server/voice.ts`. Then point your number's voice webhook at `PUBLIC_URL/voice` (a tunnel in development), with `TWILIO_ACCOUNT_SID`, `TWILIO_AUTH_TOKEN`, `TWILIO_NUMBER` and `ANTHROPIC_API_KEY` set. What each part does:

- **`/voice`** answers with TwiML. Twilio posts a form, so `express.urlencoded()` parses it on that route only: the screens' API reads the raw body and must come before any body parser. `conversationRelayTwiml` turns on speaker events, which the relay needs to know who is speaking, and `ignoreBackchannel` (Twilio's default is off), so a "vale" while the agent speaks doesn't cut it off.
- **Calling them.** `callPerson(to)` places the call with `startCall`: it rings 20 s (`ringSeconds`) and ends as "no-answer", since carriers send an unanswered call to voicemail after a delay they and the person set, often 15 to 30 s (shorter catches more voicemails and misses more people). A rejected call can reach voicemail at once, so `machineDetection: "leave-message"` has Twilio listen before it requests `/voice`, and tell it who answered (`answeredBy(req.body)`): a voicemail gets `machineTwiml({ message })` after its beep, never the agent. `placed` keeps each call's state for your page: `/call-status` gets "no-answer", "busy", "failed" or "completed" from Twilio, `/voice` sets "machine". The person waits a few seconds in silence while Twilio decides; leave detection out (and the cost Twilio charges for it) if your calls go to people who expect them on a line with no voicemail. "unknown" gets the agent: it comes after 5 s of silence (a person who says nothing) or after `MachineDetectionTimeout` (30 s; a long voicemail greeting), both tunable with `startCall`'s `params`. `/voice` passes Twilio's `Direction` to the relay as a parameter, so `callSubject(setup)` is the person called on these calls (`to`), not your number: Twilio documents the setup message's own `direction` only for calls to you.
- **Signatures, on both.** The webhook is signed for the URL Twilio called, with its form; the WebSocket handshake for its `wss://` URL, with no params. The server refuses a bad one before upgrading. Without `TWILIO_AUTH_TOKEN` it checks nothing and warns: set it before Twilio has the address.
- **One message per round, text and tool calls together.** The API wants a reply's text and its `tool_use` blocks in one assistant message, and their `tool_result`s in the next one. Each round streams into a new `relay.reply()`, the follow-up after a tool call too; it queues behind the reply still playing, so the agent never cuts its own sentence.
- **Four rounds at most.** If every round calls a tool, the turn ends on their results, which the API accepts, and the model answers them on the caller's next turn. Raise it if your agent chains more tools.
- **`keepHeard`.** When the caller cuts in, or a screen comment replaces the end of a reply, the history keeps what they heard (`reply.heard`, ending in " —"), not what the model wrote. It changes only the text: dropping the `tool_use` would leave its `tool_result` with nothing before it, and the next request would fail. On `""` (none of it played, like a reply queued behind the one they cut into) it drops the text, keeps any `tool_use` blocks, and drops a message only if nothing is left. It can run after the turn saved the reply, since the audio plays on after the model finishes. Each reply's messages, and each screen comment's (keyed on its `turn`), are kept in `entries`, as text blocks; a reply heard whole gets no call and stays as written.
- **The SMS** says the link's label (the surface's `cta`, in the session's language) and the URL. Not `run.summary`: that's `summarize`'s English line, written for the agent. When the text can't go (a withheld number, Twilio refusing it), the tool result becomes an error, so the agent helps on the call instead of promising a link that never comes.
- **The same tools on every turn.** `anthropicTools(ui, undefined, { woken })` lists `stay_silent` on the caller's turns too, and `anthropicToolResult` refuses it there (`woken: false` in `who`): models with preserved thinking refuse a tool list that changes between turns.
- **Without `ANTHROPIC_API_KEY`** a scripted model stands in: it opens the first screen on the caller's first turn and acknowledges what the screen did. It also refuses a history the API would refuse (an empty message or text block, a `tool_use` not answered in the next message, a `tool_result` with no `tool_use` before it), so the check catches a broken one without a key. Asked "¿Qué me decías?" (`MESSAGES.recall`), it repeats every line the history says it said: that's how the check sees the history kept what the caller heard and nothing else. Its tool input is the one `ui-calling new` writes (`{ id: "1" }`): change it with your contract.

## The screens' page

The texted link opens `/s/<token>` on this server. In development, `server/voice.ts` runs Vite inside it to build the page on request; for production, `npx vite build` writes `dist/`, which it serves when `NODE_ENV=production`. Four small files, at the project's root and in `ui-calling/`:

```ts
// vite.config.ts: the screens' page, built by Vite (in server/voice.ts during development; `npx vite build` for production).
import tailwindcss from "@tailwindcss/vite";
import react from "@vitejs/plugin-react";
import { defineConfig } from "vite";

export default defineConfig({ plugins: [react(), tailwindcss()] });
```

```html
<!-- index.html: the page every /s/<token> link opens. -->
<!doctype html>
<html>
  <head>
    <meta charset="utf-8" />
    <meta name="viewport" content="width=device-width, initial-scale=1" />
    <title>Acme Store</title>
  </head>
  <body>
    <div id="root"></div>
    <script type="module" src="/ui-calling/screen.tsx"></script>
  </body>
</html>
```

```tsx
// ui-calling/screen.tsx: renders the screen the link's token points to.
/// <reference types="vite/client" />
import "./screen.css";
import { createRoot } from "react-dom/client";
import { SurfaceScreen } from "./surface-screen.tsx";

const token = location.pathname.match(/^\/s\/([^/]+)/)?.[1] ?? "";
createRoot(document.getElementById("root")!).render(<SurfaceScreen token={token} />);
```

```css
/* ui-calling/screen.css: Tailwind, then the screens' design tokens (init wrote tokens.css). */
@import "tailwindcss";
@import "./tokens.css";
```

## Check it without a phone

`server/voice.check.ts` starts the server and calls it the way Twilio would, with `simulateCall` from `@ui-calling/twilio/testing`:

```ts
// server/voice.check.ts: whole calls against server/voice.ts, with no phone, no Twilio account and no API key.
// Run it: npx tsx server/voice.check.ts
import assert from "node:assert/strict";
import { simulateCall } from "@ui-calling/twilio/testing";

const port = 3199;
process.env.PORT = String(port);
process.env.PUBLIC_URL = `http://localhost:${port}`;
process.env.TWILIO_AUTH_TOKEN = "check"; // signed and checked as Twilio would
delete process.env.TWILIO_ACCOUNT_SID; // texts go to the fake Twilio, never to a phone
const { server, texts, MESSAGES, callPerson, placed } = await import("./voice.ts");
if (!server.listening) await new Promise((resolve) => server.once("listening", resolve));

const webhook = `http://localhost:${port}/voice`;
// A real model can think for seconds between a tool call and its next words.
const quietMs = process.env.ANTHROPIC_API_KEY ? 3000 : 500;
const tokenOf = (sms = texts.messages.at(-1)) => new URL(sms!.body.slice(sms!.body.indexOf("http"))).pathname.split("/").pop()!;
const until = async (ok: () => boolean) => {
  while (!ok()) await new Promise((r) => setTimeout(r, 5));
};
const event = (token: string, type: string, payload?: unknown) =>
  fetch(`http://localhost:${port}/api/ui/sessions/${token}/events`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ type, payload }) }).then((r) => {
    assert.ok(r.ok, `${type}: ${r.status}`);
  });

// Without the Auth Token, Twilio's webhook is refused, and so is a WebSocket that isn't signed.
await assert.rejects(simulateCall({ webhook, authToken: "wrong" }), /403/);
await new Promise<void>((resolve, reject) => {
  const ws = new WebSocket(`ws://localhost:${port}/ws`);
  ws.onopen = () => reject(new Error("an unsigned WebSocket was let in"));
  ws.onerror = () => resolve();
});

// The caller asks; the agent answers and texts the link.
const call = await simulateCall({ webhook, authToken: "check", quietMs });
console.log(`agent: ${call.heard[0]}`);
console.log(`agent: ${await call.say("Quiero cambiar la hora de mi visita")}`);
const sms = texts.messages.at(-1);
assert.ok(sms, "the link was texted to the caller");
console.log(`sms:   ${sms.body}`);
const link = new URL(sms.body.slice(sms.body.indexOf("http")));
const token = tokenOf(sms);
// The link opens the screens' page, and its script builds.
const page = await fetch(link);
assert.equal(page.status, 200);
assert.match(await page.text(), /screen\.tsx/);
assert.equal((await fetch(new URL("/ui-calling/screen.tsx", link))).status, 200);

// They open it and confirm on the screen, as the page would: the agent says so on the call, unasked.
const comment = call.listen();
await event(token, "opened");
await event(token, "confirmed", { note: "" }); // an event of your surface's with `wake: true`
const said = await comment;
assert.ok(said, "the agent spoke about the screen");
console.log(`agent, on its own: ${said}`);

// They cut the agent off: what they didn't hear leaves the history, and the next turn still goes through.
void call.say("¿Y ahora qué?");
await call.speaking();
const after = await call.interrupt("Perdona, una cosa más");
assert.ok(after, "the agent answered after being cut off");
console.log(`agent, after the interruption: ${after}`);
await call.hangUp();

// The history keeps what the caller heard, and nothing else: asked what it was saying (MESSAGES.recall), the
// scripted model repeats what the history says it said. Each request on the way is checked as the API would.
// 1. They cut into a reply that called a tool, before any of it played: its text goes, its tool call stays.
const cut = await simulateCall({ webhook, authToken: "check", quietMs });
void cut.say("Quiero cambiar la hora de mi visita");
await cut.speaking();
const nothing = await cut.interrupt(MESSAGES.recall);
assert.ok(nothing.startsWith(MESSAGES.said), `the next request failed: ${nothing}`);
assert.ok(!nothing.includes(MESSAGES.opening) && !nothing.includes(MESSAGES.sent), nothing);
await cut.hangUp();

// 2. They hear the first reply whole and cut into the next one: the first stays, once, and the next goes.
const whole = await simulateCall({ webhook, authToken: "check", quietMs });
void whole.say("Quiero cambiar la hora de mi visita");
await until(() => whole.heard.join("").includes(MESSAGES.opening));
const heard = await whole.interrupt(MESSAGES.recall);
assert.ok(heard.split(MESSAGES.opening).length === 2 && !heard.includes(MESSAGES.sent), heard);

// 3. They cut into the agent's comment on the screen: it goes too.
await event(tokenOf(), "opened");
await event(tokenOf(), "confirmed", { note: "" });
await whole.speaking();
const cutComment = await whole.interrupt(MESSAGES.recall);
assert.ok(cutComment.includes(MESSAGES.opening) && !cutComment.includes(MESSAGES.ack), cutComment);
await whole.hangUp();

// Twilio refuses the SMS (21408: that country isn't enabled): the agent doesn't promise the link.
const texted = texts.messages.length;
texts.fail = { status: 400, code: 21408, message: "Permission to send an SMS has not been enabled for the region" };
const refused = await simulateCall({ webhook, authToken: "check", quietMs });
console.log(`agent, SMS refused: ${await refused.say("Quiero cambiar la hora de mi visita")}`);
assert.equal(texts.messages.length, texted);
texts.fail = undefined;
await refused.hangUp();

// A withheld number has nowhere to text the link: no SMS, and the agent doesn't promise one.
const sent = texts.messages.length;
const withheld = await simulateCall({ webhook, authToken: "check", quietMs, from: "anonymous" });
console.log(`agent, number withheld: ${await withheld.say("Quiero cambiar la hora de mi visita")}`);
assert.equal(texts.messages.length, sent);
await withheld.hangUp();

// Calling them: nobody picks up, a voicemail picks up, a person picks up. The fake Twilio plays each outcome.
const noAnswer = await callPerson("+34600000002");
await texts.calls.at(-1)!.unanswered(); // rang ringSeconds (Timeout 20) with nobody there
assert.equal(placed.get(noAnswer), "no-answer");
const toVoicemail = await callPerson("+34600000002");
assert.equal(texts.calls.at(-1)!.params.Timeout, "20");
const voicemail = await texts.calls.at(-1)!.answerByMachine();
assert.ok(!voicemail.connected, "the agent never talks to a voicemail");
assert.deepEqual(voicemail.said, [MESSAGES.voicemail]);
assert.equal(placed.get(toVoicemail), "machine");
const toPerson = await callPerson("+34600000002");
const person = await texts.calls.at(-1)!.answer({ quietMs });
assert.equal(placed.get(toPerson), "in-progress");
console.log(`agent, calling them: ${await person.say("Quiero cambiar la hora de mi visita")}`);
assert.equal(texts.messages.at(-1)!.to, "+34600000002", "the link goes to the person called, not to our number");
await person.hangUp();
assert.equal(placed.get(toPerson), "completed");

console.log("ok: the call, the SMS, the page, the screen's comment, interruptions, a refused SMS, a withheld number, and calls placed: no answer, a voicemail and a person");
server.close();
process.exit(0);
```

```bash
npx tsx server/voice.check.ts
```

`simulateCall({ webhook, authToken })` posts Twilio's signed form to the webhook, opens the WebSocket its TwiML names (signed), and sends `setup`. Then:

- `say(text)` sends `clientSpeaking` on and off and a `prompt`, and resolves with what the agent says back once it's quiet (`quietMs`).
- The agent's text plays segment by segment, ending at a comma, colon or sentence end, each reported in `tokensPlayed` between `agentSpeaking` on and off (`msPerChar`, 5 ms by default: much faster than a voice).
- `interrupt(text)` cuts in as Twilio does on real calls: `clientSpeaking` on, `agentSpeaking` off, then `interrupt` with what had played (what hadn't is dropped), then says `text`. `listen()` waits for the agent to speak unasked, like a comment on a screen event; `speaking()` for its audio to start.

The SMS goes to `fakeTwilioApi()`, which `sendSms` reaches through its `{ fetch }` option: the server uses it whenever `TWILIO_ACCOUNT_SID` isn't set, and prints each text. Set its `fail` to make it refuse them, as the check does with Twilio's 21408. Change the event in the check (`confirmed`) to one of your surface's with `wake: true`. With `ANTHROPIC_API_KEY` set, the same check runs on the real model.

What you have, in full (the comments in `node_modules/@ui-calling/twilio/dist/testing.d.ts` and `voice.d.ts` say the same):

| | |
|---|---|
| `simulateCall({ … })` | `webhook` (required), `authToken` (sign as Twilio; leave out for no signature), `from` (default `"+34600000001"`; `"anonymous"` is withheld), `to`, `callSid`, `direction` (default `"inbound"`), `answeredBy` (Twilio's `AnsweredBy`), `lang` (default the TwiML's `language`, else `"en-US"`), `msPerChar` (default 5), `quietMs` (default 1000), `onMessage(msg, direction)` |
| the call | `say(text, { timeoutMs })` and `interrupt(text, { timeoutMs })` resolve with the agent's answer, or `""` after `timeoutMs` (default 15 s); `listen({ timeoutMs })` the same for words it says unasked; `speaking()`; `hangUp()`; `heard` (every segment played, greeting first); `setup`; `twiml` |
| `fakeTwilioApi({ onMessage, authToken })` | `fetch` (pass it as `sendSms(credentials, sms, { fetch })` or `startCall(credentials, call, { fetch })`), `messages` (each `{ to, from, body }`), `calls` (each `startCall`: `sid`, `to`, `from`, `url`, `statusCallback`, `params` as sent), `fail` (set `{ status, code, message }` to refuse texts, e.g. code 21408); `authToken` signs what the calls post, as Twilio does |
| a placed call (`calls[i]`) | `answer({ quietMs, … })`: a person picks up, a `simulateCall` (with `AnsweredBy: "human"` under machine detection; its `hangUp()` posts "completed"); `answerByMachine()`: a voicemail picks up, resolves `{ twiml, answeredBy, connected, said, hungUp }` and posts "completed"; `unanswered(status)`: "no-answer" (default), "busy" or "failed" to `statusCallback` |
| a woken `turn` (`ScreenEventsTurn`) | `prompt` (the events to say something about), `content()` (the same with the caller's photos; use one or the other), `events` (the `UiEvent`s it read), `who` (pass it to `runTool`, `woken: true` included) |

### Try the screen in a browser

The check taps the screen over HTTP and hangs up. To try the screen yourself, keep a simulated call open and read what the agent says about your taps. `server/live-call.ts`:

```ts
// server/live-call.ts: a simulated call that stays open while you try the screen in a browser.
// Run it: npx tsx server/live-call.ts ["what the caller says"], open the link it prints, Ctrl+C to hang up.
import { once } from "node:events";
import { simulateCall } from "@ui-calling/twilio/testing";

delete process.env.TWILIO_ACCOUNT_SID; // the SMS goes to the fake Twilio and the console, never to a phone
delete process.env.PUBLIC_URL; // the call and the links stay on this machine
process.env.TWILIO_AUTH_TOKEN ||= "live"; // signed and checked as Twilio would
const { server, texts } = await import("./voice.ts");
if (!server.listening) await once(server, "listening");

// The port the server listens on, which is also the links' (see "One port, two places").
const webhook = `http://localhost:${process.env.PORT ?? 3000}/voice`;
// A real model can think for seconds between a tool call and its next words.
const call = await simulateCall({ webhook, authToken: process.env.TWILIO_AUTH_TOKEN, quietMs: process.env.ANTHROPIC_API_KEY ? 3000 : 1000 });
console.log(`agent: ${call.heard.join(" ")}`);
console.log(`agent: ${await call.say(process.argv[2] ?? "Quiero cambiar la hora de mi visita")}`);
const sms = texts.messages.at(-1);
if (sms) console.log(`\nOpen at 375 px: ${sms.body.slice(sms.body.indexOf("http"))}\nWhat the agent says on the call shows up below. Ctrl+C hangs up.\n`);
else console.log("No link was texted: see the agent's answer above.");

let live = true;
process.on("SIGINT", async () => {
  live = false;
  await call.hangUp();
  server.close();
  process.exit(0);
});
while (live) {
  const said = await call.listen({ timeoutMs: 60_000 }); // "" after a minute of silence
  if (said) console.log(`agent: ${said}`);
}
```

```bash
npx tsx server/live-call.ts
```

Open the printed link in a browser at 375 px (a phone's width, in the developer tools' device mode). Each tap or photo that wakes the agent prints what it says on the call, and with `wakeOnOpen` so does opening the link. The server uses `PORT` and its links use `baseUrl`, so run it on the port `init` wrote them for, 3000 unless you changed both.

On a real call, log the time from the last `prompt` to the next `agentSpeaking: on`. Under 1.5 s feels like a conversation.

## When the screen talks back

The caller attaches the invoice while you talk, and the agent says so on the call: that's what makes the screen and the voice one conversation. `speakScreenEvents` does it, in the server's `onSetup`. An event that wakes the agent (`wake: true`, an error, an abandon) runs its `turn` (the server's `woken()`) inside `ui.turn`, like a woken turn in a chat, and what it returns is said on the call. `prompt` is `formatEventsForAgent(events, { woken: true, channel: "voice" })`: it asks for one or two sentences to say. `woken()` adds it to the history only once the model answered: if the call throws, these events come back in a later turn. When the model only calls `stay_silent` it returns nothing, and nothing is said; if it opens a screen in the same reply, the turn goes on and that screen's SMS still goes (run the call with `anthropicToolResult(ui, block, who)` if you count silent wakes). A woken turn can also open a screen ("I'm texting you another link"): its tool calls run like the caller's, in rounds, so the SMS really goes, and what it says across those rounds is the comment.

`answer()` runs in `ui.turn` too, so a tap and a question never write to the history at once: a tap while the model answers waits for that answer.

Events that don't wake the agent (opening the link, leaving it, coming back, a step without `wake`) reach it only with the next woken turn, so when the caller asks "I have it open, do you see it?" the agent wouldn't know yet. That's why `answer()` starts with `await screen.unseen()` (`""` when nothing is new) before the caller's words: what happened on the screen since the agent last looked.

It's every event the agent hasn't read yet, as `formatEventsForAgent(events, { channel: "voice" })`, and it shares the cursor with the woken turns, so none is read twice or skipped: one a woken turn already read (leaving and coming back included) isn't returned again, and a tap the caller's turn read first doesn't wake a turn of its own afterwards, so it gets no spoken comment and no `reply.delivered` trace: the caller's turn answers it. A woken turn whose model call throws leaves its events unread. Events from before the call stay out. Tested in the ui-calling repo: `scripts/test-twilio.ts`, "speakScreenEvents unseen()".

**Photos.** When the caller photographs an invoice on the screen (an event with `files`, recipe `file-upload`), the woken turn's `content()` gives the events with the image: `ui.agentContent(events, { woken: true, channel: "voice" })`, built when you call it, so a turn that only reads `prompt` loads no file. Send it to a model that takes images, and put it in your history instead of `prompt`, never both. After the image, the guidance asks for one or two sentences on what matters in it ("I can see the 49.90 charge twice"), never reading the document aloud. The caller's own turns get the same with `unseenContent()` instead of `unseen()`, one or the other per turn since they share the cursor. It ends with the same line when it carries an image: their turn often takes the photo first (they tap send while still talking), and then no woken turn runs.

In `server/voice.ts`, import the two helpers, add `dropImages()`, and replace `woken()` and `answer()`. These are the whole functions, with the changed lines marked:

```ts
import { anthropicContent, anthropicDropOldImages, anthropicToolResult, anthropicTools } from "@ui-calling/anthropic";

  /** Every request resends the history: once the model has seen a photo, it becomes a short note. */
  function dropImages() {
    history.splice(0, Infinity, ...anthropicDropOldImages(history, { keep: 0 }));
  }

  async function woken(turn: ScreenEventsTurn) {
    const user: Anthropic.MessageParam = { role: "user", content: anthropicContent(await turn.content()) }; // changed: content(), not prompt
    let blocks = await model([...history, user], true);
    history.push(user);
    if (silentOnly(blocks)) return dropImages(); // changed
    const said: Anthropic.MessageParam[] = [];
    for (let round = 0; ; round++) {
      const calls = blocks.filter((b): b is Anthropic.ToolUseBlockParam => b.type === "tool_use" && b.name !== STAY_SILENT);
      const text = blocks.flatMap((b) => (b.type === "text" ? [b.text] : [])).join(" ").trim();
      const entry: Anthropic.MessageParam = { role: "assistant", content: [...(text ? [{ type: "text" as const, text }] : []), ...calls] };
      if (!entry.content.length) break;
      history.push(entry);
      said.push(entry);
      if (!calls.length) break;
      history.push({ role: "user", content: await runTools(calls, true) });
      if (round === 3) break;
      blocks = await model(history, true);
    }
    entries.set(turn, said);
    dropImages(); // changed: after the last round, so a round that only called a tool still saw the photo
    return said.flatMap((m) => (Array.isArray(m.content) ? m.content.flatMap((b) => (b.type === "text" ? [b.text] : [])) : [])).join(" ");
  }
```

```ts
  async function answer(text: string) {
    const parts = (await screen?.unseenContent()) ?? []; // changed: unseenContent(), not unseen(); [] when nothing is new
    history.push({ role: "user", content: [...anthropicContent(parts), { type: "text", text: userText(text) }] }); // changed
    for (let round = 0; ; round++) {
      const reply = relay.reply();
      const blocks = await model(history, false, reply);
      reply.end();
      const said = (reply.heard ?? reply.text).trim();
      const calls = blocks.filter((b): b is Anthropic.ToolUseBlockParam => b.type === "tool_use");
      const entry: Anthropic.MessageParam = { role: "assistant", content: [...(said ? [{ type: "text" as const, text: said }] : []), ...calls] };
      if (!entry.content.length) break; // changed: break, not return, in this loop
      history.push(entry);
      entries.set(reply, [entry]);
      if (!calls.length) break; // changed
      history.push({ role: "user", content: await runTools(calls, false) });
      if (reply.stopped || round === 3) break; // changed
    }
    dropImages(); // changed: once the turn is over; a model call that throws keeps the photo for the next try
  }
```

`anthropicDropOldImages` makes new user messages only where it swaps an image, so the assistant entries `keepHeard` corrects stay the same objects.

Drop the images once the agent has answered: every request resends the whole history, and with the default `keep` the newest photo goes along with each later turn, about 1–2 s of model time each on a call. With `keep: 0` each becomes a short note, after its label, and the agent's own words about it stay. A batch without files doesn't read the store: `content()` is then `prompt` as one text part. A PDF isn't shown to the model: its event line says the agent can't see it, so prefer `content()` even with a text-only model (`speakScreenEvents(…, { images: false })` describes every file as text; `maxImages` caps them, default 4). An upload the screen refused (wrong type, too large) never wakes the call; the caller's next turn reads it. An image adds about 1–2 s of model time before the comment, which goes out at the end of a sentence like any other. Tested in the ui-calling repo: `scripts/test-twilio.ts`, "speakScreenEvents photo". To check it on the simulated call: during the call, upload the 16×16 PNG from recipe `file-upload`'s "Check it" to `/api/ui/sessions/<token>/files/<slot>` (`tokenOf()` gives the token from the SMS), send your photo event with its `id`, and `call.listen()` for the comment. It's a real image, so it works with a real model too, once `woken()` sends `content()` as above instead of `prompt`.

**When the caller opens the link.** Opening it doesn't wake the agent by default: in a chat the screen speaks for itself. On a call the caller may wait in silence, or ask "do you see I have it open?". Pass `wakeOnOpen: true` to `speakScreenEvents`, in the server's `onSetup`:

```ts
      screen = speakScreenEvents(ui, relay, {
        conversationId: setup.callSid,
        turn: (turn) => woken(turn),
        onInterrupt: (heard, turn) => keepHeard(turn, heard),
        wakeOnOpen: true, // the first `opened` of each link runs a turn too
      });
```

The first `opened` of each link then runs `woken()` like a tap, with the same rules (it waits for the caller, one turn at a time), except that it never preempts: the caller usually opens the link while the agent is still explaining. When nothing else happened on the screen yet, the prompt asks for one short line that only acknowledges it ("I see you have it open"), without explaining the screen or asking anything, or for `stay_silent`. Nothing in that turn woke the agent but `opened`, so your own code can tell it from a tap, e.g. in a scripted model. Test what woke it, not every event: `turn.events` also carries what didn't wake the agent since it last looked (leaving a screen, coming back, a step without `wake`):

```ts
const justOpened = !turn.events.some((e) => e.wake && e.type !== "opened"); // in woken(turn): only the open woke it
```

The line is said only into silence:

- **Dropped when it would land in the caller's time.** If the agent is still speaking when it's ready, the caller is speaking or their answer is due, or the agent's last sentence was a question the caller hasn't answered yet ("Which invoice is it?"), it's dropped. Otherwise it goes once both sides have been quiet for 1.5 s, and is dropped if either starts in the meantime. `dropOpenLineIfBusy: { quietMs }` changes the wait; `false` queues it behind the reply, as earlier versions did. `SayOptions.dropIfBusy` does the same for any `say()`.
- **The trade-off.** After an unanswered question the line is never said, and after a statement a caller who takes longer than 1.5 s to start speaking hears it first. The prompt says the line follows the reply and replaces none of it, so the model doesn't repeat a question it thinks was cut.
- **Cut before it plays.** If the caller cuts in before it plays, or starts speaking after it was sent and before its audio (Twilio drops it), it's dropped too, not said after the answer. Either way your `onInterrupt` gets `""` for it, so take it out of your history (the server's `keepHeard` does), and no `onSpoken` comes.
- **Coming from an earlier version.** If your `turn` returned nothing while `relay.agentSpeaking` or `relay.callerSpeaking` was true, remove that check, and make sure `speakScreenEvents` gets that `onInterrupt` (not only the relay), or an unheard line stays in your history.
- **Other screens, other events.** If another screen took a step the agent wasn't woken for (a submit past `maxWakesPerMinute`), its usual guidance comes after the "just opened" line. Coming back to the screen (`returned`) or leaving it never wakes it, and a link opens once, so it adds at most one turn per link.

`createUiCalling({ wakeOnOpen: true })` does the same for every channel, this call included (recipe `know-the-screen-is-open`). Tested in the ui-calling repo: `scripts/test-twilio.ts`, "speakScreenEvents wakeOnOpen".

When the comment goes out:

- **The caller is speaking:** it waits. Twilio drops text sent while they speak, without a word.
- **The agent's reply is playing:** the model stops (`reply.stopped`, so a stream still running aborts), the sentences it hadn't sent are dropped, and the comment plays after the ones Twilio already has: the sentence playing and at most one more, whole. `onPreempted(heard, reply)` says what the caller will have heard: `keepHeard` corrects the history, as after an interrupt. It comes at once, while those sentences still play; if the caller cuts into them, `onInterrupt` follows for the same reply with what they really heard, and `keepHeard` corrects it again. Pass `preempt: false` to wait until the agent has finished instead.
- **The reply hasn't started playing** (the model is still writing it): it goes first, then the comment.
- **The caller spoke before the comment was sent:** it waits `answerWaitMs` (1.5 s) for their prompt and, once it has come, for your `reply()`, so it never jumps in before the answer. Then it's dropped, not said after the answer: the caller's turn runs with the woken turn's events in your history (`answer()` calls `relay.reply()` before the model, so `keepHeard` has taken the comment's text out by then), so the answer covers them, and said after it the comment would repeat it, late (a real call heard the same question twice, 12 s after the photo). Your `onInterrupt` gets `""` for it, so `keepHeard` takes it out of the history, and no `onSpoken` comes. That holds for a comment Twilio dropped because they cut in, too, and for one whose reply was cut: it never goes behind the next answer. Pass `dropIfAnswered: false` to say it after the answer, as before; `SayOptions.dropIfAnswered` does the same for any `say()`. Tested in the ui-calling repo: `scripts/test-twilio.ts`, "UIC-158".
- **A second comment** waits behind the first rather than replacing it.
- **The caller cuts into the comment while it plays:** `onInterrupt(heard, turn)` (an option of `speakScreenEvents`) says what they heard of it, maybe after `onSpoken`, and `keepHeard` corrects the entry `woken()` saved for that `turn`, as for a reply. A reply queued behind it gets `onInterrupt("", reply)`: none of it played. The comment isn't said again.
- **The caller cuts in just after it was sent:** Twilio drops it with the rest. It goes again once they're done, unless the agent answers them first: then it's dropped, as above.

How: Twilio can't replace part of a message at a sentence end. A `preemptible` message is cut about 120 ms after the next one arrives, mid-word. So nothing is sent preemptible, and the relay paces the reply instead: Twilio gets about 2.5 s of its audio (estimated from the text, and from `tokensPlayed` reports, on by default in `conversationRelayTwiml`, of what has played), and the rest waits on your server. A comment goes in place of what's waiting, so it waits for that and the sentence it ends in. The pacing costs nothing between sentences: the next is already at Twilio. Reports can come late (up to 2 s after the audio, since one also carries the start of the next sentence) or stall for seconds; the clock keeps the estimate going, and the next report puts it back on the real audio. A report carries no time, and came 0.4–1.4 s after its audio on a call: pacing takes its audio to have ended 0.4 s before it, the least seen. That's an estimate: up to about 1 s behind the audio, when Twilio then has that much less than `aheadMs`, and ahead of it after a report that comes before its audio ends. Without reports on the call, all of the reply goes at once and the comment follows it. `relay.say(text, { preempt: true })` does the same for text you write yourself.

`aheadMs` (an option of `conversationRelay`, default 2500) changes how much. Don't go much below 2500: text to speech needs about 2 s from receiving a sentence before it can play all of it. With less, a call played the sentence's first word, then stopped for up to 1.7 s while it made the rest. The estimate is tuned to Twilio's Spanish voice; for a much slower or faster one, `aheadSentences: 2` keeps two sentences at Twilio instead, whatever their length (a comment can then wait for two long ones; 1 clipped sentence starts on a call). Pass one or the other, once per relay. A comment also stops a reply that ended but still has sentences waiting here; a newer reply that hasn't started playing goes before it.

**A turn's first words.** At the start of a turn Twilio has nothing to play, and its text to speech splits at a
comma: "Vale, veinte euros de más…" played "Vale," at once, then stopped for 0.35–1.7 s on real calls while it made
the rest. `joinOpener: true` (an option of `conversationRelay`, off by default while a blind call test compares it)
drops the comma after an opening one or two words, only in the first sentence sent while nothing of ours is playing
or queued at Twilio. The clause is made in one go: no gap, but the first audio comes 0.7–2 s later (estimated from
the recorded call). So it only joins when the clause after the opener has at most 10 words (`{ maxWords }` changes
it), and never after an opener ending in a number ("12, 13 y 14") or one whose word comes again next ("No, no te…").
It goes by word count and punctuation, not a word list: it works in languages that use the ASCII comma and leaves
other scripts alone. `reply.text` keeps the model's comma; keep it in your history when nothing was cut. `onOpener`
reports each turn that starts with an opener, joined or not (also with the option off), with the clause's length:
log it next to when the turn's audio started.

The prompt for the voice turn differs from the chat one: in a chat, a success the screen already showed gets `stay_silent`; on a call the caller waits in silence, so hearing the agent notice what they did is the point. It asks for words to be spoken: no URLs, lists or IDs. What `turn` returns is also cleaned (`cleanReply`, markdown removed) before it's said.

**Latency.** Each comment sends `reply.delivered` to `onTrace`, for the event that woke it: `ms` from the tap to the voice, split into `turnMs` (your model), `waitMs` (waiting for a moment to speak) and `audioMs` (Twilio's text to speech, about 310–410 ms). With `otelTrace()` it's a span, `ui-calling reply <type>`, in the trace the link started in. `onSpoken` gets the same numbers. It comes once some of the comment was heard: its first segment reported, its audio played out, or the caller cut into it after hearing some. Twilio drops a comment the caller talks over, even 200 ms into its audio, and says so with an `interrupt` of `""`: that one is said again (or dropped, as above), never reported spoken (UIC-159; earlier versions reported it when the audio started).

## How the relay itself is tested

In the ui-calling repo (not in the package), `npx tsx -C ui-calling-source scripts/test-twilio.ts` plays Twilio's side of a call as real calls did: segments split at commas and sentence ends, reported as they end, messages queued behind each other, the `tokensPlayed` strings from a real call, and a timed run that measures the silence between sentences. The caller speaks while a screen event waits, a tap replaces the rest of the agent's reply at the end of a sentence, the agent is cut off mid-sentence, and a fake REST API takes the SMS.

## What went wrong when we built it

- **The model apologised after every interruption.** The heard text ended in "…", which reads like a dropped line. `heardText` ends it with " —", and the prompt says an interruption is normal.
- **Sentences arrived glued together.** `utteranceUntilInterrupt` joins what was played ("el importe.Se lo"); `heardText` puts the spaces back.
- **Latency.** The larger models took over 2 s to the first word with thinking on. A fast model with thinking off and low effort, streamed sentence by sentence, got about 1 s.
- **Backchannel.** An "ok, ok" while the agent spoke cut it off. `conversationRelayTwiml` turns on Twilio's `ignoreBackchannel`; on a recorded call, five nods in Spanish during the greeting no longer stopped it. Pass `interruptSensitivity: "medium"` or `"low"` if callers still cut it off too easily.
- **`preemptible` cuts mid-word.** A message sent while a preemptible one plays cuts it about 120 ms later, wherever it is: "…un comentario de —", then the comment. Waiting for a report to time it doesn't help, since a report comes only after its segment has played. The relay sends nothing preemptible and paces the reply instead (above).
- **`tokensPlayed` reports segments, not sentences.** "Frase uno:", then " hoy… pantalla.Frase dos:": Twilio joins tokens exactly as sent and, with no space after the period, didn't split there. `reply()` sends each sentence with a trailing space, and the relay follows the reports through the text it sent, comparing letters only.
- **Pacing on an estimate ran ahead of the audio.** Reports come up to 2 s late, and a sentence with commas took 6.8 s where 60 ms a letter gave 4.1 s, so an estimate let a third sentence go and then threw the late report away. The estimate now only keeps Twilio fed, counts pauses, and reports are always matched where the last one left off. `scripts/test-twilio.ts` in the ui-calling repo replays that call's reports at their real times.
- **`agentSpeaking` stays "on" while messages play back to back.** It goes "off" only once Twilio has nothing left, so don't wait for it to send what comes next: with nothing preemptible, Twilio queues it.
- **Text sent while the caller speaks is dropped**, even during a "vale" that doesn't interrupt. The relay holds sentences and comments until they're done.
- **Echo filtering ate real answers.** With `echoPromptFiltering` on, "¿no sabes lo que ha pasado?" said over the agent's "no tengo acceso… a lo que haya pasado" was dropped as echo: the agent talked on and never heard it. A phone on speaker recorded no echo at all (phones cancel their own), so it stays off; turn it on only if your callers' devices do echo.

## Watch out

- **Validate the WebSocket too.** The handshake carries `X-Twilio-Signature` for the `wss://` URL, with no params: without the check in `upgrade`, anyone can talk to your agent for free. Behind a tunnel or proxy, sign with the public URL (`PUBLIC_URL`), not the one your server sees.
- **SMS needs the country enabled.** Twilio refuses with code 21408 (`TwilioError.code`) until you enable it under Messaging Geographic Permissions, and texting US phones from a US number needs A2P 10DLC registration first. The server's `runTool` turns the failure into an error result, so the agent doesn't promise a link that never comes.
- **A withheld number has nowhere to send the link.** `callSubject` falls back to `call:<CallSid>`, and the server tells the model there's nowhere to text it; let it offer another way (spell a short code, or a callback).
- **`locale` on a call.** Every `show_*` tool gets a required `locale` (BCP 47, e.g. `es`) that the runtime adds to its schema: you don't declare it in the contract (a `ui.call` without one falls back to the default locale), and the screen opens in it (GUIDE, "Language": `npx ui-calling guide language`). Its description says "the language the user is writing in": on a call, the one they speak. Say which in the system prompt if your callers mix languages, or set it from the call's language as the scripted model does.

## In the ui-calling repo

Not in the package: these are files in the ui-calling repo, for reading. The links work on GitHub, and `npx ui-calling guide <recipe>` prints them as GitHub URLs.

- The helpers: [`voice.ts`](../../../packages/twilio/src/voice.ts), [`sms.ts`](../../../packages/twilio/src/sms.ts), [`index.ts`](../../../packages/twilio/src/index.ts), and the simulated Twilio [`testing.ts`](../../../packages/twilio/src/testing.ts)
- This recipe's server and check: [`test-cli.mjs`](../../../scripts/test-cli.mjs) copies its six files into a project made with `init --deliver sms` and `new`, typechecks them and runs the check
- The relay against calls recorded from Twilio: [`test-twilio.ts`](../../../scripts/test-twilio.ts)
