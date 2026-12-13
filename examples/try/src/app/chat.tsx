"use client";
import { useCallback, useEffect, useRef, useState } from "react";
import type { ChatMessage } from "@/server/visitors";

type Locale = "en" | "es";
type State = { messages: ChatMessage[]; carrierDown: boolean; locale?: Locale | null };

const REPO = "https://github.com/pausanchez/ui-calling";

const TEXT = {
  en: {
    title: "ui-calling",
    tagline: "An agent opens a screen like it calls a function, and hears what you do there.",
    steps: ["Ask where your order is.", "Open the screen the agent sends.", "Move the delivery, then come back: the agent already knows."],
    scripted: "Scripted agent, no AI model. Your chat is yours alone and is deleted after a day.",
    suggestions: ["Where is my order?", "I want to change the delivery"],
    placeholder: "Write a message",
    send: "Send",
    reset: "Start over",
    carrier: "Carrier down",
    carrierHelp: "Makes moving the delivery fail, so you see the agent hear about an outage.",
    read: "What the agent read",
    typing: "The agent is answering…",
    failed: "The agent couldn't answer. Try again in a minute.",
    slowDown: "That's a lot of messages. Wait a few minutes and try again.",
    busy: "The agent is still answering your last message.",
    repo: "Code on GitHub",
    other: "Español",
  },
  es: {
    title: "ui-calling",
    tagline: "Un agente abre una pantalla como quien llama a una función, y se entera de lo que haces en ella.",
    steps: ["Pregunta dónde está tu pedido.", "Abre la pantalla que te envía el agente.", "Cambia la entrega y vuelve: el agente ya lo sabe."],
    scripted: "Agente con guion, sin modelo de IA. Tu chat es solo tuyo y se borra al cabo de un día.",
    suggestions: ["¿Dónde está mi pedido?", "Quiero cambiar la entrega"],
    placeholder: "Escribe un mensaje",
    send: "Enviar",
    reset: "Empezar de nuevo",
    carrier: "Transportista caído",
    carrierHelp: "Hace que cambiar la entrega falle, para ver cómo el agente se entera de una caída.",
    read: "Lo que leyó el agente",
    typing: "El agente está respondiendo…",
    failed: "El agente no ha podido responder. Inténtalo en un minuto.",
    slowDown: "Son muchos mensajes. Espera unos minutos y vuelve a probar.",
    busy: "El agente aún está respondiendo a tu último mensaje.",
    repo: "Código en GitHub",
    other: "English",
  },
};

const post = (path: string, body: unknown) =>
  fetch(path, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });

