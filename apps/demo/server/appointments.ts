import type { SurfaceData } from "@ui-calling/core";
import type { appointment } from "../src/components/ui-calling/appointment.surface";

type Data = SurfaceData<typeof appointment>;
export type Booking = NonNullable<Data["booking"]> & { customerId: string };

/** The store's repair desk: one person, half-hour visits. Stand-in for the product's real booking system. */
export const DESK = {
  name: "Acme Store Gràcia",
  address: "1 Example Street",
  service: { en: "Repair desk visit", es: "Cita en el servicio técnico" } as Record<string, string>,
  durationMinutes: 30,
  timeZone: "Europe/Madrid",
  times: ["10:00", "10:30", "11:00", "12:30", "17:00", "17:30", "18:30"],
};

const bookings = new Map<string, Booking>(); // by the action's operationKey
const bySlot = new Map<string, Booking>();
const byLink = new Map<string, Booking>(); // by session ID

/** For the demo's persistence (app.ts). */
export const appointmentsState = {
  save: () => ({ bookings: [...bookings], byLink: [...byLink] }),
  load: (s: { bookings: [string, Booking][]; byLink: [string, Booking][] }) => {
    seedAppointments();
    s.bookings.forEach(([k, v]) => (bookings.set(k, v), bySlot.set(v.slotId, v)));
    s.byLink.forEach(([k, v]) => byLink.set(k, v));
  },
};

export function seedAppointments() {
  bookings.clear();
  bySlot.clear();
  byLink.clear();
}

/** Today's times still ahead and the next weekdays at the desk, three days in all, some already taken, as in a real diary. */
export function freeDays(): Data["days"] {
  // Now in DESK's time zone: today, only times at least an hour away (TODO: your own notice period).
  const parts = new Intl.DateTimeFormat("en-CA", { timeZone: DESK.timeZone, year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", hourCycle: "h23" }).formatToParts(new Date());
  const part = (type: string) => parts.find((p) => p.type === type)?.value ?? "";
  const [y, m, d] = [part("year"), part("month"), part("day")].map(Number) as [number, number, number];
  const minutes = (hhmm: string) => Number(hhmm.slice(0, 2)) * 60 + Number(hhmm.slice(3, 5));
  const earliest = minutes(`${part("hour")}:${part("minute")}`) + 60;
  const days: Data["days"] = [];
  for (let offset = 0; days.length < 3; offset++) {
    const day = new Date(Date.UTC(y, m - 1, d + offset));
    if (day.getUTCDay() === 0 || day.getUTCDay() === 6) continue;
    const date = day.toISOString().slice(0, 10);
    const slots = DESK.times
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

export const bookingFor = (sessionId: string) => byLink.get(sessionId);
export const bookingByKey = (key: string) => bookings.get(key);

export function book(key: string | undefined, sessionId: string, customerId: string, slot: { id: string; date: string; time: string }) {
  const alphabet = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789";
  const reference = "APT-" + Array.from(crypto.getRandomValues(new Uint8Array(6)), (n) => alphabet[n % alphabet.length]).join("");
  const booking: Booking = { reference, slotId: slot.id, date: slot.date, time: slot.time, customerId };
  if (key) bookings.set(key, booking);
  bySlot.set(slot.id, booking);
  byLink.set(sessionId, booking);
  return booking;
}
