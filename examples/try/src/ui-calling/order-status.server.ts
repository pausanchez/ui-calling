import { SurfaceError, implement } from "@ui-calling/core";
import { orderStatus } from "./order-status.surface";
import { visitorOfSubject, type Slot, type Visitor, type Visitors } from "../server/visitors";

/** Every visitor has the same example order, with their own delivery slot and ticket. */
export const ORDER_ID = "A-1042";

/**
 * Server-side half of "order_status": the visitor's copy of the example order, and what their choices do.
 * It's a function of the visitors table so the tests can run it on PGlite.
 */
export const orderStatusImpl = (visitors: Visitors) =>
  implement(orderStatus, {
    // Runs when the link is opened: only the visitor the link was issued for (`ctx.subject`) gets their order.
    resolve: async ({ order_id }, ctx) => orderFor(await owner(visitors, ctx.subject, order_id), ctx.locale),
    // Everything the screen shows, in one line: this is the agent's view of the screen.
    summarize: (o) =>
      `Order ${o.id}: ${o.status.replace(/_/g, " ")} with ${o.carrier} (${o.trackingCode}), ` +
      `delivery ${o.eta.date} ${o.eta.window} to ${o.address}. ` +
      `Items: ${o.items.map((i) => `${i.qty}× ${i.name}`).join(", ")}. ` +
      `Other slots offered: ${o.rescheduleOptions.map((s) => `${s.date} ${s.window}`).join("; ") || "none"}.` +
      (o.issue ? ` Open issue: ${o.issue.reason}, ticket ${o.issue.ticket}.` : ""),
    on: {
      reschedule_delivery: async (slot, ctx) => {
        const v = await owner(visitors, ctx.subject, ctx.input.order_id);
        // The visitor's own "carrier down" switch: an outage the agent hears about, with a retryable error.
        if (v.carrierDown) throw new SurfaceError("carrier_unavailable", "The carrier's booking system didn't answer", { retryable: true });
        if (!rescheduleOptions(v).some((s) => s.date === slot.date && s.window === slot.window))
          throw new SurfaceError("slot_unavailable", "That delivery slot isn't offered any more", { refused: true });
        await visitors.setEta(v.id, slot);
        return orderFor({ ...v, eta: slot }, ctx.locale);
      },
      report_problem: async (p, ctx) => {
        const v = await owner(visitors, ctx.subject, ctx.input.order_id);
        const issue = v.issue ?? { reason: p.reason, ticket: `T-${1000 + Math.floor(Math.random() * 9000)}` };
        await visitors.setIssue(v.id, issue);
        return orderFor({ ...v, issue }, ctx.locale);
      },
    },
  });

async function owner(visitors: Visitors, subject: string, orderId: string) {
  const id = visitorOfSubject(subject);
  const v = id && orderId === ORDER_ID ? await visitors.get(id) : undefined;
  // The demo's cleanup may have deleted the visitor; any other order ID isn't theirs.
  if (!v) throw new SurfaceError("order_not_found", `No order ${orderId} for this visitor`);
  return v;
}

const day = (offset: number) => new Date(Date.now() + offset * 86_400_000).toLocaleDateString("en-CA", { timeZone: "Europe/Madrid" });

function rescheduleOptions(v: Pick<Visitor, "eta">): Slot[] {
  const all = [
    { date: day(2), window: "9:00–13:00" },
    { date: day(3), window: "9:00–13:00" },
    { date: day(4), window: "15:00–19:00" },
  ];
  const eta = v.eta ?? all[0]!;
  return all.filter((s) => s.date !== eta.date || s.window !== eta.window);
}

// The screen's own labels come from its messages; the order's data is in the link's language too.
const ITEMS = {
  en: { shoes: "Trail running shoes", socks: "Merino socks", address: "12 Harbour Street" },
  es: { shoes: "Zapatillas de trail", socks: "Calcetines de merino", address: "Calle del Puerto, 12" },
};

function orderFor(v: Pick<Visitor, "eta" | "issue">, locale: string) {
  const t = locale.startsWith("es") ? ITEMS.es : ITEMS.en;
  return {
    id: ORDER_ID,
    status: v.issue ? ("issue" as const) : ("in_transit" as const),
    carrier: "Rapido Express",
    trackingCode: "RX-482913",
    eta: v.eta ?? { date: day(2), window: "9:00–13:00" },
    address: t.address,
    currency: "EUR",
    items: [
      { name: t.shoes, qty: 1, price: 89.9 },
      { name: t.socks, qty: 2, price: 12.5 },
    ],
    steps: [
      { key: "placed", label: "Order placed", at: new Date(Date.now() - 2 * 86_400_000).toISOString() },
      { key: "shipped", label: "Shipped", at: new Date(Date.now() - 86_400_000).toISOString() },
      { key: "in_transit", label: "In transit", at: new Date(Date.now() - 3 * 3_600_000).toISOString() },
      { key: "out_for_delivery", label: "Out for delivery", at: null },
      { key: "delivered", label: "Delivered", at: null },
    ],
    rescheduleOptions: rescheduleOptions(v),
    issue: v.issue,
  };
}
