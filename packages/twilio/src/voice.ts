/**
 * Twilio ConversationRelay: Twilio does speech-to-text and text-to-speech on the call, and your server gets the
 * caller's words over a WebSocket and sends back text. This entry adds what a call needs and a chat doesn't:
 * when the agent may speak, what the caller actually heard, and the TwiML to start it.
 *
 * Message shapes follow Twilio's ConversationRelay docs as of December 2026.
 */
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
  /** With `events`: `agentSpeaking` / `clientSpeaking` ("on" | "off"), `tokensPlayed`. */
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
  /** The caller cut the agent off. `heard` is `heardText(…)`, also on the stopped reply. */
  onInterrupt?: (heard: string, reply: RelayReply | undefined) => void;
  onDtmf?: (digit: string) => void;
  onError?: (description: string) => void;
  /** Every message in and out, for logs. */
  onMessage?: (msg: RelayMessage | Record<string, unknown>, direction: "in" | "out") => void;
  /** How long both sides must be quiet before a queued `say()` goes out: covers the gaps between sentences. Default 400 ms. */
  quietMs?: number;
  /** If speech Twilio was sent never starts (a TTS error), stop waiting for it after this long. Default 5000 ms. */
  audioTimeoutMs?: number;
};

export type ConversationRelay = {
  /** Hand it each WebSocket message, as received. */
  receive(data: string): void;
  /** Start the answer to the caller's prompt. Stops the previous reply if it's still going. */
  reply(): RelayReply;
  /**
   * Speak without the caller having asked: an event from the screen, a status update. It waits until neither the
   * caller nor the agent is speaking, so it never talks over anyone; `cutIn: true` sends it now and replaces what
   * the agent is saying. Resolves when sent; `false` if the call ended first.
   */
  say(text: string, opts?: { cutIn?: boolean }): Promise<boolean>;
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

  let setup: RelaySetup | undefined;
  let callerSpeaking = false;
  let agentSpeaking = false;
  /** Text sent whose audio hasn't started yet: the agent is about to speak. */
  let awaitingAudioSince = 0;
  let quietSince = Date.now();
  let current: (RelayReply & { stop(heard?: string): void; open: boolean }) | undefined;
  const queue: { text: string; done: (sent: boolean) => void }[] = [];
  let timer: ReturnType<typeof setTimeout> | undefined;
  let closed = false;

  const out = (msg: Record<string, unknown>) => {
    if (closed) return;
    opts.onMessage?.(msg, "out");
    opts.send(JSON.stringify(msg));
  };
  // Preemptible: a later turn (a tap on the screen, `cutIn`) replaces what's still queued instead of waiting behind it.
  const text = (token: string, last: boolean) => {
    if (token) awaitingAudioSince = Date.now();
    out({ type: "text", token, last, interruptible: true, preemptible: true });
  };
  const speak = (s: string) => {
    const [sentences, rest] = takeSentences(s + " ");
    for (const x of [...sentences, rest.trim()].filter(Boolean)) text(x, false);
    text("", true);
  };

  function busy() {
    if (awaitingAudioSince && Date.now() - awaitingAudioSince > audioTimeoutMs) awaitingAudioSince = 0;
    return callerSpeaking || agentSpeaking || awaitingAudioSince > 0 || !!current?.open;
  }

  function flush() {
    clearTimeout(timer);
    timer = undefined;
    if (closed || !queue.length) return;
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
    const next = queue.shift()!;
    speak(next.text);
    next.done(true);
    flush(); // busy now until its audio plays; this arms the timeout
  }

  const quiet = () => {
    quietSince = Date.now();
    flush();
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
          const reply = current;
          reply?.stop(heard);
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
            if (on) awaitingAudioSince = 0;
            else quiet();
          }
          break;
        }
      }
    },

    reply() {
      current?.stop();
      let sent = "";
      let buf = "";
      let heard: string | undefined;
      let stopped = false;
      const r = {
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
            text(s, false);
          }
        },
        end() {
          if (stopped || !r.open) return;
          r.open = false;
          const rest = buf.trim();
          if (rest) sent += (sent ? " " : "") + rest;
          text(rest, true);
          quiet();
        },
        stop(h?: string) {
          if (stopped) return;
          stopped = true;
          r.open = false;
          if (h !== undefined) heard = h;
          if (current === r) current = undefined;
          quiet();
        },
      };
      current = r;
      return r;
    },

    say(s, sayOpts) {
      if (closed) return Promise.resolve(false);
      if (sayOpts?.cutIn) {
        current?.stop();
        speak(s);
        return Promise.resolve(true);
      }
      return new Promise((done) => {
        queue.push({ text: s, done });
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
