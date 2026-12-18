import { useState, type ReactNode } from "react";
import { pickLocalized } from "@ui-calling/core";
import { SurfaceActionError, useSurface } from "@ui-calling/react";
import { appointment } from "./appointment.surface";

/** Every string the screen shows. Add a language by adding a key; override single strings with the `messages` prop.
 * Not exported: a file that only exports components keeps Fast Refresh working. */
const APPOINTMENT_MESSAGES = {
  en: {
    title: "Pick a time",
    details: (minutes: number, location: string) => `${minutes} min · ${location}`,
    noTimes: "No free times this day.",
    noTimesAtAll: "There are no free times right now. Your assistant can help you find another way.",
    at: (day: string, time: string) => `${day}, ${time}`,
    confirm: (when: string) => `Book ${when}`,
    pickFirst: "Pick a time",
    booking: "Booking…",
    booked: "You're booked",
    reference: "Reference",
    assistantKnows: "Your assistant already knows. You can go back to the chat.",
    backToChat: "Back to chat",
    finish: "Finish",
    sample: "Sample data: bookings here aren't saved in any calendar.",
    errors: {
      slot_unavailable: "That time isn't free any more. Pick another one.",
      already_booked: "You already booked an appointment with this link.",
      calendar_unavailable: "The calendar isn't answering right now. Try again in a moment.",
    } as Record<string, string>,
    offline: "We couldn't reach the server. Check your connection and try again.",
    failed: "That didn't go through. Try again in a moment.",
    tryAgain: "Try again",
    timeZoneNote: (tz: string) => `Times are ${tz.split("/").pop()?.replace(/_/g, " ")} time.`,
    expired: "This link has expired",
    done: "You're done here",
    doneBody: "You can go back to the chat.",
    otherDevice: "This link was already opened on another device",
    loadError: "We couldn't load this page",
    askNewLink: "Ask your assistant for a new link.",
    unavailable: "Booking isn't available right now",
    unavailableBody: "Your assistant already knows and will follow up in the chat.",
  },
  es: {
    title: "Elige una hora",
    details: (minutes: number, location: string) => `${minutes} min · ${location}`,
    noTimes: "No quedan horas libres este día.",
    noTimesAtAll: "Ahora mismo no hay horas libres. Tu asistente puede ayudarte a buscar otra opción.",
    at: (day: string, time: string) => `${day}, a las ${time}`,
    confirm: (when: string) => `Reservar ${when}`,
    pickFirst: "Elige una hora",
    booking: "Reservando…",
    booked: "Cita reservada",
    reference: "Referencia",
    assistantKnows: "Tu asistente ya lo sabe. Puedes volver al chat.",
    backToChat: "Volver al chat",
    finish: "Terminar",
    sample: "Datos de ejemplo: las reservas no se guardan en ninguna agenda.",
    errors: {
      slot_unavailable: "Esa hora ya no está libre. Elige otra.",
      already_booked: "Ya has reservado una cita con este enlace.",
      calendar_unavailable: "La agenda no responde ahora mismo. Inténtalo de nuevo en un momento.",
    } as Record<string, string>,
    offline: "No hemos podido conectar. Comprueba tu conexión e inténtalo de nuevo.",
    failed: "No se ha podido completar. Inténtalo de nuevo en un momento.",
    tryAgain: "Reintentar",
    timeZoneNote: (tz: string) => `Horas de ${tz.split("/").pop()?.replace(/_/g, " ")}.`,
    expired: "Este enlace ha caducado",
    done: "Ya has terminado aquí",
    doneBody: "Puedes volver al chat.",
    otherDevice: "Este enlace ya se abrió en otro dispositivo",
    loadError: "No hemos podido cargar esta página",
    askNewLink: "Pídele un enlace nuevo a tu asistente.",
    unavailable: "Ahora mismo no se puede reservar",
    unavailableBody: "Tu asistente ya lo sabe y te escribirá por el chat.",
  },
};

export type AppointmentMessages = (typeof APPOINTMENT_MESSAGES)["en"];

