// Every docs page: copy buttons, the theme button, ⌘K search, "Copy as Markdown" and the "For agents" popover.
// Plain script, no build step, no dependencies. build-docs.mjs writes the markup it drives.
(() => {
  const html = document.documentElement;
  const root = html.dataset.root || "";
  const status = document.getElementById("copy-status");
  const say = (msg) => (status.textContent = msg);

  // Code blocks and commands.
  for (const b of document.querySelectorAll(".copy")) {
    b.addEventListener("click", async () => {
      const text = b.parentElement.querySelector("code").innerText;
      try { await navigator.clipboard.writeText(text); b.textContent = "Copied"; } catch { b.textContent = "Select and copy"; }
      say(b.textContent === "Copied" ? "Copied to the clipboard" : "Couldn't copy: select the text and copy it");
      setTimeout(() => (b.textContent = "Copy"), 1500);
    });
  }

  // Theme: system (no data-theme: the stylesheet follows the OS), light or dark, kept in localStorage. The inline
  // script in <head> applies it before first paint (the button's icon follows <html data-theme> in the stylesheet);
  // this button cycles it. From system the first click goes to the scheme the OS isn't on, so the page visibly changes.
  const themeBtn = document.querySelector(".theme-btn");
  const darkOs = matchMedia("(prefers-color-scheme: dark)");
  const order = () => (darkOs.matches ? ["system", "light", "dark"] : ["system", "dark", "light"]);
  const nextOf = (theme) => order()[(order().indexOf(theme) + 1) % 3];
  const themeColors = [...document.querySelectorAll('meta[name="theme-color"]')].map((m) => [m, m.getAttribute("media")]);
  function applyTheme(theme) {
    if (theme === "system") delete html.dataset.theme;
    else html.dataset.theme = theme;
    // The browser's own chrome (theme-color) follows the page too.
    for (const [meta, media] of themeColors) meta.setAttribute("media", theme === "system" ? media : meta.dataset.scheme === theme ? "all" : "not all");
    const label = theme === "system" ? `system (${darkOs.matches ? "dark" : "light"})` : theme;
    themeBtn.setAttribute("aria-label", `Theme: ${label}. Switch to ${nextOf(theme)}`);
    themeBtn.title = `Theme: ${label}`;
  }
  const saved = () => html.dataset.theme || "system";
  applyTheme(saved());
  darkOs.addEventListener("change", () => applyTheme(saved()));
  themeBtn.addEventListener("click", () => {
    const next = nextOf(saved());
    try { next === "system" ? localStorage.removeItem("uic-theme") : localStorage.setItem("uic-theme", next); } catch {}
    applyTheme(next);
    say(`Theme: ${next}`);
  });
  // Another tab changed it.
  addEventListener("storage", (e) => e.key === "uic-theme" && applyTheme(e.newValue === "light" || e.newValue === "dark" ? e.newValue : "system"));

  // "Copy as Markdown": the page's Markdown, served next to it (servedMarkdown in build-docs.mjs). Safari only lets a page write to the
  // clipboard during the click, so the fetch goes into the ClipboardItem as a promise.
  for (const b of document.querySelectorAll("[data-copy-md]")) {
    const label = b.querySelector("span");
    b.addEventListener("click", async () => {
      const md = fetch(b.dataset.copyMd).then((r) => (r.ok ? r.text() : Promise.reject(new Error(r.status))));
      try {
        if (window.ClipboardItem && navigator.clipboard.write) {
          await navigator.clipboard.write([new ClipboardItem({ "text/plain": md.then((t) => new Blob([t], { type: "text/plain" })) })]);
        } else {
          await navigator.clipboard.writeText(await md);
        }
        label.textContent = "Copied";
        say("Copied this page as Markdown");
      } catch {
        label.textContent = "Couldn't copy";
        say("Couldn't copy: open This page as Markdown under For agents");
      }
      setTimeout(() => (label.textContent = "Copy as Markdown"), 1800);
    });
  }

  // "For agents": a <details> popover that closes on Escape or a click outside.
  for (const d of document.querySelectorAll("details.agents")) {
    document.addEventListener("click", (e) => d.open && !d.contains(e.target) && (d.open = false));
    d.addEventListener("keydown", (e) => {
      if (e.key === "Escape" && d.open) { d.open = false; d.querySelector("summary").focus(); }
    });
  }

  // Search: search.js (one entry per heading, built with the site) loads on first open, as a script so it works on
  // file:// too; scoring is a few weights over words, enough for these pages.
  const dialog = document.querySelector("dialog.search");
  const input = dialog.querySelector("input");
  const list = dialog.querySelector("#search-results");
  const note = dialog.querySelector(".search-note");
  const openBtn = document.querySelector(".search-btn");
  const mac = /Mac|iPhone|iPad/.test(navigator.platform || navigator.userAgent);
  openBtn.querySelector("kbd").textContent = mac ? "⌘K" : "Ctrl K";
  let index, loadFailed = false, loading, results = [], active = -1, opener = null;

  // Lowercase, without accents ("café" is "cafe") or apostrophes ("what's" is "whats", as in the #whats-stable
  // anchor); a term matches the start of a word.
  const fold = (s) => s.toLowerCase().normalize("NFD").replace(/[\u0300-\u036f]/g, "").replace(/['\u2019]/g, "");
  const words = (s) => fold(s).split(/[^a-z0-9_$]+/).filter(Boolean);
  const reEsc = (t) => t.replace(/\$/g, "\\$");
  const startOf = (t) => new RegExp(`(?:^|[^a-z0-9_$])${reEsc(t)}`);
  const esc = (s) => s.replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" })[c]);

  function load() {
    loading ||= new Promise((resolve, reject) => {
      const s = document.createElement("script");
      s.src = `${root}search.js`;
      s.onload = () => (window.__uicSearch ? resolve(window.__uicSearch) : reject(new Error("empty index")));
      s.onerror = reject;
      document.head.append(s);
    }).then((entries) => {
      index = entries.map((e) => ({ ...e, hw: words(e.h), pw: words(e.p), kw: words(e.k || ""), xl: fold(e.x) }));
    });
    return loading;
  }
  const hit = (list, q) => list.some((w) => w === q) ? 2 : list.some((w) => w.startsWith(q)) ? 1 : 0;
  function score(e, terms, phrase) {
    let total = 0;
    for (const t of terms) {
      const s = hit(e.hw, t) * 6 + hit(e.kw, t) * 6 + hit(e.pw, t) * 2 + (startOf(t).test(e.xl) ? 1 : 0);
      if (!s) return 0; // every word has to be somewhere
      total += s;
    }
    if (e.hw.join(" ").includes(phrase) || (e.k && e.k.includes(phrase.replace(/\s+/g, "-")))) total += 12;
    if (e.u.indexOf("#") < 0) total += 2; // a whole page beats one of its sections
    return total;
  }
  function snippet(e, terms) {
    // Positions in the folded text are close enough to the original's for a window of 150 characters.
    const found = terms.map((t) => e.xl.search(startOf(t))).filter((i) => i >= 0);
    const at = found.length ? Math.max(0, Math.min(...found) - 40) : 0;
    const raw = (at ? "…" : "") + e.x.slice(at, at + 150);
    // Split on the terms at word starts before escaping, so a mark never lands inside an entity. A term matches
    // with an apostrophe between its letters ("whats" marks "What's"). No lookbehind: Safari before 16.4 lacks it.
    const alts = [...terms].sort((a, b) => b.length - a.length).map((t) => [...t].map(reEsc).join("['\u2019]?")).join("|");
    const parts = raw.split(new RegExp(`(^|[^a-zA-Z0-9_$\\u00C0-\\u024F])(${alts})`, "i"));
    // split() with two groups: text, the character before, the term, text, ...
    return parts.map((part = "", i) => (i % 3 === 2 ? `<mark>${esc(part)}</mark>` : esc(part))).join("");
  }
  function show(q) {
    const terms = words(q);
    if (!terms.length || !index) {
      results = [];
      list.innerHTML = "";
      note.textContent = index ? "Type to search pages, sections and recipes." : loadFailed ? "Couldn't load the search index (search.js)." : "Loading…";
    } else {
      const phrase = terms.join(" ");
      results = index.map((e) => [score(e, terms, phrase), e]).filter(([s]) => s > 0).sort((a, b) => b[0] - a[0]).slice(0, 12).map(([, e]) => e);
      list.innerHTML = results
        .map(
          (e, i) =>
            `<li role="none"><a role="option" id="sr-${i}" href="${root}${e.u}" tabindex="-1" aria-selected="false"><span class="sr-h">${esc(e.h)}</span>` +
            `${e.h === e.p ? "" : `<span class="sr-p">${esc(e.p)}</span>`}<span class="sr-x">${snippet(e, terms)}</span></a></li>`,
        )
        .join("");
      note.textContent = results.length ? `${results.length} result${results.length === 1 ? "" : "s"}` : `No results for “${q.trim()}”`;
    }
    input.setAttribute("aria-expanded", String(results.length > 0));
    select(results.length ? 0 : -1);
  }
  function select(i) {
    active = i;
    for (const [n, a] of [...list.querySelectorAll('[role="option"]')].entries()) a.setAttribute("aria-selected", String(n === i));
    if (i < 0) return input.removeAttribute("aria-activedescendant");
    input.setAttribute("aria-activedescendant", `sr-${i}`);
    list.querySelector(`#sr-${i}`).scrollIntoView({ block: "nearest" });
  }
  async function open() {
    if (dialog.open) return input.select();
    opener = document.activeElement;
    dialog.showModal();
    input.focus();
    input.select();
    show(input.value);
    try {
      await load();
    } catch {
      loadFailed = true;
      loading = null; // try again next time
    }
    show(input.value);
  }
  function close() {
    if (!dialog.open) return;
    dialog.close();
  }
  dialog.addEventListener("close", () => {
    if (opener && opener.focus) opener.focus();
    opener = null;
  });
  openBtn.addEventListener("click", open);
  dialog.querySelector(".search-close").addEventListener("click", close);
  // A click on the backdrop (the dialog element itself, outside its box) closes it.
  dialog.addEventListener("click", (e) => e.target === dialog && close());
  input.addEventListener("input", () => show(input.value));
  input.addEventListener("keydown", (e) => {
    if (e.key === "ArrowDown" && results.length) { e.preventDefault(); select((active + 1) % results.length); }
    else if (e.key === "ArrowUp" && results.length) { e.preventDefault(); select((active - 1 + results.length) % results.length); }
    else if (e.key === "Enter" && active >= 0) { e.preventDefault(); go(results[active]); }
  });
  list.addEventListener("click", (e) => {
    const a = e.target.closest('[role="option"]');
    if (a && !e.metaKey && !e.ctrlKey && !e.shiftKey) { e.preventDefault(); go(results[Number(a.id.slice(3))]); }
  });
  function go(e) {
    const url = new URL(root + e.u, location.href);
    // On the same page only the hash changes: forget the opener so focus doesn't jump back up to the header.
    if (url.pathname === location.pathname) opener = null;
    close();
    location.href = url.href;
  }
  // Focus stays in the dialog: Tab goes between the field and the close button (the results are reached with arrows).
  dialog.addEventListener("keydown", (e) => {
    if (e.key !== "Tab") return;
    const stops = [input, dialog.querySelector(".search-close")];
    const at = stops.indexOf(document.activeElement);
    e.preventDefault();
    stops[(at + (e.shiftKey ? stops.length - 1 : 1)) % stops.length].focus();
  });
  document.addEventListener("keydown", (e) => {
    // ⌘K on a Mac (Ctrl+K stays kill-line in its text fields), Ctrl+K elsewhere.
    if ((mac ? e.metaKey : e.ctrlKey) && !e.altKey && e.key.toLowerCase() === "k") {
      e.preventDefault();
      dialog.open ? close() : open();
    } else if (e.key === "/" && !dialog.open && !/^(INPUT|TEXTAREA|SELECT)$/.test(document.activeElement.tagName) && !document.activeElement.isContentEditable) {
      e.preventDefault();
      open();
    }
  });
})();
