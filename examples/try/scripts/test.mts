// The whole demo end to end, in-process: the same handlers the Next.js routes call, on PGlite (Postgres in
// WebAssembly), so it needs no server, no Vercel and no API key. Run: npm test
import assert from "node:assert/strict";
import { PGlite } from "@electric-sql/pglite";
import { createDemo, VISITOR_COOKIE } from "../src/server/demo";
import type { ChatMessage } from "../src/server/visitors";

const db = new PGlite();
const count = async (sql: string, params: unknown[] = []) => (await db.query<{ n: number }>(sql, params)).rows[0]!.n;
const pending: Promise<unknown>[] = [];
const demo = createDemo({ db, baseUrl: "https://try.example", keepAlive: (p) => pending.push(p), cronSecret: "cron-secret-for-tests" });
const settle = async () => {
  while (pending.length) await pending.shift();
};

const base = "https://try.example";
type Chat = { messages: ChatMessage[]; carrierDown: boolean };

/** A browser: keeps the visitor cookie the server sets, like the real one does. */
function visitor() {
  let cookie: string | undefined;
  const call = async (path: string, init: RequestInit = {}) => {
    const headers = new Headers(init.headers);
    if (cookie) headers.set("cookie", cookie);
    const res = await demo.chat(new Request(base + path, { ...init, headers }));
    const set = res.headers.get("set-cookie");
    if (set) cookie = set.split(";")[0];
    return res;
  };
  const post = (path: string, body: unknown) => call(path, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
  return {
    get cookie() {
      return cookie;
    },
    chat: async () => (await (await call("/api/chat")).json()) as Chat,
    say: async (text: string, locale = "en") => {
      const res = await post("/api/chat", { text, locale });
      assert.equal(res.status, 200, await res.clone().text());
      return (await res.json()) as Chat;
    },
    post,
  };
}

const screen = (url: string) => {
  const token = url.split("/s/")[1]!;
  const api = (path: string, init?: RequestInit) => demo.screens(new Request(`${base}/api/ui/sessions/${token}${path}`, init));
  const emit = (type: string, payload: unknown = {}) =>
    api("/events", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ type, payload }) });
  return { api, emit };
};

let failures = 0;
async function check(name: string, fn: () => Promise<void>) {
  try {
    await fn();
    console.log(`  ok  ${name}`);
  } catch (err) {
    failures++;
    console.log(`  FAIL ${name}\n${err instanceof Error ? err.stack : err}`);
  }
}

console.log("try demo");

const a = visitor();

await check("a first visit gets a cookie and an empty chat, and reading makes no row", async () => {
  const chat = await a.chat();
  assert.deepEqual(chat.messages, []);
  assert.match(a.cookie ?? "", new RegExp(`^${VISITOR_COOKIE}=[A-Za-z0-9_-]{32}$`));
  assert.equal((await count("SELECT count(*)::int AS n FROM try_visitors")), 0);
});

let link = "";
await check("the whole loop: message, screen link, action on the screen, and the agent answers knowing what was done", async () => {
  const chat = await a.say("Where is my order?");
  const sent = chat.messages.at(-1)!;
  assert.equal(sent.role, "agent");
  assert.ok(sent.link, "the agent's reply carries the screen's link");
  assert.equal(sent.link.label, "View order");
  link = sent.link.url;
  assert.ok(link.startsWith("https://try.example/s/"));

  const s = screen(link);
  const opened = await s.api("");
  assert.equal(opened.status, 200);
  const order = (await opened.json()).data;
  assert.equal(order.id, "A-1042");
  assert.equal((await s.emit("opened")).status, 200);
  const slot = order.rescheduleOptions[0];
  const moved = await s.emit("reschedule_delivery", slot);
  assert.equal(moved.status, 200);
  assert.deepEqual((await moved.json()).data.eta, slot);

  await settle(); // the woken turn, which Vercel keeps alive with waitUntil
  const after = (await a.chat()).messages.at(-1)!;
  assert.equal(after.role, "agent");
  assert.match(after.text, new RegExp(`your delivery is now on \\w+day,? \\d+ \\w+, ${slot.window}`));
  assert.match(after.context ?? "", /<ui_events/, "what the agent read is shown with the reply");
  assert.match(after.context ?? "", new RegExp(`move the delivery to ${slot.date}`));
});

