// Writes ui-calling's brand assets into docs/brand/ from one set of shapes, so the mark, banner, favicon and
// Open Graph image never drift apart. The SVGs are plain hand-tuned geometry: a phone screen sending a signal
// (the agent calls a screen) with an amber button (what the user does there), and a monoline wordmark drawn
// as strokes, so it needs no font. Colours match the tokens in scripts/docs-style.css.
//
//   node scripts/build-brand.mjs          SVGs only
//   node scripts/build-brand.mjs --png    also og.png and the PNG icons (needs `npx playwright install chromium`)
//
// The outputs are committed, so building the docs never needs a browser. The text in og.png is set in the system
// sans of the machine that renders it: regenerate on macOS to match the committed PNGs (small drift is fine).
import { mkdirSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";

const out = resolve(import.meta.dirname, "../docs/brand");
mkdirSync(out, { recursive: true });

const TAGLINE = ["Send a screen from any chat or phone call.", "Your agent hears what happens on it."];
const SANS = `-apple-system, BlinkMacSystemFont, 'Segoe UI', Helvetica, Arial, sans-serif`;

// Same values as --brand-* and --signal-* in scripts/docs-style.css.
const THEMES = {
  light: { bg: "#f3faf7", line: "#cfe6dc", fg: "#10201a", muted: "#4f6159", accent: "#00785f", signal: "#f0a020" },
  dark: { bg: "#0d1412", line: "#1f3029", fg: "#e6efeb", muted: "#93a49c", accent: "#3fcf9f", signal: "#f5b13d" },
};

// The symbol, on a 64×64 grid: the screen, its button, and two signal arcs leaving it.
const symbol = (t) => `<g fill="none" stroke-linecap="round" stroke-linejoin="round">
    <rect x="8" y="6" width="30" height="52" rx="8" stroke="${t.accent}" stroke-width="5"/>
    <path d="M17 18h12" stroke="${t.accent}" stroke-width="4" opacity=".45"/>
    <path d="M44.4 17.6a9 9 0 0 1 0 12.8M50.1 11.9a17 17 0 0 1 0 24.2" stroke="${t.accent}" stroke-width="5"/>
    <rect x="15" y="41" width="16" height="9" rx="4.5" fill="${t.signal}" stroke="none"/>
  </g>`;

// The wordmark "ui-calling" as monoline strokes: x-height 26–50, ascender 14, descender to 66, round letters r=12.
const word = `<path d="M3 26v12a12 12 0 0 0 24 0V26M27 26v24"/>
    <path d="M38 26v24"/><circle cx="38" cy="16" r="3.3" stroke="none" fill="currentColor"/>
    <path d="M49 38h11"/>
    <path d="M90.5 29.5a12 12 0 1 0 0 17"/>
    <circle cx="111" cy="38" r="12"/><path d="M123 26v24"/>
    <path d="M134 14v36M144 14v36"/>
    <path d="M155 26v24"/><circle cx="155" cy="16" r="3.3" stroke="none" fill="currentColor"/>
    <path d="M166 50V26M166 38a12 12 0 0 1 24 0v12"/>
    <circle cx="213" cy="38" r="12"/><path d="M225 26v30a10 10 0 0 1-10 10h-8"/>`;
const WORD_W = 228;
const wordmark = (t) => `<g fill="none" stroke="${t.fg}" color="${t.fg}" stroke-width="5" stroke-linecap="round" stroke-linejoin="round">
    ${word}
  </g>`;

// The lockup: symbol, then the wordmark, on a 72-unit-high line.
const LOCKUP_W = 64 + 18 + WORD_W;
const lockup = (t) => `<g transform="translate(0 2)">${symbol(t)}</g>
  <g transform="translate(82 0)">${wordmark(t)}</g>`;

const svg = (w, h, body, label) =>
  `<svg xmlns="http://www.w3.org/2000/svg" width="${w}" height="${h}" viewBox="0 0 ${w} ${h}" role="img" aria-label="${label}">
  <title>${label}</title>
  ${body}
</svg>
`;

// Signal arcs fading into the background on the right of the banner and the OG image.
const waves = (t, cx, cy, from, n, step) =>
  Array.from({ length: n }, (_, i) => {
    const r = from + i * step;
    const a = (50 * Math.PI) / 180;
    const [x1, y1, x2, y2] = [cx + r * Math.cos(-a), cy + r * Math.sin(-a), cx + r * Math.cos(a), cy + r * Math.sin(a)];
    return `<path d="M${x1.toFixed(1)} ${y1.toFixed(1)}A${r} ${r} 0 0 1 ${x2.toFixed(1)} ${y2.toFixed(1)}" stroke="${t.accent}" stroke-width="6" stroke-linecap="round" fill="none" opacity="${(0.28 - i * 0.05).toFixed(2)}"/>`;
  }).join("\n  ");

const files = {};
for (const [name, t] of Object.entries(THEMES)) {
  const suffix = name === "light" ? "" : "-dark";
  files[`mark${suffix}.svg`] = svg(64, 64, symbol(t), "ui-calling");
  files[`logo${suffix}.svg`] = svg(LOCKUP_W, 72, lockup(t), "ui-calling");

  // README banner: full width on GitHub (it scales down with the column), 1600×400.
  const scale = 2.2;
  const lw = LOCKUP_W * scale;
  files[`banner${suffix}.svg`] = svg(
    1600,
    400,
    `<clipPath id="frame"><rect width="1600" height="400" rx="24"/></clipPath>
  <rect width="1600" height="400" rx="24" fill="${t.bg}"/>
  <g clip-path="url(#frame)">${waves(t, 1380, 200, 110, 5, 42)}</g>
  <rect x="1" y="1" width="1598" height="398" rx="23" fill="none" stroke="${t.line}" stroke-width="2"/>
  <g transform="translate(${(800 - lw / 2).toFixed(1)} 44) scale(${scale})">${lockup(t)}</g>
  <text x="800" y="290" text-anchor="middle" font-family="${SANS}" font-size="48" font-weight="600" fill="${t.fg}">${TAGLINE[0]}</text>
  <text x="800" y="352" text-anchor="middle" font-family="${SANS}" font-size="48" font-weight="600" fill="${t.accent}">${TAGLINE[1]}</text>`,
    `ui-calling: ${TAGLINE.join(" ")}`,
  );
}

// Favicon: follows the browser's colour scheme.
files["favicon.svg"] = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 64 64">
  <style>.a{stroke:${THEMES.light.accent}}@media (prefers-color-scheme: dark){.a{stroke:${THEMES.dark.accent}}}</style>
  <g fill="none" stroke-linecap="round" stroke-linejoin="round">
    <rect class="a" x="8" y="6" width="30" height="52" rx="8" stroke-width="6"/>
    <path class="a" d="M44.4 17.6a9 9 0 0 1 0 12.8M50.1 11.9a17 17 0 0 1 0 24.2" stroke-width="6"/>
    <rect x="15" y="40" width="16" height="10" rx="5" fill="${THEMES.light.signal}"/>
  </g>
</svg>
`;

// A square tile for touch icons and the PNG fallback.
const tile = (t) => svg(180, 180, `<rect width="180" height="180" rx="40" fill="${t.bg}"/><g transform="translate(28 26) scale(2)">${symbol(t)}</g>`, "ui-calling");
files["icon.svg"] = tile(THEMES.dark);

// Open Graph image, 1200×630: what a link preview shows.
const og = THEMES.dark;
files["og.svg"] = svg(
  1200,
  630,
  `<rect width="1200" height="630" fill="${og.bg}"/>
  ${waves(og, 1010, 315, 120, 5, 52)}
  <g transform="translate(88 110) scale(2)">${lockup(og)}</g>
  <text font-family="${SANS}" font-size="58" font-weight="700" fill="${og.fg}"><tspan x="88" y="350">${TAGLINE[0].replace(" or phone call.", "")}</tspan><tspan x="88" y="420">or phone call.</tspan></text>
  <text x="88" y="490" font-family="${SANS}" font-size="40" font-weight="500" fill="${og.accent}">${TAGLINE[1]}</text>
  <text x="88" y="566" font-family="ui-monospace, 'SF Mono', Menlo, monospace" font-size="26" fill="${og.muted}">pausanchez.github.io/ui-calling</text>`,
  `ui-calling: ${TAGLINE.join(" ")}`,
);

for (const [f, content] of Object.entries(files)) writeFileSync(join(out, f), content);
console.log(`docs/brand/: ${Object.keys(files).length} SVGs`);

if (process.argv.includes("--png")) {
  const { chromium } = await import("@playwright/test");
  const browser = await chromium.launch().catch((err) => {
    console.error(`Couldn't start Chromium to render the PNGs (the SVGs are written). Run \`npx playwright install chromium\` and try again.\n${err.message.split("\n")[0]}`);
    process.exit(1);
  });
  const page = await browser.newPage();
  const shots = [
    ["og.svg", "og.png", 1200, 630],
    ["icon.svg", "apple-touch-icon.png", 180, 180],
    ["favicon.svg", "favicon-48.png", 48, 48],
  ];
  for (const [src, dest, w, h] of shots) {
    await page.setViewportSize({ width: w, height: h });
    const body = files[src].replace(/<svg /, `<svg style="display:block;width:${w}px;height:${h}px" `);
    await page.setContent(`<!doctype html><style>html,body{margin:0;background:transparent}</style>${body}`);
    await page.screenshot({ path: join(out, dest), omitBackground: true });
  }
  await browser.close();
  console.log("docs/brand/: og.png, apple-touch-icon.png, favicon-48.png");
}
