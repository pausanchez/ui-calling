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
   * With `events`: `agentSpeaking` / `clientSpeaking` ("on" | "off"), and `tokensPlayed` with the text that was just
   * played, many times per reply. Its shape isn't documented: `conversationRelay()` reads a string `value` (or a
   * `text`/`tokens` field) and treats one that ends a sentence as a sentence finished playing.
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
   * A `say(…, { preempt: true })` replaced the end of `reply`: the caller heard only `heard` (also on the reply). Like
   * `onInterrupt`, correct your history with it. It comes when the comment goes out, usually after your turn ended.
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
  /** Start the answer to the caller's prompt. Stops the previous reply if it's still going. */
  reply(): RelayReply;
  /**
   * Speak without the caller having asked: an event from the screen, a status update. Resolves when sent; `false` if
   * the call ended first. When it goes out:
   * - by default, once neither the caller nor the agent is speaking, so it never talks over anyone;
   * - `preempt: true`: still waits for the caller. If the agent's reply is playing, it stops the model (the reply is
   *   `stopped`; abort your stream), and goes out when the sentence playing ends, in place of the rest; then
   *   `onPreempted` says what the caller heard. Otherwise it goes as by default: a reply that hasn't started
   *   playing (the model is still writing it) or that answers something the caller says later goes first, and a
   *   second comment waits behind the first. Needs `tokens-played` events with text (on by default in
   *   `conversationRelayTwiml`) to see where sentences end: until it has seen some, it goes as by default;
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
    sentences: string[];
    /** A preempting comment stopped it while the model was still writing. */
    cutWhileOpen?: boolean;
  };
  /** `target`: the reply a preempting comment replaces the rest of; set while it may still do so. */
  type Pending = { text: string; done: (sent: boolean) => void; target?: Reply; boundary: boolean; onPlay?: (at: number | undefined) => void };
  type Watch = { text: string; onPlay: (at: number | undefined) => void; timer: ReturnType<typeof setTimeout> };

  let setup: RelaySetup | undefined;
  let callerSpeaking = false;
  let agentSpeaking = false;
  /** Text sent whose audio hasn't started yet: the agent is about to speak. */
  let awaitingAudioSince = 0;
  let quietSince = Date.now();
  let current: Reply | undefined;
  /** The reply a queued comment stopped, until we know what the caller heard of it. */
  let replacing: Reply | undefined;
  const queue: Pending[] = [];
  let timer: ReturnType<typeof setTimeout> | undefined;
  let closed = false;
  /** Sentences sent whose playback hasn't been seen to end, oldest (the one playing) first. */
  let inFlight: { text: string; owner?: Reply; index?: number }[] = [];
  /** Twilio sends `tokensPlayed` with text on this call, so we can tell where sentences end. */
  let sentenceEnds = false;
  let lastPlayed = "";
  /** `onPlay` callbacks of text sent, waiting for its audio. */
  let playWatch: Watch[] = [];

  const out = (msg: Record<string, unknown>) => {
    if (closed) return;
    opts.onMessage?.(msg, "out");
    opts.send(JSON.stringify(msg));
  };
  // Preemptible: a later message (a comment from the screen, `cutIn`) replaces what's still queued instead of
  // waiting behind it. Twilio cuts the one playing about 130 ms after the new one arrives, wherever it is.
  const text = (token: string, last: boolean, owner?: Reply) => {
    if (token) {
      awaitingAudioSince = Date.now();
      // `index`: which of its reply's sentences, so a sentence said twice isn't mistaken for the other.
      inFlight.push({ text: token, owner, index: owner && owner.sentences.length - 1 });
    }
    out({ type: "text", token, last, interruptible: true, preemptible: true });
  };
  const speak = (s: string) => {
    const [sentences, rest] = takeSentences(s + " ");
    for (const x of [...sentences, rest.trim()].filter(Boolean)) text(x, false);
    text("", true);
  };

  function watch(text: string, onPlay?: (at: number | undefined) => void) {
    if (!onPlay) return;
    const w: Watch = { text, onPlay, timer: setTimeout(() => fire(w, undefined), audioTimeoutMs) };
    playWatch.push(w);
  }
  function fire(w: Watch, at: number | undefined) {
    clearTimeout(w.timer);
    playWatch = playWatch.filter((x) => x !== w);
    w.onPlay(at);
  }

  function busy() {
    if (awaitingAudioSince && Date.now() - awaitingAudioSince > audioTimeoutMs) awaitingAudioSince = 0;
    return callerSpeaking || agentSpeaking || awaitingAudioSince > 0 || !!current?.open;
  }

  /**
   * What the caller heard of the reply a comment stopped: every sentence except those still queued at Twilio, which
   * the comment replaces. With `playsOut`, the comment no longer replaces it and all of what was sent plays.
   */
  function settle(r: Reply, playsOut = false) {
    if (replacing !== r) return;
    replacing = undefined;
    const dropped = playsOut ? [] : inFlight.filter((t) => t.owner === r).map((t) => t.index);
    const kept = r.sentences.filter((_, i) => !dropped.includes(i));
    const heard = kept.length === r.sentences.length && !r.cutWhileOpen ? r.text : heardText(kept.join(" "));
    r.setHeard(heard);
    if (heard !== r.text) opts.onPreempted?.(heard, r);
  }

  function send(next: Pending) {
    queue.shift();
    if (next.target) settle(next.target);
    // Whatever was still queued at Twilio is replaced (preemptible) or has played (quiet).
    inFlight = [];
    speak(next.text);
    watch(next.text, next.onPlay);
    next.done(true);
    flush(); // busy now until its audio plays; this arms the timeout
  }

  function flush() {
    clearTimeout(timer);
    timer = undefined;
    if (closed || !queue.length) return;
    const next = queue[0]!;
    if (next.target && next.boundary) {
      // A sentence just ended and some of the reply is still queued at Twilio: go now, in place of it. Never while
      // the caller speaks: Twilio drops text sent then.
      if (inFlight.some((t) => t.owner === next.target)) {
        if (!callerSpeaking) return send(next);
      } else next.boundary = false; // all of it played: nothing left to replace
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

  const quiet = () => {
    quietSince = Date.now();
    flush();
  };

  /** The reply a preempting comment may replace the rest of: one whose own audio is playing, with more of it to come. */
  function preemptable() {
    const r = current;
    if (!r || r.stopped || replacing || !sentenceEnds || !agentSpeaking || inFlight[0]?.owner !== r) return undefined;
    return inFlight.slice(1).some((t) => t.owner === r) || r.open ? r : undefined;
  }

  function played(msg: Extract<RelayMessage, { type: "info" }>) {
    const v = msg.value as unknown;
    const t =
      typeof v === "string" ? v
      : v && typeof v === "object" ? ((v as Record<string, unknown>).text ?? (v as Record<string, unknown>).tokens)
      : (msg.text ?? msg.tokens);
    if (typeof t !== "string" || !t.trim() || t === lastPlayed) return;
    lastPlayed = t;
    sentenceEnds = true;
    const head = t.trim().slice(0, 24);
    const started = playWatch.filter((w) => w.text.includes(head));
    if (started.length) awaitingAudioSince = 0;
    for (const w of started) fire(w, Date.now());
    if (/[.!?…]+["»)]?\s*$/.test(t)) {
      inFlight.shift();
      for (const q of queue) if (q.target) q.boundary = true;
      flush();
    }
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
          // A reply a comment was about to replace (no newer reply has started since: `reply()` releases it): the
          // caller cut in first, and this is what they heard.
          const reply = current ?? replacing;
          if (!current && replacing) {
            replacing.setHeard(heard);
            replacing = undefined;
            for (const q of queue) q.target = undefined;
          } else reply?.stop(heard);
          agentSpeaking = false;
          awaitingAudioSince = 0;
          inFlight = [];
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
              for (const w of [...playWatch]) fire(w, Date.now());
            } else {
              inFlight = [];
              quiet();
            }
          } else if (msg.name === "tokensPlayed") {
            played(msg);
          }
          break;
        }
      }
    },

    reply() {
      // A reply still being written is replaced; one that has ended plays out, and isn't marked stopped.
      if (current?.open) current.stop();
      // The caller said something since a comment was queued to replace the end of a reply: answer them first,
      // then the comment, and the rest of that reply plays out.
      if (replacing) {
        settle(replacing, true);
        for (const q of queue) q.target = undefined;
      }
      let sent = "";
      let buf = "";
      let heard: string | undefined;
      let stopped = false;
      const r: Reply = {
        open: true,
        sentences: [],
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
            r.sentences.push(s);
            text(s, false, r);
          }
        },
        end() {
          if (stopped || !r.open) return;
          r.open = false;
          const rest = buf.trim();
          if (rest) {
            sent += (sent ? " " : "") + rest;
            r.sentences.push(rest);
          }
          text(rest, true, r);
          flush();
        },
        stop(h?: string) {
          if (stopped) return;
          stopped = true;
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
        inFlight = [];
        speak(s);
        watch(s, sayOpts.onPlay);
        return Promise.resolve(true);
      }
      return new Promise((done) => {
        const target = sayOpts.preempt ? preemptable() : undefined;
        if (target) {
          replacing = target;
          target.cutWhileOpen = target.open;
          // Close its message (`last: true`) so the comment starts a new one, which is what `preemptible` lets
          // replace the rest; then stop the model, so nothing more is sent.
          if (target.open) text("", true, target);
          target.stop();
        }
        queue.push({ text: s, done, target, boundary: false, onPlay: sayOpts.onPlay });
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
      for (const w of [...playWatch]) fire(w, undefined);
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
