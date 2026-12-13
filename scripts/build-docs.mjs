// Builds the docs site from the same Markdown the CLI prints (README, GUIDE, recipes), so the two never drift.
// Output: docs-site/ (gitignored), ready for GitHub Pages. Run: npm run docs, then preview with `npx serve docs-site`
// (opening the files directly works too, search included, but browsers block some of it on file://).
// DOCS_OUT=<dir> builds somewhere else (scripts/test-cli.mjs does, to check the landing).
// Next to each page goes its Markdown (guide.html → guide.md: the source with its links made absolute), for "Copy as
// Markdown" and llms.txt; search.js is the index the ⌘K search loads (scripts/docs-site.js), a script so it loads on file:// too.
import { cpSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join, posix, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { marked } from "marked";

const root = resolve(import.meta.dirname, "..");
const out = process.env.DOCS_OUT ? resolve(process.env.DOCS_OUT) : join(root, "docs-site");
const REPO = "https://github.com/pausanchez/ui-calling/blob/main/";
// Where the site is served: link previews (og:image, og:url) and llms.txt need absolute URLs.
export const SITE = "https://pausanchez.github.io/ui-calling/";
const DESCRIPTION = "Send a screen from any chat or phone call. Your agent hears what happens on it.";
const recipesDir = join(root, "packages/cli/recipes");

// The header's logo, inline so it follows the site's colour scheme: docs/brand/logo.svg with its colours as tokens.
const logo = readFileSync(join(root, "docs/brand/logo.svg"), "utf8")
  .replace(/<title>.*<\/title>\s*/, "")
  .replace(/ role="img" aria-label="[^"]*"/, ' aria-hidden="true" focusable="false"')
  .replace(/ width="\d+" height="\d+"/, "")
  .replace(/stroke="#10201a" color="#10201a"/, 'stroke="currentColor"')
  .replaceAll('"#00785f"', '"var(--accent)"')
  .replaceAll('"#f0a020"', '"var(--signal)"')
  .trim();

// GitHub's slugs: tags and HTML entities (an apostrophe is &#39;) dropped, so "What's stable" is #whats-stable here too.
const slug = (text) => text.toLowerCase().replace(/<[^>]+>/g, "").replace(/&#?\w+;/g, "").replace(/[^\w\s-]/g, "").trim().replace(/\s+/g, "-");
const escape = (s) => s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
// Rendered heading HTML back to plain text (marked writes an apostrophe as &#39;), so escape() doesn't double it.
const text = (html) =>
  html.replace(/<[^>]+>/g, "").replace(/&#39;/g, "'").replace(/&quot;/g, '"').replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&amp;/g, "&");
// Inline Markdown to plain text, for llms.txt.
const plain = (md) => md.replace(/`([^`]*)`/g, "$1").replace(/\*\*([^*]*)\*\*/g, "$1").replace(/\[([^\]]*)\]\([^)]*\)/g, "$1");

// The recipes table in packages/cli/recipes/README.md (the source of truth, also printed by `guide recipes`): one
// row per recipe, | [`name`](name.md) | Use it when |. The recipes page shows it as cards.
export function recipeIndex() {
  const md = readFileSync(join(recipesDir, "README.md"), "utf8");
  return [...md.matchAll(/^\| \[`([a-z0-9-]+)`\]\(\1\.md\) \| (.+?) \|$/gm)].map(([, name, when]) => ({ name, when }));
}
const recipeRows = recipeIndex();

// Every page: its source in the repo, where it's served, and its name in the nav. `about` is its line in llms.txt;
// `guide` the CLI command that prints the same Markdown in a project.
const recipes = readdirSync(recipesDir).filter((f) => f.endsWith(".md") && f !== "README.md").sort();
const pages = [
  // README's h1 is the banner image, so the home page names its title here.
  { src: "README.md", href: "index.html", nav: "Overview", title: "ui-calling", about: "What ui-calling is, when to use it, and how the loop works" },
  { src: "docs/quickstart.md", href: "quickstart.html", nav: "5 minutes", about: "From an empty Next.js app to an agent that hears what you did on a screen" },
  { src: "docs/getting-started.md", href: "getting-started.html", nav: "Getting started", about: "Set it up in your app and open a first screen" },
  { src: "packages/cli/GUIDE.md", href: "guide.html", nav: "Guide", guide: "npx ui-calling guide", about: "Building surfaces: contracts, events, the server, the screen, testing, and what's stable" },
  { src: "docs/guarantees.md", href: "guarantees.html", nav: "Guarantees", about: "What the runtime promises when things fail, the test that checks each promise, and what isn't covered yet" },
  { src: "packages/cli/recipes/README.md", href: "recipes/index.html", nav: "Recipes", guide: "npx ui-calling guide recipes", about: "One task per recipe, each with the demo code that runs it" },
  ...recipes.map((f) => {
    const name = f.replace(/\.md$/, "");
    const when = recipeRows.find((r) => r.name === name)?.when;
    return { src: `packages/cli/recipes/${f}`, href: `recipes/${name}.html`, recipe: name, guide: `npx ui-calling guide ${name}`, about: when && `Use it when: ${plain(when)}` };
  }),
];
const bySrc = new Map(pages.map((p) => [p.src, p]));
// Where each page's Markdown is served: guide.html → guide.md.
const mdHref = (page) => page.href.replace(/\.html$/, ".md");

// The home page's landing (scripts/docs-landing.html). Its SDK tabs show each adapter's README snippet, the ts block
// after its <!-- landing --> comment in packages/<dir>/README.md, so they change with the README; scripts/test-cli.mjs checks that every name they
// import is in scripts/api.json, the frozen exports.
const SDKS = [
  { dir: "anthropic", label: "Anthropic" },
  { dir: "openai", label: "OpenAI" },
  { dir: "ai-sdk", label: "AI SDK" },
  { dir: "bedrock", label: "Bedrock" },
  { dir: "adk", label: "ADK" },
  { dir: "mcp", label: "MCP" },
];
function sdkSnippet(dir) {
  const md = readFileSync(join(root, "packages", dir, "README.md"), "utf8");
  const code = md.match(/^<!-- landing\b.*-->\n```ts\n([\s\S]*?)^```/m)?.[1];
  if (!code) throw new Error(`packages/${dir}/README.md has no <!-- landing --> comment right before a ts block, for the docs landing`);
  return code.trimEnd();
}
function sdkTabs() {
  const tabs = SDKS.map(
    ({ dir, label }, i) =>
      `<button type="button" role="tab" id="sdk-tab-${dir}" data-sdk="${dir}" aria-controls="sdk-${dir}" aria-selected="${i === 0}" tabindex="${i === 0 ? 0 : -1}">${label}</button>`,
  ).join("");
  const panels = SDKS.map(
    ({ dir, label }, i) =>
      `<div class="sdk-panel" role="tabpanel" id="sdk-${dir}" aria-labelledby="sdk-tab-${dir}" tabindex="0"${i === 0 ? "" : " hidden"}>` +
      `<div class="code"><button class="copy" type="button">Copy</button><pre><code class="language-typescript">${escape(sdkSnippet(dir))}</code></pre></div>` +
      `<p class="sdk-foot"><code>npm install @ui-calling/${dir}</code> · <a href="${REPO}packages/${dir}/README.md" target="_blank" rel="noopener">${label} adapter README</a> · the whole loop: <code>npx ui-calling guide agent</code></p></div>`,
  ).join("");
  return `<div class="sdk-tabs"><div role="tablist" aria-label="Agent SDK">${tabs}</div>${panels}</div>`;
}
const landing = () => readFileSync(join(root, "scripts/docs-landing.html"), "utf8").replace("{{SDK_TABS}}", () => sdkTabs());

// On the home page the landing is the header: README's banner, links row and badges (everything above the demo GIF)
// stay on GitHub.
function homeMarkdown(md) {
  const at = md.indexOf('<p align="center"><img src="docs/demo.gif"');
  if (at < 0) throw new Error("README.md: the demo GIF moved; update homeMarkdown() in build-docs.mjs");
  return md.slice(at);
}

// 24px stroke icons drawn with currentColor, so they follow the theme.
const icon = (paths) => `<svg viewBox="0 0 24 24" aria-hidden="true" focusable="false">${paths}</svg>`;
// One per recipe card. A recipe with none here gets the book: add one when you add a recipe.
const ICONS = {
  "show-and-act": '<path d="M2 12s3.5-7 10-7 10 7 10 7-3.5 7-10 7S2 12 2 12z"/><circle cx="12" cy="12" r="3"/>',
  "pick-from-options": '<path d="M3 7l2 2 4-4"/><path d="M13 7h8M13 12h8M13 17h8M4 17h5"/>',
  "multistep-form": '<circle cx="5" cy="12" r="2"/><circle cx="12" cy="12" r="2"/><circle cx="19" cy="12" r="2"/><path d="M7 12h3M14 12h3"/>',
  "file-upload": '<path d="M12 15V4M7 9l5-5 5 5"/><path d="M4 15v4a1 1 0 0 0 1 1h14a1 1 0 0 0 1-1v-4"/>',
  prefill: '<path d="M4 20h4L19 9l-4-4L4 16v4z"/><path d="M13 7l4 4"/>',
  "link-account": '<path d="M10 14a4 4 0 0 0 5.66 0l3-3a4 4 0 0 0-5.66-5.66l-1 1"/><path d="M14 10a4 4 0 0 0-5.66 0l-3 3a4 4 0 0 0 5.66 5.66l1-1"/>',
  "verify-before-showing": '<rect x="5" y="11" width="14" height="9" rx="2"/><path d="M8 11V8a4 4 0 0 1 8 0v3"/>',
  "third-party-failures": '<path d="M12 3L2 20h20L12 3z"/><path d="M12 10v4M12 17h.01"/>',
  "trace-an-interaction": '<path d="M3 12h4l3-7 4 14 3-7h4"/>',
  "plan-for-failure": '<rect x="5" y="3" width="14" height="18" rx="2"/><path d="M9 3v2h6V3M9 11l1.5 1.5L13 10M9 16h6"/>',
  "follow-up-abandoned": '<path d="M6 16v-5a6 6 0 0 1 12 0v5l2 2H4l2-2z"/><path d="M10 21h4"/>',
  "know-the-screen-is-open": '<rect x="7" y="2" width="10" height="20" rx="2"/><path d="M10 12l1.5 1.5L14 11"/>',
  "live-screen": '<circle cx="12" cy="12" r="2"/><path d="M7.8 7.8a6 6 0 0 0 0 8.4M16.2 7.8a6 6 0 0 1 0 8.4M4.9 4.9a10 10 0 0 0 0 14.2M19.1 4.9a10 10 0 0 1 0 14.2"/>',
  "voice-agent": '<path d="M5 4h4l2 5-2.5 1.5a11 11 0 0 0 5 5L15 13l5 2v4a2 2 0 0 1-2 2A16 16 0 0 1 3 6a2 2 0 0 1 2-2z"/>',
};
const BOOK = '<path d="M4 5a2 2 0 0 1 2-2h14v16H6a2 2 0 0 0-2 2V5z"/><path d="M4 19a2 2 0 0 1 2-2h14"/>';

// The recipes table as cards, in the table's order.
function recipeCards() {
  const cards = recipeRows.map(({ name, when }) => {
    const title = readFileSync(join(recipesDir, `${name}.md`), "utf8").match(/^# (.+)$/m)?.[1] ?? name;
    // Inline Markdown only, and no links: the whole card is one.
    const line = marked.parseInline(when).replace(/<\/?a\b[^>]*>/g, "");
    return `<li><a class="recipe-card" href="${name}.html" data-recipe="${name}">${icon(ICONS[name] ?? BOOK)}<span class="rc-body"><span class="rc-title">${escape(title)}</span><code>${name}</code><span class="rc-line">${line}</span></span></a></li>`;
  });
  return `<ul class="recipe-cards">${cards.join("")}</ul>\n`;
}

// GitHub's alerts (> [!NOTE], [!TIP], [!IMPORTANT], [!WARNING], [!CAUTION]), which GitHub renders itself and marked
// leaves as text, and the docs' "> **Preview.** ..." notes, as callouts. Other blockquotes stay quotes. Exported for
// scripts/test-cli.mjs: no page uses an alert yet (the CLI prints the same Markdown in a terminal).
const ALERTS = {
  note: ["Note", '<circle cx="12" cy="12" r="9"/><path d="M12 11v5M12 8h.01"/>'],
  tip: ["Tip", '<path d="M9 18h6M10 21h4"/><path d="M12 3a6 6 0 0 0-3.5 10.9c.6.5 1 1.2 1 2.1h5c0-.9.4-1.6 1-2.1A6 6 0 0 0 12 3z"/>'],
  important: ["Important", '<path d="M4 4h16v12H8l-4 4V4z"/><path d="M12 7v4M12 13.5h.01"/>'],
  warning: ["Warning", '<path d="M12 3L2 20h20L12 3z"/><path d="M12 10v4M12 17h.01"/>'],
  caution: ["Caution", '<path d="M8 3h8l5 5v8l-5 5H8l-5-5V8l5-5z"/><path d="M12 8v5M12 16h.01"/>'],
};
export function callout(inner) {
  const alert = inner.match(/^<p>\[!(NOTE|TIP|IMPORTANT|WARNING|CAUTION)\][ \t]*(?:<br>)?\n?/i);
  if (alert) {
    const kind = alert[1].toLowerCase();
    const [label, paths] = ALERTS[kind];
    // "[!NOTE]" alone in its paragraph (blocks follow), or followed by the text on the next line (which may start
    // with inline HTML: `code`, **bold**).
    const rest = inner.slice(alert[0].length).replace(/^<\/p>\n?/, "");
    const block = /^<(p|ul|ol|pre|div|blockquote|table|h\d)\b/.test(rest);
    return `<div class="callout callout-${kind}" role="note"><p class="callout-title">${icon(paths)}${label}</p>${block ? rest : `<p>${rest}`}</div>\n`;
  }
  if (/^<p><strong>Preview\.<\/strong>/.test(inner)) return `<div class="callout callout-preview" role="note">${inner}</div>\n`;
  return `<blockquote>\n${inner}</blockquote>\n`;
}

// <picture><source media="(prefers-color-scheme: dark)"> follows the OS, not the theme toggle: render both images
// and let the stylesheet show the one for the page's scheme (.theme-light / .theme-dark), with no script and no flash.
export function themedPictures(html) {
  return html.replace(
    /<picture>\s*<source media="\(prefers-color-scheme: dark\)" srcset="([^"]+)">\s*<img ([^>]*?)\s*\/?>\s*<\/picture>/g,
    // Both lazy: the hidden one (display: none) is then never fetched.
    (_, dark, attrs) => `<img class="theme-light" ${attrs} loading="lazy"><img class="theme-dark" ${attrs.replace(/\bsrc="[^"]*"/, `src="${dark}"`)} loading="lazy">`,
  );
}

// The search index: one entry per h1, h2 and h3, with the section's text up to the next of them. Keys stay short:
// p page title, h heading, u URL from the site root, k extra words to match (a recipe's CLI name), x the text.
function searchEntries(page, title, body) {
  const entries = [];
  for (const part of body.split(/(?=<h[1-3] id=")/)) {
    const h = part.match(/^<h([1-3]) id="([^"]*)"><a class="anchor"[^>]*>#<\/a>([\s\S]*?)<\/h\1>/);
    const words = text(
      part
        .replace(/^<h[1-3][\s\S]*?<\/h[1-3]>/, "")
        .replace(/<button class="copy"[^>]*>Copy<\/button>/g, " ")
        // Table cells, list items and paragraphs end in a space, or their words run together.
        .replace(/<\/(?:td|th|p|li|pre|h4)>|<br>/g, " "),
    )
      .replace(/\s+/g, " ")
      .trim();
    const top = !h || h[1] === "1";
    if (top && entries.length) {
      // Text before the first heading (the home page) belongs to the page's own entry.
      entries[0].x = `${entries[0].x} ${words}`.trim().slice(0, 600);
      continue;
    }
    entries.push({
      p: title,
      h: top ? title : text(h[3]).trim(),
      u: top ? page.href : `${page.href}#${h[2]}`,
      ...(page.recipe && top ? { k: `${page.recipe} recipe` } : {}),
      x: words.slice(0, 600),
    });
  }
  return entries;
}

/** A link in the Markdown, as the site should have it: another page, or the file on GitHub. */
function rewrite(href, page) {
  // README's "Docs" link points at this site: on the site, it's the home page.
  if (href === SITE) return posix.relative(posix.dirname(page.href), "index.html") || "index.html";
  if (/^(https?:|mailto:|#)/.test(href)) return href;
  const [path, hash] = href.split("#");
  const target = posix.normalize(posix.join(posix.dirname(page.src), path));
  const linked = bySrc.get(target);
  const fromHere = (to) => posix.relative(posix.dirname(page.href), to) || posix.basename(to);
  if (linked) return fromHere(linked.href) + (hash ? `#${hash}` : "");
  return REPO + target + (hash ? `#${hash}` : "");
}

/** The same link in a page's served Markdown, read by an agent from anywhere: absolute, another page's .md, an image
 * the site serves (docs/), or the file on GitHub. */
function rewriteMd(href, page) {
  if (/^(https?:|mailto:|#|\/)/.test(href)) return href;
  const [path, hash] = href.split("#");
  const target = posix.normalize(posix.join(posix.dirname(page.src), path));
  const linked = bySrc.get(target);
  if (linked) return SITE + mdHref(linked) + (hash ? `#${hash}` : "");
  if (target.startsWith("docs/") && !target.endsWith(".md")) return SITE + target;
  return REPO + target + (hash ? `#${hash}` : "");
}

/** A page's Markdown as served next to it (and copied by "Copy as Markdown"): the source with its links made
 * absolute, so they work outside the repo. Code (fenced and inline) is left as written. */
export function servedMarkdown(page) {
  const md = readFileSync(join(root, page.src), "utf8");
  return md
    .split(/(^[ \t]*```[\s\S]*?^[ \t]*```[ \t]*$)/m)
    .map((part, i) =>
      i % 2
        ? part
        : part
            .split(/(`[^`\n]*`)/)
            .map((s, j) =>
              j % 2
                ? s
                : s
                    .replace(/\]\(([^)\s]+)((?:\s+"[^"]*")?)\)/g, (_, href, title) => `](${rewriteMd(href, page)}${title})`)
                    .replace(/\b(href|src|srcset)="([^"]+)"/g, (_, attr, href) => `${attr}="${rewriteMd(href, page)}"`),
            )
            .join(""),
    )
    .join("");
}
export { pages as docsPages, mdHref };

function render(page) {
  const raw = readFileSync(join(root, page.src), "utf8");
  const md = page.href === "index.html" ? homeMarkdown(raw) : raw;
  const toc = [];
  let title = "";
  const renderer = new marked.Renderer();
  renderer.heading = function ({ tokens, depth }) {
    const html = this.parser.parseInline(tokens);
    const id = slug(html);
    if (depth === 1) title ||= text(html);
    if (depth === 2 || depth === 3) toc.push({ depth, id, html });
    return `<h${depth} id="${id}"><a class="anchor" href="#${id}" aria-hidden="true">#</a>${html}</h${depth}>\n`;
  };
  renderer.link = function ({ href, title: t, tokens }) {
    const text = this.parser.parseInline(tokens);
    const to = rewrite(href, page);
    const external = /^https?:/.test(to);
    return `<a href="${escape(to)}"${t ? ` title="${escape(t)}"` : ""}${external ? ' target="_blank" rel="noopener"' : ""}>${text}</a>`;
  };
  renderer.code = ({ text, lang }) => {
    const language = { ts: "typescript", tsx: "tsx", bash: "bash", text: "none", json: "json", css: "css" }[lang ?? ""] ?? lang ?? "none";
    return `<div class="code"><button class="copy" type="button">Copy</button><pre><code class="language-${language}">${escape(text)}</code></pre></div>\n`;
  };
  renderer.blockquote = function ({ tokens }) {
    return callout(this.parser.parse(tokens));
  };
  renderer.table = function (token) {
    if (page.href === "recipes/index.html" && text(token.header[0].text) === "Recipe") return recipeCards();
    const head = token.header.map((c) => `<th>${this.parser.parseInline(c.tokens)}</th>`).join("");
    const rows = token.rows.map((r) => `<tr>${r.map((c) => `<td>${this.parser.parseInline(c.tokens)}</td>`).join("")}</tr>`).join("");
    return `<div class="table"><table><thead><tr>${head}</tr></thead><tbody>${rows}</tbody></table></div>\n`;
  };
  const body = themedPictures(marked.parse(md, { renderer, gfm: true }));
  return { title: page.title || title || page.nav, body, toc };
}

const SEARCH_ICON = '<circle cx="11" cy="11" r="7"/><path d="M20 20l-4-4"/>';
// The theme button shows the scheme it's on: system (follows the OS), light or dark. docs-site.js cycles them.
const THEME_ICONS =
  icon('<rect x="3" y="4" width="18" height="12" rx="2"/><path d="M8 20h8M12 16v4"/>').replace("<svg", '<svg class="i-system"') +
  icon('<circle cx="12" cy="12" r="4"/><path d="M12 2v2M12 20v2M4.9 4.9l1.4 1.4M17.7 17.7l1.4 1.4M2 12h2M20 12h2M4.9 19.1l1.4-1.4M17.7 6.3l1.4-1.4"/>').replace("<svg", '<svg class="i-light"') +
  icon('<path d="M20 14.5A8 8 0 0 1 9.5 4 8 8 0 1 0 20 14.5z"/>').replace("<svg", '<svg class="i-dark"');

// "Copy as Markdown" and "For agents", above every page: the page's source, llms.txt, and the CLI command that
// prints the same thing in a project.
function pageActions(page, rel) {
  const cli = page.guide
    ? `<p>In a project, the CLI prints it:</p><div class="install"><code>${page.guide}</code><button class="copy" type="button" aria-label="Copy ${page.guide}">Copy</button></div>`
    : "";
  return `<div class="page-actions">
<button type="button" class="page-btn" data-copy-md="${rel(mdHref(page))}">${icon('<rect x="8" y="8" width="12" height="12" rx="2"/><path d="M16 8V5a1 1 0 0 0-1-1H5a1 1 0 0 0-1 1v10a1 1 0 0 0 1 1h3"/>')}<span>Copy as Markdown</span></button>
<details class="agents"><summary class="page-btn">${icon('<rect x="4" y="7" width="16" height="12" rx="3"/><path d="M12 7V4M9 12h.01M15 12h.01M9 16h6"/>')}<span>For agents</span></summary>
<div class="agents-pop"><p><a href="${rel("llms.txt")}"><code>llms.txt</code></a>: every page of these docs, as Markdown, for an agent to read.</p><p><a href="${rel(mdHref(page))}">This page as Markdown</a> (<code>${posix.basename(mdHref(page))}</code>).</p>${cli}</div></details>
</div>`;
}

function layout(page, { title, body, toc }) {
  const rel = (to) => posix.relative(posix.dirname(page.href), to) || posix.basename(to);
  const siteRoot = posix.relative(posix.dirname(page.href), ".");
  const nav = pages
    .filter((p) => p.nav)
    .map((p) => {
      const current = p.href === page.href || (p.href === "recipes/index.html" && page.href.startsWith("recipes/"));
      return `<a href="${rel(p.href)}"${current ? ' aria-current="page"' : ""}>${p.nav}</a>`;
    })
    .join("");
  const recipeLinks = page.href.startsWith("recipes/")
    ? `<h4>Recipes</h4><ul>${pages
        .filter((p) => p.href.startsWith("recipes/") && !p.nav)
        .map((p) => `<li><a href="${rel(p.href)}"${p.href === page.href ? ' aria-current="page"' : ""}>${p.href.slice(8, -5)}</a></li>`)
        .join("")}</ul>`
    : "";
  const contents = toc.length
    ? `<h4>On this page</h4><ul>${toc.map((h) => `<li class="d${h.depth}"><a href="#${h.id}">${h.html}</a></li>`).join("")}</ul>`
    : "";
  const fullTitle = title === "ui-calling" ? title : `${escape(title)} · ui-calling`;
  const home = page.href === "index.html";
  const source = `<p class="source">Source: <a href="${REPO + page.src}" target="_blank" rel="noopener">${page.src}</a></p>`;
  const actions = pageActions(page, rel);
  return `<!doctype html>
<html lang="en" data-root="${siteRoot ? `${siteRoot}/` : ""}">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${fullTitle}</title>
<meta name="description" content="${escape(DESCRIPTION)}">
<meta name="theme-color" content="#f6f7f6" media="(prefers-color-scheme: light)" data-scheme="light">
<meta name="theme-color" content="#0d1412" media="(prefers-color-scheme: dark)" data-scheme="dark">
<script>
// Before first paint: a theme picked with the header's button (docs-site.js) wins over the OS's, for the page and
// for the browser's own chrome (theme-color).
try {
  const t = localStorage.getItem("uic-theme");
  if (t === "light" || t === "dark") {
    document.documentElement.dataset.theme = t;
    for (const m of document.querySelectorAll('meta[name="theme-color"]')) m.media = m.dataset.scheme === t ? "all" : "not all";
  }
} catch {}
</script>
<meta property="og:type" content="website">
<meta property="og:site_name" content="ui-calling">
<meta property="og:title" content="${fullTitle}">
<meta property="og:description" content="${escape(DESCRIPTION)}">
<meta property="og:url" content="${SITE}${page.href === "index.html" ? "" : page.href}">
<meta property="og:image" content="${SITE}docs/brand/og.png">
<meta property="og:image:width" content="1200">
<meta property="og:image:height" content="630">
<meta property="og:image:alt" content="ui-calling: ${escape(DESCRIPTION)}">
<meta name="twitter:card" content="summary_large_image">
<meta name="twitter:title" content="${fullTitle}">
<meta name="twitter:description" content="${escape(DESCRIPTION)}">
<meta name="twitter:image" content="${SITE}docs/brand/og.png">
<link rel="icon" href="${rel("docs/brand/favicon.svg")}" type="image/svg+xml">
<link rel="icon" href="${rel("docs/brand/favicon-48.png")}" type="image/png" sizes="48x48">
<link rel="apple-touch-icon" href="${rel("docs/brand/apple-touch-icon.png")}">
<link rel="alternate" type="text/markdown" href="${rel(mdHref(page))}" title="This page as Markdown">
<link rel="preconnect" href="https://fonts.bunny.net" crossorigin>
<link rel="stylesheet" href="https://fonts.bunny.net/css?family=outfit:500,600,700&display=swap">
<link rel="stylesheet" href="${rel("style.css")}">
</head>
<body>
<header class="top"><div class="bar"><a class="brand" href="${rel("index.html")}" aria-label="ui-calling home">${logo}</a><nav aria-label="Site">${nav}</nav><div class="tools"><button type="button" class="search-btn" aria-haspopup="dialog" aria-keyshortcuts="Meta+K Control+K">${icon(SEARCH_ICON)}<span class="label">Search</span><kbd>Ctrl K</kbd></button><button type="button" class="theme-btn" aria-label="Theme: system">${THEME_ICONS}</button></div></div></header>
${
  home
    ? `<main class="home">${landing()}<div class="shell"><aside class="side">${contents}</aside><div class="doc">${actions}${body}${source}</div></div></main>`
    : `<div class="shell">
  <aside class="side">${recipeLinks}${contents}</aside>
  <main>${actions}${body}${source}</main>
</div>`
}
<dialog class="search" aria-label="Search the docs">
<div class="search-box">${icon(SEARCH_ICON)}<input type="text" role="combobox" aria-label="Search the docs" aria-expanded="false" aria-controls="search-results" aria-autocomplete="list" placeholder="Search the docs" autocomplete="off" autocapitalize="off" spellcheck="false" enterkeyhint="go"><button type="button" class="search-close" aria-label="Close search">Esc</button></div>
<ul id="search-results" role="listbox" aria-label="Results"></ul>
<p class="search-note" role="status" aria-live="polite"></p>
</dialog>
<div id="copy-status" class="sr-only" role="status"></div>
<script src="https://cdnjs.cloudflare.com/ajax/libs/prism/1.29.0/prism.min.js"></script>
<script src="https://cdnjs.cloudflare.com/ajax/libs/prism/1.29.0/components/prism-typescript.min.js"></script>
<script src="https://cdnjs.cloudflare.com/ajax/libs/prism/1.29.0/components/prism-jsx.min.js"></script>
<script src="https://cdnjs.cloudflare.com/ajax/libs/prism/1.29.0/components/prism-tsx.min.js"></script>
<script src="https://cdnjs.cloudflare.com/ajax/libs/prism/1.29.0/components/prism-bash.min.js"></script>
<script src="${rel("site.js")}"></script>${home ? `\n<script src="landing.js"></script>` : ""}
</body>
</html>
`;
}

// llms.txt (https://llmstxt.org): the site for an agent, every page as its Markdown source.
function llmsTxt() {
  const line = (p, title) => `- [${title}](${SITE}${mdHref(p)}): ${p.about ?? title}`;
  const titleOf = (p) => (p.title ?? readFileSync(join(root, p.src), "utf8").match(/^# (.+)$/m)?.[1] ?? p.nav);
  // Recipes in the README table's order (a recipe missing from it goes last).
  const order = (p) => (recipeRows.findIndex((r) => r.name === p.recipe) + recipeRows.length + 1) % (recipeRows.length + 1);
  return `# ui-calling

> ${DESCRIPTION}

ui-calling lets an AI agent open a screen for a user the way it calls a function, and keeps the conversation's context in sync with what happens on that screen. Each link below is a page's Markdown source. In a project, \`npx ui-calling guide\` prints the guide and \`npx ui-calling guide <recipe>\` one recipe, for the installed version.

## Docs

${pages.filter((p) => p.nav).map((p) => line(p, p.nav)).join("\n")}

## Recipes

${pages.filter((p) => p.recipe).sort((a, b) => order(a) - order(b)).map((p) => line(p, titleOf(p))).join("\n")}
`;
}

function build() {
  rmSync(out, { recursive: true, force: true });
  const index = [];
  for (const page of pages) {
    const file = join(out, page.href);
    mkdirSync(dirname(file), { recursive: true });
    const rendered = render(page);
    writeFileSync(file, layout(page, rendered));
    // The source with absolute links (servedMarkdown): "Copy as Markdown" copies this, llms.txt links it.
    writeFileSync(join(out, mdHref(page)), servedMarkdown(page));
    index.push(...searchEntries(page, rendered.title, rendered.body));
  }
  writeFileSync(join(out, "search.js"), `window.__uicSearch = ${JSON.stringify(index)};\n`);
  writeFileSync(join(out, "llms.txt"), llmsTxt());
  writeFileSync(join(out, "style.css"), readFileSync(join(root, "scripts/docs-style.css")));
  writeFileSync(join(out, "site.js"), readFileSync(join(root, "scripts/docs-site.js")));
  writeFileSync(join(out, "landing.js"), readFileSync(join(root, "scripts/docs-landing.js")));
  // Images the README shows (docs/demo.gif, docs/brand/), at the same relative path.
  cpSync(join(root, "docs"), join(out, "docs"), { recursive: true, filter: (f) => !f.endsWith(".md") });
  // GitHub Pages runs Jekyll unless told not to; it would skip nothing here, but it's slower and surprising.
  writeFileSync(join(out, ".nojekyll"), "");
  console.log(`${out.startsWith(root) ? out.slice(root.length + 1) : out}/: ${pages.length} pages, ${index.length} search entries`);
}

// Run as a script (npm run docs); imported, it only exports its helpers.
if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) build();
