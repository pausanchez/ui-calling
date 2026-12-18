import { SurfaceError, implement, pickLocalized, type SurfaceData } from "@ui-calling/core";
import { appointment } from "./appointment.surface";

/**
 * Server-side half of "appointment": where the free times come from and what booking one does.
 * `ui-calling add` writes this once and never overwrites it: it's your data code. Everything here is made up (Acme
 * Clinic, its hours, bookings kept in memory), so the screen books end to end before it's wired to your calendar.
 * Register it: createUiCalling({ surfaces: [appointmentImpl, ...] }).
 */

// TODO: your business, or one per service or location you take bookings for.
const CLINIC = {
  name: "Acme Clinic",
  address: "1 Example Street",
  // What it's for when the agent doesn't say, in the screen's language.
  service: { en: "Consultation", es: "Consulta" } as Record<string, string>,
  durationMinutes: 30,
  // Dates and times on the screen are the clinic's, wherever the phone is.
  timeZone: "Europe/Madrid",
  times: ["09:00", "09:30", "10:00", "11:30", "12:00", "16:00", "16:30", "17:30"],
};

type Booking = { reference: string; slotId: string; date: string; time: string };

// TODO: your calendar or booking system. In memory here: empty again after a restart, and per server instance.
const bookings = new Map<string, Booking>(); // by the action's operationKey: a retry finds its own booking
const bySlot = new Map<string, Booking>(); // a time booked on one link isn't offered on another
const byLink = new Map<string, Booking>(); // by session ID: what this link booked, also after a reload

/** TODO: the free times from your calendar. Here: today's times still ahead and the next weekdays, three days in all, with some times already taken. */
function freeDays() {
  // Now in CLINIC's time zone: today, only times at least an hour away (TODO: your own notice period).
  const parts = new Intl.DateTimeFormat("en-CA", { timeZone: CLINIC.timeZone, year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", hourCycle: "h23" }).formatToParts(new Date());
  const part = (type: string) => parts.find((p) => p.type === type)?.value ?? "";
  const [y, m, d] = [part("year"), part("month"), part("day")].map(Number) as [number, number, number];
  const minutes = (hhmm: string) => Number(hhmm.slice(0, 2)) * 60 + Number(hhmm.slice(3, 5));
  const earliest = minutes(`${part("hour")}:${part("minute")}`) + 60;
  const days: { date: string; slots: { id: string; time: string }[] }[] = [];
  for (let offset = 0; days.length < 3; offset++) {
    const day = new Date(Date.UTC(y, m - 1, d + offset));
    if (day.getUTCDay() === 0 || day.getUTCDay() === 6) continue;
    const date = day.toISOString().slice(0, 10);
    const slots = CLINIC.times
      // Made up, by the date itself, so a day offers the same times whenever it's asked (also past midnight).
      .filter((_, i) => (i + day.getUTCDate()) % 3 !== 0)
      .filter((time) => offset > 0 || minutes(time) >= earliest)
      .map((time) => ({ id: `${date}T${time}`, time }))
      .filter((s) => !bySlot.has(s.id));
    if (offset === 0 && !slots.length) continue; // today is over
    days.push({ date, slots });
  }
  return days;
}

type Data = SurfaceData<typeof appointment>;

function state(service: string | undefined, locale: string, sessionId: string): Data {
  return {
    service: service ?? pickLocalized(CLINIC.service, locale) ?? "Consultation",
    location: `${CLINIC.name}, ${CLINIC.address}`,
    durationMinutes: CLINIC.durationMinutes,
    timeZone: CLINIC.timeZone,
    days: freeDays(),
    booking: byLink.get(sessionId) ?? null,
    // TODO: remove with the made-up data above. It shows the screen's "sample data" note and tells the agent.
    sample: true,
  };
}

/** A reference the user can read out on the phone: no 0/O or 1/I. */
function newReference() {
  const alphabet = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789";
  return "APT-" + Array.from(crypto.getRandomValues(new Uint8Array(6)), (n) => alphabet[n % alphabet.length]).join("");
}

/** "Fri": models get weekdays wrong when they work them out from a date. */
const weekday = (date: string) => new Date(`${date}T12:00:00Z`).toLocaleDateString("en-US", { weekday: "short", timeZone: "UTC" });

export const appointmentImpl = implement(appointment, {
  // Runs when the link is opened. For a real calendar, scope what you return to `ctx.subject` (the user the link was sent to).
  resolve: async ({ service }, ctx) => state(service, ctx.locale, ctx.session.id),
  // Everything the screen shows, in one line: this is the agent's view of the screen.
  summarize: (d) =>
    (d.booking
      ? `Booked: ${JSON.stringify(d.service)} on ${weekday(d.booking.date)} ${d.booking.date} at ${d.booking.time} (${d.durationMinutes} min, ${d.timeZone}) at ${d.location}. Reference ${d.booking.reference}.`
      : `Booking ${JSON.stringify(d.service)} at ${d.location}, ${d.durationMinutes} min. Free times (${d.timeZone}): ` +
        (d.days.map((day) => `${weekday(day.date)} ${day.date} ${day.slots.map((s) => s.time).join(", ") || "none"}`).join("; ") || "none") +
        ". Nothing booked yet.") +
    // So the agent doesn't confirm a made-up booking as a real one.
    (d.sample ? " Sample data: the clinic and its times are made up, and a booking here isn't saved in any calendar." : ""),
  on: {
    book: async ({ slot_id }, ctx) => {
      // A retry of this same booking (the answer was lost, the handler threw after booking): the same one, not another.
      const mine = ctx.operationKey ? bookings.get(ctx.operationKey) : undefined;
      if (!mine) {
        if (byLink.has(ctx.session.id)) throw new SurfaceError("already_booked", "This link already booked an appointment", { refused: true });
        // The choice is checked here, not on the screen: the time must still be one we offer, and still free.
        const slot = freeDays().flatMap((day) => day.slots.map((s) => ({ ...s, date: day.date }))).find((s) => s.id === slot_id);
        if (!slot) throw new SurfaceError("slot_unavailable", `${slot_id.replace("T", " ")} isn't free`, { refused: true });
        // TODO: book it in your calendar, passing ctx.operationKey as its idempotency key if it takes one. The checks
        // above only hold because these Maps are in memory and synchronous: with a real calendar, let the booking itself
        // refuse a taken time (and a second booking for this link) atomically, and throw slot_unavailable when it does.
        const booking: Booking = { reference: newReference(), slotId: slot.id, date: slot.date, time: slot.time };
        if (ctx.operationKey) bookings.set(ctx.operationKey, booking);
        bySlot.set(slot.id, booking);
        byLink.set(ctx.session.id, booking);
      }
      return state(ctx.input.service, ctx.locale, ctx.session.id);
    },
  },
});