await check("quiet events ride along: after only looking, the agent knows the screen was opened", async () => {
  const chat = await a.say("Where is my order?");
  const s = screen(chat.messages.at(-1)!.link!.url);
  await s.emit("opened");
  await s.emit("viewed_items");
  await settle();
  assert.equal((await a.chat()).messages.at(-1)!.role, "agent", "quiet events don't make the agent write");
  const reply = (await a.say("thanks")).messages.at(-1)!;
  assert.match(reply.text, /I saw you opened order A-1042/);
  assert.match(reply.context ?? "", /expanded the item list/);
});

const b = visitor();
await check("another visitor has their own chat, and can't see or reset anyone else's", async () => {
  assert.deepEqual((await b.chat()).messages, []);
  await b.say("hello");
  const res = await b.post("/api/chat/reset", {});
  assert.equal(res.status, 200);
  assert.ok((await a.chat()).messages.length >= 6, "a's chat survives b's reset");
  assert.notEqual(a.cookie, b.cookie);
  // The link a got still shows a's order to whoever holds it (a link is a bearer token), never b's chat.
  assert.equal((await screen(link).api("")).status, 200);
});

await check("the carrier switch is per visitor: a's outage fails a's booking, the agent hears why, b's still works", async () => {
  await a.post("/api/chat/carrier", { down: true });
  const s = screen((await a.say("I want to change the delivery")).messages.at(-1)!.link!.url);
  const order = (await (await s.api("")).json()).data;
  await s.emit("opened");
  const failed = await s.emit("reschedule_delivery", order.rescheduleOptions[0]);
  assert.equal(failed.status, 502);
  assert.equal((await failed.json()).reason, "carrier_unavailable");
  await settle();
  const told = (await a.chat()).messages.at(-1)!;
  assert.match(told.text, /didn't answer, so your delivery hasn't changed/);
  assert.match(told.context ?? "", /carrier_unavailable/);

  const sb = screen((await b.say("Where is my order?")).messages.at(-1)!.link!.url);
  const orderB = (await (await sb.api("")).json()).data;
  assert.equal((await sb.emit("reschedule_delivery", orderB.rescheduleOptions[1])).status, 200, "b's carrier is up");
  await settle();
  await a.post("/api/chat/carrier", { down: false });
});

await check("Spanish: the agent answers in the visitor's language and the screen opens in it", async () => {
  const c = visitor();
  const reply = (await c.say("¿Dónde está mi pedido?", "es")).messages.at(-1)!;
  assert.match(reply.text, /Aquí tienes tu pedido A-1042/);
  assert.equal(reply.link?.label, "Ver pedido");
  assert.equal((await (await screen(reply.link!.url).api("")).json()).locale, "es");
});

await check("no dev routes, even on localhost: they would open any visitor's screen", async () => {
  for (const host of ["http://localhost:3000", "http://127.0.0.1:3000", base]) {
    const res = await demo.screens(new Request(`${host}/api/ui/dev/links`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ surface: "order_status", input: { order_id: "A-1042" } }) }));
    assert.equal(res.status, 404, host);
  }
});

await check("chat writes need JSON (a form on another site can't post one), and empty or long text is handled", async () => {
  const v = visitor();
  await v.chat();
  const form = await demo.chat(new Request(base + "/api/chat", { method: "POST", headers: { "content-type": "application/x-www-form-urlencoded", cookie: v.cookie! }, body: "text=hi" }));
  assert.equal(form.status, 415);
  assert.equal((await v.post("/api/chat", { text: "  " })).status, 400);
  const long = await v.say("x".repeat(5000));
  assert.equal(long.messages.find((m) => m.role === "user")!.text.length, 500);
});

