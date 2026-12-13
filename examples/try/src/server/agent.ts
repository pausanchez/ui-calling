import { randomUUID } from "node:crypto";
import { UnknownEventError, formatEventsForAgent, type UiCalling, type UiEvent } from "@ui-calling/core";
import { ORDER_ID } from "../ui-calling/order-status.server";
import { conversationOf, subjectOf, type ChatMessage, type Visitor, type Visitors } from "./visitors";

/**
 * A scripted agent: no model, so the public demo costs nothing to run. It does what a real one does with ui-calling:
 * it opens a screen with a tool call, reads the screen's events (the same `<ui_events>` text a model would get, shown
 * under each reply) and answers from them. Swap `reply()` for a model call and the rest stays.
 */
export function scriptedAgent(ui: UiCalling, visitors: Visitors) {
  /** One turn: the visitor's message, or (no `text`) a screen that woke the agent. Never two at once per visitor. */
  async function runTurn(visitorId: string, input: { text?: string; locale?: Visitor["locale"] } = {}) {
    const conversationId = conversationOf(visitorId);
    // A chat message waits a few seconds at most for a turn already running; a woken turn waits longer.
    return ui.turn(conversationId, async () => {
      const v = await visitors.getOrCreate(visitorId);
      // Checked inside the turn, so messages sent at once (or to several instances) are counted one after another.
      if (input.text && tooFast(v)) throw new TooFastError();
      if (input.locale) v.locale = input.locale;
      // Their words go in before anything can fail, so a reload still shows what they wrote.
      if (input.text) {
        v.messages.push(message("user", input.text));
        await visitors.saveChat(v);
      }
      const all = await eventsSince(conversationId, v);
      // Tab switches are noise for the agent; it still moves its cursor past them.
      const events = all.filter((e) => e.type !== "left" && e.type !== "returned");
      const woken = !input.text;
      if (woken && !events.some((e) => e.wake)) return v;

      const context = events.length ? formatEventsForAgent(events, { timeZone: ui.timeZone, woken }) : undefined;
      const answer = await reply(v, events, input.text);
      if (answer) v.messages.push({ ...message("agent", answer.text), ...(answer.link ? { link: answer.link } : {}), ...(context ? { context } : {}) });
      if (all.length) {
        v.lastEventId = all.at(-1)!.id;
        v.lastEventAt = all.at(-1)!.at;
      }
      await visitors.saveChat(v);
      return v;
    }, input.text ? { waitMs: 10_000 } : {});
  }

  async function reply(v: Visitor, events: UiEvent[], text?: string): Promise<{ text: string; link?: ChatMessage["link"] } | undefined> {
    const t = TEXT[v.locale];
    // What the screen did since the last reply, woken or not (a refused slot, a success past the wake limit). The
    // newest one wins: that's what the user is waiting to hear about.
    const action = events.findLast((e) => (e.kind === "domain" && ACTIONS.includes(e.type)) || e.kind === "error");
    if (!text) {
      // A screen woke the agent: answer about what woke it, not a quiet error that came after.
      const woke = events.findLast((e) => e.wake && ((e.kind === "domain" && ACTIONS.includes(e.type)) || e.kind === "error"));
      return woke ? { text: aboutAction(v, woke) } : undefined;
    }

    if (ORDER.test(text)) {
      // The tool call a model would make: the result carries the link, which the chat shows as a button.
      const link = await ui.call("show_order_status", { order_id: ORDER_ID, locale: v.locale }, { conversationId: conversationOf(v.id), subject: subjectOf(v.id) });
      return { text: action ? `${aboutAction(v, action)} ${t.again}` : t.here, link: { url: link.url, label: link.ctaLabel } };
    }
    if (action) return { text: aboutAction(v, action) };
    // Quiet events ride along with the user's next message: the agent knows they looked, without being told.
    if (events.some((e) => e.type === "opened")) return { text: t.sawIt };
    return { text: t.help };
  }

  function aboutAction(v: Visitor, e: UiEvent): string {
    const t = TEXT[v.locale];
    const p = (e.payload ?? {}) as Record<string, unknown>;
    if (e.kind === "error") {
      // The screen's request failed: the error says why, and the agent says it in the chat.
      // Only codes this app knows: a screen can report any code, and it isn't repeated to the user.
      return p.code === "carrier_unavailable" ? t.carrierDown : p.code === "slot_unavailable" ? t.slotGone : t.failed;
    }
    if (e.type === "reschedule_delivery") return t.moved(longDate(String(p.date), v.locale), String(p.window));
    if (e.type === "report_problem") return t.reported(String(p.reason), v.issue?.ticket ?? "");
    return t.help;
  }

  return { runTurn };

  /**
   * Events since the last turn. The cleanup may have deleted the event the cursor points at (an expired link): then
   * read what's left, newer than the last reply, so old actions aren't announced twice.
   */
  async function eventsSince(conversationId: string, v: Visitor) {
    if (!v.lastEventId) return ui.events(conversationId);
    return ui.events(conversationId, { after: v.lastEventId }).catch(async (err) => {
      if (!(err instanceof UnknownEventError)) throw err;
      const cursorAt = v.lastEventAt ?? "";
      return (await ui.events(conversationId)).filter((e) => e.at > cursorAt);
    });
  }
}