export function Chat() {
  const [locale, setLocale] = useState<Locale>("en");
  const [state, setState] = useState<State>({ messages: [], carrierDown: false });
  const [draft, setDraft] = useState("");
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState<string | null>(null);
  // Nothing is sent before the first answer: it sets the visitor cookie, and a message racing it would start a
  // second visitor whose chat this tab never shows.
  const [ready, setReady] = useState(false);
  const bottom = useRef<HTMLDivElement>(null);
  const lastId = useRef<string | undefined>(undefined);
  const writes = useRef(0); // bumped by every write, so an older poll's answer doesn't overwrite a newer one
  const activeUntil = useRef(0);
  const t = TEXT[locale];

  useEffect(() => {
    lastId.current = state.messages.at(-1)?.id;
  }, [state.messages]);

  const refresh = useCallback(async () => {
    const started = writes.current;
    const last = lastId.current && lastId.current !== "pending" ? `?last=${encodeURIComponent(lastId.current)}` : "";
    const r = await fetch(`/api/chat${last}`, { cache: "no-store" }).catch(() => undefined);
    if (!r?.ok || writes.current !== started) return;
    const next = (await r.json()) as State & { unchanged?: boolean };
    if (next.unchanged) setState((prev) => (prev.carrierDown === next.carrierDown ? prev : { ...prev, carrierDown: next.carrierDown }));
    else setState((prev) => (sameChat(prev, next) ? prev : next));
    return next;
  }, []);

  /** Ask often for a few minutes after something happened (a message, a screen opened), then rarely. */
  const wake = useCallback(() => void (activeUntil.current = Date.now() + 3 * 60_000), []);

  // The language: the one this visitor chatted in, else the browser's.
  useEffect(() => {
    wake();
    void refresh().then((s) => {
      setLocale(s?.locale ?? (navigator.language.startsWith("es") ? "es" : "en"));
      setReady(true);
    });
  }, [refresh, wake]);

  // A screen can make the agent write without a message from you: ask for the chat every couple of seconds while
  // this tab is visible and something happened lately, every 20 seconds otherwise, and at once when you come back.
  useEffect(() => {
    let ticks = 0;
    const tick = setInterval(() => {
      ticks++;
      if (document.visibilityState !== "visible") return;
      if (Date.now() < activeUntil.current || ticks % 10 === 0) void refresh();
    }, 2000);
    const back = () => {
      if (document.visibilityState !== "visible") return;
      wake();
      void refresh();
    };
    document.addEventListener("visibilitychange", back);
    window.addEventListener("focus", back);
    return () => {
      clearInterval(tick);
      document.removeEventListener("visibilitychange", back);
      window.removeEventListener("focus", back);
    };
  }, [refresh, wake]);

  useEffect(() => {
    bottom.current?.scrollIntoView({ block: "end", behavior: "smooth" });
  }, [state.messages.length, busy]);
  useEffect(() => {
    document.documentElement.lang = locale;
  }, [locale]);

  async function send(text: string) {
    if (!text.trim() || busy || !ready) return;
    writes.current++;
    wake();
    setBusy(true);
    setProblem(null);
    setDraft("");
    // Shown at once; the server's copy replaces it.
    setState((s) => ({ ...s, messages: [...s.messages, { id: "pending", role: "user", text, at: new Date().toISOString() }] }));
    try {
      const r = await post("/api/chat", { text, locale });
      writes.current++;
      if (r.ok) setState(await r.json());
      else {
        const error = (await r.json().catch(() => ({}))) as { error?: string };
        setProblem(error.error === "slow_down" ? t.slowDown : error.error === "busy" ? t.busy : t.failed);
        await refresh();
      }
    } catch {
      setProblem(t.failed);
    } finally {
      setBusy(false);
    }
  }

  async function reset() {
    writes.current++;
    const r = await post("/api/chat/reset", { locale }).catch(() => undefined);
    writes.current++;
    if (r?.ok) setState(await r.json());
    setProblem(null);
  }

  async function toggleCarrier(down: boolean) {
    writes.current++;
    setState((s) => ({ ...s, carrierDown: down }));
    await post("/api/chat/carrier", { down }).catch(() => undefined);
    writes.current++;
  }

  return (
    <main className="mx-auto flex min-h-dvh max-w-xl flex-col">
      <header className="sticky top-0 z-10 border-b border-border bg-background/95 px-4 py-3 backdrop-blur">
        <div className="flex items-center justify-between gap-2">
          <h1 className="text-lg font-semibold tracking-tight">{t.title}</h1>
          <div className="flex items-center gap-1 text-sm">
            <button onClick={() => setLocale(locale === "en" ? "es" : "en")} className="rounded-md px-2 py-1 text-muted-foreground hover:bg-muted">
              {t.other}
            </button>
            <button onClick={reset} className="rounded-md px-2 py-1 text-muted-foreground hover:bg-muted">
              {t.reset}
            </button>
          </div>
        </div>
        <p className="mt-1 text-sm text-muted-foreground">{t.tagline}</p>
      </header>

      <section className="flex-1 space-y-3 px-4 py-4" aria-live="polite">
        {state.messages.length === 0 && (
          <div className="rounded-lg border border-border bg-card p-4 text-sm">
            <ol className="list-decimal space-y-1 pl-5">
              {t.steps.map((s) => (
                <li key={s}>{s}</li>
              ))}
            </ol>
            <p className="mt-3 text-muted-foreground">{t.scripted}</p>
          </div>
        )}
        {state.messages.map((m) => (
          <Bubble key={m.id} m={m} readLabel={t.read} onOpen={wake} />
        ))}
        {busy && <p className="text-sm text-muted-foreground">{t.typing}</p>}
        {problem && (
          <p role="alert" className="rounded-md bg-destructive/10 px-3 py-2 text-sm">
            {problem}
          </p>
        )}
        <div ref={bottom} />
      </section>

      <footer className="sticky bottom-0 border-t border-border bg-background/95 px-4 pb-[max(0.75rem,env(safe-area-inset-bottom))] pt-3 backdrop-blur">
        <div className="mb-2 flex flex-wrap gap-2">
          {t.suggestions.map((s) => (
            <button key={s} disabled={busy || !ready} onClick={() => send(s)} className="rounded-full border border-border bg-card px-3 py-1.5 text-sm hover:bg-muted disabled:opacity-50">
              {s}
            </button>
          ))}
        </div>
        <form
          className="flex gap-2"
          onSubmit={(e) => {
            e.preventDefault();
            void send(draft);
          }}
        >
          <input
            value={draft}
            onChange={(e) => setDraft(e.target.value)}
            maxLength={500}
            placeholder={t.placeholder}
            aria-label={t.placeholder}
            className="h-11 min-w-0 flex-1 rounded-md border border-border bg-card px-3 text-base outline-none focus:ring-2 focus:ring-ring"
          />
          <button disabled={busy || !ready || !draft.trim()} className="h-11 rounded-md bg-primary px-4 font-medium text-primary-foreground disabled:opacity-50">
            {t.send}
          </button>
        </form>
        <div className="mt-2 flex items-center justify-between gap-3 text-xs text-muted-foreground">
          <label className="flex items-center gap-2" title={t.carrierHelp}>
            <input type="checkbox" checked={state.carrierDown} onChange={(e) => toggleCarrier(e.target.checked)} className="size-4 accent-[var(--destructive)]" />
            {t.carrier}
          </label>
          <a href={REPO} className="underline underline-offset-2">
            {t.repo}
          </a>
        </div>
      </footer>
    </main>
  );
}

