/**
 * Twilio's side of a phone call, to check a ConversationRelay server with no phone, no Twilio account and no
 * network: `simulateCall()` calls your voice webhook, opens the WebSocket its TwiML names, speaks as the caller and
 * plays your agent's text back; `fakeTwilioApi()` takes the SMS `sendSms` sends and the calls `startCall` places,
 * and plays each call's outcome (a person, a voicemail, no answer). Node 22 or later (its WebSocket).
 */
import type { RelaySetup } from "./voice.js";

/** `X-Twilio-Signature` for `url` and `params`, as Twilio makes it with your Auth Token (what `validateTwilioSignature` checks). */
export async function twilioSignature(authToken: string, url: string, params: Record<string, string> = {}) {
  const data = url + Object.keys(params).sort().map((k) => k + params[k]).join("");
  const key = await crypto.subtle.importKey("raw", new TextEncoder().encode(authToken), { name: "HMAC", hash: "SHA-1" }, false, ["sign"]);
  return btoa(String.fromCharCode(...new Uint8Array(await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(data)))));
}

export type SimulatedCallOptions = {
  /** Your voice webhook, as Twilio calls it: "http://localhost:3000/voice". Its TwiML names the WebSocket. */
  webhook: string;
  /** Sign the webhook and the WebSocket handshake with this Auth Token, as Twilio does. Leave it out to send no signature. */
  authToken?: string;
  /** The caller, E.164. Default "+34600000001". "anonymous" is a withheld number. On a call you placed, your number. */
  from?: string;
  /** Your Twilio number. Default "+34900000000". On a call you placed, the person's. */
  to?: string;
  /** Default "inbound". "outbound-api" for a call `startCall` placed (`fakeTwilioApi().calls[i].answer()` sets it, with `from` and `to` swapped). */
  direction?: string;
  /** Twilio's `AnsweredBy` in the webhook's form, as with `startCall`'s `machineDetection`: "human", "machine_start", … Default none. */
  answeredBy?: string;
  /** Default a new "CA…" each call. */
  callSid?: string;
  /** The `lang` of the caller's prompts. Default the TwiML's `language`, else "en-US". */
  lang?: string;
  /** Milliseconds of audio per character played. Default 5: much faster than a real voice, so checks are quick. */
  msPerChar?: number;
  /**
   * How long the agent must stay quiet before `say()` and `listen()` return what it said. Default 1000 ms. Raise it
   * for a real model, which can think for seconds between a tool call and its next words.
   */
  quietMs?: number;
  /** Every message on the WebSocket, both ways, for logs. */
  onMessage?: (msg: Record<string, unknown>, direction: "in" | "out") => void;
};

export type SimulatedCall = {
  /** What the webhook answered. */
  twiml: string;
  /** The `setup` message the call started with. */
  setup: RelaySetup;
  /** Everything the caller heard, segment by segment, the welcome greeting first. */
  heard: string[];
  /**
   * The caller speaks (`clientSpeaking` on and off, then a `prompt`). Resolves with what the agent says back once it
   * has been quiet for `quietMs`, or `""` if it says nothing within `timeoutMs` (default 15 s).
   */
  say(text: string, opts?: { timeoutMs?: number }): Promise<string>;
  /**
   * The caller cuts the agent off. In Twilio's order: `clientSpeaking` on, `agentSpeaking` off, `interrupt` with what
   * was played (what wasn't is dropped), then `clientSpeaking` off and the `prompt`. Not playing: `say(text)`.
   */
  interrupt(text: string, opts?: { timeoutMs?: number }): Promise<string>;
  /** Wait for the agent to speak without being spoken to (a comment on a screen event): what it said, or `""` after `timeoutMs`. */
  listen(opts?: { timeoutMs?: number }): Promise<string>;
  /** Resolves when the agent's audio starts (at once if it's playing). */
  speaking(): Promise<void>;
  /** Hang up: the WebSocket closes. */
  hangUp(): Promise<void>;
};

const ACCOUNT = "AC00000000000000000000000000000000";

/** POST Twilio's form to a webhook, signed when there's an Auth Token, and return what it answered. */
async function postWebhook(url: string, form: Record<string, string>, authToken: string | undefined) {
  const headers: Record<string, string> = { "content-type": "application/x-www-form-urlencoded" };
  if (authToken) headers["x-twilio-signature"] = await twilioSignature(authToken, url, form);
  const res = await fetch(url, { method: "POST", headers, body: new URLSearchParams(form) });
  const text = await res.text();
  if (!res.ok) throw new Error(`${url} answered ${res.status}: ${text.slice(0, 200)}`);
  return text;
}

const unescape = (v: string) => v.replace(/&quot;/g, '"').replace(/&apos;/g, "'").replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&amp;/g, "&");