await check("a script sending many messages is slowed down, and a chat keeps at most 60 messages", async () => {
  const v = visitor();
  for (let i = 0; i < 20; i++) await v.say(`hello ${i}`);
  assert.equal((await v.post("/api/chat", { text: "one more" })).status, 429);
  const id = v.cookie!.split("=")[1];
  await db.query("UPDATE try_visitors SET messages = (SELECT jsonb_agg(jsonb_set(m, '{at}', '\"2000-01-01T00:00:00Z\"')) FROM jsonb_array_elements(messages) m) WHERE id = $1", [id]);
  for (let i = 0; i < 15; i++) await v.say(`again ${i}`);
  assert.equal((await v.chat()).messages.length, 60);
});

await check("reset deletes the visitor's own screens and events", async () => {
  const v = visitor();
  const url = (await v.say("Where is my order?")).messages.at(-1)!.link!.url;
  await screen(url).emit("opened");
  await v.post("/api/chat/reset", {});
  assert.deepEqual((await v.chat()).messages, []);
  assert.equal((await screen(url).api("")).status, 404, "the old link is gone");
});

await check("cleanup: refused without the cron secret; deletes visitors idle for a day with their screens, keeps the rest", async () => {
  assert.equal((await demo.cleanup(new Request(base + "/api/cron/cleanup"))).status, 401);
  assert.equal((await demo.cleanup(new Request(base + "/api/cron/cleanup", { headers: { authorization: "Bearer wrong" } }))).status, 401);
  const idle = a.cookie!.split("=")[1];
  await db.query("UPDATE try_visitors SET updated_at = now() - interval '25 hours' WHERE id = $1", [idle]);
  // Idle for a day means its links (30 minutes) expired long ago.
  await db.query("UPDATE ui_sessions SET expires_at = '2000-01-01T00:00:00.000Z' WHERE subject = $1", [`visitor:${idle}`]);
  const before = (await count("SELECT count(*)::int AS n FROM ui_sessions WHERE subject = $1", [`visitor:${idle}`]));
  assert.ok(before > 0);
  const res = await demo.cleanup(new Request(base + "/api/cron/cleanup", { headers: { authorization: "Bearer cron-secret-for-tests" } }));
  assert.equal(res.status, 200);
  const out = await res.json();
  assert.equal(out.visitors, 1);
  assert.ok(out.sessions >= before);
  assert.equal((await count("SELECT count(*)::int AS n FROM ui_sessions WHERE subject = $1", [`visitor:${idle}`])), 0);
  assert.equal((await count("SELECT count(*)::int AS n FROM ui_events WHERE conversation_id = $1", [`try:${idle}`])), 0);
  assert.deepEqual((await a.chat()).messages, [], "the idle visitor starts over");
  assert.ok((await b.chat()).messages.length > 0, "an active visitor keeps their chat");
  // Links that expired over a day ago go too, whoever they belonged to.
  await db.query("UPDATE ui_sessions SET expires_at = '2000-01-01T00:00:00.000Z'");
  await demo.cleanup(new Request(base + "/api/cron/cleanup", { headers: { authorization: "Bearer cron-secret-for-tests" } }));
  assert.equal((await count("SELECT count(*)::int AS n FROM ui_sessions WHERE status <> 'ui-calling:forgotten'")), 0);
  // What forget keeps is the ID alone, for a day, so an action still running can't write after it (docs/guarantees.md).
  assert.equal((await count("SELECT count(*)::int AS n FROM ui_sessions WHERE subject <> '' OR conversation_id <> '' OR data <> '{}'::jsonb")), 0);
});

// Review findings (UIC-119): each failed before its fix.

await check("the visitor cookie is HttpOnly, SameSite=Lax and Secure when the public address is https, even if the proxy hands over http", async () => {
  const res = await demo.chat(new Request("http://internal/api/chat"));
  const set = res.headers.get("set-cookie") ?? "";
  assert.match(set, /HttpOnly/);
  assert.match(set, /SameSite=Lax/);
  assert.match(set, /Secure/);
});