function Bubble({ m, readLabel, onOpen }: { m: ChatMessage; readLabel: string; onOpen: () => void }) {
  const mine = m.role === "user";
  return (
    <div className={mine ? "flex justify-end" : "flex justify-start"}>
      <div className={`max-w-[85%] rounded-2xl px-3.5 py-2.5 text-[15px] leading-snug ${mine ? "bg-primary text-primary-foreground" : "border border-border bg-card"}`}>
        <p className="whitespace-pre-wrap">{m.text}</p>
        {m.link && (
          // Its own tab, like a link in a chat app: the chat stays here and hears what happens there.
          <a href={m.link.url} target="_blank" rel="noopener" onClick={onOpen} className="mt-2 flex h-10 items-center justify-center rounded-md bg-primary px-4 text-sm font-medium text-primary-foreground">
            {m.link.label}
          </a>
        )}
        {m.context && (
          <details className="mt-2 text-xs text-muted-foreground">
            <summary className="cursor-pointer select-none">{readLabel}</summary>
            <pre className="mt-1 max-h-64 overflow-auto whitespace-pre-wrap break-words rounded bg-muted p-2 font-mono text-[11px] leading-relaxed">{m.context}</pre>
          </details>
        )}
      </div>
    </div>
  );
}

const sameChat = (a: State, b: State) =>
  a.carrierDown === b.carrierDown && a.messages.length === b.messages.length && a.messages.at(-1)?.id === b.messages.at(-1)?.id;
