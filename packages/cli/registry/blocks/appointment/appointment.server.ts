import { SurfaceError, implement, pickLocalized, type SurfaceData } from "@ui-calling/core";
import { drafts } from "../../../templates/init/store";
import { appointment } from "./appointment.surface";

/**
 * Server-side half of "appointment": where the free times come from and what booking one does.
 * `ui-calling add` writes this once and never overwrites it: it's your data code. Everything here is made up (Acme
 * Clinic, its hours), so the screen books end to end before it's wired to your calendar.
 * Register it: createUiCalling({ surfaces: [appointmentImpl, ...] }).
 *
 * What it guarantees, and what your calendar has to guarantee in its place (docs/guarantees.md):
 * - One booking per link: a double tap, a reload or a retry after a lost answer gets the same booking back (the
 *   `book` event is `once`), and another time on the same link is refused with already_booked.
 * - One booking per time: bookings are kept in your project's store (store.ts, SQLite or Postgres), and a time is
 *   taken with drafts.claim, which only one caller gets. Two links, or two server instances, racing for the last free
 *   time: one books it, the other gets slot_unavailable and the screen loads the free times again.
 * - Bookings outlive a restart: the link still shows its booking, and its time isn't offered again.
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

type Booking = { reference: string; slotId: string; date: string; time: string; sessionId: string };

// TODO: your calendar or booking system. Here: records in your project's store, by key (past ones are never cleared).
const slotKey = (slotId: string) => `appointment:slot:${slotId}`; // the time, taken once (drafts.claim)
const linkKey = (sessionId: string) => `appointment:link:${sessionId}`; // what this link booked, also after a reload

/**
 * TODO: the times from your calendar. Here: today's times still ahead and the next weekdays, three days in all, and
 * who holds each one (a booking, or one that stopped halfway).
 */
async function schedule() {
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
      .map((time) => ({ id: `${date}T${time}`, time }));
    if (offset === 0 && !slots.length) continue; // today is over
    days.push({ date, slots });
  }
  const held = new Map<string, Booking>();
  // Held by a link that booked another time (an attempt cut off before it gave this one back): free, for anyone.
  const left = new Map<string, Booking>();
  await Promise.all(days.flatMap((day) => day.slots.map(async (s) => {
    const holder = await drafts.get<Booking>(slotKey(s.id));
    if (!holder) return;
    const booked = await drafts.get<Booking>(linkKey(holder.sessionId));
    (booked && booked.slotId !== s.id ? left : held).set(s.id, holder);
  })));
  return { days, held, left };
}

/**
 * The times a link can pick: those nobody holds, on any link or server instance. `pending`: a link that hasn't booked
 * also sees a time it took in an attempt that stopped halfway, so tapping it finishes that booking.
 */
async function freeDays(pending?: string) {
  const { days, held } = await schedule();
  return days.map((day) => ({ ...day, slots: day.slots.filter((s) => !held.has(s.id) || held.get(s.id)!.sessionId === pending) }));
}

type Data = SurfaceData<typeof appointment>;

async function state(service: string | undefined, locale: string, sessionId: string): Promise<Data> {
  const booked = await drafts.get<Booking>(linkKey(sessionId));
  return {
    service: service ?? pickLocalized(CLINIC.service, locale) ?? "Consultation",
    location: `${CLINIC.name}, ${CLINIC.address}`,
    durationMinutes: CLINIC.durationMinutes,
    timeZone: CLINIC.timeZone,
    days: await freeDays(booked ? undefined : sessionId),
    booking: booked ? { reference: booked.reference, slotId: booked.slotId, date: booked.date, time: booked.time } : null,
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
      const sessionId = ctx.session.id;
      const taken = () => new SurfaceError("slot_unavailable", `${slot_id.replace("T", " ")} isn't free`, { refused: true });
      let mine = await drafts.get<Booking>(linkKey(sessionId));
      if (!mine) {
        // TODO: book it in your calendar, passing ctx.operationKey as its idempotency key if it takes one. Let the
        // calendar refuse a taken time atomically (throw slot_unavailable), and say when it's down (throw
        // calendar_unavailable with { retryable: true }). Here: whoever claims the time first has it.
        const { days, held, left } = await schedule();
        // The choice is checked here, not on the screen: the time must be one we offer, and nobody else's.
        const slot = days.flatMap((day) => day.slots.map((s) => ({ ...s, date: day.date }))).find((s) => s.id === slot_id);
        const holder = held.get(slot_id);
        if (!slot || (holder && holder.sessionId !== sessionId)) throw taken();
        // Held already by this link: an attempt that stopped before it finished (a crash, a lost connection).
        let booking = holder;
        if (!booking) {
          const stale = left.get(slot_id);
          if (stale) await drafts.delete(slotKey(slot_id), stale);
          booking = { reference: newReference(), slotId: slot.id, date: slot.date, time: slot.time, sessionId };
          if (!(await drafts.claim(slotKey(slot_id), booking))) throw taken();
        }
        if (await drafts.claim(linkKey(sessionId), booking)) {
          mine = booking;
          // Other times this link took in attempts that stopped halfway: free again. Each delete only removes the
          // record as it was read, so a time another link has claimed since stays theirs.
          for (const [id, b] of held) if (b.sessionId === sessionId && id !== slot_id) await drafts.delete(slotKey(id), b);
        } else {
          // Another time booked on this link at the same moment won the link's record: give this time back.
          mine = await drafts.get<Booking>(linkKey(sessionId));
          if (mine?.slotId !== slot_id) await drafts.delete(slotKey(slot_id), booking);
        }
      }
      // One booking per link: the same one again (a retry whose answer was lost) is fine, another time isn't.
      if (mine?.slotId !== slot_id) throw new SurfaceError("already_booked", "This link already booked an appointment", { refused: true });
      return state(ctx.input.service, ctx.locale, sessionId);
    },
  },
});