const attr = (twiml: string, name: string) => {
  const m = new RegExp(`<ConversationRelay\\b[^>]*\\s${name}="([^"]*)"`).exec(twiml)?.[1];
  return m === undefined ? undefined : unescape(m);
};

/**
 * A call to your number, played the way Twilio's ConversationRelay does:
 * - the webhook gets Twilio's form POST (signed with `authToken`), and must answer TwiML with `<ConversationRelay>`;
 * - the WebSocket at its `url` gets `setup`, then for each turn `clientSpeaking` on/off and a `prompt`;
 * - the text you send plays segment by segment (they end at a comma, colon or sentence end), each reported in
 *   `tokensPlayed` once played, between `agentSpeaking` on and off, at `msPerChar`;
 * - `interrupt()`, as Twilio does: `clientSpeaking` on, `agentSpeaking` off, then `interrupt` with what was played
 *   as `utteranceUntilInterrupt` (what's left is dropped), then the caller's `prompt`.
 *
 * ```ts
 * const call = await simulateCall({ webhook: "http://localhost:3000/voice", authToken: "test" });
 * console.log(await call.say("I want to change my appointment"));
 * await call.hangUp();
 * ```
 */
export async function simulateCall(opts: SimulatedCallOptions): Promise<SimulatedCall> {
  const callSid = opts.callSid ?? `CA${crypto.randomUUID().replace(/-/g, "")}`;
  const from = opts.from ?? "+34600000001";
  const to = opts.to ?? "+34900000000";
  const msPerChar = opts.msPerChar ?? 5;
  const quietMs = opts.quietMs ?? 1000;

  const direction = opts.direction ?? "inbound";
  const form: Record<string, string> = { AccountSid: ACCOUNT, CallSid: callSid, From: from, To: to, Direction: direction, CallStatus: direction === "inbound" ? "ringing" : "in-progress" };
  if (opts.answeredBy) form.AnsweredBy = opts.answeredBy;
  const twiml = await postWebhook(opts.webhook, form, opts.authToken);
  const url = attr(twiml, "url");
  if (!url) throw new Error(`The voice webhook's TwiML has no <ConversationRelay url="…">: ${twiml.slice(0, 200)}`);
  const lang = opts.lang ?? attr(twiml, "language") ?? "en-US";
  // The TwiML's <Parameter>s arrive in setup as customParameters (name before value, as conversationRelayTwiml writes them).
  const customParameters = Object.fromEntries(
    [...twiml.matchAll(/<Parameter\b[^>]*?\sname="([^"]*)"[^>]*?\svalue="([^"]*)"/g)].map((m) => [unescape(m[1]!), unescape(m[2]!)]),
  );

  const wsHeaders: Record<string, string> = {};
  if (opts.authToken) wsHeaders["x-twilio-signature"] = await twilioSignature(opts.authToken, url);
  // Node's WebSocket takes headers as a second argument (undici); the DOM type doesn't list them.
  const ws = new WebSocket(url, { headers: wsHeaders } as unknown as string[]);
  await new Promise<void>((resolve, reject) => {
    ws.addEventListener("open", () => resolve(), { once: true });
    ws.addEventListener("error", () => reject(new Error(`Couldn't open ${url} (a refused signature closes it before the handshake)`)), { once: true });
  });
  const closed = new Promise<void>((resolve) => ws.addEventListener("close", () => resolve(), { once: true }));

  const send = (msg: Record<string, unknown>) => {
    opts.onMessage?.(msg, "out");
    if (ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify(msg));
  };
  const info = (name: string, value: string) => send({ type: "info", name, value });

  // Twilio's audio: segments waiting to play, the one playing, and what this turn of the agent's has played.
  const queue: string[] = [];
  let buffer = "";
  let playing = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let turnPlayed = "";
  const heard: string[] = [];
  const listeners = new Set<() => void>();
  const changed = () => listeners.forEach((l) => l());

  const playNext = () => {
    const seg = queue.shift();
    if (seg === undefined) {
      playing = false;
      timer = undefined;
      info("agentSpeaking", "off");
      changed();
      return;
    }
    timer = setTimeout(() => {
      heard.push(seg);
      turnPlayed += seg;
      info("tokensPlayed", seg);
      changed();
      playNext();
    }, seg.length * msPerChar);
  };
  const play = (segments: string[]) => {
    queue.push(...segments);
    if (playing || !queue.length) return;
    playing = true;
    turnPlayed = "";
    info("agentSpeaking", "on");
    changed();
    playNext();
  };

  ws.addEventListener("message", (e) => {
    let msg: Record<string, unknown>;
    try {
      msg = JSON.parse(String(e.data));
    } catch {
      return;
    }
    opts.onMessage?.(msg, "in");
    if (msg.type !== "text") return;
    buffer += String(msg.token ?? "");
    // Twilio splits where a comma, colon or sentence end meets a space; a message's end closes the last segment.
    const parts = buffer.split(/(?<=[,:;.!?…]["»)]?\s)/);
    buffer = msg.last ? "" : parts.pop()!;
    play(parts.filter((p) => p.trim()));
  });

  /** Resolves with what the agent says from now until it has been quiet for `quietMs`. */
  const listen = ({ timeoutMs = 15_000 } = {}) =>
    new Promise<string>((resolve) => {
      const start = heard.length;
      let quiet: ReturnType<typeof setTimeout> | undefined;
      const done = () => {
        clearTimeout(quiet);
        clearTimeout(timeout);
        listeners.delete(check);
        resolve(heard.slice(start).join("").replace(/\s+/g, " ").trim());
      };
      const timeout = setTimeout(done, timeoutMs);
      function check() {
        clearTimeout(quiet);
        if (!playing && heard.length > start) quiet = setTimeout(done, quietMs);
      }
      listeners.add(check);
      closed.then(done);
    });

  const say = (text: string, o?: { timeoutMs?: number }, speaking = false) => {
    const answer = listen(o);
    if (!speaking) info("clientSpeaking", "on");
    info("clientSpeaking", "off");
    send({ type: "prompt", voicePrompt: text, lang, last: true });
    return answer;
  };

  // Twilio documents the setup of a call to you only: on a placed call, its direction and callStatus are a guess.
  send({ type: "setup", sessionId: `VX${callSid.slice(2)}`, callSid, from, to, direction, callType: "PSTN", callStatus: direction === "inbound" ? "RINGING" : "IN-PROGRESS", customParameters });
  // The welcome greeting plays from Twilio, before your server says anything: reported like any other text.
  const greeting = attr(twiml, "welcomeGreeting");
  if (greeting) {
    const said = listen({ timeoutMs: 5000 });
    play([greeting]);
    await said;
  }

  return {
    twiml,
    setup: { type: "setup", sessionId: `VX${callSid.slice(2)}`, callSid, from, to, direction, customParameters },
    heard,
    say,
    listen,
    interrupt(text, o) {
      if (!playing) return say(text, o);
      // In Twilio's order, as on real calls: the caller starts speaking, the audio stops, then `interrupt` (1-3 ms).
      info("clientSpeaking", "on");
      clearTimeout(timer);
      queue.length = 0;
      buffer = "";
      playing = false;
      info("agentSpeaking", "off");
      send({ type: "interrupt", utteranceUntilInterrupt: turnPlayed, durationUntilInterruptMs: turnPlayed.length * msPerChar });
      changed();
      return say(text, o, true);
    },
    speaking: () =>
      new Promise<void>((resolve) => {
        if (playing) return resolve();
        const check = () => playing && (listeners.delete(check), resolve());
        listeners.add(check);
      }),
    async hangUp() {
      clearTimeout(timer);
      ws.close();
      await closed;
    },
  };
}

/** What your voice webhook did with a call a machine answered (`FakeTwilioCall.answerByMachine()`). */
export type MachineAnswer = {
  /** What the webhook answered. */
  twiml: string;
  /** The `AnsweredBy` Twilio sent: "machine_start" (`machineDetection: "hang-up"`), "machine_end_beep" ("leave-message"), or `undefined` without detection. */
  answeredBy: string | undefined;
  /** The TwiML puts the call on ConversationRelay: your agent would be talking to the voicemail. */
  connected: boolean;
  /** Each `<Say>` in it, the message left on the recording. */
  said: string[];
  /** It ends in `<Hangup>`. */
  hungUp: boolean;
};

/** A call `startCall` placed through `fakeTwilioApi()`. Play what happens next with one of its methods. */
export type FakeTwilioCall = {
  sid: string;
  to: string;
  from: string;
  url: string;
  statusCallback: string | undefined;
  /** Every parameter `startCall` sent, as Twilio names them: `Timeout`, `MachineDetection`, … */
  params: Record<string, string>;
  /**
   * A person picks up: `simulateCall()` on the call's `url`, with `from` your number, `to` theirs, `direction`
   * "outbound-api", and `AnsweredBy: "human"` when `MachineDetection` was asked for. Its `hangUp()` also posts
   * "completed" to `statusCallback`.
   */
  answer(opts?: Omit<SimulatedCallOptions, "webhook" | "from" | "to" | "callSid" | "direction" | "answeredBy">): Promise<SimulatedCall>;
  /**
   * A voicemail picks up. With `MachineDetection`, the webhook gets `AnsweredBy` ("machine_start", or
   * "machine_end_beep" for `DetectMessageEnd`; `answeredBy` to pick another); without it, Twilio can't tell and
   * requests the webhook as for a person. Then "completed" goes to `statusCallback`.
   */
  answerByMachine(opts?: { authToken?: string; answeredBy?: string }): Promise<MachineAnswer>;
  /** Nobody picks up within `Timeout`, or they reject it ("no-answer"), or "busy", "failed", "canceled": only `statusCallback` hears of it. */
  unanswered(status?: "no-answer" | "busy" | "failed" | "canceled", opts?: { authToken?: string }): Promise<void>;
};

export type FakeTwilioApi = {
  /** Pass it to `sendSms(credentials, sms, { fetch })` (or `startCall`). */
  fetch: typeof fetch;
  /** Every SMS taken, oldest first. */
  messages: { to: string; from?: string | undefined; body: string }[];
  /** Every call `startCall` placed, oldest first. */
  calls: FakeTwilioCall[];
  /** Refuse SMS as Twilio does, e.g. `{ status: 400, code: 21408, message: "Permission to send an SMS has not been enabled" }`; `undefined` to accept them again. */
  fail?: { status: number; code: number; message: string } | undefined;
};

/**
 * Twilio's REST API, faked: it takes `sendSms`'s texts and `startCall`'s calls and keeps them, so you can read the
 * link a caller would get and play each call's outcome. `onMessage` sees each text as it comes; `authToken` signs
 * what the calls post to your webhooks, as Twilio does (each method can take its own).
 */
export function fakeTwilioApi(opts: { onMessage?: (sms: FakeTwilioApi["messages"][number]) => void; authToken?: string } = {}): FakeTwilioApi {
  const placed = (sid: string, form: URLSearchParams): FakeTwilioCall => {
    const params = Object.fromEntries(form);
    const call = { sid, to: params.To ?? "", from: params.From ?? "", url: params.Url ?? "", statusCallback: params.StatusCallback };
    const detection = params.MachineDetection;
    const status = async (CallStatus: string, authToken = opts.authToken, extra: Record<string, string> = {}) => {
      if (!call.statusCallback) return;
      await postWebhook(call.statusCallback, { AccountSid: ACCOUNT, CallSid: sid, From: call.from, To: call.to, Direction: "outbound-api", CallStatus, ...extra }, authToken);
    };
    return {
      ...call,
      params,
      async answer(o = {}) {
        const authToken = o.authToken ?? opts.authToken;
        const simulated = await simulateCall({ ...o, authToken, webhook: call.url, from: call.from, to: call.to, callSid: sid, direction: "outbound-api", ...(detection && { answeredBy: "human" }) });
        const hangUp = simulated.hangUp;
        simulated.hangUp = async () => {
          await hangUp();
          await status("completed", authToken, { CallDuration: "1" });
        };
        return simulated;
      },
      async answerByMachine(o = {}) {
        const authToken = o.authToken ?? opts.authToken;
        const by = detection ? (o.answeredBy ?? (detection === "DetectMessageEnd" ? "machine_end_beep" : "machine_start")) : undefined;
        const form: Record<string, string> = { AccountSid: ACCOUNT, CallSid: sid, From: call.from, To: call.to, Direction: "outbound-api", CallStatus: "in-progress" };
        if (by) form.AnsweredBy = by;
        const twiml = await postWebhook(call.url, form, authToken);
        await status("completed", authToken, { CallDuration: "1" });
        return {
          twiml,
          answeredBy: by,
          connected: /<ConversationRelay\b/.test(twiml),
          said: [...twiml.matchAll(/<Say\b[^>]*>([^]*?)<\/Say>/g)].map((m) => unescape(m[1]!.trim())),
          hungUp: /<Hangup\b[^>]*\/?>\s*<\/Response>\s*$/.test(twiml),
        };
      },
      unanswered: (s = "no-answer", o = {}) => status(s, o.authToken ?? opts.authToken, { CallDuration: "0" }),
    };
  };
  const api: FakeTwilioApi = {
    messages: [],
    calls: [],
    fetch: async (input, init) => {
      const path = new URL(String(input instanceof Request ? input.url : input)).pathname;
      const form = new URLSearchParams(String(init?.body ?? ""));
      if (api.fail) return Response.json({ code: api.fail.code, message: api.fail.message, more_info: `https://www.twilio.com/docs/errors/${api.fail.code}` }, { status: api.fail.status });
      const sid = crypto.randomUUID().replace(/-/g, "");
      if (path.endsWith("/Messages.json")) {
        const sms = { to: form.get("To") ?? "", from: form.get("From") ?? undefined, body: form.get("Body") ?? "" };
        api.messages.push(sms);
        opts.onMessage?.(sms);
        return Response.json({ sid: `SM${sid}`, status: "queued" }, { status: 201 });
      }
      if (path.endsWith("/Calls.json")) {
        api.calls.push(placed(`CA${sid}`, form));
        return Response.json({ sid: `CA${sid}`, status: "queued" }, { status: 201 });
      }
      return Response.json({ code: 20404, message: `Not faked: ${path}` }, { status: 404 });
    },
  };
  return api;
}
