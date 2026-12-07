/**
 * Twilio ConversationRelay: Twilio does speech-to-text and text-to-speech on the call, and your server gets the
 * caller's words over a WebSocket and sends back text. This entry adds what a call needs and a chat doesn't:
 * when the agent may speak, what the caller actually heard, and the TwiML to start it.
 *
 * Message shapes follow Twilio's ConversationRelay docs as of December 2026.
 */
import { cleanReply, formatEventsForAgent, type ReplyTiming, type UiCalling, type UiEvent, type Who } from "@ui-calling/core";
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
  /** Arrive in the `setup` message as `customParameters`, e.g. which customer or queue this call is for. */
  parameters?: Record<string, string>;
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

/**
 * Place a call that Twilio connects to `url` (your voice webhook) when answered. `record` records it in stereo,
 * one channel per side, so you can tell what the caller said from what the agent said (and from its echo).
 */
export async function startCall(
  credentials: TwilioCredentials,
  call: { to: string; from: string; url: string; statusCallback?: string; record?: boolean },
  opts?: FetchOption,
): Promise<{ sid: string }> {
  const res = await twilioPost(
    credentials,
    "Calls",
    {
      To: call.to,
      From: call.from,
      Url: call.url,
      StatusCallback: call.statusCallback,
      ...(call.record && { Record: "true", RecordingChannels: "dual" }),
    },
    opts,
  );
  return { sid: res.sid };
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
 */
export function callSubject(setup: Pick<RelaySetup, "from" | "callSid">) {
  return /^\+\d{6,}$/.test(setup.from ?? "") ? phoneSubject(setup.from) : `call:${setup.callSid}`;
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

// ---------------------------------------------------------------- Relay

/** The answer to what the caller just said, streamed in as the model writes it. */
export type RelayReply = {
  /** Add model output. Each finished sentence goes out at once, so the caller hears the first while the rest is written. */
  write(text: string): void;
  /** Send what's left and end the agent's turn. */
  end(): void;
  /** What was sent so far. After an interrupt, `heard` is what the caller actually heard: keep that in your history. */
  readonly text: string;
  readonly heard: string | undefined;
  /** The caller cut in, or a newer reply replaced this one: writes are dropped. Abort your model stream. */
  readonly stopped: boolean;
};

export type ConversationRelayOptions = {
  /** Sends one message to Twilio: `(json) => ws.send(json)`. */
  send: (json: string) => void;
  onSetup?: (setup: RelaySetup) => void;
  /** The caller finished speaking. Start a `reply()`. */
  onPrompt?: (text: string, msg: Extract<RelayMessage, { type: "prompt" }>) => void;
  /**
   * The caller cut the agent off. `heard` is `heardText(…)`, also on the stopped reply. Keep `heard` in your history
   * in place of the reply's text: it may come after your turn already saved it.
   */
  onInterrupt?: (heard: string, reply: RelayReply | undefined) => void;
  /**
   * Twilio dropped the end of `reply` for something sent after it: a `say(…, { preempt: true })`, or a newer
   * `reply()` (a follow-up after a tool call) while it was still playing. The caller heard only `heard` (also on the
   * reply). Like `onInterrupt`, correct your history with it. It comes once the next message is playing, usually
   * after your turn ended.
   */
  onPreempted?: (heard: string, reply: RelayReply) => void;
  onDtmf?: (digit: string) => void;
  onError?: (description: string) => void;
  /** Every message in and out, for logs. */
  onMessage?: (msg: RelayMessage | Record<string, unknown>, direction: "in" | "out") => void;
  /** How long both sides must be quiet before a queued `say()` goes out: covers the gaps between sentences. Default 400 ms. */
  quietMs?: number;
  /** If speech Twilio was sent never starts (a TTS error), stop waiting for it after this long. Default 5000 ms. */
  audioTimeoutMs?: number;
};

export type SayOptions = {
  preempt?: boolean;
  cutIn?: boolean;
  /** Called once: with the time its audio started, or `undefined` if Twilio didn't say within `audioTimeoutMs`. */
  onPlay?: (at: number | undefined) => void;
};

export type ConversationRelay = {
  /** Hand it each WebSocket message, as received. */
  receive(data: string): void;
  /**
   * Start the answer to the caller's prompt. A previous reply still being written stops. One still playing loses
   * what it hasn't played once this one's text arrives (Twilio drops it after the segment playing); `onPreempted`
   * says what the caller heard.
   */
  reply(): RelayReply;
  /**
   * Speak without the caller having asked: an event from the screen, a status update. Resolves when sent; `false` if
   * the call ended first. When it goes out:
   * - by default, once neither the caller nor the agent is speaking, so it never talks over anyone. With `tokensPlayed`
   *   it goes as the agent's last segment plays, to follow it without a gap;
   * - `preempt: true`: still waits for the caller. If the agent's reply is playing, it stops the model (the reply is
   *   `stopped`; abort your stream) and goes out while the segment playing is the last of a sentence: Twilio
   *   finishes that segment and plays this instead of the rest. Then `onPreempted` says what the caller heard.
   *   Otherwise it goes as by default: a reply that hasn't started playing (the model is still writing it) or that
   *   answers something the caller says later goes first, and a second comment waits behind the first. Needs
   *   `tokens-played` events with text (on by default in `conversationRelayTwiml`) to follow the audio: until it
   *   has seen some, it goes as by default;
   * - `cutIn: true`: now, cutting the agent off mid-sentence. For what can't wait.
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
  const audioTimeoutMs = opts.audioTimeoutMs ?? 5000;

  type Reply = RelayReply & {
    stop(heard?: string): void;
    setHeard(heard: string): void;
    open: boolean;
    /** A preempting comment stopped it while the model was still writing. */
    cutWhileOpen?: boolean;
  };
  /**
   * One Twilio message (a talk cycle): the tokens sent until `last: true`, as Twilio joins them, and how far into
   * them its `tokensPlayed` reports have got. Twilio plays them in order; a newer message drops the unplayed rest of
   * an older one once the segment playing ends (every message is `preemptible`).
   */
  type Msg = {
    owner?: Reply;
    /** For a `say()`: its text, to say again if Twilio drops it before a word of it played. */
    said?: string;
    text: string;
    pos: number;
    closed: boolean;
    sentAt: number;
    started: boolean;
    onPlay?: (at: number | undefined) => void;
    timer?: ReturnType<typeof setTimeout>;
  };
  /** `target`: the reply a preempting comment replaces the rest of; set while it may still do so. */
  type Pending = { text: string; done: (sent: boolean) => void; target?: Reply; onPlay?: (at: number | undefined) => void };

  let setup: RelaySetup | undefined;
  let callerSpeaking = false;
  let agentSpeaking = false;
  /** Text sent whose audio hasn't started yet: the agent is about to speak. */
  let awaitingAudioSince = 0;
  let quietSince = Date.now();
  let current: Reply | undefined;
  const queue: Pending[] = [];
  let timer: ReturnType<typeof setTimeout> | undefined;
  let closed = false;
  /** Messages sent whose audio hasn't been seen to finish, oldest first. */
  let msgs: Msg[] = [];
  /** Twilio sends `tokensPlayed` with text on this call, so we can follow where its audio is. */
  let segmentsSeen = false;
  /** When the last `tokensPlayed` arrived: about when the segment it reports ended. */
  let lastSegmentAt = 0;

  const out = (msg: Record<string, unknown>) => {
    if (closed) return;
    opts.onMessage?.(msg, "out");
    opts.send(JSON.stringify(msg));
  };
  // Preemptible: a later message (a comment from the screen, `cutIn`) replaces what's still queued instead of
  // waiting behind it. Twilio finishes the segment playing (up to a comma or a sentence end) and drops the rest.
  const text = (token: string, last: boolean, owner?: Reply) => {
    let m = msgs.at(-1);
    if (token && (!m || m.closed)) msgs.push((m = { owner, text: "", pos: 0, closed: false, sentAt: Date.now(), started: false }));
    if (m && !m.closed && m.owner === owner) {
      m.text += token.normalize("NFC");
      if (last) m.closed = true;
    }
    if (token) awaitingAudioSince = Date.now();
    out({ type: "text", token, last, interruptible: true, preemptible: true });
    return m;
  };
  const speak = (s: string, onPlay?: (at: number | undefined) => void) => {
    const [sentences, rest] = takeSentences(s + " ");
    let m: Msg | undefined;
    for (const x of [...sentences.map((x) => x + " "), rest.trim()].filter(Boolean)) m = text(x, false);
    text("", true);
    if (m) m.said = s;
    if (m && onPlay) {
      m.onPlay = onPlay;
      m.timer = setTimeout(() => notify(m, undefined), audioTimeoutMs);
    }
  };

  /** Calls a message's `onPlay`, once. */
  function notify(m: Msg, at: number | undefined) {
    clearTimeout(m.timer);
    const onPlay = m.onPlay;
    m.onPlay = undefined;
    onPlay?.(at);
  }
  function begin(m: Msg, at: number) {
    if (m.started) return;
    m.started = true;
    if (m === msgs.at(-1)) awaitingAudioSince = 0;
    notify(m, at);
  }

  /**
   * The message's audio is over: Twilio dropped its rest for a newer one, or it all played. Its reply learns what
   * the caller heard, if that's less than it said: `onPreempted` corrects the history.
   */
  function settle(m: Msg) {
    if (unsaid(m)) return;
    notify(m, undefined);
    const r = m.owner;
    if (!r || r.heard !== undefined) return;
    const left = WORD.test(m.text.slice(m.pos));
    if (!left && !r.cutWhileOpen) return;
    const heard = heardText(m.text.slice(0, left ? m.pos : undefined).trim());
    r.setHeard(heard);
    opts.onPreempted?.(heard, r);
  }

  /**
   * A `say()` Twilio dropped before any of it played (the caller cut in, or a newer reply came): it goes again, first
   * in line, when there's a moment.
   */
  function unsaid(m: Msg) {
    if (m.said === undefined || m.started || closed) return false;
    clearTimeout(m.timer);
    queue.unshift({ text: m.said, done: () => {}, onPlay: m.onPlay });
    m.onPlay = undefined;
    return true;
  }

  /**
   * Whether a comment can replace the rest of `m` now. Twilio cuts at the end of the segment playing, and splits
   * segments where punctuation meets a space: "now" when that segment ends a sentence, "wait" when it ends at a
   * comma or colon (the next report comes when it does), "none" when nothing comes after it.
   */
  function boundary(m: Msg): "now" | "wait" | "none" {
    const rest = m.text.slice(m.pos);
    const from = rest.search(WORD);
    if (from < 0) return "none";
    const split = /[,:;.!?…]+["»)]?\s+/g;
    split.lastIndex = from;
    const hit = split.exec(rest);
    if (!hit || !WORD.test(rest.slice(hit.index + hit[0].length))) return "none";
    return /[.!?…]/.test(hit[0]) ? "now" : "wait";
  }

  function send(next: Pending) {
    queue.shift();
    speak(next.text, next.onPlay);
    next.done(true);
    flush(); // busy now until its audio plays; this arms the timeout
  }

  function flush() {
    clearTimeout(timer);
    timer = undefined;
    if (closed || !queue.length) return;
    const next = queue[0]!;
    if (next.target) {
      const m = msgs.find((x) => x.owner === next.target);
      const at = m ? boundary(m) : "none";
      // Never while the caller speaks: Twilio drops text sent then. Otherwise, at "wait", the next report flushes.
      if (at === "now" && !callerSpeaking) return send(next);
      if (at !== "none") return;
      next.target = undefined; // nothing left to replace: it goes when the agent is done
    }
    // The agent's last message is on its last segment: Twilio finishes it and plays this next, with no gap. Don't
    // wait for agentSpeaking "off": it only comes once Twilio's queue is empty, which back-to-back messages delay.
    const last = msgs[0];
    if (agentSpeaking && !callerSpeaking && !current?.open && msgs.length === 1 && last!.started && last!.closed && boundary(last!) === "none") {
      return send(next);
    }
    if (busy()) {
      // Nothing else wakes us if the audio we're waiting for never starts.
      if (awaitingAudioSince) timer = setTimeout(flush, awaitingAudioSince + audioTimeoutMs + 1 - Date.now());
      return;
    }
    const wait = quietSince + quietMs - Date.now();
    if (wait > 0) {
      timer = setTimeout(flush, wait);
      return;
    }
    send(next);
  }

  function busy() {
    if (awaitingAudioSince && Date.now() - awaitingAudioSince > audioTimeoutMs) awaitingAudioSince = 0;
    return callerSpeaking || agentSpeaking || awaitingAudioSince > 0 || !!current?.open;
  }

  const quiet = () => {
    quietSince = Date.now();
    flush();
  };

  /** The reply a preempting comment may replace the rest of: the one playing, with more of it to come. */
  function preemptable() {
    const r = current;
    const m = msgs[0];
    if (!r || r.stopped || queue.length || !segmentsSeen || !agentSpeaking || m?.owner !== r || !m.started) return undefined;
    return r.open || boundary(m) !== "none" ? r : undefined;
  }

  /**
   * A `tokensPlayed` report: the segment that just finished, as Twilio cut it ("Frase uno:", " hoy… pantalla.Frase
   * dos:", or one cut short with no period). Compared on letters and digits only, from where each message is.
   */
  function played(segment: string) {
    const now = Date.now();
    const words = [...segment.normalize("NFC").toLowerCase()].filter((c) => WORD.test(c));
    const endsInMark = /[^\p{L}\p{N}\s]\s*$/u.test(segment);
    const at = lastSegmentAt;
    lastSegmentAt = now;
    if (!words.length) return;
    segmentsSeen = true;
    const k = msgs.findIndex((m) => advance(m, words, endsInMark) !== undefined);
    if (k < 0) return; // not ours: the welcome greeting
    // Older messages were dropped for this one: what they played is all the caller heard.
    for (const old of msgs.splice(0, k)) settle(old);
    let rest = words;
    while (rest.length && msgs.length) {
      const m = msgs[0]!;
      const step = advance(m, rest, endsInMark);
      if (!step) break;
      // A report comes when its segment ends: this one started when the one before it ended, or when it was sent.
      begin(m, Math.max(m.sentAt, at || m.sentAt));
      m.pos = step.end;
      rest = rest.slice(step.used);
      if (!m.closed || WORD.test(m.text.slice(m.pos))) break;
      msgs.shift();
      settle(m);
      // The next message, already at Twilio, follows without a gap.
      if (msgs[0]) begin(msgs[0], now);
    }
    flush();
  }

  const relay: ConversationRelay = {
    receive(data) {
      let msg: RelayMessage;
      try {
        msg = JSON.parse(data);
      } catch {
        return;
      }
      opts.onMessage?.(msg, "in");
      switch (msg.type) {
        case "setup":
          setup = msg;
          opts.onSetup?.(msg);
          break;
        case "prompt":
          if (msg.last) opts.onPrompt?.(msg.voicePrompt, msg);
          break;
        case "interrupt": {
          const heard = heardText(msg.utteranceUntilInterrupt ?? "");
          // Twilio drops everything it had: the message playing is what the caller cut into.
          const head = msgs[0];
          const reply = head ? head.owner : current;
          const gone = msgs;
          msgs = [];
          for (const m of gone.reverse()) if (!unsaid(m)) notify(m, undefined);
          if (reply?.stopped) reply.setHeard(heard);
          else reply?.stop(heard);
          // A newer reply still being written: none of it will play.
          if (current && current !== reply) current.stop("");
          for (const q of queue) q.target = undefined;
          agentSpeaking = false;
          awaitingAudioSince = 0;
          opts.onInterrupt?.(heard, reply);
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
            if (!on) quiet();
          } else if (msg.name === "agentSpeaking") {
            agentSpeaking = on;
            if (on) {
              awaitingAudioSince = 0;
              if (msgs[0]) begin(msgs[0], Date.now());
            } else {
              // Twilio played all it was going to. Messages a newer one replaced lost their rest; the newest one
              // played out, unless the model is still writing it (it ran ahead of the model) or it hasn't started.
              const last = msgs.at(-1);
              for (const m of msgs.slice(0, -1)) settle(m);
              msgs = last && (!last.started || !last.closed) ? [last] : [];
              if (last && last.started) last.pos = last.text.length;
              if (last && !msgs.length) settle(last);
              quiet();
            }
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
      // A reply still being written stops. One that has ended isn't marked stopped, but Twilio drops what it hasn't
      // played of it once this one's text arrives: `onPreempted` says what the caller heard.
      if (current?.open) current.stop();
      // The caller said something since a comment was queued to replace the end of a reply: answer them first,
      // then the comment.
      for (const q of queue) q.target = undefined;
      let sent = "";
      let buf = "";
      let heard: string | undefined;
      let stopped = false;
      const r: Reply = {
        open: true,
        get text() {
          return sent;
        },
        get heard() {
          return heard;
        },
        get stopped() {
          return stopped;
        },
        write(delta: string) {
          if (stopped || !r.open) return;
          const [sentences, rest] = takeSentences(buf + delta);
          buf = rest;
          for (const s of sentences) {
            sent += (sent ? " " : "") + s;
            // With the space, Twilio's segments end at the sentence: "pantalla.Frase dos:" played as one.
            text(s + " ", false, r);
          }
        },
        end() {
          if (stopped || !r.open) return;
          r.open = false;
          const rest = buf.trim();
          if (rest) sent += (sent ? " " : "") + rest;
          text(rest, true, r);
          flush();
        },
        stop(h?: string) {
          if (stopped) return;
          stopped = true;
          // Close its message, so what's sent next is a new one: what `preemptible` lets replace the rest.
          const m = msgs.at(-1);
          if (r.open && m?.owner === r && !m.closed) text("", true, r);
          r.open = false;
          if (h !== undefined) heard = h;
          if (current === r) current = undefined;
          flush();
        },
        setHeard(h: string) {
          heard = h;
        },
      };
      current = r;
      return r;
    },

    say(s, sayOpts = {}) {
      if (closed) return Promise.resolve(false);
      if (sayOpts.cutIn) {
        current?.stop();
        speak(s, sayOpts.onPlay);
        return Promise.resolve(true);
      }
      return new Promise((done) => {
        const target = sayOpts.preempt ? preemptable() : undefined;
        if (target) {
          target.cutWhileOpen = target.open;
          // Stop the model, so nothing more is sent, and close its message so the comment starts a new one.
          target.stop();
        }
        queue.push({ text: s, done, target, onPlay: sayOpts.onPlay });
        flush();
      });
    },

    end(handoffData) {
      out({ type: "end", ...(handoffData && { handoffData: JSON.stringify(handoffData) }) });
    },

    close() {
      closed = true;
      clearTimeout(timer);
      current?.stop();
      for (const q of queue.splice(0)) q.done(false);
      for (const m of msgs) notify(m, undefined);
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
 * Follows a played segment's letters and digits (`words`) through a message from where it is. `end`: the position
 * after them (and after the punctuation the segment ended in); `used`: how many it took, all of them unless the
 * message ran out first. Undefined if the segment isn't what comes next in it.
 */
function advance(m: { text: string; pos: number }, words: string[], endsInMark: boolean) {
  const t = m.text;
  let i = m.pos;
  let n = 0;
  while (n < words.length) {
    while (i < t.length && !WORD.test(t[i]!)) i++;
    if (i >= t.length || t[i]!.toLowerCase() !== words[n]) break;
    i++;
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
  /** Every event since the last turn it woke (tab switches left out), oldest first. At least one woke the agent. */
  events: UiEvent[];
  /** Pass it to `runTool` or your adapter: who the screens belong to, and `woken: true` so `stay_silent` works. */
  who: Who & { woken: true };
};

/** A comment that reached the call, with how long it took. Also sent to `onTrace` as `reply.delivered`. */
export type SpokenComment = ReplyTiming & { text: string; events: UiEvent[] };

export type SpeakScreenEventsOptions = {
  /** The call's conversation: the `conversationId` your tools pass in `who` (e.g. the CallSid). */
  conversationId: string;
  /**
   * Run your model on `prompt` and return what to say. Return nothing when it called `stay_silent`. Add `prompt` to
   * your history as a user turn and the text you return as the agent's. Runs inside `ui.turn(conversationId)`:
   * run the caller's own turns there too, so the two never write to the history at once. When the comment replaces
   * the end of a reply, the relay's `onPreempted` says what the caller heard of it.
   */
  turn: (turn: ScreenEventsTurn) => Promise<string | undefined | void> | string | undefined | void;
  /**
   * Default `true`: if the agent's reply is playing, the comment replaces what it hadn't said yet, at the end of a
   * sentence (`say`'s `preempt`). `false` waits until it's done.
   */
  preempt?: boolean;
  /** For the times in `prompt`. Default `ui.timeZone`. */
  timeZone?: string;
  onSpoken?: (comment: SpokenComment) => void;
  /** Default: logged. */
  onError?: (err: unknown) => void;
};

/**
 * Turn screen events into speech on the call: a tap that wakes the agent (`wake: true`, an error, an abandon) runs
 * `turn`, and what it returns is said as soon as the caller is quiet. Returns a function that stops listening; call
 * it when the WebSocket closes.
 *
 * ```ts
 * const stop = speakScreenEvents(ui, relay, {
 *   conversationId: setup.callSid,
 *   turn: async ({ prompt, who }) => {
 *     history.push({ role: "user", content: prompt });
 *     const text = await runModel(history, who); // undefined if it called stay_silent
 *     if (text) history.push({ role: "assistant", content: text });
 *     return text;
 *   },
 * });
 * ws.on("close", () => (stop(), relay.close()));
 * ```
 */
export function speakScreenEvents(ui: UiCalling, relay: ConversationRelay, opts: SpeakScreenEventsOptions): () => void {
  const { conversationId } = opts;
  const onError = opts.onError ?? ((err: unknown) => console.error("[ui-calling] speakScreenEvents failed", err));
  let stopped = false;
  let cursor: string | undefined;
  // Only events from now on: a conversation that spans calls has older ones the caller already knows about.
  const since = Date.now();
  const ready = ui
    .events(conversationId)
    .then((all) => void (cursor ??= all.filter((e) => Date.parse(e.at) < since).at(-1)?.id))
    .catch(onError);

  async function wake(woke: UiEvent) {
    await ready;
    const ran = await ui.turn(conversationId, async () => {
      const all = await ui.events(conversationId, cursor ? { after: cursor } : {});
      cursor = all.at(-1)?.id ?? cursor;
      const events = all.filter((e) => e.type !== "left" && e.type !== "returned" && Date.parse(e.at) >= since);
      // Another wake's turn already read these.
      if (stopped || !events.some((e) => e.wake)) return undefined;
      const started = Date.now();
      const prompt = formatEventsForAgent(events, { timeZone: opts.timeZone ?? ui.timeZone, woken: true, channel: "voice" });
      const text = await opts.turn({ prompt, events, who: { conversationId, subject: woke.subject, woken: true } });
      return { events, text: typeof text === "string" ? spokenText(text) : "", turnMs: Date.now() - started };
    });
    if (!ran?.text || stopped) return;

    const first = ran.events.find((e) => e.wake)!;
    const readyAt = Date.now();
    let heard!: (at: number | undefined) => void;
    const playing = new Promise<number | undefined>((r) => (heard = r));
    const sent = await relay.say(ran.text, { preempt: opts.preempt ?? true, onPlay: (at) => heard(at) });
    if (!sent) return;
    const sentAt = Date.now();
    // The relay always calls onPlay: when the audio starts, or after its audioTimeoutMs without knowing.
    const playAt = await playing;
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
    if (stopped || !e.wake || e.conversationId !== conversationId) return;
    void wake(e).catch(onError);
  });
  return () => {
    stopped = true;
    off();
  };
}

/** A model's reply as words to say: no URLs or drawn buttons (`cleanReply`), no markdown, one line. */
function spokenText(text: string) {
  return cleanReply(text)
    .replace(/^\s*(?:[-*•]|\d+[.)])\s+/gm, "")
    .replace(/[*_#`~]+/g, "")
    .replace(/\s*\n+\s*/g, " ")
    .trim();
}
