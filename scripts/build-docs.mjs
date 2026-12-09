// Builds the docs site from the same Markdown the CLI prints (README, GUIDE, recipes), so the two never drift.
// Output: docs-site/ (gitignored), ready for GitHub Pages. Run: npm run docs   (then open docs-site/index.html)
// DOCS_OUT=<dir> builds somewhere else (scripts/test-cli.mjs does, to check the landing).
import { cpSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join, posix, resolve } from "node:path";
import { marked } from "marked";

const root = resolve(import.meta.dirname, "..");
const out = process.env.DOCS_OUT ? resolve(process.env.DOCS_OUT) : join(root, "docs-site");
const REPO = "https://github.com/pausanchez/ui-calling/blob/main/";
// Where the site is served: link previews (og:image, og:url) need absolute URLs.
const SITE = "https://pausanchez.github.io/ui-calling/";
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

// Every page: its source in the repo, where it's served, and its name in the nav.
const recipes = readdirSync(recipesDir).filter((f) => f.endsWith(".md") && f !== "README.md").sort();
const pages = [
  // README's h1 is the banner image, so the home page names its title here.
  { src: "README.md", href: "index.html", nav: "Overview", title: "ui-calling" },
  { src: "docs/getting-started.md", href: "getting-started.html", nav: "Getting started" },
  { src: "packages/cli/GUIDE.md", href: "guide.html", nav: "Guide" },
  { src: "docs/guarantees.md", href: "guarantees.html", nav: "Guarantees" },
  { src: "packages/cli/recipes/README.md", href: "recipes/index.html", nav: "Recipes" },
  ...recipes.map((f) => ({ src: `packages/cli/recipes/${f}`, href: `recipes/${f.replace(/\.md$/, ".html")}` })),
];
const bySrc = new Map(pages.map((p) => [p.src, p]));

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

// GitHub's slugs: tags and HTML entities (an apostrophe is &#39;) dropped, so "What's stable" is #whats-stable here too.
const slug = (text) => text.toLowerCase().replace(/<[^>]+>/g, "").replace(/&#?\w+;/g, "").replace(/[^\w\s-]/g, "").trim().replace(/\s+/g, "-");
const escape = (s) => s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
// Rendered heading HTML back to plain text (marked writes an apostrophe as &#39;), so escape() doesn't double it.
const text = (html) =>
  html.replace(/<[^>]+>/g, "").replace(/&#39;/g, "'").replace(/&quot;/g, '"').replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&amp;/g, "&");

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
  renderer.table = function (token) {
    const head = token.header.map((c) => `<th>${this.parser.parseInline(c.tokens)}</th>`).join("");
    const rows = token.rows.map((r) => `<tr>${r.map((c) => `<td>${this.parser.parseInline(c.tokens)}</td>`).join("")}</tr>`).join("");
    return `<div class="table"><table><thead><tr>${head}</tr></thead><tbody>${rows}</tbody></table></div>\n`;
  };
  const body = marked.parse(md, { renderer, gfm: true });
  return { title: page.title || title || page.nav, body, toc };
}

function layout(page, { title, body, toc }) {
  const rel = (to) => posix.relative(posix.dirname(page.href), to) || posix.basename(to);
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
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${fullTitle}</title>
<meta name="description" content="${escape(DESCRIPTION)}">
<meta name="theme-color" content="#f6f7f6" media="(prefers-color-scheme: light)">
<meta name="theme-color" content="#0d1412" media="(prefers-color-scheme: dark)">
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
<link rel="preconnect" href="https://fonts.bunny.net" crossorigin>
<link rel="stylesheet" href="https://fonts.bunny.net/css?family=outfit:500,600,700&display=swap">
<link rel="stylesheet" href="${rel("style.css")}">
</head>
<body>
<header class="top"><div class="bar"><a class="brand" href="${rel("index.html")}" aria-label="ui-calling home">${logo}</a><nav aria-label="Site">${nav}</nav></div></header>
${
  home
    ? `<main class="home">${landing()}<div class="shell"><aside class="side">${contents}</aside><div class="doc">${body}${source}</div></div></main>`
    : `<div class="shell">
  <aside class="side">${recipeLinks}${contents}</aside>
  <main>${body}${source}</main>
</div>`
}
<div id="copy-status" class="sr-only" role="status"></div>
<script src="https://cdnjs.cloudflare.com/ajax/libs/prism/1.29.0/prism.min.js"></script>
<script src="https://cdnjs.cloudflare.com/ajax/libs/prism/1.29.0/components/prism-typescript.min.js"></script>
<script src="https://cdnjs.cloudflare.com/ajax/libs/prism/1.29.0/components/prism-jsx.min.js"></script>
<script src="https://cdnjs.cloudflare.com/ajax/libs/prism/1.29.0/components/prism-tsx.min.js"></script>
<script src="https://cdnjs.cloudflare.com/ajax/libs/prism/1.29.0/components/prism-bash.min.js"></script>
<script>
for (const b of document.querySelectorAll(".copy")) {
  b.addEventListener("click", async () => {
    const text = b.parentElement.querySelector("code").innerText;
    try { await navigator.clipboard.writeText(text); b.textContent = "Copied"; } catch { b.textContent = "Select and copy"; }
    document.getElementById("copy-status").textContent = b.textContent === "Copied" ? "Copied to the clipboard" : "Couldn't copy: select the text and copy it";
    setTimeout(() => (b.textContent = "Copy"), 1500);
  });
}
</script>${home ? `\n<script src="landing.js"></script>` : ""}
</body>
</html>
`;
}

rmSync(out, { recursive: true, force: true });
for (const page of pages) {
  const file = join(out, page.href);
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, layout(page, render(page)));
}
writeFileSync(join(out, "style.css"), readFileSync(join(root, "scripts/docs-style.css")));
writeFileSync(join(out, "landing.js"), readFileSync(join(root, "scripts/docs-landing.js")));
// Images the README shows (docs/demo.gif, docs/brand/), at the same relative path.
cpSync(join(root, "docs"), join(out, "docs"), { recursive: true, filter: (f) => !f.endsWith(".md") });
// GitHub Pages runs Jekyll unless told not to; it would skip nothing here, but it's slower and surprising.
writeFileSync(join(out, ".nojekyll"), "");
console.log(`${out.startsWith(root) ? out.slice(root.length + 1) : out}/: ${pages.length} pages`);
