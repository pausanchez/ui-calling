import { SurfaceError, implement, pickLocalized, type SurfaceData } from "@ui-calling/core";
import { appointment } from "../src/components/ui-calling/appointment.surface";
import { DESK, book, bookingByKey, bookingFor, freeDays } from "./appointments";
import { requireCustomer } from "./identity";

type Data = SurfaceData<typeof appointment>;

function state(service: string | undefined, locale: string, sessionId: string): Data {
  const b = bookingFor(sessionId);
  return {
    service: service ?? pickLocalized(DESK.service, locale) ?? "Repair desk visit",
    location: `${DESK.name}, ${DESK.address}`,
    durationMinutes: DESK.durationMinutes,
    timeZone: DESK.timeZone,
    days: freeDays(),
    booking: b ? { reference: b.reference, slotId: b.slotId, date: b.date, time: b.time } : null,
  };
}

/** Server-side half of "appointment": the repair desk's diary (server/appointments.ts), for linked customers only. */
/** "Fri": models get weekdays wrong when they work them out from a date. */
const weekday = (date: string) => new Date(`${date}T12:00:00Z`).toLocaleDateString("en-US", { weekday: "short", timeZone: "UTC" });

export const appointmentImpl = implement(appointment, {
  resolve: async ({ service }, ctx) => {
    requireCustomer(ctx.subject);
    return state(service, ctx.locale, ctx.session.id);
  },
  summarize: (d) =>
    d.booking
      ? `Booked: ${JSON.stringify(d.service)} on ${weekday(d.booking.date)} ${d.booking.date} at ${d.booking.time} (${d.durationMinutes} min, ${d.timeZone}) at ${d.location}. Reference ${d.booking.reference}.`
      : `Booking ${JSON.stringify(d.service)} at ${d.location}, ${d.durationMinutes} min. Free times (${d.timeZone}): ` +
        (d.days.map((day) => `${weekday(day.date)} ${day.date} ${day.slots.map((s) => s.time).join(", ") || "none"}`).join("; ") || "none") +
        ". Nothing booked yet.",
  on: {
    book: async ({ slot_id }, ctx) => {
      const customer = requireCustomer(ctx.subject);
      if (!(ctx.operationKey && bookingByKey(ctx.operationKey))) {
        if (bookingFor(ctx.session.id)) throw new SurfaceError("already_booked", "This link already booked an appointment", { refused: true });
        const slot = freeDays().flatMap((day) => day.slots.map((s) => ({ ...s, date: day.date }))).find((s) => s.id === slot_id);
        if (!slot) throw new SurfaceError("slot_unavailable", `${slot_id.replace("T", " ")} isn't free`, { refused: true });
        book(ctx.operationKey, ctx.session.id, customer.id, slot);
      }
      return state(ctx.input.service, ctx.locale, ctx.session.id);
    },
  },
});