export function Appointment({ messages }: { messages?: Partial<AppointmentMessages> }) {
  const { status, data, errorCode, locale, emit, reload, complete, returnUrl } = useSurface(appointment);
  const t: AppointmentMessages = { ...pickLocalized(APPOINTMENT_MESSAGES, locale)!, ...messages };
  const [day, setDay] = useState<string | null>(null);
  const [picked, setPicked] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  // After a failed booking: what to say, and whether trying again can work (a lost connection can, a taken time can't).
  const [problem, setProblem] = useState<null | { text: string; retry: boolean }>(null);

  if (status === "loading") return <Shell><Skeleton /></Shell>;
  if (status !== "ready" || !data) {
    // upstream_error: the calendar failed and the agent was told, so don't send the user hunting for a new link.
    const upstream = errorCode === "upstream_error";
    // completed: the user finished here (Finish, or a link already used up): nothing went wrong.
    const done = status === "completed";
    return (
      <Shell>
        <Card>
          <p className="font-medium">{done ? t.done : status === "expired" ? t.expired : errorCode === "other_device" ? t.otherDevice : upstream ? t.unavailable : t.loadError}</p>
          <p className="mt-1 text-sm text-muted-foreground">{done ? t.doneBody : upstream ? t.unavailableBody : t.askNewLink}</p>
          {(upstream || done) && returnUrl && <a href={returnUrl} className={btn("outline", "mt-3 w-full")}>{t.backToChat}</a>}
        </Card>
      </Shell>
    );
  }

  // Dates are the business's calendar days: noon UTC keeps them on the same day in every time zone.
  const onDay = (date: string, parts: Intl.DateTimeFormatOptions) => new Date(`${date}T12:00:00Z`).toLocaleDateString(locale, { ...parts, timeZone: "UTC" });
  const longDay = (date: string) => onDay(date, { weekday: "long", day: "numeric", month: "long" });
  const when = (date: string, time: string) => t.at(longDay(date), time);
  // The server's data decides it (`sample: true` in appointment.server.ts): wiring a real calendar removes it there.
  const sampleNote = data.sample ? <p role="note" className="rounded-md border border-dashed border-border px-3 py-2 text-xs text-muted-foreground">{t.sample}</p> : null;

  if (data.booking) {
    const b = data.booking;
    return (
      <Shell>
        <Card className="border-success/40 bg-success/10">
          <p className="text-sm text-muted-foreground">{data.service}</p>
          <h1 className="mt-0.5 text-2xl font-semibold tracking-tight">{t.booked}</h1>
          <p className="mt-2 text-lg font-medium first-letter:uppercase">{when(b.date, b.time)}</p>
          <p className="text-sm text-muted-foreground">{t.details(data.durationMinutes, data.location)}</p>
          <p className="mt-4 text-sm text-muted-foreground">{t.reference}</p>
          <p className="font-mono text-xl font-semibold tracking-wider">{b.reference}</p>
          {sampleNote && <div className="mt-4">{sampleNote}</div>}
          <p className="mt-4 text-sm text-muted-foreground">{t.assistantKnows}</p>
          {/* complete() tells the agent the user is done here, and closes the link. */}
          {returnUrl ? (
            <a href={returnUrl} onClick={() => void complete().catch(() => {})} className={btn("primary", "mt-3 w-full")}>{t.backToChat}</a>
          ) : (
            <button onClick={() => void complete().catch(() => {})} className={btn("primary", "mt-3 w-full")}>{t.finish}</button>
          )}
        </Card>
      </Shell>
    );
  }

  const days = data.days;
  // The first day with a free time, until the user taps another one.
  const shown = days.find((d) => d.date === day) ?? days.find((d) => d.slots.length) ?? days[0];
  const slot = days.flatMap((d) => d.slots.map((s) => ({ ...s, date: d.date }))).find((s) => s.id === picked);

  async function book(slotId: string) {
    setBusy(true);
    setProblem(null);
    try {
      // The screen shows the booking from the data this returns: no success state of its own to get out of step.
      await emit("book", { slot_id: slotId });
    } catch (err) {
      const e = err instanceof SurfaceActionError ? err : null;
      const reason = e?.reason && t.errors[e.reason];
      const offline = !e || e.code === "network";
      // A retryable reason (calendar_unavailable) says what failed and still offers to try again; a refusal doesn't.
      const retry = offline || !!e?.retryable;
      setProblem({ text: reason || (offline ? t.offline : t.failed), retry });
      // A taken time or a booking made elsewhere: show what's true now.
      if (reason && !retry) {
        setPicked(null);
        void reload().catch(() => {});
      }
    } finally {
      setBusy(false);
    }
  }

  return (
    <Shell>
      <header>
        <p className="text-sm text-muted-foreground">{data.service}</p>
        <h1 className="text-2xl font-semibold tracking-tight">{t.title}</h1>
        <p className="mt-1 text-sm text-muted-foreground">{t.details(data.durationMinutes, data.location)}</p>
      </header>
      {sampleNote}

      {days.every((d) => !d.slots.length) ? (
        <Card><p className="text-sm">{t.noTimesAtAll}</p></Card>
      ) : (
        <>
          {/* As many columns as days: a product that offers a week changes only its data. */}
          <div className="grid auto-cols-fr grid-flow-col gap-2">
            {days.map((d) => (
              <button
                key={d.date}
                aria-pressed={d.date === shown?.date}
                onClick={() => setDay(d.date)}
                className={btn(d.date === shown?.date ? "primary" : "outline", "h-14 flex-col gap-0 px-2 leading-tight")}
              >
                <span className="first-letter:uppercase">{onDay(d.date, { weekday: "short" })}</span>
                <span className="text-xs opacity-80">{onDay(d.date, { day: "numeric", month: "short" })}</span>
              </button>
            ))}
          </div>

          <Card>
            {shown && shown.slots.length ? (
              <div role="group" aria-label={longDay(shown.date)} className="grid grid-cols-3 gap-2">
                {shown.slots.map((s) => (
                  <button
                    key={s.id}
                    aria-pressed={picked === s.id}
                    disabled={busy}
                    onClick={() => {
                      setPicked(s.id);
                      setProblem(null);
                    }}
                    className={btn(picked === s.id ? "primary" : "outline", "tabular-nums")}
                  >
                    {s.time}
                  </button>
                ))}
              </div>
            ) : (
              <p className="text-sm text-muted-foreground">{t.noTimes}</p>
            )}
            <p className="mt-3 text-xs text-muted-foreground">{t.timeZoneNote(data.timeZone)}</p>
          </Card>
        </>
      )}

      {problem && (
        <p role="alert" className="text-sm text-destructive">{problem.text}</p>
      )}

      <div className="sticky bottom-0 -mx-4 mt-auto border-t border-border bg-background px-4 py-3">
        <button
          disabled={busy || !slot}
          onClick={() => slot && void book(slot.id)}
          className={btn("primary", "w-full")}
        >
          {busy ? t.booking : problem?.retry ? t.tryAgain : slot ? t.confirm(when(slot.date, slot.time)) : t.pickFirst}
        </button>
      </div>
    </Shell>
  );
}

function Shell({ children }: { children: ReactNode }) {
  return (
    <main className="min-h-dvh bg-background text-foreground">
      <div className="mx-auto flex min-h-dvh max-w-md flex-col gap-4 px-4 pt-6">{children}</div>
    </main>
  );
}

function Card({ children, className = "" }: { children: ReactNode; className?: string }) {
  return <section className={`rounded-lg border border-border bg-card p-4 text-card-foreground ${className}`}>{children}</section>;
}

function Skeleton() {
  return (
    <div aria-busy="true" className="animate-pulse space-y-4">
      <div className="h-10 w-1/2 rounded-md bg-muted" />
      <div className="h-14 rounded-lg bg-muted" />
      <div className="h-40 rounded-lg bg-muted" />
    </div>
  );
}

function btn(variant: "primary" | "outline", extra = "") {
  const base =
    "inline-flex h-11 items-center justify-center rounded-md px-4 text-sm font-medium transition-colors disabled:opacity-50 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring";
  const v = {
    primary: "bg-primary text-primary-foreground hover:bg-primary/90",
    outline: "border border-border bg-card hover:bg-muted",
  }[variant];
  return `${base} ${v} ${extra}`;
}