await check("a valid-looking cookie nobody issued just starts an empty chat", async () => {
  const res = await demo.chat(new Request(base + "/api/chat", { headers: { cookie: `${VISITOR_COOKIE}=${"x".repeat(32)}` } }));
  assert.deepEqual((await res.json()).messages, []);
});

await check("reset and the carrier switch without a cookie make no rows", async () => {
  const before = await count("SELECT count(*)::int AS n FROM try_visitors");
  await visitor().post("/api/chat/reset", {});
  assert.equal(await count("SELECT count(*)::int AS n FROM try_visitors"), before, "reset only deletes");
});

await check("reset keeps the visitor's language", async () => {
  const v = visitor();
  await v.say("hola", "es");
  await v.post("/api/chat/reset", { locale: "es" });
  const r = (await v.say("¿Dónde está mi pedido?", "es")).messages.at(-1)!;
  assert.match(r.text, /Aquí tienes/);
  const id = v.cookie!.split("=")[1];
  await v.post("/api/chat/reset", {});
  assert.equal((await db.query<{ locale: string }>("SELECT locale FROM try_visitors WHERE id = $1", [id])).rows[0]?.locale ?? "es", "es");
});

await check("a reset at the same time as a message isn't undone by it", async () => {
  const v = visitor();
  await v.say("hello");
  await Promise.all([v.say("Where is my order?"), v.post("/api/chat/reset", {})]);
  await settle();
  const after = (await v.chat()).messages;
  const id = v.cookie!.split("=")[1];
  const sessions = await count("SELECT count(*)::int AS n FROM ui_sessions WHERE subject = $1", [`visitor:${id}`]);
  // Either order is fine: the reset wins (nothing left), or the message comes after it (only that exchange).
  assert.ok(after.length === 0 ? sessions === 0 : after.length === 2 && after[0]!.text === "Where is my order?", JSON.stringify(after.map((m) => m.text)));
});

await check("report_problem end to end: the agent names the reason and the ticket", async () => {
  const v = visitor();
  const s = screen((await v.say("Where is my order?")).messages.at(-1)!.link!.url);
  await s.emit("opened");
  const res = await s.emit("report_problem", { reason: "damaged", details: "box crushed" });
  assert.equal(res.status, 200);
  const ticket = (await res.json()).data.issue.ticket;
  await settle();
  const r = (await v.chat()).messages.at(-1)!;
  assert.match(r.text, new RegExp(`arrived damaged, and I opened ticket ${ticket}`));
});

await check("a refused slot and a success past the wake limit still reach the agent on the next message", async () => {
  const v = visitor();
  const s = screen((await v.say("Where is my order?")).messages.at(-1)!.link!.url);
  const order = (await (await s.api("")).json()).data;
  const refused = await s.emit("reschedule_delivery", { date: "2000-01-01", window: "9:00–13:00" });
  assert.equal(refused.status, 422);
  await settle();
  assert.match((await v.say("what happened?")).messages.at(-1)!.text, /isn't offered any more/);
  // Six wakes a minute per link: the seventh success is recorded quietly.
  for (let i = 0; i < 7; i++) await s.emit("reschedule_delivery", (await (await s.api("")).json()).data.rescheduleOptions[0]);
  await settle();
  const last = (await (await s.api("")).json()).data.eta;
  assert.ok(order);
  assert.match((await v.say("and now?")).messages.at(-1)!.text, new RegExp(`your delivery is now on .*${last.window}`));
});

await check("an error code from the screen isn't repeated in the chat", async () => {
  const v = visitor();
  const s = screen((await v.say("Where is my order?")).messages.at(-1)!.link!.url);
  await s.emit("opened");
  await s.api("/events", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ type: "error", payload: { code: "visit_evil_example", message: "x" } }) });
  await settle();
  const r = (await v.chat()).messages.at(-1)!;
  assert.doesNotMatch(r.text, /evil/);
});

await check("text with a NUL or a cut surrogate is stored, not refused", async () => {
  const v = visitor();
  const r = await v.post("/api/chat", { text: "hi\u0000there \ud83d" });
  assert.equal(r.status, 200);
});

