/**
 * Twilio ConversationRelay: Twilio does speech-to-text and text-to-speech on the call, and your server gets the
 * caller's words over a WebSocket and sends back text. This entry adds what a call needs and a chat doesn't:
 * when the agent may speak, what the caller actually heard, and the TwiML to start it.
 *
 * Message shapes follow Twilio's ConversationRelay docs as of December 2026.
 */
import { cleanReply, formatEventsForAgent, type AgentPart, type ReplyTiming, type UiCalling, type UiEvent, type Who } from "@ui-calling/core";
import { phoneSubject, twilioPost, type FetchOption, type TwilioCredentials } from "./index.js";

// ---------------------------------------------------------------- TwiML

type Interruptible = "any" | "none" | "speech" | "dtmf";

export type ConversationRelayTwimlOptions = {
  /** Your WebSocket, `wss://…`. */
  url: string;
  /** BCP-47, e.g. "es-ES". */
  language?: string;
  /** Spoken by Twilio as soon as the call connects, before your server says anything. */
  welcomeGreeting?: string;
  welcomeGreetingInterruptible?: Interruptible;
  /** Leave voice and providers out to use Twilio's default for the language. */
  ttsProvider?: string;
  voice?: string;
  transcriptionProvider?: string;
  speechModel?: string;
  /** What may cut the agent off. Default "any". */
  interruptible?: Interruptible;
  /**
   * Short agreement ("vale", "ajá", "okay") doesn't cut the agent off. Default `true` here (Twilio's is `false`):
   * people say it all the time while listening, and an agent that stops each time sounds broken.
   */
  ignoreBackchannel?: boolean;
  /**
   * Drops the caller's words that match what the agent is saying, in case its own voice comes back through their
   * microphone. Off by default, as in Twilio: phones cancel their own echo (a call on speaker recorded none), and
   * callers repeat the agent's words when they answer it. On a real call it swallowed "¿no sabes lo que ha pasado?"
   * said over "no tengo acceso… a lo que haya pasado", so the agent never stopped. Turn it on if your callers' devices
   * do echo. Works best with ElevenLabs voices, which give the timing of each word.
   */
  echoPromptFiltering?: boolean;
  /** How much the caller must say, and how clearly, to cut the agent off. Twilio's default is "high", the easiest. */
  interruptSensitivity?: "high" | "medium" | "low";
  /** Whether you get `prompt`s said while the agent speaks without interrupting it. Twilio's default is "none". */
  reportInputDuringAgentSpeech?: Interruptible;
  dtmfDetection?: boolean;
  /**
   * Which `info` messages Twilio sends. Default `["speaker-events", "tokens-played"]`: `conversationRelay()` needs
   * the speaker events to know when it may speak.
   */
  events?: string[];
  /** Arrive in the `setup` message as `customParameters`, e.g. which customer or queue this call is for. Empty or `undefined` ones are left out. */
  parameters?: Record<string, string | undefined>;
  /** `<Connect action>`: Twilio requests it when the session ends (a handoff to a person, see `end()`). */
  action?: string;
  /** Any other `<ConversationRelay>` attribute, as Twilio names it. */
  attributes?: Record<string, string | number | boolean>;
};