/** A visitor sent more than 20 messages in 5 minutes: a script, not a person trying the demo. */
export class TooFastError extends Error {}

function tooFast(v: Visitor) {
  const since = Date.now() - 5 * 60_000;
  return v.messages.filter((m) => m.role === "user" && Date.parse(m.at) > since).length >= 20;
}

export type ScriptedAgent = ReturnType<typeof scriptedAgent>;

const ACTIONS = ["reschedule_delivery", "report_problem"];

const ORDER = /order|deliver|package|parcel|track|where|arriv|resched|pedido|entrega|paquete|dónde|donde|llega|cambiar|problem/i;

/** "Wednesday, 16 December" from "2026-12-16", in the visitor's language. */
const longDate = (iso: string, locale: Visitor["locale"]) => {
  const d = new Date(`${iso}T12:00:00Z`);
  return Number.isNaN(d.getTime()) ? iso : d.toLocaleDateString(locale === "es" ? "es-ES" : "en-GB", { weekday: "long", day: "numeric", month: "long", timeZone: "UTC" });
};

const message = (role: ChatMessage["role"], text: string): ChatMessage => ({ id: randomUUID(), role, text, at: new Date().toISOString() });

const REASONS_EN: Record<string, string> = { damaged: "it arrived damaged", missing_items: "items are missing", wrong_address: "the address is wrong", late: "it's late", other: "something's wrong" };
const REASONS_ES: Record<string, string> = { damaged: "llegó dañado", missing_items: "faltan artículos", wrong_address: "la dirección está mal", late: "llega tarde", other: "algo va mal" };

const TEXT = {
  en: {
    help: "I'm a scripted demo agent, no AI model behind me. Ask me \"Where is my order?\" and I'll open a screen for it.",
    here: `Here's your order ${ORDER_ID}. You can move the delivery or report a problem from there, and I'll see what you do.`,
    again: "Here it is again.",
    sawIt: `I saw you opened order ${ORDER_ID}. Want to change the delivery? Open it again and pick another slot.`,
    moved: (date: string, window: string) => `Done: your delivery is now on ${date}, ${window}. I read that from the screen, you didn't have to tell me.`,
    reported: (reason: string, ticket: string) => `Sorry about that. I see ${REASONS_EN[reason] ?? reason}${ticket ? `, and I opened ticket ${ticket}` : ""}. We'll follow up here.`,
    carrierDown: "The carrier's booking system didn't answer, so your delivery hasn't changed. Turn the carrier back on and try again on the screen.",
    slotGone: "That delivery slot isn't offered any more. Open the order again to see the slots left.",
    failed: "Something went wrong on the screen. Try again in a minute.",
  },
  es: {
    help: "Soy un agente de demo con guion, sin modelo de IA detrás. Pregúntame «¿Dónde está mi pedido?» y te abro una pantalla.",
    here: `Aquí tienes tu pedido ${ORDER_ID}. Desde ahí puedes cambiar la entrega o avisar de un problema, y yo veré lo que hagas.`,
    again: "Aquí lo tienes otra vez.",
    sawIt: `He visto que abriste el pedido ${ORDER_ID}. ¿Quieres cambiar la entrega? Ábrelo otra vez y elige otra franja.`,
    moved: (date: string, window: string) => `Hecho: tu entrega es ahora el ${date}, ${window}. Lo he leído de la pantalla, no hacía falta que me lo dijeras.`,
    reported: (reason: string, ticket: string) => `Lo siento. Veo que ${REASONS_ES[reason] ?? reason}${ticket ? ` y he abierto la incidencia ${ticket}` : ""}. Te seguimos por aquí.`,
    carrierDown: "El sistema de reservas del transportista no respondió, así que tu entrega no ha cambiado. Vuelve a encender el transportista e inténtalo otra vez en la pantalla.",
    slotGone: "Esa franja de entrega ya no está disponible. Abre el pedido otra vez para ver las que quedan.",
    failed: "Algo ha fallado en la pantalla. Inténtalo de nuevo en un minuto.",
  },
};
