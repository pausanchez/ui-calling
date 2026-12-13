import { randomBytes } from "node:crypto";
import type { Db } from "./db";

/** A line in the chat. `context` is what the agent read before writing it, shown under the message. */
export type ChatMessage = {
  id: string;
  role: "user" | "agent";
  text: string;
  link?: { url: string; label: string };
  context?: string;
  at: string;
};

export type Slot = { date: string; window: string };

/**
 * Everything one visitor has: their chat, their copy of the example order, and their own "carrier down" switch.
 * A visitor is a random ID in an HttpOnly cookie, so nobody sees or changes anyone else's.
 */
export type Visitor = {
  id: string;
  locale: "en" | "es";
  messages: ChatMessage[];
  lastEventId: string | null; // the last ui-calling event a finished turn read
  lastEventAt: string | null; // and its time, for when the cleanup deleted that event
  eta: Slot | null; // the delivery slot after a reschedule; null: the order's first one
  issue: { reason: string; ticket: string } | null;
  carrierDown: boolean;
};

/** Messages one conversation keeps, so a script can't grow a row forever. Older ones drop off the top. */
export const MAX_MESSAGES = 60;

// Short, so nobody can type a page into the demo.
export const MAX_TEXT = 500;

/** How long a visitor's data lives after their last message. The cleanup cron deletes older ones. */
export const KEEP_HOURS = 24;

export function newVisitorId() {
  return randomBytes(24).toString("base64url"); // 192 bits, 32 characters
}

export const isVisitorId = (s: string | undefined): s is string => typeof s === "string" && /^[A-Za-z0-9_-]{32}$/.test(s);

/** The user a visitor's links are issued for, and the conversation their screens report to. */
export const subjectOf = (id: string) => `visitor:${id}`;
export const conversationOf = (id: string) => `try:${id}`;
export const visitorOfSubject = (subject: string) => (subject.startsWith("visitor:") ? subject.slice("visitor:".length) : undefined);

export function visitors(db: Db) {
  let ready: Promise<unknown> | undefined;
  const q = async (text: string, params: unknown[] = []) => {
    await (ready ??= (async () => {
      await db.query(
        `CREATE TABLE IF NOT EXISTS try_visitors (
           id text PRIMARY KEY,
           locale text NOT NULL DEFAULT 'en',
           messages jsonb NOT NULL DEFAULT '[]',
           last_event_id text,
           last_event_at text,
           eta jsonb,
           issue jsonb,
           carrier_down boolean NOT NULL DEFAULT false,
           updated_at timestamptz NOT NULL DEFAULT now()
         )`,
      );
      // Added after the first version: a table made before it gets it here.
      await db.query("ALTER TABLE try_visitors ADD COLUMN IF NOT EXISTS last_event_at text");
      // The daily cleanup finds idle visitors by it.
      await db.query("CREATE INDEX IF NOT EXISTS try_visitors_updated ON try_visitors (updated_at)");
    })().catch((err) => {
      ready = undefined; // try again on the next request
      throw err;
    }));
    return db.query(text, params);
  };
  const fromRow = (r: any): Visitor => ({
    id: r.id,
    locale: r.locale === "es" ? "es" : "en",
    messages: typeof r.messages === "string" ? JSON.parse(r.messages) : r.messages,
    lastEventId: r.last_event_id,
    lastEventAt: r.last_event_at,
    eta: typeof r.eta === "string" ? JSON.parse(r.eta) : r.eta,
    issue: typeof r.issue === "string" ? JSON.parse(r.issue) : r.issue,
    carrierDown: r.carrier_down,
  });

  return {
    async get(id: string): Promise<Visitor | undefined> {
      const r = await q("SELECT * FROM try_visitors WHERE id = $1", [id]);
      return r.rows[0] ? fromRow(r.rows[0]) : undefined;
    },
    async getOrCreate(id: string): Promise<Visitor> {
      await q("INSERT INTO try_visitors (id) VALUES ($1) ON CONFLICT (id) DO NOTHING", [id]);
      return (await this.get(id))!;
    },
    /** The chat only. The order and the switch have their own writes: a screen action can land during a turn. */
    async saveChat(v: Pick<Visitor, "id" | "locale" | "messages" | "lastEventId" | "lastEventAt">) {
      await q("UPDATE try_visitors SET locale = $2, messages = $3, last_event_id = $4, last_event_at = $5, updated_at = now() WHERE id = $1", [
        v.id,
        v.locale,
        JSON.stringify(v.messages.slice(-MAX_MESSAGES)),
        v.lastEventId,
        v.lastEventAt,
      ]);
    },
    async setEta(id: string, eta: Slot) {
      await q("UPDATE try_visitors SET eta = $2, updated_at = now() WHERE id = $1", [id, JSON.stringify(eta)]);
    },
    async setIssue(id: string, issue: NonNullable<Visitor["issue"]>) {
      await q("UPDATE try_visitors SET issue = $2, updated_at = now() WHERE id = $1", [id, JSON.stringify(issue)]);
    },
    /** Only for a visitor who has a row: a request without a cookie makes none. */
    async setCarrierDown(id: string, down: boolean) {
      await q("UPDATE try_visitors SET carrier_down = $2, updated_at = now() WHERE id = $1", [id, down]);
    },
    /** Start over: an empty chat and the order as it was, in the same language. Makes no row. */
    async clear(id: string, locale?: Visitor["locale"]) {
      await q(
        "UPDATE try_visitors SET messages = '[]', last_event_id = NULL, last_event_at = NULL, eta = NULL, issue = NULL, carrier_down = false, locale = COALESCE($2, locale), updated_at = now() WHERE id = $1",
        [id, locale ?? null],
      );
    },
    /** Deletes visitors idle for longer than `hours`, in one statement. Returns how many. */
    async removeIdle(hours: number): Promise<number> {
      const r = await q("WITH d AS (DELETE FROM try_visitors WHERE updated_at < now() - $1 * interval '1 hour' RETURNING 1) SELECT count(*)::int AS n FROM d", [hours]);
      return Number(r.rows[0]?.n ?? 0);
    },
  };
}

export type Visitors = ReturnType<typeof visitors>;