await check("a second message while a turn holds the conversation gets 429 soon, not a 5-minute wait", async () => {
  const v = visitor();
  await v.say("hello");
  const id = v.cookie!.split("=")[1];
  await db.query("INSERT INTO ui_turns (conversation_id, holder, expires_at) VALUES ($1, 'someone-else', now() + interval '1 hour') ON CONFLICT (conversation_id) DO UPDATE SET holder = excluded.holder, expires_at = excluded.expires_at", [`try:${id}`]);
  const started = Date.now();
  const res = await v.post("/api/chat", { text: "again" });
  assert.equal(res.status, 429);
  assert.ok(Date.now() - started < 20_000);
  await db.query("DELETE FROM ui_turns WHERE conversation_id = $1", [`try:${id}`]);
});

await check("cleanup sweeps expired links first, then idle visitors in one statement", async () => {
  const v = visitor();
  await v.say("Where is my order?");
  const id = v.cookie!.split("=")[1];
  await db.query("UPDATE try_visitors SET updated_at = now() - interval '25 hours' WHERE id = $1", [id]);
  await db.query("UPDATE ui_sessions SET expires_at = '2000-01-01T00:00:00.000Z' WHERE subject = $1", [`visitor:${id}`]);
  const out = await (await demo.cleanup(new Request(base + "/api/cron/cleanup", { headers: { authorization: "Bearer cron-secret-for-tests" } }))).json();
  assert.ok(out.visitors >= 1 && out.sessions >= 1);
  assert.equal(await count("SELECT count(*)::int AS n FROM try_visitors WHERE id = $1", [id]), 0);
});

await check("a burst of parallel messages from one visitor can't get past the limit", async () => {
  const v = visitor();
  await v.chat();
  const results = await Promise.all(Array.from({ length: 40 }, (_, i) => v.post("/api/chat", { text: `where is my order ${i}` })));
  const ok = results.filter((r) => r.status === 200).length;
  assert.ok(ok <= 20, `${ok} got through`);
  const id = v.cookie!.split("=")[1];
  assert.ok((await count("SELECT count(*)::int AS n FROM ui_sessions WHERE subject = $1", [`visitor:${id}`])) <= 20);
});

await check("the carrier switch without a cookie makes no row", async () => {
  const before = await count("SELECT count(*)::int AS n FROM try_visitors");
  await visitor().post("/api/chat/carrier", { down: false });
  await visitor().post("/api/chat/carrier", { down: true });
  assert.equal(await count("SELECT count(*)::int AS n FROM try_visitors"), before);
});

await check("a woken reply confirms the action even if a quiet error came after it", async () => {
  const v = visitor();
  const s = screen((await v.say("Where is my order?")).messages.at(-1)!.link!.url);
  const order = (await (await s.api("")).json()).data;
  await s.emit("opened");
  // Report a client error first so the next one of the same kind is recorded quietly.
  const err = () => s.api("/events", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ type: "error", payload: { code: "render_glitch", message: "x" } }) });
  await err();
  await settle();
  const pendingBefore = pending.length;
  await s.emit("reschedule_delivery", order.rescheduleOptions[0]);
  await err();
  assert.ok(pending.length > pendingBefore);
  await settle();
  assert.match((await v.chat()).messages.at(-1)!.text, /your delivery is now on/);
});

await check("a poll with the last message the chat has gets a short answer", async () => {
  const v = visitor();
  const chat = await v.say("hello");
  const last = chat.messages.at(-1)!.id;
  const res = await demo.chat(new Request(`${base}/api/chat?last=${last}`, { headers: { cookie: v.cookie! } }));
  assert.deepEqual(await res.json(), { unchanged: true, carrierDown: false });
});

await check("without a cron secret configured, cleanup refuses every call", async () => {
  const open = createDemo({ db, baseUrl: base });
  assert.equal((await open.cleanup(new Request(base + "/api/cron/cleanup", { headers: { authorization: "Bearer undefined" } }))).status, 401);
});

await db.close();
if (failures) {
  console.log(`\n${failures} failed`);
  process.exit(1);
}
console.log("\nall passed");
