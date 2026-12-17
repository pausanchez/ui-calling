// What ConversationRelay does with text it hasn't started saying when the caller speaks (UIC-159), on a real call.
// It talks to Twilio's protocol directly, without our relay, and logs every message both ways with its time.
//
//   cloudflared tunnel --url http://localhost:3199      # prints https://<name>.trycloudflare.com
//   npx tsx -C ui-calling-source scripts/probe-relay.ts # TWILIO_AUTH_TOKEN from .env, if set, checks signatures
//
// Point your number's voice webhook (HTTP POST) at https://<name>.trycloudflare.com/voice, open
// http://localhost:3199/ (what to do and when, live) and call the number. Each test shows "¡AHORA!" at a random
// moment and sends a comment `sendMs` after it, so the caller's word or cough reaches Twilio about when the text
// does, before its audio starts. After each test it asks whether you heard the comment. The log (a JSON line per
// message, ms since the call started) goes to the path it prints, and a summary per test when the call ends.
import { appendFileSync, existsSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { WebSocketServer, type WebSocket } from "ws";
import { validateTwilioSignature } from "@ui-calling/twilio";

for (const f of [process.env.PROBE_ENV_FILE ?? "", ".env", "../../../.env"]) if (f && existsSync(f)) { process.loadEnvFile(f); break; }
const PORT = Number(process.env.PORT ?? 3199);
const AUTH_TOKEN = process.env.TWILIO_AUTH_TOKEN ?? "";
const LOG = process.env.PROBE_LOG ?? join(tmpdir(), `probe-relay-${new Date().toISOString().replace(/[:.]/g, "-")}.jsonl`);
if (!AUTH_TOKEN) console.warn("TWILIO_AUTH_TOKEN isn't set: signatures aren't checked (fine for a few minutes' probe).");

type Test = {
  id: string;
  /** What to do at "¡AHORA!", on the screen and said in the cue. */
  act: "di hola" | "tose una vez";
  /** How long after "¡AHORA!" the comment goes: a reaction takes 250-400 ms, Twilio's audio about 300 ms more. */
  sendMs: number;
  day: string;
};
const TESTS: Test[] = [
  { id: "1-hola-300", act: "di hola", sendMs: 300, day: "lunes" },
  { id: "2-hola-500", act: "di hola", sendMs: 500, day: "martes" },
  { id: "3-hola-700", act: "di hola", sendMs: 700, day: "miércoles" },
  { id: "4-tos-300", act: "tose una vez", sendMs: 300, day: "jueves" },
  { id: "5-tos-600", act: "tose una vez", sendMs: 600, day: "viernes" },
];
const numbers = ["uno", "dos", "tres", "cuatro", "cinco"];

// ---------------------------------------------------------------- The screen (localhost only)

let screen = { step: "Esperando la llamada…", big: "", detail: "", now: false, test: "" };
const show = (s: Partial<typeof screen>) => (screen = { step: "", big: "", detail: "", now: false, test: screen.test, ...s });
const page = `<!doctype html><meta charset="utf-8"><title>Sonda</title>
<style>body{font:20px system-ui;margin:0;display:flex;flex-direction:column;align-items:center;justify-content:center;height:100vh;text-align:center;background:#111;color:#eee}
#test{opacity:.6}#step{font-size:28px;margin:12px}#big{font-size:64px;font-weight:700;margin:16px}#detail{opacity:.8;max-width:30em}
body.now{background:#0a7d2c}body.now #big{font-size:120px}</style>
<div id="test"></div><div id="step"></div><div id="big"></div><div id="detail"></div>
<script>setInterval(async()=>{const s=await (await fetch("/state")).json();for(const k of["test","step","big","detail"])document.getElementById(k).textContent=s[k];document.body.className=s.now?"now":""},80)</script>`;

const publicUrl = (req: import("node:http").IncomingMessage) =>
  process.env.PUBLIC_URL ?? `${req.headers["x-forwarded-proto"] ?? "https"}://${req.headers.host}`;
/** The screen is for this machine: through the tunnel, cloudflared adds cf-connecting-ip. */
const local = (req: import("node:http").IncomingMessage) => !req.headers["cf-connecting-ip"] && /^(localhost|127\.0\.0\.1)(:|$)/.test(req.headers.host ?? "");

const twiml = (wsUrl: string) => `<?xml version="1.0" encoding="UTF-8"?>
<Response>
  <Connect>
    <ConversationRelay url="${wsUrl}" language="es-ES" welcomeGreeting="Hola, soy la sonda. Mira la pantalla: te dirá qué hacer en cada prueba. Di vale cuando quieras empezar." ignoreBackchannel="true" events="speaker-events tokens-played" />
  </Connect>
</Response>`;

const server = createServer(async (req, res) => {
  const path = new URL(req.url ?? "/", "http://x").pathname;
  if (req.method === "GET" && local(req) && path === "/") return void res.writeHead(200, { "content-type": "text/html" }).end(page);
  if (req.method === "GET" && local(req) && path === "/state") return void res.writeHead(200, { "content-type": "application/json", "cache-control": "no-store" }).end(JSON.stringify(screen));
  if (req.method !== "POST" || path !== "/voice") return void res.writeHead(404).end();
  let body = "";
  for await (const chunk of req) body += chunk;
  const form = Object.fromEntries(new URLSearchParams(body));
  const url = `${publicUrl(req)}/voice`;
  if (AUTH_TOKEN && !(await validateTwilioSignature(AUTH_TOKEN, url, form, String(req.headers["x-twilio-signature"] ?? "")))) {
    console.warn(`/voice refused: bad signature for ${url} (set PUBLIC_URL to the address Twilio calls)`);
    return void res.writeHead(403).end();
  }
  console.log(`call ${form.CallSid} answered`);
  res.writeHead(200, { "content-type": "text/xml" }).end(twiml(`${publicUrl(req).replace(/^http/, "ws")}/ws`));
});

const wss = new WebSocketServer({ noServer: true });
server.on("upgrade", async (req, socket, head) => {
  const url = `${publicUrl(req).replace(/^http/, "ws")}/ws`;
  const ok = new URL(req.url ?? "/", "http://x").pathname === "/ws" &&
    (!AUTH_TOKEN || (await validateTwilioSignature(AUTH_TOKEN, url, undefined, String(req.headers["x-twilio-signature"] ?? ""))));
  if (!ok) return void socket.end("HTTP/1.1 403 Forbidden\r\n\r\n");
  wss.handleUpgrade(req, socket, head, (ws) => probe(ws));
});

type Result = { id: string; nowAt?: number; sentAt?: number; agentOn: number[]; played: string[]; interrupts: { t: number; utterance: string; ms?: number }[]; clientOn: number[]; prompts: string[]; answer?: string };

function probe(ws: WebSocket) {
  const t0 = Date.now();
  const at = () => Date.now() - t0;
  const log = (dir: "in" | "out" | "note", msg: unknown) => {
    const line = JSON.stringify({ t: at(), dir, msg });
    appendFileSync(LOG, line + "\n");
    console.log(line);
  };
  const say = (text: string) => {
    for (const m of [{ type: "text", token: text + " ", last: false, interruptible: true, preemptible: false }, { type: "text", token: "", last: true, interruptible: true, preemptible: false }]) {
      log("out", m);
      ws.send(JSON.stringify(m));
    }
  };

  let agentSpeaking = false;
  let clientSpeaking = false;
  let lastActivity = Date.now();
  const results: Result[] = [];
  let current: Result | undefined;
  let waiting: { kind: "prompt" | "agent-off"; resolve: () => void } | undefined;
  const until = (kind: "prompt" | "agent-off", ms: number) =>
    new Promise<boolean>((resolve) => {
      const timer = setTimeout(() => (waiting = undefined, log("note", `timed out waiting for ${kind}`), resolve(false)), ms);
      waiting = { kind, resolve: () => (clearTimeout(timer), waiting = undefined, resolve(true)) };
    });
  const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
  /** Nobody spoke and nothing played for `ms`: whatever the comment did is over. */
  const settle = async (ms: number, max = 20_000) => {
    const end = Date.now() + max;
    while (Date.now() < end && (agentSpeaking || clientSpeaking || Date.now() - lastActivity < ms)) await sleep(100);
  };
  let lastPrompt = "";

  ws.on("message", (data) => {
    const msg = JSON.parse(String(data));
    log("in", msg);
    lastActivity = Date.now();
    if (msg.type === "prompt" && msg.last !== false) {
      lastPrompt = msg.voicePrompt ?? "";
      current?.prompts.push(lastPrompt);
      if (waiting?.kind === "prompt") waiting.resolve();
    } else if (msg.type === "interrupt") {
      current?.interrupts.push({ t: at(), utterance: msg.utteranceUntilInterrupt ?? "", ms: msg.durationUntilInterruptMs });
    } else if (msg.type === "info" && msg.name === "agentSpeaking") {
      agentSpeaking = msg.value === "on";
      if (agentSpeaking && current?.sentAt !== undefined) current.agentOn.push(at());
      if (!agentSpeaking && waiting?.kind === "agent-off") waiting.resolve();
    } else if (msg.type === "info" && msg.name === "clientSpeaking") {
      clientSpeaking = msg.value === "on";
      if (clientSpeaking) current?.clientOn.push(at());
    } else if (msg.type === "info" && msg.name === "tokensPlayed") {
      if (current?.sentAt !== undefined) current.played.push(String(msg.value ?? msg.text ?? msg.tokens ?? ""));
    } else if (msg.type === "setup") {
      void run();
    }
  });
  ws.on("close", () => {
    log("note", "closed");
    show({ step: "Llamada terminada", big: "Gracias", test: "" });
    console.log(`\nSummary (log: ${LOG})`);
    for (const r of results) {
      const rel = (t: number) => t - (r.nowAt ?? 0);
      console.log(`${r.id}: ahora→send ${r.sentAt !== undefined ? rel(r.sentAt) : "-"} ms; clientSpeaking on at ${JSON.stringify(r.clientOn.map(rel))}; agentSpeaking on at ${JSON.stringify(r.agentOn.map(rel))}; interrupts ${JSON.stringify(r.interrupts.map((i) => ({ ...i, t: rel(i.t) })))}; played ${JSON.stringify(r.played)}; caller said ${JSON.stringify(r.prompts)}; heard? ${JSON.stringify(r.answer)} (day was ${TESTS.find((x) => x.id === r.id)?.day})`);
    }
    appendFileSync(LOG, JSON.stringify({ t: at(), dir: "summary", results }) + "\n");
  });

  async function run() {
    show({ step: "Escucha el saludo", detail: "Cuando acabe, di «vale»." });
    await until("prompt", 60_000);
    for (const [i, test] of TESTS.entries()) {
      await settle(800);
      show({ test: `Prueba ${i + 1} de ${TESTS.length}`, step: "Escucha la indicación…", big: test.act === "di hola" ? "Di «hola»" : "Tose una vez", detail: "Espera a que la pantalla se ponga verde y diga ¡AHORA!" });
      log("note", `test ${test.id}`);
      say(`Prueba ${numbers[i]}. Cuando la pantalla diga ahora, ${test.act}.`);
      await until("agent-off", 20_000);
      show({ step: "Prepárate", big: test.act === "di hola" ? "Di «hola»…" : "Tose…", detail: "…en cuanto se ponga verde. No digas nada más." });
      await sleep(1500 + Math.random() * 1500);
      current = { id: test.id, agentOn: [], played: [], interrupts: [], clientOn: [], prompts: [] };
      results.push(current);
      current.nowAt = at();
      show({ step: "", big: "¡AHORA!", detail: test.act === "di hola" ? "Di «hola»" : "Tose una vez", now: true });
      log("note", `ahora ${test.id}`);
      await sleep(test.sendMs);
      current.sentAt = at();
      log("note", `comment ${test.id} sent`);
      say(`Comentario ${numbers[i]}: la pantalla dice que has elegido el ${test.day}.`);
      await sleep(600);
      show({ step: "Calla y escucha", big: "🤫", detail: "Puede que oigas un comentario, o no." });
      await settle(3000);
      const r = current;
      current = undefined; // the question's reports are not the comment's
      show({ step: "Responde", big: "¿Qué día decía?", detail: "Di el día que has oído, o «no» si no has oído ningún comentario." });
      say(`¿Has oído el comentario? Di qué día decía, o di no.`);
      const answered = await until("prompt", 25_000);
      r.answer = answered ? lastPrompt : undefined;
    }
    await settle(800);
    show({ step: "Hecho", big: "Puedes colgar", detail: "" });
    say("Ya está, gracias. Puedes colgar.");
  }
}

server.listen(PORT, () => console.log(`Probe on http://localhost:${PORT}: screen at /, voice webhook /voice, log ${LOG}`));