const esc = (s: string) => s.replace(/[<>&"]/g, (c) => ({ "<": "&lt;", ">": "&gt;", "&": "&amp;", '"': "&quot;" })[c]!);

/** The TwiML your voice webhook answers with to put the call on ConversationRelay. */
export function conversationRelayTwiml(opts: ConversationRelayTwimlOptions): string {
  const attrs: Record<string, string | number | boolean | undefined> = {
    url: opts.url,
    language: opts.language,
    welcomeGreeting: opts.welcomeGreeting,
    welcomeGreetingInterruptible: opts.welcomeGreetingInterruptible,
    ttsProvider: opts.ttsProvider,
    voice: opts.voice,
    transcriptionProvider: opts.transcriptionProvider,
    speechModel: opts.speechModel,
    interruptible: opts.interruptible,
    ignoreBackchannel: opts.ignoreBackchannel ?? true,
    echoPromptFiltering: opts.echoPromptFiltering,
    interruptSensitivity: opts.interruptSensitivity,
    reportInputDuringAgentSpeech: opts.reportInputDuringAgentSpeech,
    dtmfDetection: opts.dtmfDetection,
    events: (opts.events ?? ["speaker-events", "tokens-played"]).join(" "),
    ...opts.attributes,
  };
  const list = Object.entries(attrs)
    .filter(([, v]) => v !== undefined && v !== "")
    .map(([k, v]) => ` ${k}="${esc(String(v))}"`)
    .join("");
  const params = Object.entries(opts.parameters ?? {})
    .filter((e): e is [string, string] => e[1] !== undefined && e[1] !== "")
    .map(([k, v]) => `\n      <Parameter name="${esc(k)}" value="${esc(v)}" />`)
    .join("");
  const relay = params ? `<ConversationRelay${list}>${params}\n    </ConversationRelay>` : `<ConversationRelay${list} />`;
  return `<?xml version="1.0" encoding="UTF-8"?>
<Response>
  <Connect${opts.action ? ` action="${esc(opts.action)}"` : ""}>
    ${relay}
  </Connect>
</Response>`;
}

// ---------------------------------------------------------------- Calls

export type StartCallOptions = {
  /** The person, E.164. */
  to: string;
  /** Your Twilio number. */
  from: string;
  /** Your voice webhook: Twilio requests it when the call is answered (with `machineDetection`, once it knows who answered). */
  url: string;
  /** Twilio posts each call's end here: `CallStatus` is "completed", or "no-answer" (not picked up within `ringSeconds`, or rejected), "busy", "failed". */
  statusCallback?: string;
  /** Record in stereo, one channel per side, so you can tell what the person said from what the agent said (and from its echo). */
  record?: boolean;
  /**
   * How long Twilio waits for an answer before giving up ("no-answer"), in seconds (5 to 600; Twilio's `Timeout`,
   * whose default is 60). Default 20: a carrier sends an unanswered call to voicemail after a delay it and the
   * person set, often 15 to 30 s, and the voicemail picks up like a person. Shorter catches more voicemails and
   * misses more people: it counts from when Twilio dials, so a call abroad rings a few seconds less. A rejected
   * call can go to voicemail at once: only `machineDetection` catches that.
   */
  ringSeconds?: number;
  /**
   * Twilio's answering machine detection (`MachineDetection`), synchronous: it listens first and requests `url`
   * only once it knows, with `AnsweredBy` in the form (read it with `answeredBy()`). Answer a machine with
   * `machineTwiml()` instead of ConversationRelay, so the agent never talks to a voicemail.
   * - "hang-up" (`Enable`): the verdict as soon as Twilio has one; hang up on a machine.
   * - "leave-message" (`DetectMessageEnd`): a person's verdict comes as fast, a machine's after its greeting ends
   *   (usually at the beep), so `machineTwiml({ message })` is said onto the recording.
   * Off by default: Twilio charges for it, and the person who answers hears a few seconds of silence while it
   * decides (the ConversationRelay `welcomeGreeting` plays after). It can mistake a person for a machine, so say
   * on your page what happened and let them ask for another call. "unknown" comes after `MachineDetectionTimeout`
   * (30 s; a long voicemail greeting with "leave-message") or 5 s of silence (a person who says nothing): tune them
   * with `params`.
   */
  machineDetection?: "hang-up" | "leave-message";
  /** Any other Create a Call parameter, as Twilio names it (`MachineDetectionTimeout`, `CallerId`, …). They win over the options above. */
  params?: Record<string, string>;
};

/**
 * Place a call that Twilio connects to `url` (your voice webhook) when answered. It rings `ringSeconds` (20) and
 * then ends as "no-answer", before most carriers' voicemail picks up; `machineDetection` catches the voicemails
 * that answer sooner. Your webhook gets Twilio's `Direction` ("outbound-api"): pass it on to `callSubject` in
 * `conversationRelayTwiml({ parameters: { direction: form.Direction } })`.
 */
export async function startCall(credentials: TwilioCredentials, call: StartCallOptions, opts?: FetchOption): Promise<{ sid: string }> {
  const ring = call.ringSeconds ?? 20;
  if (!Number.isInteger(ring) || ring < 5 || ring > 600) throw new RangeError(`ringSeconds must be a whole number of seconds from 5 to 600, not ${call.ringSeconds}`);
  const res = await twilioPost(
    credentials,
    "Calls",
    {
      To: call.to,
      From: call.from,
      Url: call.url,
      StatusCallback: call.statusCallback,
      Timeout: String(ring),
      ...(call.machineDetection && { MachineDetection: call.machineDetection === "leave-message" ? "DetectMessageEnd" : "Enable" }),
      ...(call.record && { Record: "true", RecordingChannels: "dual" }),
      ...call.params,
    },
    opts,
  );
  return { sid: res.sid };
}

/**
 * Who answered a call placed with `machineDetection`, from the form Twilio posts to your voice webhook
 * (`AnsweredBy`): "human", "machine" (any of Twilio's `machine_*`), "fax", or "unknown" (Twilio couldn't tell in
 * time, e.g. a person who said nothing). `undefined` when detection wasn't asked for, as on a call to you.
 */
export function answeredBy(params: Record<string, string | undefined> | URLSearchParams): "human" | "machine" | "fax" | "unknown" | undefined {
  const v = params instanceof URLSearchParams ? params.get("AnsweredBy") : params.AnsweredBy;
  if (!v) return undefined;
  if (v.startsWith("machine")) return "machine";
  return v === "human" || v === "fax" ? v : "unknown";
}

/**
 * What your voice webhook answers when a machine picked up: hang up, saying `message` first if you give one (with
 * `machineDetection: "leave-message"`, onto the recording). Uses Twilio's `<Say>`, in `language` and `voice`.
 */
export function machineTwiml(opts: { message?: string; language?: string; voice?: string } = {}): string {
  const attrs = [opts.language && ` language="${esc(opts.language)}"`, opts.voice && ` voice="${esc(opts.voice)}"`].filter(Boolean).join("");
  const say = opts.message ? `\n  <Say${attrs}>${esc(opts.message)}</Say>` : "";
  return `<?xml version="1.0" encoding="UTF-8"?>\n<Response>${say}\n  <Hangup />\n</Response>`;
}

// ---------------------------------------------------------------- Messages

/** The first message on the WebSocket: who is calling. */
export type RelaySetup = {
  type: "setup";
  sessionId: string;
  callSid: string;
  from: string;
  to: string;
  direction?: string;
  customParameters?: Record<string, string>;
  [key: string]: unknown;
};

export type RelayMessage =
  | RelaySetup
  /** What the caller said. With `partialPrompts`, `last: false` ones come first; `onPrompt` only gets `last: true`. */
  | { type: "prompt"; voicePrompt: string; lang?: string; last: boolean }
  /** The caller cut the agent off: `utteranceUntilInterrupt` is what they heard. */
  | { type: "interrupt"; utteranceUntilInterrupt: string; durationUntilInterruptMs?: number }
  | { type: "dtmf"; digit: string }
  /**
   * With `events`: `agentSpeaking` / `clientSpeaking` ("on" | "off"), and `tokensPlayed` with each segment of text
   * as it finishes playing. Not documented; on real calls a segment ran to the next comma, colon or sentence end
   * followed by a space ("Frase uno:", " hoy… pantalla.Frase dos:" when the tokens had no space between them), and
   * `agentSpeaking` stayed "on" across messages sent back to back. `conversationRelay()` reads a string `value` (or a
   * `text`/`tokens` field) and follows it through the text it sent.
   */
  | { type: "info"; name: string; value?: unknown; [key: string]: unknown }
  | { type: "error"; description: string };

/**
 * The subject for this caller's sessions: their number, like an SMS to them (`phoneSubject`), or the call itself
 * when the number is withheld. A withheld number can't get an SMS either: offer another way or skip the screen.
 * On a call you placed (`startCall`), it's the person called: `to`, since Twilio's `from` is then your number. It
 * knows the call is outbound from `customParameters.direction`, which your webhook sets to the `Direction` Twilio
 * posted it (`conversationRelayTwiml({ parameters: { direction } })`), or else from the setup's `direction`, which
 * Twilio documents only for calls to you.
 */
export function callSubject(setup: Pick<RelaySetup, "from" | "callSid"> & { to?: string; direction?: string; customParameters?: Record<string, string> }) {
  const outbound = /^outbound/i.test(setup.customParameters?.direction ?? setup.direction ?? "");
  const person = outbound ? setup.to : setup.from;
  return /^\+\d{6,}$/.test(person ?? "") ? phoneSubject(person!) : `call:${setup.callSid}`;
}

/**
 * What the caller heard before cutting in, as text the model can read. Twilio joins the played sentences without
 * a space ("el importe.Se lo"), and a trailing dash tells the model where it was cut: an ellipsis made models
 * apologise for a dropped line.
 */
export function heardText(utteranceUntilInterrupt: string) {
  // Also before an opening ¿ ¡ « or quote: "mucho.¿De qué" came back glued on a real call.
  const heard = utteranceUntilInterrupt.replace(/([.!?…])(?=[\p{L}¿¡«"“(])/gu, "$1 ").trim();
  return heard ? `${heard} —` : "";
}

/** Splits finished sentences off the front of `buf`: [sentences, rest]. */
function takeSentences(buf: string): [string[], string] {
  const sentences: string[] = [];
  const re = /[.!?…]+["»)]?\s+/g;
  let start = 0;
  for (let m; (m = re.exec(buf)); ) {
    const s = buf.slice(start, m.index + m[0].length).trim();
    if (s) sentences.push(s);
    start = m.index + m[0].length;
  }
  return [sentences, buf.slice(start)];
}

/** One or two words, opening punctuation allowed before them, then a comma and more of the sentence. */
const OPENER = /^([¿¡«"“(]*[\p{L}\p{N}][\p{L}\p{N}\p{M}'’-]*(?:\s+[\p{L}\p{N}][\p{L}\p{N}\p{M}'’-]*)?),\s+(?=[¿¡«"“(]*[\p{L}\p{N}])/u;
const wordsOf = (s: string) => s.split(/\s+/).map((w) => w.replace(/[^\p{L}\p{N}\p{M}'’-]/gu, "").toLowerCase()).filter(Boolean);

/**
 * The short opener a sentence starts with, and how many words its clause has after it (to the next , ; : . ! ? …), or
 * `undefined`. Not one that ends in a number ("12, 13 y 14": a list) or whose last word comes again next ("No, no te
 * hemos cobrado": joined, it reads as a double negative).
 */
function findOpener(sentence: string) {
  const m = OPENER.exec(sentence);
  if (!m) return undefined;
  const opener = wordsOf(m[1]!);
  const last = opener.at(-1)!;
  const rest = sentence.slice(m[0].length);
  const clause = wordsOf(rest.split(/[,;:.!?…]/)[0]!);
  if (/\p{N}/u.test(last) || clause[0] === last) return undefined;
  return { opener: m[1]!, clauseWords: clause.length, joined: `${m[1]} ${rest}` };
}

/** What `onOpener` reports: a turn that started with a short opener, and whether it was joined. */
export type OpenerInfo = {
  /** The opener, as the model wrote it: "Vale". */
  opener: string;
  /** Words from after the opener to the next , ; : . ! ? or …: what Twilio makes before the first audio, joined. */
  clauseWords: number;
  joined: boolean;
  /** Why not: `joinOpener` is off, or the clause has more than its `maxWords`. */
  skipped?: "off" | "long";
};

// ---------------------------------------------------------------- Relay

/** The answer to what the caller just said, streamed in as the model writes it. */
export type RelayReply = {
  /**
   * Add model output. Each finished sentence goes out at once, so the caller hears the first while the rest is
   * written; once Twilio has two that haven't played, the rest waits here (see `say`'s `preempt`).
   */
  write(text: string): void;
  /** Send what's left and end the agent's turn. */
  end(): void;
  /** What was sent so far. After an interrupt, `heard` is what the caller actually heard: keep that in your history. */
  readonly text: string;
  readonly heard: string | undefined;
  /** The caller cut in, a comment replaced the rest, or a newer reply started while this one was being written: writes are dropped. Abort your model stream. */
  readonly stopped: boolean;
};

export type ConversationRelayOptions = ConversationRelayBaseOptions & RelayPacing;

/**
 * How much of a reply the relay keeps at Twilio; the rest waits on your server, so a `say(…, { preempt: true })` can
 * go in its place. One or the other, never both. Pacing needs `tokens-played` events with text (on by default in
 * `conversationRelayTwiml`): without them all of a reply goes at once.
 */
export type RelayPacing =
  | {
      /**
       * About this much of a reply's estimated audio (ms), plus the rest of the sentence that crosses it; more when
       * the voice is slower than the estimate, which is tuned to Twilio's Spanish voice. Text to speech needs about 2 s
       * from receiving a sentence before it can play all of it: with less, Twilio says the sentence's first words and
       * then stops while it makes the rest. Default 2500.
       */
      aheadMs?: number;
      aheadSentences?: never;
    }
  | {
      aheadMs?: never;
      /**
       * This many sentences, the one playing included, whatever their length: for a voice much slower or faster than
       * the `aheadMs` estimate. At least 1. 2 never clipped a sentence's start on calls, though a comment can wait for
       * two long sentences; 1 did, by up to 1.7 s, and leaves a gap between sentences.
       */
      aheadSentences: number;
    };

export type ConversationRelayBaseOptions = {
  /** Sends one message to Twilio: `(json) => ws.send(json)`. */
  send: (json: string) => void;
  onSetup?: (setup: RelaySetup) => void;
  /** The caller finished speaking. Start a `reply()`. */
  onPrompt?: (text: string, msg: Extract<RelayMessage, { type: "prompt" }>) => void;
  /**
   * The caller cut the agent off. `heard` is `heardText(…)`, also on the stopped reply. Keep `heard` in your history
   * in place of the reply's text: it may come after your turn already saved it. Called once for the reply they cut
   * into, then once with `""` for each other reply that won't play now (queued behind it, or still being written):
   * drop their text from your history, keeping any `tool_use` blocks. A reply heard whole before the cut gets no
   * call. When they cut into a `say()`, `reply` is `undefined` (or the reply being written when nothing of ours was
   * playing), and that comment's own `onInterrupt` (`SayOptions`) gets what they heard of it. In order: this for the reply cut into, the comment's
   * hook, then this with `""` for each reply that won't play. Cut before a `say()`'s audio started (a reply heard
   * whole just before it, say), it's `("", undefined)`: nothing to correct, and the comment goes again.
   */
  onInterrupt?: (heard: string, reply: RelayReply | undefined) => void;
  /**
   * The end of `reply` will never be said: a `say(…, { preempt: true })` or `cutIn` replaced it, or a newer `reply()`
   * started while it was still being written. The caller hears only `heard` (also on the reply): what was already
   * at Twilio, whole sentences. Like `onInterrupt`, correct your history with it: it may come after your turn saved
   * the reply. It comes at once, so the next turn already reads it, though those sentences may still be playing: if
   * the caller cuts into them, `onInterrupt` follows for the same reply with what they really heard.
   */
  onPreempted?: (heard: string, reply: RelayReply) => void;
  onDtmf?: (digit: string) => void;
  onError?: (description: string) => void;
  /** Every message in and out, for logs. */
  onMessage?: (msg: RelayMessage | Record<string, unknown>, direction: "in" | "out") => void;
  /**
   * With nothing of ours playing (only audio we can't follow, like the welcome greeting, or none), how long both
   * sides must be quiet before a `say()` goes out. Behind our own reply it doesn't apply: it queues at Twilio. Default
   * 400 ms.
   */
  quietMs?: number;
  /** If speech Twilio was sent never starts (a TTS error), stop waiting for it after this long. Default 5000 ms. */
  audioTimeoutMs?: number;
  /**
   * After the caller speaks, how long a `say()` waits for their prompt, so the answer to them goes first: their
   * prompt comes about 600 ms after they stop. Once it has come, the `say()` waits for your `reply()`. Default 1500 ms.
   */
  answerWaitMs?: number;
  /**
   * Say a turn's short opener and what follows it in one go. Twilio's text to speech splits at a comma: with nothing
   * else to play, it says "Vale," at once, then goes quiet for 0.35–1.7 s (on real calls) while it makes the rest.
   * With this on, the first sentence of a message sent while nothing of ours is playing or queued at Twilio (a
   * reply's or a woken `say()`'s start) loses the comma after an opening one or two words: "Vale, veinte euros de
   * más." goes as "Vale veinte euros de más.". No gap, but the first audio comes when the clause is ready: on the
   * recorded call, 0.7–2 s later than "Vale," alone. The relay sends the sentence at the same moment either way.
   *
   * Only when the clause after the opener has at most `maxWords` words (default 10), so that wait stays short. Not
   * after an opener that ends in a number ("12, 13 y 14") or whose last word comes again next ("No, no te…").
   * Decided by word count and punctuation, not a word list: it works in languages that use the ASCII comma and
   * leaves other scripts alone, and it also joins a non-interjection ("Tu pedido, el de ayer," loses its first
   * comma). `reply.text` keeps the model's comma: keep it in your history when nothing was cut; `heard` (after an
   * interrupt or a preempt) is what was sent, without it. Default off.
   */
  joinOpener?: boolean | { maxWords?: number };
  /**
   * A turn started with a short opener: whether it was joined (`joinOpener`), and the clause's length. Called with
   * `joinOpener` off too (`skipped: "off"`), so you can log both sides of a comparison.
   */
  onOpener?: (info: OpenerInfo) => void;
};

export type SayOptions = SayBaseOptions &
  (
    | { preempt?: boolean; cutIn?: boolean; dropIfBusy?: false }
    | {
        preempt?: false;
        cutIn?: false;
        /**
         * For a line that only fits in a pause ("I see you have it open"): said only into silence, or never. If, when
         * it would go out, the agent is speaking (our reply, still playing, queued at Twilio or being written, or
         * audio we can't follow), the caller is speaking or their answer is due (they just spoke), or the last thing
         * we said was a question they haven't answered yet, it's dropped instead of queued behind them, where it would
         * land in the caller's time to answer. Otherwise it goes once both sides have been quiet for `quietMs`
         * (default 1500, not the relay's `quietMs`), and is dropped if either starts in the meantime, or if the caller
         * starts speaking after it was sent and before its audio started (Twilio drops it then). Implies `dropIfCut`.
         * Dropped, it's as `dropIfCut`: `onInterrupt("")` (take it out of your history), `onPlay(undefined)`, and the
         * `say()` resolves `false`. Trade-off: after a question nobody answers, the line is never said; after
         * anything else, a caller who takes longer than `quietMs` to start speaking hears it first. Not with
         * `preempt` or `cutIn`.
         */
        dropIfBusy: true | { quietMs?: number };
      }
  );

export type SayBaseOptions = {
  /**
   * Called once: with the time its audio started, once some of it was heard (a `tokensPlayed` reached it, it played
   * out, or the caller cut into it after hearing some); or `undefined` if Twilio didn't say within `audioTimeoutMs`.
   * Not on `agentSpeaking` alone: Twilio drops text the caller talks over, even a moment into its audio, and says
   * so with an `interrupt` of "" (UIC-159). Then the line goes again, or is dropped, and `onPlay` comes with that.
   */
  onPlay?: (at: number | undefined) => void;
  /**
   * The caller cut into this text once its audio had started: `heard` is what they heard of it (`heardText`, `""`
   * for none). Correct your history with it, as for a reply. Started means Twilio said so, or the caller's
   * utterance ends in its words (reports can be late). Cut before that, it goes again whole, with no call. After
   * the relay's `onInterrupt` for the same cut.
   */
  onInterrupt?: (heard: string) => void;
  /**
   * For a line that would be out of place later ("I see you have it open"): cut before its audio started (at Twilio,
   * or still waiting here for its moment), it's dropped instead of going after the caller's turn. Then `onInterrupt("")` (take it out of your history),
   * `onPlay(undefined)`, and the `say()` resolves `false` if it hadn't resolved yet.
   */
  dropIfCut?: boolean;
  /**
   * For a comment the next answer to the caller already covers (a woken turn's, whose events your history holds when
   * the caller's turn runs): if it hasn't been sent when a `reply()` starts, it's dropped instead of going after that
   * reply, where it would repeat what the reply said, late. Then `onInterrupt("")` (take it out of your history),
   * `onPlay(undefined)`, and the `say()` resolves `false` if it hadn't resolved yet. That holds for one Twilio dropped
   * because the caller cut in, which would otherwise go again behind the answer. Text already at Twilio plays first, as
   * always. Said into silence, with no answer due, it goes as any line. Call `reply()` before your model runs (as the
   * recipe does), so the answer is written without it.
   */
  dropIfAnswered?: boolean;
};

export type ConversationRelay = {
  /** Hand it each WebSocket message, as received. */
  receive(data: string): void;
  /**
   * Start the answer to the caller's prompt. A previous reply still being written stops (`onPreempted`); one that has
   * ended plays out first, so a follow-up after a tool call never cuts the sentence before it.
   */
  reply(): RelayReply;
  /**
   * Speak without the caller having asked: an event from the screen, a status update. Resolves when sent; `false` if
   * the call ended first. When it goes out:
   * - by default, after the agent's reply: Twilio queues it behind what it has, so it follows without a gap. With
   *   nothing of ours playing, once both sides have been quiet for `quietMs`. Never over the caller, nor before the
   *   answer to them: after they speak it waits `answerWaitMs` for their prompt and, once that comes, for `reply()`
   *   (10 s at most). Answer prompts with `reply()`, not `say()`, or that's a 10 s silence;
   * - `preempt: true`: still waits for the caller. If the agent's reply is playing, it stops the model (the reply is
   *   `stopped`; abort your stream), drops the sentences it hadn't sent and goes next. What Twilio has of it
   *   (`RelayPacing`: by default about 2.5 s of audio and the sentence that crosses it) plays whole, then this:
   *   never mid-sentence. A reply that ended but is still playing counts too.
   *   `onPreempted` says what the caller heard. Otherwise it goes as by default: a reply that hasn't started
   *   playing (the model is still writing it) or that answers something the caller says later goes first, and a
   *   second comment waits behind the first. Holding sentences back needs `tokens-played` events with text (on by
   *   default in `conversationRelayTwiml`): without them all of the reply is at Twilio, and this follows it;
   * - `cutIn: true`: like `preempt`, without waiting for a quiet moment. Twilio can't stop a sentence it has without
   *   cutting a word, so none can cut in sooner.
   *
   * If the caller cuts in before it starts playing, Twilio drops it: it goes again once they're done (or not at all,
   * with `dropIfCut`, nor once they've been answered, with `dropIfAnswered`). With `dropIfBusy` it's never queued behind anyone: only said into silence.
   */
  say(text: string, opts?: SayOptions): Promise<boolean>;
  /** End the ConversationRelay session. `handoffData` reaches your `<Connect action>` URL (a handoff to a person). */
  end(handoffData?: Record<string, unknown>): void;
  /** Call this when the WebSocket closes: pending `say()`s resolve `false`. */
  close(): void;
  readonly setup: RelaySetup | undefined;
  readonly callerSpeaking: boolean;
  readonly agentSpeaking: boolean;
};

/**
 * Turn-taking for one call. Transport-agnostic: you own the WebSocket.
 *
 * ```ts
 * wss.on("connection", (ws) => {
 *   const relay = conversationRelay({
 *     send: (json) => ws.send(json),
 *     onPrompt: async (text) => {
 *       const reply = relay.reply();
 *       for await (const delta of model.stream(text)) reply.write(delta);
 *       reply.end();
 *     },
 *   });
 *   ws.on("message", (data) => relay.receive(String(data)));
 *   ws.on("close", () => relay.close());
 * });
 * ```
 */
export function conversationRelay(opts: ConversationRelayOptions): ConversationRelay {
  const quietMs = opts.quietMs ?? 400;
  const answerWaitMs = opts.answerWaitMs ?? 1500;
  const audioTimeoutMs = opts.audioTimeoutMs ?? 5000;
  /**
   * About 2.5 s of a reply's audio at Twilio; the rest waits here. Twilio can't replace part of a message at a sentence
   * end (a `preemptible` one is cut within ~120 ms, mid-word), so nothing is preemptible: a comment queues behind what
   * Twilio has, and holding the rest here keeps that short. Less clipped sentence onsets on a call: text to speech
   * needs about 2 s from receiving a sentence before it can play all of it.
   */
  const AHEAD_MS = 2500;
  // Read once: a relay paces one way for the whole call.
  const aheadSentences = opts.aheadSentences;
  const aheadMs = opts.aheadMs ?? AHEAD_MS;
  if (aheadSentences !== undefined && !(aheadSentences >= 1)) throw new RangeError("aheadSentences must be at least 1");
  if (!(Number.isFinite(aheadMs) && aheadMs >= 0)) throw new RangeError("aheadMs must be a finite number of ms, 0 or more");
  if (aheadSentences !== undefined && opts.aheadMs !== undefined) throw new TypeError("aheadMs and aheadSentences: pass one");
  const maxOpenerClause = (typeof opts.joinOpener === "object" ? opts.joinOpener.maxWords : undefined) ?? 10;
  /** Twilio's Spanish voice on calls, a little fast so the estimate errs towards sending early. */
  const speechMs = (text: string) =>
    [...text].filter((c) => WORD.test(c)).length * 55 + (text.match(/[,:;]["»)]?\s/g) ?? []).length * 400;
  const GAP_MS = 400;
  /** How soon after the caller starts an `agentSpeaking` off may be their cut: Twilio's `interrupt` follows in 1-3 ms. */
  const CUT_MS = 100;
  /**
   * For when reports stall: slower than Twilio speaks, so the estimate stays behind the audio. On a real call Spanish
   * ran 50–70 ms a letter, with pauses of about 0.4 s at a colon, 1.8 s at a comma and 1.2 s after a sentence.
   */
  const MS_PER_LETTER = 80;
  const PAUSE_MS = 1300;
  /**
   * How long after its audio ends a `tokensPlayed` report usually comes: 0.4 s and 1.4 s on the paced call. Twilio
   * sends no time with it, so pacing takes its audio to have ended this long before the report. It's an estimate:
   * with the least lag seen, a report 0.4–1.4 s late puts it at most about 1 s behind the audio (1.4 s without), and
   * more would send early on the paced call, where a comment would wait behind one more sentence. A report that comes
   * before its audio ends (one did on call A) puts it ahead, as it did before.
   */
  const REPORT_LAG_MS = 400;

  type Reply = RelayReply & { stop(heard?: string): void; setHeard(heard: string): void; open: boolean };
  /**
   * Something to say, in order: a reply or a `say()`, one Twilio message each. `held`: its sentences not sent yet.
   * `closed`: no more will come (the model finished, or it was stopped).
   */
  type Line = {
    owner?: Reply;
    said?: string;
    held: string[];
    closed: boolean;
    /** Goes as soon as it can, without waiting for a quiet moment (`cutIn`). */
    urgent?: boolean;
    msg?: Msg;
    done?: (sent: boolean) => void;
    onPlay?: (at: number | undefined) => void;
    onInterrupt?: (heard: string) => void;
    dropIfCut?: boolean;
    dropIfAnswered?: boolean;
    /** `dropIfBusy`: how long both sides must have been quiet. Dropped instead of waiting for anyone. */
    quietMs?: number;
  };
  /** A message sent: its text as Twilio joins it, where each sentence ends, and how far its audio has been reported. */
  type Msg = {
    line: Line;
    text: string;
    ends: number[];
    /** When each sentence was sent. */
    sentAts: number[];
    /** When the last report for it came. */
    reportAt?: number;
    /** About when each sentence started playing: when a report or the audio showed the one before it had ended. */
    startAts: (number | undefined)[];
    /** When its audio started, for `onPlay`: once it's known that some of it was heard. */
    beganAt?: number;
    /** How far Twilio's reports say it has played. Reports are matched from here. */
    pos: number;
    /** Where the last report for it began. */
    reportedFrom?: number;
    /** How far a stall estimate says it has played: only for pacing, never for matching. */
    est: number;
    sentAt: number;
    started: boolean;
    timer?: ReturnType<typeof setTimeout>;
  };

  let setup: RelaySetup | undefined;
  let callerSpeaking = false;
  /** When `clientSpeaking` and `agentSpeaking` last went on. */
  let callerOnAt = -Infinity;
  let agentOnAt = -Infinity;
  let cutTimer: ReturnType<typeof setTimeout> | undefined;
  let agentSpeaking = false;
  let quietSince = Date.now();
  /**
   * Until when a `say()` not yet sent waits for the answer to the caller: while they speak, `answerWaitMs` after
   * (their prompt comes then), and once it has, until `reply()` (10 s at most, if the app never answers).
   */
  let answerDue = 0;
  let promptPending = false;
  let current: Reply | undefined;
  let lines: Line[] = [];
  /** Messages whose audio hasn't been seen to finish, oldest first. */
  let msgs: Msg[] = [];
  /** The last message that left `msgs` played in full: an interrupt's utterance may end in it. */
  let playedOut: Msg | undefined;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let closed = false;
  /** Twilio sends `tokensPlayed` with text on this call: we can follow its audio, so we can pace what we send. */
  let segmentsSeen = false;
  /** When the last `tokensPlayed` arrived: about when the segment it reports ended. */
  let lastSegmentAt = 0;
  /**
   * The last sentence we sent ended in a question and the caller hasn't spoken since: the silence after it is theirs
   * to answer, however long they take (`dropIfBusy`).
   */
  let asked = false;
  /** The oldest message with audio still to play (Twilio plays it next), and since when it is. */
  let front: Msg | undefined;
  let frontSince = 0;
  /** `agentSpeaking` went off while the caller spoke: an `interrupt` may be next (UIC-149). */
  let offPending = false;

  const out = (msg: Record<string, unknown>) => {
    if (closed) return;
    opts.onMessage?.(msg, "out");
    opts.send(JSON.stringify(msg));
  };

  function sendSentence(l: Line, sentence: string) {
    let start = false;
    if (!l.msg) {
      // A turn's start: Twilio has nothing to play while it makes this sentence.
      start = !agentSpeaking && unplayed() === 0;
      // An interrupt's utterance covers only what Twilio has played since it last had nothing.
      if (start) playedOut = undefined;
      l.msg = { line: l, text: "", ends: [], sentAts: [], startAts: [], pos: 0, est: 0, sentAt: Date.now(), started: false };
      msgs.push(l.msg);
    }
    const found = start ? findOpener(sentence) : undefined;
    if (found) {
      const skipped = !opts.joinOpener ? "off" : found.clauseWords > maxOpenerClause ? "long" : undefined;
      if (!skipped) sentence = found.joined;
      opts.onOpener?.({ opener: found.opener, clauseWords: found.clauseWords, joined: !skipped, ...(skipped && { skipped }) });
    }
    // With the space, Twilio's audio splits at the sentence end: "pantalla.Frase dos:" played as one segment.
    const token = sentence + " ";
    l.msg.text += token.normalize("NFC");
    l.msg.ends.push(l.msg.text.trimEnd().length);
    l.msg.sentAts.push(Date.now());
    out({ type: "text", token, last: false, interruptible: true, preemptible: false });
    asked = /\?["»)']*$/.test(sentence.trimEnd());
    atFront();
  }

  /**
   * The message Twilio plays next. A message queued behind ours can wait many seconds, so its `audioTimeoutMs`
   * counts from when it got to the front, not from when it was sent.
   */
  function atFront() {
    const m = msgs.find((x) => x.ends.some((e) => e > x.pos));
    if (m !== front) {
      front = m;
      frontSince = Date.now();
      if (m && !m.started && m.line.onPlay && !m.timer) m.timer = setTimeout(() => notify(m.line), audioTimeoutMs);
    }
    return m;
  }

  /** Calls a line's `onPlay`, once: with when its audio started once some of it was heard, or `undefined` if none was. */
  function notify(l: Line, at?: number) {
    clearTimeout(l.msg?.timer);
    const onPlay = l.onPlay;
    l.onPlay = undefined;
    onPlay?.(at);
  }
  /** A `dropIfCut` line the caller cut into before it played: never said, and never again. */
  function drop(l: Line, queued = lines.includes(l)) {
    if (queued) l.done?.(false);
    l.onInterrupt?.("");
    notify(l);
  }
  /**
   * Its audio started at `at`. `heard`: something of it reached the caller (a report, or the audio ran its course),
   * so `onPlay` gets the start. `agentSpeaking` on alone isn't that: Twilio drops what it had when the caller speaks,
   * with an `interrupt` of "" if none of it was heard (214 ms in, on a real call: UIC-159).
   */
  function begin(m: Msg, at: number, heard = true) {
    if (!m.started) {
      m.started = true;
      m.startAts[0] ??= at;
      m.beganAt = at;
      // Its audio did start: `onPlay` waits for it to be heard, not for `audioTimeoutMs`.
      clearTimeout(m.timer);
    }
    if (heard) notify(m.line, m.beganAt);
  }

  /** Sentences sent that haven't finished playing. Speech that never started within `audioTimeoutMs` doesn't count. */
  function unplayed() {
    for (let f = atFront(); f && !f.started && Date.now() - frontSince > audioTimeoutMs; f = atFront()) {
      f.pos = f.text.length;
    }
    let n = 0;
    for (const m of msgs) n += m.ends.filter((e) => e > Math.max(m.pos, m.est)).length;
    return n;
  }

  /**
   * When the audio at Twilio is estimated to end. The sentence playing counts from the last report
   * inside it, or from when it started; each one after it follows a short gap, or starts once it has been made.
   * Reports come 0.4–1.4 s after their audio, so they count from `REPORT_LAG_MS` before they came: this runs up to
   * 1 s late (or ahead, after a report that came before its audio ended), and Twilio has that much less than `aheadMs` left when the next sentence goes. `speechMs` estimating
   * fast (0.4 s at a comma, against up to 1.8 s on calls) makes up for it.
   */
  function queuedUntil(): number | undefined {
    let end: number | undefined;
    for (const m of msgs) {
      m.ends.forEach((e, i) => {
        const start = i ? m.ends[i - 1]! : 0;
        if (e <= Math.max(m.pos, m.est)) return;
        const inside = end === undefined && m.pos > start && m.reportAt !== undefined;
        const begin =
          end !== undefined ? Math.max(end + GAP_MS, m.sentAts[i]! + 400)
          : inside ? m.reportAt!
          : (m.startAts[i] ?? m.sentAts[i]! + 400);
        // From a report that ended at a comma, the pause after it is still to come.
        end = begin + speechMs(m.text.slice(inside ? m.pos - 1 : start, e) + " ");
      });
    }
    return end;
  }

  /**
   * Reports can stall for seconds and then come batched (7 s on a real call). Rather than let Twilio run out, the
   * oldest sentence not reported counts as played once it surely has: timed from the last report, over everything
   * from where that report began (a report can come before its audio ends), at `MS_PER_LETTER` a letter,
   * `PAUSE_MS` at each comma, colon or sentence end, and a second more. It only lets the next sentence go: reports
   * are still matched from where they left off, so the next one puts pacing back on the real audio.
   */
  function stalled() {
    const f = atFront();
    const m = msgs.find((x) => x.ends.some((e) => e > Math.max(x.pos, x.est)));
    if (!f || !m) return;
    const k = m.ends.findIndex((e) => e > Math.max(m.pos, m.est));
    // Everything between the start of the last report (or the first sentence not reported) and the end of sentence k.
    const kf = f.ends.findIndex((e) => e > f.pos);
    // A report that ended a sentence: count from there, or that sentence counts twice.
    const reported = f.reportedFrom !== undefined && !f.ends.includes(f.pos);
    let text = "";
    for (const x of msgs.slice(msgs.indexOf(f), msgs.indexOf(m) + 1)) {
      const from = x === f ? (reported ? f.reportedFrom! : f.pos) : 0;
      text += x.text.slice(from, x === m ? m.ends[k] : undefined) + " ";
    }
    const letters = [...text].filter((c) => WORD.test(c)).length;
    const pauses = (text.match(/[,:;.!?…]["»)]?\s/g) ?? []).length;
    const from = reported ? lastSegmentAt : Math.max(lastSegmentAt, f.sentAts[kf]! + 400);
    let at = from + letters * MS_PER_LETTER + pauses * PAUSE_MS + 1000;
    // Speech that never starts (a TTS error): unplayed() lets it go after audioTimeoutMs.
    if (!f.started) at = Math.min(at, frontSince + audioTimeoutMs + 1);
    timer = setTimeout(() => {
      m.est = Math.max(m.est, m.ends[k]!);
      pump();
    }, at - Date.now());
  }

  /** `dropIfBusy` lines not sent yet, when someone is speaking or about to: their pause is gone, so they never go. */
  function dropBusy() {
    const busy = lines.filter(
      (l, i) =>
        l.quietMs !== undefined && !l.msg && (i > 0 || asked || callerSpeaking || agentSpeaking || Date.now() < answerDue || unplayed() > 0),
    );
    if (!busy.length) return;
    // Out of the queue first: an `onInterrupt` that calls `say()` pumps again, and must not find them.
    lines = lines.filter((l) => !busy.includes(l));
    for (const l of busy) drop(l, true);
  }

  /** Sends what can go now, in order; sets a timer when only time will tell. */
  function pump() {
    clearTimeout(timer);
    timer = undefined;
    dropBusy();
    while (!closed && lines.length) {
      const l = lines[0]!;
      // Twilio drops text sent while the caller speaks.
      if (callerSpeaking) return;
      const waiting = unplayed();
      if (l.held.length) {
        if (!l.msg && l.said !== undefined && !l.urgent && Date.now() < answerDue) {
          if (answerDue !== Infinity) timer = setTimeout(pump, answerDue - Date.now());
          return;
        }
        if (!l.msg && l.said !== undefined && !l.urgent && !waiting) {
          // Something nobody asked for, with none of ours playing: only after a quiet moment, never over unknown audio.
          if (agentSpeaking) return;
          const wait = quietSince + (l.quietMs ?? quietMs) - Date.now();
          if (wait > 0) return void (timer = setTimeout(pump, wait));
        }
        // Only replies wait their turn: a comment may drop what one hasn't sent, never what a say() hasn't.
        if (l.owner && segmentsSeen) {
          if (aheadSentences !== undefined) {
            if (waiting >= aheadSentences) return void stalled();
          } else {
            const left = (queuedUntil() ?? 0) - Date.now();
            if (left >= aheadMs) return void (timer = setTimeout(pump, left - aheadMs + 1));
          }
        }
        sendSentence(l, l.held.shift()!);
        continue;
      }
      if (!l.closed) return; // the model is still writing
      if (l.msg) out({ type: "text", token: "", last: true, interruptible: true, preemptible: false });
      lines.shift();
      l.done?.(true);
      if (!l.msg) notify(l);
    }
  }

  const quiet = () => {
    quietSince = Date.now();
    pump();
  };

  /**
   * A `tokensPlayed` report: the segment that just finished, as Twilio cut it ("Frase uno:", " hoy… pantalla.Frase
   * dos:", or one cut short with no period). Compared on letters and digits only, from where each message is.
   */
  function played(segment: string) {
    const now = Date.now();
    // About when the segment's audio ended, for pacing; the report came later.
    const heardAt = now - REPORT_LAG_MS;
    // One character at a time, as advance() reads our text: "İ" and a final "Σ" lowercase differently in a string.
    const words = [...segment.normalize("NFC")].filter((c) => WORD.test(c)).map((c) => c.toLowerCase());
    const endsInMark = /[^\p{L}\p{N}\s]\s*$/u.test(segment);
    // Two clocks: `lastSegmentAt` is when reports arrive (stall estimates and `onPlay` times count from it, as before);
    // `reportAt` and `startAts` below are when the audio is estimated to have ended, for `queuedUntil()`.
    const at = lastSegmentAt;
    lastSegmentAt = now;
    if (!words.length) return;
    segmentsSeen = true;
    const k = msgs.findIndex((m) => advance(m, words, endsInMark) !== undefined);
    if (k < 0) return; // not ours: the welcome greeting
    // Older messages are over, whatever we missed of them.
    for (const old of msgs.splice(0, k)) {
      old.pos = old.text.length;
      begin(old, at || old.sentAt);
      playedOut = old;
    }
    let rest = words;
    while (rest.length && msgs.length) {
      const m = msgs[0]!;
      const step = advance(m, rest, endsInMark);
      if (!step) break;
      // A report comes when its segment ends: this one started when the one before it ended, or when it was sent.
      begin(m, Math.max(m.sentAt, at || m.sentAt));
      m.reportedFrom = m.pos;
      m.pos = step.end;
      m.reportAt = Math.max(heardAt, m.sentAt + 400);
      // The sentences after the last one this report finished started when its audio ended, but not before they could
      // play: sent, plus the 400 ms `queuedUntil()` gives text to speech everywhere else.
      m.ends.forEach((e, i) => e <= m.pos && i + 1 < m.ends.length && (m.startAts[i + 1] ??= Math.max(heardAt, m.sentAts[i + 1]! + 400)));
      rest = rest.slice(step.used);
      if (lines.includes(m.line) || WORD.test(m.text.slice(m.pos))) break;
      playedOut = msgs.shift();
      // The next message, already at Twilio, follows without a gap.
      if (msgs[0]) (msgs[0].startAts[0] ??= Math.max(heardAt, msgs[0].sentAt + 400)), begin(msgs[0], now, false);
    }
    pump();
  }

  /** Twilio played all it had (`agentSpeaking` off). */
  function playedAll() {
    offPending = false;
    for (const m of msgs) if (m.started) (m.pos = m.text.length), notify(m.line, m.beganAt);
    const left: Msg[] = [];
    for (const m of msgs) {
      if (!m.started || lines.includes(m.line)) left.push(m);
      else playedOut = m;
    }
    msgs = left;
    quiet();
  }

  const sentences = (s: string) => {
    const [done, rest] = takeSentences(s + " ");
    return [...done, rest.trim()].filter(Boolean);
  };

  const relay: ConversationRelay = {
    receive(data) {
      let msg: RelayMessage;
      try {
        msg = JSON.parse(data);
      } catch {
        return;
      }
      opts.onMessage?.(msg, "in");
      // An `agentSpeaking` off while the caller spoke, with no `interrupt` after it: Twilio did play all it had. A
      // late `tokensPlayed` in between doesn't tell (reports come up to 1.4 s after their audio).
      const report = msg.type === "info" && msg.name === "tokensPlayed";
      if (offPending && msg.type !== "interrupt" && !report) playedAll();
      if (!report) offPending = false;
      switch (msg.type) {
        case "setup":
          setup = msg;
          opts.onSetup?.(msg);
          break;
        case "prompt":
          if (msg.last) {
            promptPending = true;
            answerDue = Date.now() + 10_000;
            opts.onPrompt?.(msg.voicePrompt, msg);
          }
          break;
        case "interrupt": {
          // Twilio drops everything it had. The message the caller cut into is the one the utterance ends in: reports
          // come late, so the oldest one may have finished playing without our knowing.
          const into = cutInto(msgs, msg.utteranceUntilInterrupt ?? "", playedOut, msg.durationUntilInterruptMs);
          playedOut = undefined;
          const heard = heardText(into?.heard ?? msg.utteranceUntilInterrupt ?? "");
          // With nothing of ours at Twilio, the reply still here (being written, or held), not one that played out.
          const reply = into ? into.msg.line.owner : lines.find((l) => l.owner === current)?.owner;
          const gone = msgs;
          const upTo = into ? gone.slice(0, gone.indexOf(into.msg) + 1) : [];
          // The utterance ends in its text: its audio had started, and what came before it played whole, though their
          // reports are late. A comment heard in part isn't said again.
          if (into?.matched) for (const m of upTo) if (!m.started) (m.started = true), (m.beganAt ??= m.startAts[0] ?? m.sentAt);
          // Nothing of it was heard: though we took its audio to follow the one before, it hadn't started.
          if (into?.none) into.msg.started = false;
          // After the one cut into, a message no report reached was never heard, though we took it to follow.
          for (const m of gone) if (!upTo.includes(m) && m.reportAt === undefined) m.started = false;
          // Replies after the one cut into (at Twilio, or still here, being written or not) won't play at all. Those up
          // to it were heard whole, and so was a `current` that played out: its line has left `lines`.
          const lost = new Set<Reply>();
          for (const r of [...gone.map((m) => m.line.owner), ...lines.map((l) => l.owner)]) {
            if (r && r !== reply && !upTo.some((m) => m.line.owner === r)) lost.add(r);
          }
          // A comment whose audio had started: what they heard of it.
          const comment = into && into.msg.line.said !== undefined && into.msg.started ? into.msg.line : undefined;
          msgs = [];
          agentSpeaking = false;
          front = undefined;
          // Replies are over. A say() whose audio hadn't started goes again, whole, first, when there's a moment.
          const again: Line[] = [];
          for (const m of gone) {
            const l = m.line;
            if (l.said === undefined || m.started) notify(l, m.started ? m.beganAt : undefined);
            else if (l.dropIfCut) {
              clearTimeout(m.timer);
              drop(l);
            } else {
              clearTimeout(m.timer);
              again.push({
                said: l.said,
                held: sentences(l.said),
                closed: true,
                done: lines.includes(l) ? l.done : undefined,
                onPlay: l.onPlay,
                onInterrupt: l.onInterrupt,
                dropIfAnswered: l.dropIfAnswered,
              });
            }
          }
          // A `dropIfCut` line still here (waiting for its moment) is cut too: it would follow the caller's answer.
          lines = [...again, ...lines.filter((l) => !l.owner && !l.msg && !(l.dropIfCut && (drop(l), true)))];
          if (reply?.stopped) reply.setHeard(heard);
          else reply?.stop(heard);
          for (const r of lost) r.stopped ? r.setHeard("") : r.stop("");
          opts.onInterrupt?.(heard, reply);
          comment?.onInterrupt?.(heard);
          for (const r of lost) opts.onInterrupt?.("", r);
          break;
        }
        case "dtmf":
          opts.onDtmf?.(msg.digit);
          break;
        case "error":
          opts.onError?.(msg.description);
          break;
        case "info": {
          const on = msg.value === "on";
          if (msg.name === "clientSpeaking") {
            callerSpeaking = on;
            if (on) callerOnAt = Date.now();
            answerDue = on ? Infinity : Date.now() + (promptPending ? 10_000 : answerWaitMs);
            if (!on) quiet();
            else {
              asked = false;
              // Twilio drops text it hasn't started saying when the caller speaks: a `dropIfBusy` line sent at the end
              // of its pause is gone, not heard. Real calls then got an `interrupt` of "" (UIC-159); this doesn't wait
              // for it.
              const unheard = msgs.filter((m) => m.line.quietMs !== undefined && !m.started);
              if (unheard.length) {
                msgs = msgs.filter((m) => !unheard.includes(m));
                front = undefined;
                for (const m of unheard) clearTimeout(m.timer), drop(m.line, false);
              }
              dropBusy();
            }
          } else if (msg.name === "agentSpeaking") {
            agentSpeaking = on;
            if (on) {
              agentOnAt = Date.now();
              dropBusy();
              // Now we know when it started, which times the next.
              if (msgs[0]) begin(msgs[0], Date.now(), false), pump();
            } else if (callerSpeaking || (callerOnAt >= agentOnAt && Date.now() - callerOnAt < CUT_MS)) {
              // The caller cut in: on real calls Twilio stops the audio, says so, then sends `interrupt` 1-3 ms later.
              // Taking it as played out would leave the interrupt nothing to cut. The next message decides. A short
              // word over our audio can come as `clientSpeaking` on and off in the same ms, before this (UIC-159): it
              // counts too, and with nothing else coming, it played out.
              offPending = true;
              // Not seen on calls: the caller's off before the interrupt. Then it's taken as played out, as before.
              clearTimeout(cutTimer);
              if (!callerSpeaking) cutTimer = setTimeout(() => offPending && !closed && playedAll(), CUT_MS);
            } else playedAll();
          } else if (msg.name === "tokensPlayed") {
            const v = msg.value as unknown;
            const t =
              typeof v === "string" ? v
              : v && typeof v === "object" ? ((v as Record<string, unknown>).text ?? (v as Record<string, unknown>).tokens)
              : (msg.text ?? msg.tokens);
            if (typeof t === "string") played(t);
          }
          break;
        }
      }
    },

    reply() {
      promptPending = false;
      answerDue = 0;
      // A reply still being written stops; one that has ended plays out first.
      if (current?.open) current.stop();
      let written = "";
      let buf = "";
      let heard: string | undefined;
      let stopped = false;
      const line: Line = { held: [], closed: false };
      const r: Reply = {
        open: true,
        get text() {
          return written;
        },
        get heard() {
          return heard;
        },
        get stopped() {
          return stopped;
        },
        write(delta: string) {
          if (stopped || !r.open) return;
          const [done, rest] = takeSentences(buf + delta);
          buf = rest;
          for (const s of done) {
            written += (written ? " " : "") + s;
            line.held.push(s);
          }
          pump();
        },
        end() {
          if (stopped || !r.open) return;
          r.open = false;
          const rest = buf.trim();
          if (rest) {
            written += (written ? " " : "") + rest;
            line.held.push(rest);
          }
          line.closed = true;
          pump();
        },
        stop(h?: string) {
          if (stopped) return;
          stopped = true;
          const cut = r.open || line.held.length > 0;
          r.open = false;
          line.held = [];
          line.closed = true;
          if (current === r) current = undefined;
          if (h !== undefined) heard = h;
          else if (cut && !closed) {
            // What Twilio has of it plays; what was still here never will.
            heard = heardText(line.msg?.text.trim() ?? "");
            opts.onPreempted?.(heard, r);
          }
          pump();
        },
        setHeard(h: string) {
          heard = h;
        },
      };
      line.owner = r;
      current = r;
      // Comments not sent yet that this answer covers: after it they'd repeat it, late (UIC-158).
      const answered = lines.filter((l) => l.dropIfAnswered && !l.msg);
      if (answered.length) {
        lines = lines.filter((l) => !answered.includes(l));
        for (const l of answered) drop(l, true);
      }
      // The answer to the caller goes before comments still waiting for their moment.
      const i = lines.findIndex((l) => l.said !== undefined && !l.msg && !l.urgent);
      lines.splice(i < 0 ? lines.length : i, 0, line);
      return r;
    },

    say(s, sayOpts = {}) {
      if (sayOpts.dropIfBusy && (sayOpts.preempt || sayOpts.cutIn)) throw new TypeError("dropIfBusy: not with preempt or cutIn");
      if (closed) return Promise.resolve(false);
      return new Promise((done) => {
        // The reply playing: the newest one, or one that ended and still has sentences here (a newer reply, not
        // playing yet, goes first, as by default).
        const playing = lines.find((l) => l.owner && l.msg?.started)?.owner;
        // In place of what it hasn't sent yet: Twilio plays what it has, then this.
        if (sayOpts.preempt && segmentsSeen && playing) playing.stop();
        if (sayOpts.cutIn) playing?.stop(), current?.stop();
        const line: Line = {
          said: s,
          held: sentences(s),
          closed: true,
          urgent: sayOpts.cutIn,
          done,
          onPlay: sayOpts.onPlay,
          onInterrupt: sayOpts.onInterrupt,
          // Cut before it played, its pause is gone too.
          dropIfCut: sayOpts.dropIfCut || !!sayOpts.dropIfBusy,
          dropIfAnswered: sayOpts.dropIfAnswered,
          quietMs: sayOpts.dropIfBusy ? ((typeof sayOpts.dropIfBusy === "object" ? sayOpts.dropIfBusy.quietMs : undefined) ?? BUSY_QUIET_MS) : undefined,
        };
        if (sayOpts.cutIn) {
          const i = lines.findIndex((l) => !l.msg);
          lines.splice(i < 0 ? lines.length : i, 0, line);
        } else lines.push(line);
        pump();
      });
    },

    end(handoffData) {
      out({ type: "end", ...(handoffData && { handoffData: JSON.stringify(handoffData) }) });
    },

    close() {
      closed = true;
      clearTimeout(timer);
      current?.stop();
      for (const l of lines.splice(0)) {
        l.done?.(false);
        notify(l);
      }
      for (const m of msgs) notify(m.line, m.started ? m.beganAt : undefined);
    },

    get setup() {
      return setup;
    },
    get callerSpeaking() {
      return callerSpeaking;
    },
    get agentSpeaking() {
      return agentSpeaking;
    },
  };
  return relay;
}

const WORD = /[\p{L}\p{N}]/u;
/**
 * `dropIfBusy`'s default pause: a moment for the caller to answer something that wasn't a question. Not the relay's
 * `quietMs`, which is only how long a `say()` waits to avoid talking over unknown audio.
 */
const BUSY_QUIET_MS = 1500;

/** Letters and digits of `s`, lowercased one at a time, with the index in `s` where each one is. */
function lettersOf(s: string) {
  let text = "";
  const at: number[] = [];
  for (let i = 0; i < s.length; ) {
    const c = String.fromCodePoint(s.codePointAt(i)!);
    if (WORD.test(c)) {
      text += c.toLowerCase();
      at.push(i);
    }
    i += c.length;
  }
  return { text, at };
}

/**
 * Which message an interrupt cut into, and what the caller heard of it: the newest one whose text holds the end
 * of `utterance` (Twilio's `utteranceUntilInterrupt`, maybe cut mid-word). If it also holds the end of an older
 * message, that part was heard whole and is left out. `matched`: found by its text, not the oldest by default.
 * `none`: nothing of it was heard (`heard` is ""), only ever for a message no `tokensPlayed` has reached: the
 * utterance ends where an earlier message ends (one whose late reports kept it listed, or one already gone), so its
 * audio hadn't started, though we took it to follow without a gap; or the utterance is empty while Twilio was
 * playing (`cutMs`, its `durationUntilInterruptMs`): cut before a word of it. `gone`: the last message that left the list played
 * in full; it is returned when the utterance ends inside it (reported whole before its audio ended).
 */
function cutInto<M extends { text: string; reportAt?: number }>(
  msgs: M[],
  utterance: string,
  gone?: M,
  cutMs?: number,
): { msg: M; heard?: string; matched: boolean; none?: boolean } | undefined {
  const text = utterance.normalize("NFC");
  const u = lettersOf(text);
  // What the caller heard of m: from where m begins in the utterance (the longest end of it that m begins with, at
  // the start of a word: "final" doesn't end in "l" of "La"). Earlier messages, gone from the list, may be in it.
  const wordStart = (i: number) => !i || !/[\p{L}\p{N}]$/u.test(text.slice(0, u.at[i]));
  const of = (m: M, matched = true) => {
    const own = lettersOf(m.text).text;
    let from = 0;
    while (from < u.text.length && !(own.startsWith(u.text.slice(from)) && wordStart(from))) from++;
    return { msg: m, heard: from > 0 && from < u.text.length ? text.slice(u.at[from]) : undefined, matched };
  };
  const unreported = (m: M | undefined) => m && m.reportAt === undefined;
  const nothingOf = (m: M) => ({ msg: m, heard: "", matched: true, none: true });
  // The utterance ends with all of msgs[k], at a word start ("Vale." isn't the end of "…equivale").
  const endsIn = (k: number) => {
    const own = lettersOf(msgs[k]!.text).text;
    return !!own && u.text.endsWith(own) && wordStart(u.text.length - own.length);
  };
  // The utterance ends with the message that left the list, and not with it then all of the next: the cut came before
  // the next, though it may repeat that end ("Hola. Te llamo luego." then "Te llamo luego.", "Vale." twice). A
  // message a report reached had started: it is matched below. Text alone can't tell this from the next's first
  // sentence played with its report late ("Vale." then "Vale. Te digo algo.", cut at "Vale.Vale."): as for
  // messages still listed, the one with no report is taken as not heard.
  if (gone && unreported(msgs[0])) {
    const g = lettersOf(gone.text).text;
    const both = g + lettersOf(msgs[0]!.text).text;
    const endsWith = (s: string) => u.text.endsWith(s) && wordStart(u.text.length - s.length);
    if (g && endsWith(g) && !endsWith(both)) return nothingOf(msgs[0]!);
    // The utterance ends inside it, not after a whole copy of it: its report came before its audio ended ("Hola. Te
    // llamo luego." reported, cut at "Hola.Te llamo lue"), and the next, with no report, hadn't started. Only when that
    // explains more of the utterance than the next one's start does ("Hola" of "Hola, ¿me oyes?" may be all Twilio
    // played since it was idle; in "…Perfecto, sí", "sí" is by chance the start of "Sí. Gracias.").
    let from: number | undefined;
    for (let i = 0; g && i < u.text.length; i++) {
      if (!g.startsWith(u.text.slice(i)) || !wordStart(i)) continue;
      if (u.text.slice(0, i).endsWith(g)) {
        from = undefined;
        break;
      }
      from ??= i;
    }
    const next = lettersOf(msgs[0]!.text).text;
    let nextFrom = 0;
    while (nextFrom < u.text.length && !(next.startsWith(u.text.slice(nextFrom)) && wordStart(nextFrom))) nextFrom++;
    if (from !== undefined && from < nextFrom) {
      return { msg: gone, heard: text.slice(u.at[from]), matched: true };
    }
  }
  for (let len = Math.min(12, u.text.length); len >= 4; len--) {
    const tail = u.text.slice(-len);
    for (let k = msgs.length - 1; k >= 0; k--) {
      if (!lettersOf(msgs[k]!.text).text.includes(tail)) continue;
      // Heard to its very end, with the next one at Twilio and not reported: the cut came before the next.
      if (unreported(msgs[k + 1]) && endsIn(k)) return nothingOf(msgs[k + 1]!);
      // The same when the next repeats its end ("Hola. Te llamo luego." then "Te llamo luego."): text alone can't
      // tell, and the one with no report is taken as not heard, so the history doesn't say it twice.
      if (k > 0 && unreported(msgs[k]) && endsIn(k - 1)) return nothingOf(msgs[k]!);
      return of(msgs[k]!);
    }
  }
  // Too little of the last message to tell ("…Tres.La"): the end of one message, then the start of the next.
  for (let k = msgs.length - 1; k > 0; k--) {
    const own = lettersOf(msgs[k]!.text).text;
    const before = lettersOf(msgs[k - 1]!.text).text.slice(-4);
    for (let n = Math.min(own.length, u.text.length - 1); n >= 1; n--) {
      if (before && u.text.endsWith(own.slice(0, n)) && u.text.slice(0, -n).endsWith(before)) return of(msgs[k]!);
    }
  }
  // Nothing matched (an empty utterance, or audio we can't follow): the oldest, maybe not started. If no report has
  // reached it and the utterance doesn't reach it either (a reply that played out and left the list before it),
  // nothing of it was heard.
  if (!msgs[0]) return undefined;
  // Twilio was playing (`cutMs`) but says none of it was heard, and no report reached the oldest: dropped before the
  // caller heard a word, though its audio had started (151 and 214 ms in, on real calls: UIC-159). With nothing
  // playing (0 ms), what had played out did play.
  if (!u.text && cutMs && unreported(msgs[0])) return { ...nothingOf(msgs[0]), matched: false };
  const oldest = of(msgs[0], false);
  return u.text && oldest.heard === undefined && unreported(msgs[0]) && !lettersOf(msgs[0].text).text.startsWith(u.text)
    ? { ...nothingOf(msgs[0]), matched: false }
    : oldest;
}

/**
 * Follows a played segment's letters and digits (`words`) through a message from where it is. `end`: the position
 * after them (and after the punctuation the segment ended in); `used`: how many it took, all of them unless the
 * message ran out first. Undefined if the segment isn't what comes next in it.
 */
function advance(m: { text: string; pos: number }, words: string[], endsInMark: boolean) {
  const t = m.text;
  let i = m.pos;
  let n = 0;
  // By code point, as the segment's letters were split.
  const at = (j: number) => String.fromCodePoint(t.codePointAt(j)!);
  while (n < words.length) {
    while (i < t.length && !WORD.test(at(i))) i += at(i).length;
    if (i >= t.length || at(i).toLowerCase() !== words[n]) break;
    i += at(i).length;
    n++;
  }
  const ranOut = !WORD.test(t.slice(i));
  if (!n || (n < words.length && !ranOut)) return undefined;
  if (n === words.length && endsInMark) while (i < t.length && /[^\p{L}\p{N}\s]/u.test(t[i]!)) i++;
  return { end: i, used: n };
}

// ---------------------------------------------------------------- Screen events, spoken

/** One turn a screen woke, for `speakScreenEvents`' `turn`. */
export type ScreenEventsTurn = {
  /** The events as the model reads them: `formatEventsForAgent(events, { woken: true, channel: "voice" })`. */
  prompt: string;
  /**
   * The same turn with the photos the caller uploaded: `ui.agentContent(events, { woken: true, channel: "voice" })`,
   * built on the first call (the same promise after). Send it in place of `prompt`, not with it
   * (`anthropicContent(await content())` or your adapter's converter). A file the model can't see is a note on its
   * event line, so prefer it even with a text-only model (`images: false`): a PDF-only batch is one text part, `prompt`
   * plus that note. When no event has files it is `prompt` as one text part, and the store isn't read. Not calling it
   * loads no file.
   */
  content: () => Promise<AgentPart[]>;
  /**
   * Every event the agent hasn't read yet (since the last woken turn or `unseen()`), oldest first, leaving and coming
   * back to the screen included. At least one woke the agent.
   */
  events: UiEvent[];
  /** Pass it to `runTool` or your adapter: who the screens belong to, and `woken: true` so `stay_silent` works. */
  who: Who & { woken: true };
  /** The turn's `signal` from `ui.turn`: pass it to the model call, so a turn stopped for running too long ends there. */
  signal: AbortSignal;
};

/** A comment that reached the call, with how long it took. Also sent to `onTrace` as `reply.delivered`. */
export type SpokenComment = ReplyTiming & { text: string; events: UiEvent[] };

export type SpeakScreenEventsOptions = {
  /** The call's conversation: the `conversationId` your tools pass in `who` (e.g. the CallSid). */
  conversationId: string;
  /**
   * Run your model on `prompt` (or `content`, with the caller's photos) and return what to say. Return nothing when
   * it called `stay_silent`. Add what you sent to your history as a user turn and the text you return as the agent's. Runs inside `ui.turn(conversationId)`:
   * run the caller's own turns there too, so the two never write to the history at once. When the comment replaces
   * the end of a reply, the relay's `onPreempted` says what the caller heard of it.
   */
  turn: (turn: ScreenEventsTurn) => Promise<string | undefined | void> | string | undefined | void;
  /**
   * Default `true`: if the agent's reply is playing, the comment replaces what it hadn't said yet, at the end of a
   * sentence (`say`'s `preempt`). `false` waits until it's done.
   */
  preempt?: boolean;
  /**
   * Default `false`. `true`: the caller opening a link (its first `opened`) runs a turn too, so the agent knows they
   * have the screen while they wait in silence, and can say one short line or call `stay_silent`. That line never
   * preempts: by default it's said only into silence, and dropped if the agent or the caller is speaking when it's
   * ready (`dropOpenLineIfBusy`). If the caller cuts in before it plays, it's dropped, not said after their answer
   * (`onInterrupt` with `""`). Coming back to it (`returned`) or leaving never wakes it. A link opens once, so this
   * adds at most one turn per link. `createUiCalling({ wakeOnOpen: true })` turns it on for
   * every channel, this call included; this option turns it on for this call only.
   */
  wakeOnOpen?: boolean;
  /**
   * The line on the link opening alone (`wakeOnOpen`) is said only into silence (`SayOptions.dropIfBusy`): if the
   * agent is still speaking when it's ready, the caller is speaking or answering, or the agent's last sentence was a
   * question they haven't answered, it's dropped instead of queued behind the reply, where it would land in the
   * caller's time to answer. Otherwise it goes once both sides have been quiet for `quietMs` (default 1500). Dropped,
   * your `onInterrupt` gets `""` (take it out of your history) and no `onSpoken` comes. Default `true` (since UIC-50;
   * before, the line queued behind the reply); `false` queues it behind the reply.
   */
  dropOpenLineIfBusy?: boolean | { quietMs?: number };
  /**
   * Default `true`: a comment that hasn't been sent when the agent starts answering the caller (they spoke first), or
   * that Twilio dropped because they cut in, is dropped, with `onInterrupt("")` and no `onSpoken`: the
   * answer knows the events it was about, so said after it the comment repeats it, late (`SayOptions.dropIfAnswered`).
   * This assumes the caller's turns run inside `ui.turn` and call `relay.reply()` before the model, as the recipe's.
   * `false` says it after the answer, as before UIC-158.
   */
  dropIfAnswered?: boolean;
  /** For the times in `prompt`. Default `ui.timeZone`. */
  timeZone?: string;
  /** For `content()` and `unseenContent()`: `false` describes every file as text, for a model that can't take images. */
  images?: boolean;
  /** For `content()` and `unseenContent()`: at most this many images per turn, the newest. Default 4. */
  maxImages?: number;
  /**
   * A comment reached the caller: some of it was heard (`SayOptions.onPlay`), with when its audio started. Not when
   * Twilio only started it: one the caller talks over is dropped with nothing heard, and said again or dropped.
   */
  onSpoken?: (comment: SpokenComment) => void;
  /**
   * The caller cut into a comment once its audio had started: `heard` is what they heard of it (`heardText`, `""`
   * for none), and `turn` the same object your `turn` got. Put `heard` in place of the text that turn saved to your
   * history; on `""`, drop the text but keep any `tool_use` blocks (their `tool_result`s need them), and drop the
   * entry only if nothing is left. As the relay's `onInterrupt` does for replies: it may come after
   * `onSpoken`. A comment cut before its audio started (`SayOptions.onInterrupt`) goes again whole once the caller is
   * done, with no call; except a line on the link opening alone (`wakeOnOpen`), which would be out of place after
   * the caller's turn: it's dropped, with `heard` `""` and no `onSpoken`.
   */
  onInterrupt?: (heard: string, turn: ScreenEventsTurn) => void;
  /** Default: logged. */
  onError?: (err: unknown) => void;
};

/**
 * What `speakScreenEvents` returns: call it (or `stop()`) to stop listening; `unseen()` (or `unseenContent()`, with
 * the photos) for the caller's own turns.
 */
export type ScreenEvents = (() => void) & {
  /** Stops listening; call it when the WebSocket closes. The same as calling the object itself. */
  stop: () => void;
  /**
   * Every screen event the agent hasn't read yet, as `formatEventsForAgent(events, { channel: "voice" })`, or `""`.
   * Prepend it to the caller's prompt, so their turn knows the screen is open, or what they did on it. It shares
   * the cursor with the woken turns: what one reads, the other never reads again. So an event that would wake the
   * agent, read here first, wakes no turn of its own: the caller's turn answers it, with no spoken comment and no
   * `reply.delivered` trace. Events from before the call stay out, and so does everything once stopped. If reading
   * the events fails, `onError` gets it and this returns `""`.
   */
  unseen: () => Promise<string>;
  /**
   * `unseen()` with the photos: `ui.agentContent(events, { channel: "voice" })`, or `[]` when nothing is new. Same
   * cursor: call one or the other per turn, never both. With an image it ends with the line a woken turn has (one or
   * two sentences on what matters in it, never read a document aloud): the caller's turn often takes a photo first. Put it before the caller's words in their user message, e.g.
   * `[...anthropicContent(await screen.unseenContent()), { type: "text", text: userText(text) }]` (`userText` from `@ui-calling/core`). A photo that came with an event
   * that doesn't wake the agent (or a refused upload, which never does) reaches the agent here.
   */
  unseenContent: () => Promise<AgentPart[]>;
};

/**
 * Turn screen events into speech on the call: a tap that wakes the agent (`wake: true`, an error, an abandon, and
 * with `wakeOnOpen` the caller opening the link) runs `turn`, and what it returns is said as soon as the caller is
 * quiet. Returns a function that stops listening (call it when the WebSocket closes), with `unseen()` to give the
 * caller's own turns what happened on the screen since the agent last looked.
 *
 * ```ts
 * const screen = speakScreenEvents(ui, relay, {
 *   conversationId: setup.callSid,
 *   turn: async ({ prompt, who }) => {
 *     const turn = { role: "user", content: prompt };
 *     const text = await runModel([...history, turn], who); // undefined if it called stay_silent
 *     // Into the history once the model answered: if it throws, the events come back in a later turn.
 *     history.push(turn);
 *     if (text) history.push({ role: "assistant", content: text });
 *     return text;
 *   },
 * });
 * // The caller's turn, inside ui.turn(callSid):
 * const events = await screen.unseen();
 * history.push({ role: "user", content: events ? `${events}\n\n${userText(prompt)}` : userText(prompt) });
 * ws.on("close", () => (screen.stop(), relay.close()));
 * ```
 */
export function speakScreenEvents(ui: UiCalling, relay: ConversationRelay, opts: SpeakScreenEventsOptions): ScreenEvents {
  const { conversationId } = opts;
  const onError = opts.onError ?? ((err: unknown) => console.error("[ui-calling] speakScreenEvents failed", err));
  let stopped = false;
  let cursor: string | undefined;
  // Core records `opened` once per link (later opens are `returned`), with `wake: false` unless `createUiCalling`'s
  // `wakeOnOpen` is on: this option wakes the call on it either way.
  // Not an open stored late, after the caller acted on the screen: that isn't "I see you have it open".
  const wakes = (e: UiEvent) => e.wake || (opts.wakeOnOpen === true && e.type === "opened" && !(e.payload as { late?: boolean }).late);
  // Only events from now on: a conversation that spans calls has older ones the caller already knows about.
  const since = Date.now();
  const ready = ui
    .events(conversationId)
    .then((all) => void (cursor ??= all.filter((e) => Date.parse(e.at) < since).at(-1)?.id))
    .catch(onError);

  // Woken turns and the caller's `unseen()` take events from one cursor, one at a time, so none is read twice or
  // lost: `take` reads what's new (`held` first) and keeps it only if `keep` says so. A wake whose batch has nothing
  // that wakes leaves it unread. A woken turn runs after taking its batch, outside the reader, so a `turn` that calls
  // `unseen()` doesn't wait on itself; if it throws, its batch goes back to `held`, ahead of anything newer, and the
  // next reader gets it. Not under ui.turn: the caller's turn already holds it when it calls `unseen()`.
  let held: UiEvent[] = [];
  let reading: Promise<unknown> = ready;
  function take(keep: (events: UiEvent[]) => boolean): Promise<UiEvent[] | undefined> {
    const read = reading.then(async () => {
      const fetched = await ui.events(conversationId, cursor ? { after: cursor } : {});
      const events = [...held, ...fetched.filter((e) => Date.parse(e.at) >= since)];
      if (stopped || !keep(events)) return undefined;
      cursor = fetched.at(-1)?.id ?? cursor;
      held = [];
      return events;
    });
    reading = read.catch(() => {});
    return read;
  }

  async function wake(woke: UiEvent) {
    await ready;
    const ran = await ui.turn(conversationId, async ({ signal }) => {
      // Another wake's turn, or the caller's turn through unseen(), already read what woke it.
      const events = await take((events) => events.some(wakes));
      if (!events) return undefined;
      const started = Date.now();
      const prompt = formatEventsForAgent(events, { timeZone: opts.timeZone ?? ui.timeZone, woken: true, channel: "voice" });
      let built: Promise<AgentPart[]> | undefined;
      const content = () => (built ??= contentOf(events, prompt, true));
      const turn: ScreenEventsTurn = { prompt, content, events, who: { conversationId, subject: woke.subject, woken: true }, signal };
      try {
        const text = await opts.turn(turn);
        return { turn, events, text: typeof text === "string" ? spokenText(text) : "", turnMs: Date.now() - started };
      } catch (err) {
        held = [...events, ...held];
        throw err;
      }
    });
    if (!ran?.text || stopped) return;

    const first = ran.events.find(wakes)!;
    const readyAt = Date.now();
    let heard!: (at: number | undefined) => void;
    const playing = new Promise<number | undefined>((r) => (heard = r));
    // The caller often opens the link while the agent is still explaining: "I see you have it open" never cuts that
    // reply off. Anything else that woke it in the batch preempts as usual.
    const openOnly = !ran.events.some((e) => e.wake && e.type !== "opened");
    // Only visits in the batch: a line on the opening alone, out of place once the caller has spoken. Cut before it
    // started, it's dropped, and `onInterrupt("")` takes it out of the history. By default it's also dropped rather
    // than queued behind the reply, which often ends in a question: it would land in the caller's time to answer.
    const greeting = openOnly && ran.events.every((e) => e.kind === "lifecycle");
    const ifBusy = greeting && (opts.dropOpenLineIfBusy ?? true);
    let dropped = false;
    const sent = await relay.say(ran.text, {
      ...(ifBusy ? { dropIfBusy: ifBusy } : { preempt: !openOnly && (opts.preempt ?? true) }),
      dropIfCut: greeting,
      // The caller's answer, if one starts before this is sent, was written knowing this turn: said after, it repeats.
      dropIfAnswered: opts.dropIfAnswered ?? true,
      onPlay: (at) => heard(at),
      onInterrupt: (h) => {
        // "" is never heard: an open's line dropped, or a comment the caller's answer made redundant (UIC-158).
        if (!h) dropped = true;
        opts.onInterrupt?.(h, ran.turn);
      },
    });
    if (!sent) return;
    const sentAt = Date.now();
    // The relay always calls onPlay: once some of it was heard (with when its audio started), or undefined: never started
    // within audioTimeoutMs, or dropped.
    const playAt = await playing;
    if (dropped && playAt === undefined) return; // never heard: nothing reached the call
    const at = playAt ?? sentAt;
    const timing: ReplyTiming = {
      ms: at - Date.parse(first.at),
      turnMs: ran.turnMs,
      waitMs: sentAt - readyAt,
      ...(playAt !== undefined && { audioMs: playAt - sentAt }),
      channel: "voice",
    };
    ui.traceReply(first, timing, at);
    opts.onSpoken?.({ ...timing, text: ran.text, events: ran.events });
  }

  const off = ui.onEvent((e) => {
    if (stopped || !wakes(e) || e.conversationId !== conversationId) return;
    void wake(e).catch(onError);
  });
  const stop = () => {
    stopped = true;
    off();
  };
  /** Only a batch with files reads the store: a call's taps stay as cheap as before. */
  const contentOf = async (events: UiEvent[], text: string, woken: boolean): Promise<AgentPart[]> =>
    events.some((e) => e.files?.length)
      ? ui.agentContent(events, { timeZone: opts.timeZone ?? ui.timeZone, woken, channel: "voice", images: opts.images, maxImages: opts.maxImages })
      : [{ type: "text", text }];
  const unread = async <T>(empty: T, render: (events: UiEvent[], text: string) => T | Promise<T>): Promise<T> => {
    if (stopped) return empty;
    let events: UiEvent[] | undefined;
    try {
      events = await take((events) => events.length > 0);
      if (!events) return empty;
      return await render(events, formatEventsForAgent(events, { timeZone: opts.timeZone ?? ui.timeZone, channel: "voice" }));
    } catch (err) {
      // Taken but not handed over: back to the next reader, as a woken turn that throws does.
      if (events) held = [...events, ...held];
      onError(err);
      return empty;
    }
  };
  const unseen = () => unread("", (_, text) => text);
  const unseenContent = () => unread<AgentPart[]>([], (events, text) => contentOf(events, text, false));
  return Object.assign(stop, { stop, unseen, unseenContent });
}

/** A model's reply as words to say: no URLs or drawn buttons (`cleanReply`), no markdown, one line. */
function spokenText(text: string) {
  return cleanReply(text)
    .replace(/^\s*(?:[-*•]|\d+[.)])\s+/gm, "")
    .replace(/[*_#`~]+/g, "")
    .replace(/\s*\n+\s*/g, " ")
    .trim();
}
