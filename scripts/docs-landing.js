// The docs home page's live loop (scripts/docs-landing.html): an agent, a return screen and the agent's event timeline,
// all simulated here. No backend: the events are worded like the runtime's (formatEventsForAgent), so the page shows
// what an agent really reads. Autoplays the abandon path once, until the visitor touches it.
(() => {
  const root = document.getElementById("loop");
  if (!root) return;
  const $ = (s) => root.querySelector(s);
  const msgs = $(".msgs");
  const screen = $(".screen");
  const events = $(".events");
  const leaveBtn = $("[data-act=leave]");
  const driver = $(".driver");
  const reduce = matchMedia("(prefers-reduced-motion: reduce)").matches;

  const ITEMS = [
    { sku: "BL-200", name: "Blender BL-200", price: "€89.00" },
    { sku: "GJ-4", name: "Glass jars, set of 4", price: "€24.00" },
  ];
  const REASONS = [
    ["damaged", "Arrived damaged"],
    ["wrong", "Wrong item"],
    ["changed", "Changed my mind"],
  ];
  const STEPS = 3;
  const IDLE_MS = 15000; // a visitor who stops this long abandons, like abandonAfterMs in a real app

  let s; // the simulation's state
  let clock; // simulated seconds since midnight, for the timeline's times
  let sysTimers = []; // the simulated server and agent
  let autoTimers = []; // the autoplay script
  let idleTimer = 0;
  let instant = false; // reduced motion: everything happens at once
  let touched = false; // the visitor has touched the loop: no autoplay from then on
  let byUser = false; // the current action came from the visitor (focus follows it), not the autoplay

  const esc = (t) => String(t).replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" })[c]);
  const later = (fn, ms, list = sysTimers) => (instant ? fn() : list.push(setTimeout(fn, ms)));
  const time = () => {
    const p = (n) => String(Math.floor(n)).padStart(2, "0");
    return `${p(clock / 3600)}:${p((clock / 60) % 60)}:${p(clock % 60)}`;
  };
  const chosen = () => ITEMS.filter((i) => s.items.has(i.sku));
  const reasonText = () => REASONS.find(([k]) => k === s.reason)?.[0] ?? "";
  const lastStep = () => s.steps.at(-1);

  function reset() {
    for (const t of [...sysTimers, ...autoTimers]) clearTimeout(t);
    sysTimers = [];
    autoTimers = [];
    clearTimeout(idleTimer);
    // how: "button" or "idle", the way they last stopped. abandoned: the runtime abandons a session once.
    s = { phase: "idle", step: 1, items: new Set(), reason: "", photo: false, steps: [], opened: false, how: "", abandoned: false };
    clock = 8 * 3600 + 19 * 60 + 58;
    msgs.innerHTML = "";
    events.innerHTML = "";
    say("user", "The blender arrived cracked, I want to return it.");
    say("agent", "Sorry about that. Let's start your return: pick the item, tell us what happened and add a photo.", "Start return");
    log("tool", 'show_order_return({ order_id: "A-1042" })', "returns a link bound to this chat and this user; it expires", "agent");
    render();
  }

  // --- The three panes -------------------------------------------------------------------------------------------

  function say(who, text, button) {
    const li = document.createElement("li");
    li.className = `msg ${who}`;
    li.innerHTML = `<span class="who">${who === "agent" ? "Agent" : "Customer"}</span><p>${esc(text)}</p>${
      button ? `<button type="button" class="btn primary small" data-act="open">${esc(button)}</button>` : ""
    }`;
    msgs.append(li);
    msgs.scrollTop = msgs.scrollHeight;
  }

  /** One line of the agent's context, as formatEventsForAgent prints it. kind: agent (green), quiet, wake (amber). */
  function log(name, description, note, kind) {
    const li = document.createElement("li");
    li.className = `ev ${kind}`;
    const tag = { agent: "agent sends", quiet: "recorded", wake: "wakes the agent" }[kind];
    const head = kind === "agent" ? `<code class="name">${esc(description)}</code>` : `<code class="name">${esc(name)}</code>`;
    const body = kind === "agent" ? note : description;
    li.innerHTML = `<span class="t">${time()}</span>${
      kind === "agent" ? "" : '<span class="src">[order_return]</span> '
    }${head}<span class="tag ${kind}">${tag}</span><span class="d">${esc(body)}</span>`;
    events.append(li);
    events.scrollTop = events.scrollHeight;
  }

  function pause(text) {
    const li = document.createElement("li");
    li.className = "ev gap";
    li.textContent = text;
    events.append(li);
  }

  function typing(then, ms = 1100) {
    if (instant) return then();
    const li = document.createElement("li");
    li.className = "msg agent typing";
    li.innerHTML = '<span class="who">Agent</span><p><span></span><span></span><span></span><span class="sr-only">is writing</span></p>';
    msgs.append(li);
    msgs.scrollTop = msgs.scrollHeight;
    later(() => {
      li.remove();
      then();
    }, ms);
  }

  function render() {
    leaveBtn.disabled = s.phase !== "screen";
    const bar = (n) =>
      `<div class="sbar"><span>Acme Store · Return</span><span>Step ${n} of ${STEPS}</span></div><div class="prog" aria-hidden="true"><i style="width:${(n / STEPS) * 100}%"></i></div>`;
    if (s.phase === "idle") {
      screen.innerHTML = '<div class="blank"><p>No screen open yet.</p><p class="hint">It opens from the link in the chat.</p></div>';
    } else if (s.phase === "left") {
      screen.innerHTML = `<div class="blank" tabindex="-1"><p>${
        s.how === "idle" ? "No tap for 15 minutes." : "They left the screen."
      }</p><p class="hint">Their progress is saved. The link opens where they stopped.</p></div>`;
    } else if (s.phase === "done") {
      screen.innerHTML = `<div class="blank ok" tabindex="-1"><svg viewBox="0 0 24 24" aria-hidden="true"><path d="m5 12 5 5L20 7"/></svg><p>Return R-2041 submitted</p><p class="hint">Pickup tomorrow, 9:00–13:00.</p></div>`;
    } else if (s.step === 1) {
      screen.innerHTML = `${bar(1)}<h3 tabindex="-1">Which items are you returning?</h3><div class="opts">${ITEMS.map(
        (i) =>
          `<label class="opt"><input type="checkbox" data-sku="${i.sku}"${s.items.has(i.sku) ? " checked" : ""}><span>${esc(i.name)}</span><small>${i.price}</small></label>`,
      ).join("")}</div><button type="button" class="btn primary block" data-act="next"${s.items.size ? "" : " disabled"}>Continue</button>`;
    } else if (s.step === 2) {
      const names = chosen().map((i) => i.name).join(" and ");
      screen.innerHTML = `${bar(2)}<h3 tabindex="-1">What happened?</h3><fieldset class="opts"><legend>${esc(names)}</legend>${REASONS.map(
        ([k, label]) =>
          `<label class="opt"><input type="radio" name="reason" value="${k}"${s.reason === k ? " checked" : ""}><span>${label}</span></label>`,
      ).join("")}</fieldset><button type="button" class="btn primary block" data-act="next"${s.reason ? "" : " disabled"}>Continue</button>`;
    } else {
      screen.innerHTML = `${bar(3)}<h3 tabindex="-1">Add a photo of the damage</h3>${
        s.photo
          ? '<div class="photo"><svg viewBox="0 0 64 48" aria-hidden="true"><rect width="64" height="48" rx="6"/><path d="M14 38l12-14 9 10 6-6 9 10z"/><circle cx="44" cy="15" r="5"/></svg><span>photo-1.jpg</span></div>'
          : '<button type="button" class="btn block dashed" data-act="photo">Add photo</button>'
      }<button type="button" class="btn primary block" data-act="submit"${s.photo ? "" : " disabled"}>Submit return</button>`;
    }
    if (byUser) screen.querySelector(s.phase === "screen" ? "h3" : ".blank")?.focus();
  }

  // --- What the screen does ----------------------------------------------------------------------------------------

  function step(description) {
    s.steps.push(description);
    return description;
  }

  const actions = {
    open() {
      if (s.phase === "screen" || s.phase === "done") return;
      s.phase = "screen";
      clock += s.opened ? 41 : 13;
      // The runtime's lifecycle events: `opened` the first time, `returned` after that.
      if (s.opened) log("returned", "User came back to the screen", "", "quiet");
      else log("opened", "User opened the screen", "", "quiet");
      s.opened = true;
      render();
    },
    next() {
      if (s.step === 1 && s.items.size) {
        clock += 29;
        const list = chosen().map((i) => `1× ${i.sku}`).join(", ");
        log("items_chosen", step(`Step 1 of ${STEPS}: chose items to return: ${list}`), "", "quiet");
        s.step = 2;
      } else if (s.step === 2 && s.reason) {
        clock += 22;
        const list = chosen().map((i) => `${i.sku} ${reasonText()}`).join("; ");
        log("reasons_given", step(`Step 2 of ${STEPS}: gave reasons: ${list}`), "", "quiet");
        s.step = 3;
      }
      render();
    },
    photo() {
      s.photo = true;
      clock += 35;
      log("photos_added", step(`Step 3 of ${STEPS}: attached 1 photo`), "", "quiet");
      render();
    },
    submit() {
      if (!s.photo) return;
      clock += 18;
      // Like the demo's order_return: the surface's own event declares wake: true. `completed` is only recorded.
      log("return_submitted", step(`Step 3 of ${STEPS}: submitted the return`), "", "wake");
      log("completed", "User finished on the screen", "", "quiet");
      s.phase = "done";
      clearTimeout(idleTimer);
      for (const b of msgs.querySelectorAll("[data-act=open]")) b.disabled = true;
      render();
      typing(() => say("agent", "All set: return R-2041 is booked. A courier picks up the blender tomorrow between 9:00 and 13:00."));
    },
    leave(how = "button") {
      if (s.phase !== "screen") return;
      s.phase = "left";
      s.how = how;
      clearTimeout(idleTimer);
      if (how === "button") {
        clock += 9;
        log("left", "User left the screen", "", "quiet");
      }
      render();
      if (s.abandoned) return; // the runtime abandons a session once: coming back and leaving again is only recorded
      s.abandoned = true;
      pause("… 15 minutes without a tap (abandonAfterMs)");
      later(() => {
        clock += 15 * 60;
        const last = lastStep();
        log("abandoned", last ? `User stopped partway without finishing. Last step: ${last}` : "User opened the screen but took no action", "", "wake");
        const line =
          s.step === 3 && !s.photo
            ? "Want to send the photos later? Your progress is saved."
            : s.step === 3
              ? "Your photo is in: tap Submit return whenever you're ready. Your progress is saved."
              : "No rush: your return is saved where you left it. Pick it up whenever you're ready.";
        typing(() => say("agent", line, "Continue return"));
      }, 1600);
    },
    replay() {
      byUser = false;
      reset();
    },
  };

  function act(name, el) {
    if (name === "open" && el && s.phase === "left") el.closest("li")?.querySelector("button")?.setAttribute("disabled", "");
    actions[name]?.();
  }

  // --- The visitor ---------------------------------------------------------------------------------------------------

  function takeOver() {
    touched = true;
    for (const t of autoTimers) clearTimeout(t);
    autoTimers = [];
    driver.textContent = "";
    msgs.setAttribute("aria-live", "polite");
    events.setAttribute("aria-live", "polite");
  }

  function idle() {
    clearTimeout(idleTimer);
    if (s.phase === "screen" && !s.abandoned) idleTimer = setTimeout(() => actions.leave("idle"), IDLE_MS);
  }

  root.addEventListener("click", (e) => {
    const el = e.target.closest("[data-act]");
    if (!el || el.disabled) return;
    byUser = e.isTrusted;
    if (byUser) takeOver();
    act(el.dataset.act, el);
    if (byUser) idle();
    byUser = false;
  });
  root.addEventListener("change", (e) => {
    const t = e.target;
    byUser = e.isTrusted;
    if (byUser) takeOver();
    if (t.dataset.sku) t.checked ? s.items.add(t.dataset.sku) : s.items.delete(t.dataset.sku);
    if (t.name === "reason") s.reason = t.value;
    // Only the button's state changes: re-rendering would move focus away from the option.
    const next = screen.querySelector("[data-act=next]");
    if (next) next.disabled = s.step === 1 ? !s.items.size : !s.reason;
    if (byUser) idle();
    byUser = false;
  });
  // A real click, tap (through click and change above), key or mouse press in the loop stops the autoplay, so the
  // visitor drives from where it was. Not a finger's pointerdown: that may be a scroll past the loop.
  root.addEventListener("keydown", (e) => e.isTrusted && takeOver());
  root.addEventListener("pointerdown", (e) => e.isTrusted && e.pointerType === "mouse" && takeOver());

  // --- Autoplay: the abandon path, once ------------------------------------------------------------------------------

  const tap = (find, then) => () => {
    const el = typeof find === "string" ? root.querySelector(find) : find();
    if (!el) return;
    if (!instant) {
      el.classList.add("tapping");
      setTimeout(() => el.classList.remove("tapping"), 450);
    }
    if (el.type === "checkbox" || el.type === "radio") {
      el.checked = true;
      el.dispatchEvent(new Event("change", { bubbles: true }));
    } else el.click();
    then?.();
  };
  const SCRIPT = [
    [900, tap(".msgs [data-act=open]")],
    [1400, tap('[data-sku="BL-200"]')],
    [900, tap(".screen [data-act=next]")],
    [1400, tap('[value="damaged"]')],
    [900, tap(".screen [data-act=next]")],
    [2000, tap("[data-act=leave]", () => (driver.textContent = ""))],
  ];

  function autoplay() {
    driver.textContent = "Autoplay: touch anything to take over";
    let at = 0;
    for (const [ms, fn] of SCRIPT) {
      at += ms;
      autoTimers.push(setTimeout(fn, at));
    }
    autoTimers.push(setTimeout(() => (autoTimers = []), at + 1));
  }

  reset();
  if (reduce) {
    // No animation: show the abandon path's end state at once, then the visitor can Replay and step through.
    instant = true;
    for (const [, fn] of SCRIPT) fn();
    instant = false;
    driver.textContent = "";
    msgs.setAttribute("aria-live", "polite");
    events.setAttribute("aria-live", "polite");
  } else if ("IntersectionObserver" in window) {
    const io = new IntersectionObserver(
      (entries) => {
        if (!entries.some((e) => e.isIntersecting)) return;
        io.disconnect();
        if (!touched) autoplay();
      },
      { threshold: 0.35 },
    );
    io.observe(root);
  }
})();

// The SDK tabs: arrows, Home and End move between tabs (roving tabindex), and the panel follows the selected tab.
for (const list of document.querySelectorAll('.sdk-tabs [role="tablist"]')) {
  const tabs = [...list.querySelectorAll('[role="tab"]')];
  const select = (tab, focus) => {
    for (const t of tabs) {
      const on = t === tab;
      t.setAttribute("aria-selected", String(on));
      t.tabIndex = on ? 0 : -1;
      document.getElementById(t.getAttribute("aria-controls")).hidden = !on;
    }
    if (focus) tab.focus();
  };
  list.addEventListener("click", (e) => {
    const tab = e.target.closest('[role="tab"]');
    if (tab) select(tab, false);
  });
  list.addEventListener("keydown", (e) => {
    const i = tabs.indexOf(document.activeElement);
    if (i < 0) return;
    const to = { ArrowRight: i + 1, ArrowLeft: i - 1, Home: 0, End: tabs.length - 1 }[e.key];
    if (to === undefined) return;
    e.preventDefault();
    select(tabs[(to + tabs.length) % tabs.length], true);
  });
}
