import { z } from "zod";
import { defineSurface, event } from "@ui-calling/core";

// A free time as the screen offers it: the business's local date and time. Shaped, because it comes from the
// browser and reaches the agent's context.
const slotId = z.string().regex(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}$/).describe("Local date and time, YYYY-MM-DDTHH:MM");

/** Contract for the "appointment" screen: the user picks one of the free times and books it. */
export const appointment = defineSurface({
  name: "appointment",
  description:
    "Lets the user book an appointment: they see the free times for the next few days, pick one and confirm it, and the screen gives them the booking's reference. Use it when the user wants to book, make or schedule an appointment or a visit.",
  input: z.object({
    service: z.string().max(80).optional().describe("What the appointment is for, in the user's words, e.g. \"check-up\". Leave it out if they didn't say"),
  }),
  cta: { en: "Pick a time", es: "Elegir hora" },
  data: z.object({
    service: z.string(),
    location: z.string(),
    durationMinutes: z.number(),
    /** The time zone every date and time here is in: the business's, not the phone's. */
    timeZone: z.string(),
    days: z.array(z.object({ date: z.string(), slots: z.array(z.object({ id: slotId, time: z.string() })) })),
    booking: z.object({ reference: z.string(), slotId, date: z.string(), time: z.string() }).nullable(),
    /** Made-up data, like the block's example server: the screen says so, and so does what the agent reads. Leave it out for a real calendar. */
    sample: z.boolean().optional(),
  }),
  events: {
    book: event(z.object({ slot_id: slotId }), {
      // What the user asked for; the outcome (and its reference) comes from summarize, and a failure reads "Attempted: …".
      describe: (p) => `User asked to book ${p.slot_id.replace("T", " at ")}`,
      includePayload: false,
      wake: true,
      // A booking: a reload, a double tap or a lost answer on this link gets the same booking back, never a second one.
      once: true,
      // calendar_unavailable: your calendar didn't answer. Throw it with { retryable: true }: the screen offers to try again.
      reasons: ["slot_unavailable", "already_booked", "calendar_unavailable"],
    }),
  },
});
