#!/usr/bin/env node
// ui-calling: set up ui-calling in a project and copy surfaces into it. You own the code afterwards.
import { spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { appendFileSync, chmodSync, existsSync, linkSync, lstatSync, mkdirSync, readFileSync, readdirSync, realpathSync, rmSync, statSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, isAbsolute, join, posix, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";

const pkgDir = join(dirname(fileURLToPath(import.meta.url)), "..");
const registryDir = join(pkgDir, "registry");
const TEMPLATES = { surface: join(pkgDir, "templates", "surface"), steps: join(pkgDir, "templates", "steps") };
const initTemplates = join(pkgDir, "templates", "init");
const registry = JSON.parse(readFileSync(join(registryDir, "registry.json"), "utf8"));

/** Written by `init`, read by `new` and `add`: where things live in this project (like shadcn's components.json). */
const CONFIG_FILE = "ui-calling.json";

/** The package `init` ran in: the nearest folder with a package.json, from here up. Paths in the config are relative to it. */
function packageRoot(dir = process.cwd()) {
  for (let d = resolve(dir); ; d = dirname(d)) {
    if (existsSync(join(d, "package.json"))) return d;
    if (dirname(d) === d) return process.cwd();
  }
}
const root = packageRoot();
const configPath = join(root, CONFIG_FILE);
const raw = existsSync(configPath) ? JSON.parse(readFileSync(configPath, "utf8")) : null;
const fromRoot = (p) => (p ? resolve(root, p) : undefined);
const config = raw && { ...raw, runtime: fromRoot(raw.runtime), screen: fromRoot(raw.screen), surfacesDir: fromRoot(raw.surfacesDir), serverDir: fromRoot(raw.serverDir) };

const VALUE_FLAGS = ["--identifier", "--store", "--dir", "--server-dir", "--framework", "--deliver", "--base-url", "--template", "--subject", "--locale", "--url", "--time-zone", "--conversation", "--port", "--webhook-path", "--state", "--fail"];
const [cmd, ...all] = process.argv.slice(2);
// Everything after a bare "--" is passed through (e.g. the dev command for `whatsapp dev`).
const dashDash = all.indexOf("--");
const rest = dashDash === -1 ? all : all.slice(0, dashDash);
const passThrough = dashDash === -1 ? [] : all.slice(dashDash + 1);
const flag = (name, fallback) => {
  const i = rest.indexOf(name);
  return i >= 0 ? rest[i + 1] : fallback;
};
const force = rest.includes("--force");
// `add --replace`: like --force, and also rewrites the block's server and support files (your data code).
const replace = rest.includes("--replace");
// Flags are relative to where you run the command; the config's paths, to its package.
const outDir = flag("--dir") ? resolve(flag("--dir")) : (config?.surfacesDir ?? resolve(root, "src/components/ui-calling"));
const serverDir = flag("--server-dir") ? resolve(flag("--server-dir")) : flag("--dir") ? outDir : (config?.serverDir ?? outDir);

/** A monorepo root that isn't itself an app. */
function isWorkspaceRoot(dir) {
  if (!existsSync(join(dir, "package.json"))) return false;
  const pkg = JSON.parse(readFileSync(join(dir, "package.json"), "utf8"));
  const deps = { ...pkg.dependencies, ...pkg.devDependencies };
  return Boolean(pkg.workspaces || existsSync(join(dir, "pnpm-workspace.yaml"))) && !deps.next && !deps.vite;
}

/** A workspace root has no app of its own: generated files there would be wired to nothing. */
function refuseWorkspaceRoot(what) {
  if (config || flag("--dir") || force) return;
  if (!isWorkspaceRoot(root)) return;
  console.error(`${relative(process.cwd(), root) || "This folder"} is a monorepo root. Run \`ui-calling ${what}\` in the app's folder (where you ran \`ui-calling init\`), or pass --dir.`);
  process.exit(1);
}
const names = rest.filter((a, i) => !a.startsWith("--") && !VALUE_FLAGS.includes(rest[i - 1]));

/**
 * Before --force or --replace writes over a file, what was there is copied to .ui-calling/backup/<time>/, with .bak
 * added so no typechecker, bundler or route picks it up. Only when it differs from what's written: a file nobody
 * changed isn't worth keeping. The list is printed at the end, so neither a developer nor an agent misses it.
 */
const backedUp = [];
const backupDir = join(root, ".ui-calling", "backup", new Date().toISOString().replace(/[:.]/g, "-"));
function backUp(target, before) {
  // Outside the package (--dir ../shared): `..` becomes `_`, so the copy stays inside the backup folder.
  // On Windows, another drive (`D:`) loses its colon.
  const copyTo = join(backupDir, ...relative(root, target).split(sep).map((s) => (s === ".." ? "_" : s.replace(":", "")))) + ".bak";
  mkdirSync(dirname(copyTo), { recursive: true });
  writeFileSync(copyTo, before);
  backedUp.push([target, copyTo]);
  return copyTo;
}
/** A copy made before writing, of a file that came out the same: nothing to keep. */
function dropBackup(copyTo) {
  rmSync(copyTo);
  backedUp.splice(backedUp.findIndex(([, c]) => c === copyTo), 1);
  // Empty folders left behind, up to .ui-calling/backup.
  for (let d = dirname(copyTo); d.startsWith(dirname(backupDir)) && !readdirSync(d).length; d = dirname(d)) rmSync(d, { recursive: true });
}
process.on("exit", () => {
  if (!backedUp.length) return;
  const n = backedUp.length === 1 ? "1 file you had changed" : `${backedUp.length} files you had changed`;
  console.log(`\nRewrote ${n}. Your versions are in ${shown(backupDir)}: compare and bring back what you need.`);
  for (const [target, copyTo] of backedUp) console.log(`  ${shown(target)}  →  ${shown(copyTo)}`);
});

/** Write a file over what's there, saving a copy first if it differs (`backup: false`: the caller does that). */
function writeOver(target, content, { backup = true } = {}) {
  const after = String(withImportExtensions(target, content));
  const before = existsSync(target) ? readFileSync(target, "utf8") : undefined;
  const saved = backup && before !== undefined && before !== after ? ` (yours saved as ${shown(backUp(target, before))})` : "";
  mkdirSync(dirname(target), { recursive: true });
  writeFileSync(target, after);
  console.log(`  write  ${shown(target)}${saved}`);
  return true;
}

/**
 * drafts.claim (and delete) in the project's store.ts, for a block that books. Without a store.ts, init's is written
 * (its package joins `deps`). One an older init wrote gets what it lacks: the two methods in its drafts, or the whole
 * drafts from before init wrote one. Anything else in it is left as it is.
 */
function ensureDraftsClaim(storeFile, block, deps) {
  if (!existsSync(storeFile)) {
    const postgres = raw?.store === "postgres";
    (postgres ? ["@ui-calling/postgres", "pg"] : ["@ui-calling/sqlite"]).forEach((d) => deps.add(d));
    return write(storeFile, fill(postgres ? "store.postgres.ts" : "store.ts", {}));
  }
  const current = readFileSync(storeFile, "utf8");
  if (/\b(async claim\(|claim\s*[:=]\s*async\b)/.test(current)) return;
  const postgres = current.includes("postgresStore(");
  const template = fill(postgres ? "store.postgres.ts" : "store.ts", {});
  const todo = (what) => console.log(`  todo   ${shown(storeFile)}: ${block} books with drafts.claim, and ${what}. Copy it from the store.ts \`npx ui-calling init\` writes in a new folder.`);
  let next;
  const at = current.indexOf("export const drafts = {");
  if (at === -1) {
    // From before init wrote drafts: only the store. Add init's drafts after it.
    const shape = postgres ? /^export const pool\b[^]*^export const store = postgresStore\(pool\)/m : /^export const store = sqliteStore\(/m;
    if (/export const drafts\b/.test(current) || !shape.test(current)) return todo("this file has no drafts init wrote");
    const drafts = template.slice(template.lastIndexOf("\n/**", template.indexOf("export const drafts = {")));
    next = current.trimEnd() + "\n" + drafts;
  } else {
    const end = current.indexOf("\n};", at);
    // The methods go after the last one, which init's drafts ends with a comma.
    if (end === -1 || !current.slice(0, end).trimEnd().endsWith("},")) return todo("its drafts has no claim");
    // A delete of its own: adding init's would be a second one.
    if (/\n\s+(async\s+)?delete\s*[(:]/.test(current.slice(at, end))) return todo("its drafts has a delete of its own");
    next = current.slice(0, end + 1) + template.slice(template.indexOf("  /** Keep `value` only if no record has this key yet"), template.lastIndexOf("};")) + current.slice(end + 1);
  }
  // A copy of the one you had, quietly: this isn't a file add rewrites, only one it completes.
  const copyTo = backUp(storeFile, current);
  backedUp.splice(backedUp.findIndex(([, c]) => c === copyTo), 1);
  writeFileSync(storeFile, next);
  console.log(`  update ${shown(storeFile)} (drafts.claim and drafts.delete, which ${block} books with; before: ${shown(copyTo)})`);
}

function write(target, content, options) {
  if (existsSync(target) && !force && !replace) {
    console.log(`  skip   ${shown(target)} (exists; --force replaces it, keeping a copy of yours)`);
    return false;
  }
  return writeOver(target, content, options);
}

function copy(rel) {
  write(join(outDir, basename(rel)), readFileSync(join(registryDir, rel), "utf8"));
}

/** Parts go in `<surfaces dir>/parts/`; screens import them from there. Already there: kept, unless --force. */
function addPart(name) {
  const part = registry.parts[name];
  for (const rel of part.files) {
    const target = join(outDir, "parts", basename(rel));
    if (existsSync(target) && !force) console.log(`  keep   ${shown(target)} (already there; --force replaces it)`);
    else write(target, readFileSync(join(registryDir, rel), "utf8"));
  }
  return part;
}

/** Path for messages: relative to where the command runs. */
const shown = (p) => relative(process.cwd(), p) || ".";

/** Whether `name` is in node_modules in `from` or up the folders, as Node and tsc would find it. */
function installedUp(name, from = root) {
  for (let dir = from; ; dir = dirname(dir)) {
    if (existsSync(join(dir, "node_modules", name, "package.json"))) return true;
    if (dir === dirname(dir)) return false;
  }
}

/** The file an `extends` entry names: a path, or a package found like tsc finds it, in node_modules up the folders. */
function extendsTarget(fromFile, base) {
  const file = (from) => [from, `${from}.json`, join(from, "tsconfig.json")].find((f) => existsSync(f) && !statSync(f).isDirectory());
  if (base.startsWith(".") || isAbsolute(base)) return file(resolve(dirname(fromFile), base));
  for (let dir = dirname(fromFile); ; dir = dirname(dir)) {
    const found = file(join(dir, "node_modules", base));
    if (found || dir === dirname(dir)) return found;
  }
}

/** tsconfig.json with the files it `extends` (relative or from node_modules) after it: the first match of a key wins. */
function tsconfigText(file, seen = new Set()) {
  if (!existsSync(file) || seen.has(file)) return "";
  seen.add(file);
  // Without comments: a commented-out option isn't set.
  const t = readFileSync(file, "utf8").replace(/^\s*\/\*[\s\S]*?\*\//gm, "").replace(/^\s*\/\/.*$/gm, "");
  // `"extends": "x"` or `["a", "b"]`, where b overrides a: so b's text comes first. tsc resolves each entry with its own
  // bases before laying b over a, so a base both share, reached through b, also overrides a: reading it once, after b,
  // gives that order (`seen` drops only later copies, which never win). scripts/test-cli.mjs checks it against tsc.
  const value = t.match(/"extends"\s*:\s*("[^"]+"|\[[^\]]*\])/)?.[1];
  const bases = value ? [...value.matchAll(/"([^"]+)"/g)].map((m) => m[1]).reverse() : [];
  const parents = bases.map((base) => {
    const parent = extendsTarget(file, base);
    return parent ? tsconfigText(parent, seen) : "";
  });
  return [t, ...parents].join("\n");
}
const tsconfig = tsconfigText(join(root, "tsconfig.json"));
const optionIn = (text, key) => text.match(new RegExp(`"${key}"\\s*:\\s*("[^"]*"|true|false)`, "i"))?.[1].replace(/"/g, "").toLowerCase();
const tsOption = (key) => optionIn(tsconfig, key);

/**
 * The tsconfig.json of the workspace this project belongs to, when it has none of its own: a monorepo's apps are often
 * typechecked by the root's (this repo's apps/demo is). The nearest package.json above decides; its `workspaces` must
 * list this folder (exactly, or as `dir/*`). "" otherwise.
 */
function workspaceTsconfig() {
  for (let dir = dirname(root); dir !== dirname(dir); dir = dirname(dir)) {
    if (!existsSync(join(dir, "package.json"))) continue;
    let ws;
    try {
      ws = JSON.parse(readFileSync(join(dir, "package.json"), "utf8")).workspaces;
    } catch {
      return "";
    }
    const rel = relative(dir, root).split(sep).join("/");
    const member = (Array.isArray(ws) ? ws : ws?.packages ?? []).some(
      (g) => typeof g === "string" && (g.replace(/\/$/, "") === rel || (g.endsWith("/*") && posix.dirname(rel) === g.slice(0, -2))),
    );
    return member ? tsconfigText(join(dir, "tsconfig.json")) : "";
  }
  return "";
}

/**
 * How relative imports end, so the generated code compiles and runs where it lands:
 * - "": no extension, for bundlers (Next.js, Vite, React Router, and tsconfigs resolving like one, the project's own or,
 *   for a workspace member without one, the workspace's).
 * - "js": `./store.js`, for tsconfig.json resolving like Node (`"module"` or `"moduleResolution"` nodenext, node16, node18
 *   or node20) and code tsc compiles.
 * - "ts": the file's own name (`./store.ts`). Node runs .ts files itself (type stripping) and only finds a file by its
 *   real name. Chosen when a Node-resolving tsconfig allows it (`allowImportingTsExtensions`,
 *   `rewriteRelativeImportExtensions`), or when a Node ESM project (`"type": "module"`, or `.mjs` files) has no
 *   tsconfig.json and no framework that writes one: every runner and bundler accepts `.ts`.
 * create-vite's tsconfig.node.json only covers vite.config, so only tsconfig.json (and what it extends) counts.
 */
const importStyle = (() => {
  // A workspace member without a tsconfig follows the workspace's, like the typecheck that covers it.
  const config = tsconfig || workspaceTsconfig();
  const option = (key) => optionIn(config, key);
  if (!config) {
    const pkg = existsSync(join(root, "package.json")) ? JSON.parse(readFileSync(join(root, "package.json"), "utf8")) : {};
    const deps = { ...pkg.dependencies, ...pkg.devDependencies };
    if (deps.next || deps["@react-router/dev"]) return "";
    const mjs = (d) => existsSync(d) && readdirSync(d).some((f) => f.endsWith(".mjs"));
    const esm = pkg.type === "module" || /\.mjs\b/.test(JSON.stringify([pkg.main, pkg.scripts])) || mjs(root) || mjs(join(root, "src"));
    return esm ? "ts" : "";
  }
  if (!/^node(16|18|20|next)$/.test(option("moduleResolution") ?? option("module") ?? "")) return "";
  return option("allowImportingTsExtensions") === "true" || option("rewriteRelativeImportExtensions") === "true" ? "ts" : "js";
})();

/** For "js": Node itself can't run these imports, so say how to get ones it can. */
const JS_IMPORTS_HINT = `Imports end in .js, for code tsc compiles to JavaScript first. To run the .ts files with Node as they are (type stripping), set "allowImportingTsExtensions": true and "noEmit": true in tsconfig.json: new imports then name their .ts files.`;

/**
 * `./x` as this project imports it (see importStyle). `file` is the absolute path without extension, to tell `.tsx`
 * from `.ts`; one not written yet is a `.ts` (screens and parts are written before what imports them). Paths that
 * already name a file type are left alone.
 */
function withExtension(p, file) {
  if (!importStyle || /\.(m?[jt]s|cjs|[jt]sx|json|css)$/.test(p)) return p;
  if (importStyle === "js") return `${p}.js`;
  return `${p}${file && existsSync(`${file}.tsx`) && !existsSync(`${file}.ts`) ? ".tsx" : ".ts"}`;
}

/** Import path from the file at `fromFile` to `toFile`, ending as this project needs (see importStyle). */
function importPath(fromFile, toFile) {
  const ext = toFile.match(/\.(tsx?|jsx?)$/)?.[0];
  let p = relative(dirname(resolve(fromFile)), resolve(toFile)).split(sep).join("/").replace(/\.(tsx?|jsx?)$/, "");
  p = p.startsWith(".") ? p : `./${p}`;
  if (importStyle === "ts" && ext) return `${p}${ext}`;
  return withExtension(p, resolve(toFile).replace(/\.(tsx?|jsx?)$/, ""));
}

/** The relative imports templates write as `./x`, with the extension this project needs (see importStyle). */
function withImportExtensions(target, content) {
  if (!importStyle || !/\.(tsx?|mts)$/.test(target) || typeof content !== "string") return content;
  return content.replace(/(from\s+|import\s*\(\s*)"(\.\.?\/[^"]+)"/g, (_, lead, p) => `${lead}"${withExtension(p, resolve(dirname(target), p))}"`);
}

function fill(template, vars) {
  let s = readFileSync(join(initTemplates, template), "utf8");
  for (const [k, v] of Object.entries(vars)) s = s.replaceAll(k, v);
  return s;
}

/** Insert an import and an entry at the `ui-calling:` markers of a file `init` generated. Idempotent. */
function register(file, importLine, entry) {
  if (!file || !existsSync(file)) return false;
  let s = readFileSync(file, "utf8");
  if (!s.includes("// ui-calling:imports") || !s.includes("/* ui-calling:surfaces */")) return false;
  if (!s.includes(importLine)) s = s.replace("// ui-calling:imports", `${importLine}\n// ui-calling:imports`);
  // The same surface registered with other props (add link-account --identifier text): replace its entry.
  const key = entry.match(/^(\w+): /)?.[1];
  const existing = key && s.match(new RegExp(`^([ \\t]*)${key}: .*,$`, "m"));
  if (existing && !s.includes(entry)) s = s.replace(existing[0], `${existing[1]}${entry}`);
  else if (!s.includes(entry)) {
    // On a line of its own, each entry goes on a new line above the marker (a clean diff per surface);
    // an inline marker (older setups: `[/* ui-calling:surfaces */]`) keeps entries on its line.
    const own = s.match(/\n([ \t]*)\/\* ui-calling:surfaces \*\//);
    s = own
      ? s.replace(own[0], `\n${own[1]}${entry}${own[0]}`)
      : s.replace("/* ui-calling:surfaces */", `${entry} /* ui-calling:surfaces */`);
  }
  writeFileSync(file, s);
  console.log(`  update ${shown(file)}`);
  return true;
}

/** After `init --force` rewrote a generated file: put back the imports and entries `new` and `add` had registered. */
function keepRegistrations(file, before) {
  if (!before.includes("// ui-calling:imports") || !before.includes("/* ui-calling:surfaces */")) return;
  const imports = before.slice(0, before.indexOf("// ui-calling:imports")).match(/^import \{ \w+ \} from "\.[^"]*";$/gm) ?? [];
  const block = before.slice(0, before.indexOf("/* ui-calling:surfaces */"));
  // The entries sit just above the marker, one per line: `fooImpl,` or `foo: () => <Foo />,`.
  const entries = [];
  for (const line of block.split("\n").reverse().slice(1)) {
    const t = line.trim();
    if (!/^\w+(: .*)?,$/.test(t)) break;
    entries.unshift(t);
  }
  const fresh = readFileSync(file, "utf8");
  for (const i of imports.filter((i) => !fresh.includes(i))) {
    const name = i.match(/\{ (\w+) \}/)[1];
    const entry = entries.find((e) => e === `${name},` || e.includes(`<${name}`));
    if (entry) register(file, i, entry);
  }
}

/** Register a surface's implementation in the runtime and its component in the screen, if `init` made them. */
function registerSurface({ impl, component, surface }, serverFile, screenFile, props = "") {
  const inRuntime = register(config?.runtime, `import { ${impl} } from "${importPath(config?.runtime ?? ".", serverFile)}";`, `${impl},`);
  const inScreen = register(config?.screen, `import { ${component} } from "${importPath(config?.screen ?? ".", screenFile)}";`, `${surface}: () => <${component}${props} />,`);
  return inRuntime && inScreen;
}

function newSurface(name) {
  if (!/^[a-z][a-z0-9]*(-[a-z0-9]+)*$/.test(name)) {
    console.error(`"${name}" isn't a valid name. Use kebab-case, e.g. shift-picker.`);
    process.exit(1);
  }
  const words = name.split("-");
  const cap = (w) => w[0].toUpperCase() + w.slice(1);
  // The contract's constant is the camelCase name; the templates already use these names for their own variables.
  const TAKEN = ["note", "busy", "failed", "problem", "details", "choice", "nav", "step", "status", "data", "locale", "emit", "reload", "complete", "returnUrl", "errorCode", "options", "drafts", "saved", "store", "tableReady", "draftsTable", "readDraft", "writeDraft", "draftKey", "reached", "upstream", "known", "retryable", "key", "id", "base", "load", "save", "next", "go", "confirm", "btn", "messages", "t", "d", "e", "v", "z", "event", "implement", "defineSurface", "pickLocalized", "useState", "useEffect", "useSurface", "useSurfaceSteps"];
  // The component is the PascalCase name: the screens already import or declare these.
  const TAKEN_COMPONENTS = ["Card", "Shell", "Skeleton", "ActionBar", "ChoiceCard", "StepBar", "Steps", "Done", "Section", "Summary", "Data", "Router", "SurfaceActionError", "SurfaceProvider", "SurfaceScreen", "SurfaceLoading", "ReactNode"];
  // Words JavaScript reserves can't name a constant (`export const case` doesn't parse).
  const RESERVED = ["arguments", "await", "break", "case", "catch", "class", "const", "continue", "debugger", "default", "delete", "do", "else", "enum", "eval", "export", "extends", "false", "finally", "for", "function", "if", "implements", "import", "in", "instanceof", "interface", "let", "new", "null", "package", "private", "protected", "public", "return", "static", "super", "switch", "this", "throw", "true", "try", "typeof", "var", "void", "while", "with", "yield"];
  const constName = words[0] + words.slice(1).map(cap).join("");
  if (RESERVED.includes(constName)) {
    console.error(`"${name}" is a word JavaScript reserves, so it can't name the contract's constant. Pick a more specific one, e.g. support-${name} or ${name}-details.`);
    process.exit(1);
  }
  if (TAKEN.includes(constName) || TAKEN_COMPONENTS.includes(words.map(cap).join(""))) {
    console.error(`"${name}" clashes with a name the generated code already uses. Pick a more specific one, e.g. ${name}-form or site-${name}.`);
    process.exit(1);
  }
  const vars = {
    __MESSAGES__: `${words.join("_").toUpperCase()}_MESSAGES`,
    __Component__: words.map(cap).join(""),
    __const__: words[0] + words.slice(1).map(cap).join(""),
    __surface__: words.join("_"),
    __name__: name,
  };
  const template = flag("--template", "surface");
  const templateDir = TEMPLATES[template];
  if (!templateDir) {
    console.error(`Unknown template "${template}". Templates: ${Object.keys(TEMPLATES).join(", ")}.`);
    process.exit(1);
  }
  const serverFile = join(serverDir, `${name}.server.ts`);
  const screenFile = join(outDir, `${name}.tsx`);

  // The steps template keeps drafts in init's store (store.ts next to ui.ts). Without init, `new` writes one.
  const storeFile = join(config?.runtime ? dirname(config.runtime) : serverDir, "store.ts");
  for (const file of readdirSync(templateDir)) {
    const isServer = file.endsWith(".server.ts");
    let content = readFileSync(join(templateDir, file), "utf8");
    // Only the server file may live elsewhere; the screen sits next to its contract.
    if (isServer) content = content.replaceAll('"./__name__.surface"', `"${importPath(serverFile, join(outDir, `${name}.surface.ts`))}"`);
    if (content.includes('"../init/store"')) {
      if (!existsSync(storeFile)) write(storeFile, fill(raw?.store === "postgres" ? "store.postgres.ts" : "store.ts", {}));
      content = content.replaceAll('"../init/store"', `"${importPath(serverFile, storeFile)}"`);
    }
    // The template imports parts from the registry (so the repo typechecks it); in your project they're in ./parts.
    for (const [, part] of content.matchAll(/"\.\.\/\.\.\/registry\/parts\/([a-z-]+)"/g)) {
      addPart(part);
      content = content.replaceAll(`"../../registry/parts/${part}"`, `"./parts/${part}"`);
    }
    for (const [key, value] of Object.entries(vars)) content = content.replaceAll(key, value);
    const target = join(isServer ? serverDir : outDir, file.replace("__name__", name));
    // The server file is where your data comes from: like `add`, --force leaves it (--replace rewrites it).
    if (isServer && existsSync(target) && !replace) console.log(`  ${force ? "keep" : "skip"}   ${shown(target)} (your data code; --replace writes the template again, keeping a copy of yours)`);
    else write(target, content);
  }

  // With a ui-calling.json from `init`, wire it up too.
  const registered = registerSurface({ impl: `${vars.__const__}Impl`, component: vars.__Component__, surface: vars.__surface__ }, serverFile, screenFile);
  // Files written before the project could run .ts (no tsconfig flag yet) keep their old imports, which Node can't load.
  const stale = importStyle === "ts" && [config?.runtime, config?.screen].filter((f) => f && existsSync(f) && /from "\.\.?\/[^"]*?(?<!\.tsx?|\.css)"/.test(readFileSync(f, "utf8")));
  const extra = [
    importStyle === "js" && JS_IMPORTS_HINT,
    stale?.length && `${stale.map(shown).join(" and ")} still import some files without their .ts/.tsx name, which Node can't load: rename those imports.`,
  ].filter(Boolean);

  console.log(`
Next:
  1. Fill the TODOs in ${name}.surface.ts: description, input, data, events.
  2. Load real data in ${name}.server.ts.${
    registered
      ? `\n  3. Already registered in ${shown(config.runtime)} and ${shown(config.screen)}.`
      : `\n  3. Register it: createUiCalling({ surfaces: [${vars.__const__}Impl, ...] }),\n     and render <${vars.__Component__} /> inside <SurfaceProvider> on your surface route.`
  }
  4. Run your typechecker: it points at anything left to change.${extra.map((s, i) => `\n  ${5 + i}. ${s}`).join("")}

Patterns and rules: npx ui-calling guide`);
}

/**
 * `next dev` serves its own scripts only to localhost unless a host is listed in `allowedDevOrigins`: a screen opened
 * on a phone through a tunnel (PUBLIC_URL) stays blank. Add PUBLIC_URL's host there, once.
 */
const ALLOW_TUNNEL = `  // ui-calling: screens open on phones through a tunnel (PUBLIC_URL). \`next dev\` refuses its own scripts to any
  // host but localhost unless it's listed here, and the screen stays blank.
  allowedDevOrigins: process.env.PUBLIC_URL ? [new URL(process.env.PUBLIC_URL).hostname] : [],
`;
function allowTunnelInNextDev(done) {
  const file = ["next.config.ts", "next.config.mjs", "next.config.js"].find((f) => existsSync(f));
  const manual = `in next.config, add allowedDevOrigins: [<PUBLIC_URL's host>], or screens opened on a phone through a tunnel stay blank in next dev`;
  if (!file) return done.push(manual);
  const s = readFileSync(file, "utf8");
  if (s.includes("allowedDevOrigins")) return; // already handled, by you or a previous init
  // create-next-app's shape: `const nextConfig: NextConfig = {` (TypeScript) or `const nextConfig = {`.
  const opening = s.match(/const nextConfig(?::\s*NextConfig)?\s*=\s*\{\n/);
  if (!opening) return done.push(manual);
  writeFileSync(file, s.replace(opening[0], opening[0] + ALLOW_TUNNEL));
  console.log(`  update ${file}`);
}

/**
 * Vite has no server of its own: write a small Hono one for the API, proxy /api to it in development, and render
 * the screen on /s/:token. Each step that can't be done safely on your files becomes a line in "Next" instead.
 */
const API_PORT = 8787;
// What the Vite plugin's lifeline runs (`node -e`, in the config, UIC-188): tsx watch, started once the API of the
// server Vite is replacing has stopped (UI_CALLING_API_AFTER), and stopped once when stdin closes. Stopped while it
// waits (a second restart right after the first), it still waits, so the next one waits for the API before it too.
// getBuiltinModule, not require: -e may run as a module (NODE_OPTIONS=--input-type=module).
const LIFELINE = [
  'const { spawn, spawnSync } = process.getBuiltinModule("node:child_process")',
  "const after = Number(process.env.UI_CALLING_API_AFTER)",
  "delete process.env.UI_CALLING_API_AFTER",
  "delete process.env.UI_CALLING_API_PID",
  "const alive = (pid) => { try { process.kill(pid, 0); return true } catch { return false } }",
  "let api, stopped = false",
  'const stop = () => { if (stopped) return; stopped = true; if (!api) return; if (process.platform === "win32") spawnSync("taskkill", ["/pid", String(api.pid), "/T", "/F"]); else api.kill() }',
  'const start = (tries) => { if (after && alive(after) && tries < 200) return setTimeout(start, 50, tries + 1); if (stopped) process.exit(0); api = spawn(process.execPath, ["--", ...process.argv.slice(1)], { stdio: ["ignore", "inherit", "inherit"] }); api.on("exit", (code, signal) => process.exit(code ?? (signal ? 0 : 1))) }',
  'process.stdin.on("end", stop).on("error", stop).resume()',
  "start(0)",
];
/**
 * Adds uiCallingApi() to a Vite config (UIC-167), so `npm run dev` is the only command: when Vite serves, it runs the
 * API (`serverEntry`) with tsx watch, as dev:api does, and stops it with Vite. A process of its own, restarted on every
 * change: the runtime and the agent's subscriptions start fresh each time, as they did under dev:api. (Loading it
 * inside Vite instead re-ran a module on each edit, so an agent subscribed with ui.onEvent heard every event once per
 * edit.) tsx runs straight from Node: no npm in between to pass signals on, no shell, no package manager to guess.
 * Written into the config, not imported from a package: a few lines the project owns. Needs create-vite's shape:
 * `import { defineConfig } from 'vite'` on one line, `export default defineConfig({`, and a one-line `plugins: [...]`
 * at the top level of the config. True when the config has it after the call.
 */
function addApiPlugin(config, serverEntry) {
  const c = readFileSync(config, "utf8");
  if (c.includes("function uiCallingApi(")) return true;
  // The config's own plugins, as create-vite writes them: two spaces in, on one line, with no array inside, and the first
  // `plugins:` in the file (React Compiler's `babel: { plugins }`, Rollup's `rollupOptions: { plugins }` are others).
  const plugins = c.match(/^  plugins:\s*\[([^[\]\n]*)\]/m);
  if (!plugins || plugins.index !== c.search(/plugins:\s*\[/) - 2) return false;
  const viteImport = c.match(/^import \{ ([^}]*)\} from (["'])vite\2;?$/m);
  if (!viteImport || !/\bdefineConfig\b/.test(viteImport[1]) || !/^export default defineConfig\(\{$/m.test(c)) return false;
  // Names the plugin brings: a config that has them already is left to you.
  if (/\b(spawn|createRequire|uiCallingApi|LIFELINE)\b/.test(c)) return false;
  const q = viteImport[2];
  const semi = viteImport[0].endsWith(";") ? ";" : "";
  const ts = /\.m?ts$/.test(config);
  const names = viteImport[1].split(",").map((n) => n.trim()).filter(Boolean);
  const hasPluginType = names.some((n) => /^(type\s+)?Plugin$/.test(n)) || /^import type \{[^}]*\bPlugin\b[^}]*\} from ["']vite["']/m.test(c);
  const viteNames = ts && !hasPluginType ? [...names, "type Plugin"] : names;
  const entry = serverEntry.split(sep).join("/");
  const fn = [
    `// ui-calling: \`npm run dev\` also runs the API (${entry}, restarted when you change it, like npm run dev:api), and stops it with Vite.`,
    `// The lifeline (in uiCallingApi): runs tsx watch once the last API has stopped, and stops it when Vite ends.`,
    `const LIFELINE = [`,
    ...LIFELINE.map((line) => `  ${q}${line.replaceAll('"', q === '"' ? "'" : '"')}${q},`),
    `].join(${q};${q})${semi}`,
    ``,
    `function uiCallingApi()${ts ? ": Plugin" : ""} {`,
    `  return {`,
    `    name: ${q}ui-calling-api${q},`,
    `    apply: ${q}serve${q},`,
    `    configureServer(server) {`,
    `      // Tests (Vitest) and Vite inside another server (middleware mode) don't serve the screens.`,
    `      const http = server.httpServer${semi}`,
    `      if (!http || process.env.VITEST) return${semi}`,
    `      // Until tsx is installed, Vite still serves the screens; the API waits for it.`,
    `      let tsx${ts ? ": string" : ""}${semi}`,
    `      try {`,
    `        tsx = createRequire(import.meta.url).resolve(${q}tsx/cli${q})${semi}`,
    `      } catch {`,
    `        server.config.logger.warn(${q}[ui-calling] the API needs tsx: npm install -D tsx${q})${semi}`,
    `        return${semi}`,
    `      }`,
    `      // tsx watch runs under a lifeline: a few lines of Node, in a session of its own (not on Windows, where that opens`,
    `      // a console), whose stdin is a pipe from Vite. However Vite ends (Ctrl+C, q, kill, even kill -9 to its group),`,
    `      // the pipe closes and the lifeline stops tsx, once: Ctrl+C reaching tsx too, then a second signal, made it print`,
    `      // "Force killing..." and SIGKILL the server. Vite keeps the terminal's stdin, for r, o and q. Restarting (r, a`,
    `      // config change), Vite starts this server before it closes the last one: the lifeline waits for the last API to`,
    `      // stop (UI_CALLING_API_PID), so the new one gets its port.`,
    `      const after = process.env.UI_CALLING_API_PID ?? ${q}${q}${semi}`,
    `      const api = spawn(process.execPath, [${q}-e${q}, LIFELINE, ${q}--${q}, tsx, ${q}watch${q}, ${q}--clear-screen=false${q}, ${q}--env-file-if-exists=.env${q}, ${q}${entry}${q}], { stdio: [${q}pipe${q}, ${q}inherit${q}, ${q}inherit${q}], detached: process.platform !== ${q}win32${q}, env: { ...process.env, UI_CALLING_API_AFTER: after } })${semi}`,
    `      if (api.pid) process.env.UI_CALLING_API_PID = String(api.pid)${semi}`,
    `      api.on(${q}error${q}, (error) => server.config.logger.error(\`[ui-calling] the API didn't start: \${error.message}\`))${semi}`,
    `      api.stdin?.on(${q}error${q}, () => {})${semi} // the lifeline gone already`,
    `      http.once(${q}close${q}, () => api.stdin?.end())${semi}`,
    `    },`,
    `  }${semi}`,
    `}`,
    ``,
  ].join("\n");
  const inner = plugins[1].trim().replace(/,$/, "");
  // Functions, not strings, as replacements: a `$&` in the config stays as it is.
  let next = c.replace(plugins[0], () => `  plugins: [${inner ? `${inner}, ` : ""}uiCallingApi()]`);
  next = next.replace(viteImport[0], () => `import { spawn } from ${q}node:child_process${q}${semi}\nimport { createRequire } from ${q}node:module${q}${semi}\nimport { ${viteNames.join(", ")} } from ${q}vite${q}${semi}`);
  next = next.replace(/\n((?:\/\/ https:\/\/vite\.dev\/config\/\n)?export default defineConfig\(\{\n)/, (_, decl) => `\n${fn}\n${decl}`);
  if (!next.includes("function uiCallingApi(")) return false;
  writeFileSync(config, next);
  console.log(`  update ${config}`);
  return true;
}

function setUpVite({ lib, serverLib, runtime, screen, done, todo, pkg, devUrl }) {
  const serverEntry = join(serverLib, "index.ts");
  write(serverEntry, fill("vite-server.ts", { __UI_IMPORT__: importPath(serverEntry, runtime), __API_PORT__: String(API_PORT) }));
  const route = join(lib, "surface-route.tsx");
  write(route, fill("vite-surface-route.tsx", {}));
  done.push(`API server in ${serverEntry}`);

  // create-vite's `tsc -b` checks src/ (tsconfig.app.json) and vite.config (tsconfig.node.json): add the server.
  const serverPath = serverLib.split(sep).join("/");
  if (existsSync("tsconfig.json") && !existsSync("tsconfig.server.json")) {
    const ts = readFileSync("tsconfig.json", "utf8");
    const last = ts.match(/\{ "path": "\.\/tsconfig\.node\.json" \}/);
    if (last) {
      write("tsconfig.server.json", fill("vite-tsconfig.server.json", { __SERVER_DIR__: serverPath }));
      writeFileSync("tsconfig.json", ts.replace(last[0], `${last[0]},\n    { "path": "./tsconfig.server.json" }`));
      console.log("  update tsconfig.json");
    } else todo.push(`Typecheck ${serverPath}/ too: it's outside what your tsconfig includes.`);
  }

  if (!pkg.scripts?.["dev:api"]) {
    pkg.scripts = { ...pkg.scripts, "dev:api": `tsx watch --env-file-if-exists=.env ${serverEntry.split(sep).join("/")}` };
    writeFileSync("package.json", JSON.stringify(pkg, null, 2) + "\n");
    console.log("  update package.json (dev:api)");
  }

  // create-vite's shape: `export default defineConfig({`. Anything else, or a proxy of your own, is left to you.
  const config = ["vite.config.ts", "vite.config.mts", "vite.config.js", "vite.config.mjs"].find((f) => existsSync(f));
  const c = config && readFileSync(config, "utf8");
  if (c && !c.includes("/api") && !/\bserver\s*:/.test(c) && /defineConfig\(\{\n/.test(c)) {
    // --base-url on another port than Vite's: the dev server has to listen there, or links point at nothing.
    const port = new URL(devUrl).port;
    const listen = port && port !== "5173" ? `port: ${port}, strictPort: true, ` : "";
    writeFileSync(config, c.replace(/defineConfig\(\{\n/, `defineConfig({\n  // ui-calling: the screens call /api/ui, served by ${serverEntry.split(sep).join("/")} (npm run dev:api).\n  server: { ${listen}proxy: { "/api": { target: \`http://localhost:\${process.env.API_PORT ?? ${API_PORT}}\`, changeOrigin: false } } },\n`));
    console.log(`  update ${config}`);
    done.push(`/api proxied to the API in ${config}`);
  } else if (!c?.includes("/api")) {
    todo.push(`In vite.config, proxy "/api" to http://localhost:${API_PORT} with changeOrigin: false (server.proxy; the API's port is API_PORT, default ${API_PORT}), so the screens reach the API.`);
  }

  // One `npm run dev` (UIC-167): a plugin runs the API with Vite's dev server (addApiPlugin).
  const apiInConfig = config && addApiPlugin(config, serverEntry);
  if (apiInConfig) done.push(`npm run dev starts the API too (uiCallingApi in ${config})`);

  // create-vite's main.tsx renders <App />: show the screen instead on /s/:token.
  const main = ["src/main.tsx", "src/main.jsx"].find((f) => existsSync(f));
  const m = main && readFileSync(main, "utf8");
  if (m && !m.includes("surfaceRoute") && m.split("<App />").length === 2) {
    const imports = [...m.matchAll(/^import .*$/gm)].at(-1);
    const withImport = imports
      ? m.slice(0, imports.index + imports[0].length) + `\nimport { surfaceRoute } from "${importPath(main, route)}";` + m.slice(imports.index + imports[0].length)
      : m;
    writeFileSync(main, withImport.replace("<App />", "{surfaceRoute() ?? <App />}"));
    console.log(`  update ${main}`);
    done.push(`screens render on /s/:token (${main})`);
  } else if (!m?.includes("surfaceRoute")) {
    todo.push(`Render {surfaceRoute() ?? <App />} with surfaceRoute from ${route}, or route /s/:token to <SurfaceScreen token={token} /> from ${screen}.`);
  }
  return Boolean(apiInConfig);
}

/** The stylesheet src/main.tsx imports (create-vite's index.css, or one in a subfolder like src/styles/), if any. */
function mainCss() {
  const main = ["src/main.tsx", "src/main.jsx"].find((f) => existsSync(f));
  const path = main && readFileSync(main, "utf8").match(/^import\s+["'](\.\.?\/[^"']+\.css)["'];?$/m)?.[1];
  const file = path && join(dirname(main), path);
  // Only inside the project: a monorepo's shared stylesheet is loaded by other apps too.
  return file && !relative(".", file).startsWith("..") ? file : undefined;
}

/** The CSS files a project's global styles usually live in: the usual places first, then any directly in src/, app/ or styles/. */
function globalCssFiles() {
  const fromMain = mainCss();
  const known = ["src/app/globals.css", "app/globals.css", "app/app.css", "app/tailwind.css", "src/index.css", "src/styles.css", "src/globals.css", "styles/globals.css", "src/App.css"];
  const nearby = ["src", "app", "styles"].flatMap((d) => (existsSync(d) ? readdirSync(d).filter((f) => f.endsWith(".css")).map((f) => join(d, f)) : []));
  return [...new Set([...(fromMain ? [fromMain] : []), ...known, ...nearby])].filter((f) => existsSync(f));
}
const IMPORTS_TAILWIND = /@import\s+["']tailwindcss["']/;

/**
 * Tailwind v4 for the screens, when the project has none (UIC-166): create-vite and `create-next-app --no-tailwind`
 * don't. The import goes first in the global CSS (the tokens follow it), and the plugin in vite.config (Vite, React
 * Router) or postcss.config.mjs (Next.js). Returns the packages to install. A project with Tailwind 3 is left alone:
 * its setup is another (tailwind.config.js, @tailwind directives), and upgrading it is the project's call.
 */
function setUpTailwind({ framework, deps, pkg, done, todo, installing }) {
  if (framework === "other") return [];
  const version = deps.tailwindcss;
  if (version && /^\D*3(\.|$)/.test(version)) {
    todo.push(`Tailwind CSS 3 is installed (${version}), but the screens need v4: npx @tailwindcss/upgrade, then run init again.`);
    return [];
  }
  if (version) return [];
  const vite = framework === "vite" || framework === "react-router";
  const packages = ["tailwindcss", vite ? "@tailwindcss/vite" : "@tailwindcss/postcss"];
  // Imported but not a dependency: a workspace root provides it (a second copy would be installed), or an earlier init
  // made the edits and its install didn't run (--no-install, or it failed). Nothing to edit; what isn't found up the
  // folders is installed. The plugin is v4 only, so a root's Tailwind 3 still gets it.
  if (globalCssFiles().some((f) => IMPORTS_TAILWIND.test(readFileSync(f, "utf8")))) return packages.filter((p) => !installedUp(p));

  const changed = [];
  // The CSS: the one main.tsx imports (create-vite's index.css), Next's globals.css, React Router's app.css.
  const css = [mainCss(), ...(framework === "next" ? ["src/app/globals.css", "app/globals.css"] : framework === "react-router" ? ["app/app.css"] : ["src/index.css"])].find((f) => f && existsSync(f));
  if (css) {
    const before = readFileSync(css, "utf8");
    writeFileSync(css, `@import "tailwindcss";\n${before}`);
    console.log(`  update ${css}`);
    changed.push(css);
    // A stylesheet written without Tailwind has no layers, and unlayered rules beat Tailwind's utilities: create-next-app's
    // `* { padding: 0; margin: 0 }` zeroes the screens' px-4 and py-6. Also `*, *::before, *::after { … }`.
    if (/^\*[^{/]*\{[^}]*\b(padding|margin)\s*:/m.test(before)) {
      todo.push(`${css} has styles outside Tailwind's layers (* { padding: 0 }...), and those beat the screens' classes: wrap them in @layer base { ... } or delete them.`);
    }
  } else todo.push(`Add @import "tailwindcss"; at the top of the global CSS your app loads: the screens are styled with Tailwind.`);

  if (vite) {
    const config = ["vite.config.ts", "vite.config.mts", "vite.config.js", "vite.config.mjs"].find((f) => existsSync(f));
    const c = config && readFileSync(config, "utf8");
    // The config's own plugins: the first `plugins: [` in the file, on one line, with no array inside (React Compiler's
    // `babel: { plugins: [...] }` is react()'s, further down when the top-level list spans lines).
    const plugins = c?.match(/plugins:\s*\[([^[\]\n]*)\]/);
    const own = plugins && plugins.index === c.search(/plugins:\s*\[/);
    // The last import, when it's whole on its line: a new one never lands inside another's braces.
    const lastImport = c && [...c.matchAll(/^import .*$/gm)].at(-1);
    const whole = lastImport && /^import\s+(?:[^;]*\sfrom\s+)?["'][^"']+["'];?$/.test(lastImport[0]);
    if (own && whole && !c.includes("tailwindcss")) {
      const q = lastImport[0].includes("'") ? "'" : '"';
      const inner = plugins[1].trim().replace(/,$/, "");
      let next = c.replace(plugins[0], `plugins: [${inner ? `${inner}, ` : ""}tailwindcss()]`);
      next = next.replace(lastImport[0], `${lastImport[0]}\nimport tailwindcss from ${q}@tailwindcss/vite${q}`);
      writeFileSync(config, next);
      console.log(`  update ${config}`);
      changed.unshift(config);
    } else if (!c?.includes("tailwindcss")) todo.push(`Add tailwindcss() from @tailwindcss/vite to the plugins in ${config ?? "vite.config"}.`);
  } else {
    // PostCSS reads package.json's "postcss" before any file: a config there is the project's too.
    const files = ["postcss.config.mjs", "postcss.config.js", "postcss.config.cjs", "postcss.config.ts", "postcss.config.mts", "postcss.config.cts", "postcss.config.json", ".postcssrc", ".postcssrc.json", ".postcssrc.yaml", ".postcssrc.yml", ".postcssrc.js", ".postcssrc.cjs", ".postcssrc.mjs"];
    const own = pkg?.postcss ? "package.json" : files.find((f) => existsSync(f));
    const text = own === "package.json" ? JSON.stringify(pkg.postcss) : own && readFileSync(own, "utf8");
    if (!own) {
      writeFileSync("postcss.config.mjs", `// Tailwind CSS for ui-calling's screens (and the rest of your app).\nconst config = {\n  plugins: {\n    "@tailwindcss/postcss": {},\n  },\n};\n\nexport default config;\n`);
      console.log("  write  postcss.config.mjs");
      changed.unshift("postcss.config.mjs");
    } else if (!text.includes("@tailwindcss/postcss")) todo.push(`Add "@tailwindcss/postcss" to the plugins in ${own === "package.json" ? 'package.json ("postcss")' : own}: the screens are styled with Tailwind.`);
  }
  if (changed.length) done.push(`Tailwind CSS v4 set up for the screens (${changed.join(", ")})${installing ? "" : "; the install below adds it"}`);
  return packages;
}

/**
 * React Router 7 (framework mode) has its own server: the API is a resource route with uiCallingHandler, and the
 * screen is a route of its own. routes.ts gets both when it has create-react-router's shape.
 */
function setUpReactRouter({ runtime, screen, done, todo }) {
  const api = "app/routes/api.ui.ts";
  const page = "app/routes/s.$token.tsx";
  write(api, fill("rr-api-route.ts", { __UI_IMPORT__: importPath(api, runtime) }));
  write(page, fill("rr-surface-page.tsx", { __SCREEN_IMPORT__: importPath(page, screen) }));
  const entries = `  // ui-calling: its API (uiCallingHandler) and the screen a link opens.\n  route("api/ui/*", "routes/api.ui.ts"),\n  route("s/:token", "routes/s.$token.tsx"),\n`;
  const file = ["app/routes.ts", "app/routes.tsx"].find((f) => existsSync(f));
  const r = file && readFileSync(file, "utf8");
  // create-react-router's shape: `export default [index("routes/home.tsx")] satisfies RouteConfig;` (on one line or
  // several), importing from @react-router/dev/routes.
  const opening = r?.match(/export default \[\n?/);
  const imports = r?.match(/import \{([^}]*)\} from "@react-router\/dev\/routes";/);
  if (r && !r.includes("api/ui") && opening && imports) {
    const names = imports[1].split(",").map((n) => n.trim()).filter(Boolean);
    const withRoute = names.includes("route") ? r : r.replace(imports[0], `import { ${[...names, "route"].join(", ")} } from "@react-router/dev/routes";`);
    writeFileSync(file, withRoute.replace(opening[0], `export default [\n${entries}${opening[0].endsWith("\n") ? "" : "  "}`));
    console.log(`  update ${file}`);
    done.push(`API at /api/ui (${api}) and screens at /s/:token (${page})`);
  } else if (!r?.includes("api/ui")) {
    todo.push(`In app/routes.ts, add route("api/ui/*", "routes/api.ui.ts") and route("s/:token", "routes/s.$token.tsx").`);
  }
  // React Router doesn't put .env in process.env for server code (Vite only exposes VITE_* to the browser).
  const u = readFileSync(runtime, "utf8");
  const lastImport = [...u.matchAll(/^import .*$/gm)].at(-1);
  if (lastImport && !u.includes("loadEnvFile")) {
    const at = lastImport.index + lastImport[0].length;
    const load = `\n\n// React Router doesn't put .env in process.env for server code: load it here. Production sets real variables.\ntry {\n  process.loadEnvFile();\n} catch {\n  // no .env file\n}`;
    writeFileSync(runtime, u.slice(0, at) + load + u.slice(at));
    done.push(`.env loaded in ${runtime}`);
  }
}

/** Frameworks built on Vite that bring their own server: Vite's setup (a Hono API and a proxy) would be wrong there. */
const OWN_SERVER = { "@remix-run/dev": "Remix", "@tanstack/react-start": "TanStack Start", "@sveltejs/kit": "SvelteKit", astro: "Astro", nuxt: "Nuxt", "vike": "Vike" };
// Node servers: the API mounts with uiCallingNodeHandler, and the screens need a bundle of their own.
const NODE_SERVER = { express: "Express", fastify: "Fastify", koa: "Koa" };
// The lowest hono of each major @ui-calling/server accepts (its package.json; scripts/test-cli.mjs keeps the two in step).
// The API server's Hono app must be the same copy as the server package's: another version installs twice and fails to typecheck.
const HONO_MIN = ["4.13.0", "5.0.0"];
const versionParts = (v) => v.match(/(\d+)(?:\.(\d+))?(?:\.(\d+))?/)?.slice(1).map((n) => Number(n ?? 0));
const HONO = `hono@^${versionParts(HONO_MIN.at(-1))[0]}`;
/** The hono to install instead of `version`, or nothing when @ui-calling/server can share it. */
function honoFix(version) {
  const [major, minor, patch] = versionParts(version);
  const min = HONO_MIN.find((m) => versionParts(m)[0] === major);
  if (!min) return HONO;
  const [, minMinor, minPatch] = versionParts(min);
  return minor > minMinor || (minor === minMinor && patch >= minPatch) ? null : `hono@^${major}.${minMinor}`;
}

/** The lines of ui.ts that init's flags set, as init writes them (either quote, in case a formatter changed it). */
const SETTINGS = {
  "--base-url": ["baseUrl", /(baseUrl:\s*process\.env\.PUBLIC_URL\s*\?\?\s*)(["'])([^"'\n]*)\2/],
  "--deliver": ["deliverLinks", /(deliverLinks:\s*)(["'])([^"'\n]*)\2/],
  "--time-zone": ["timeZone", /(timeZone:\s*)(["'])([^"'\n]*)\2/],
  "--locale": ["defaultLocale", /(defaultLocale:\s*)(["'])([^"'\n]*)\2/],
};

/**
 * `init --base-url/--deliver/--time-zone/--locale` on a project already set up: each flag given changes its own line of ui.ts
 * in place, and nothing else of yours. A line that isn't there any more (you rewrote it) is yours to edit.
 */
function setInPlace(runtime, values, todo) {
  if (!existsSync(runtime)) return;
  let s = readFileSync(runtime, "utf8");
  const changed = [];
  for (const [option, [key, line]] of Object.entries(SETTINGS)) {
    if (!flag(option)) continue;
    const found = s.match(line);
    if (!found) todo.push(`Set ${key} in ${runtime} to "${values[key]}": it doesn't have the line init wrote, so it was left as it is.`);
    else if (found[3] !== values[key]) {
      s = s.replace(line, (_, lead, q) => `${lead}${q}${values[key]}${q}`);
      changed.push(key);
    }
  }
  if (!changed.length) return;
  writeFileSync(runtime, s);
  console.log(`  update ${shown(runtime)} (${changed.join(", ")})`);
}

/** The port in the dev script (`--port 5320`, `-p 3001`), if it names one. */
function devScriptPort(pkg) {
  return pkg.scripts?.dev?.match(/(?:--port|-p)[ =](\d{2,5})\b/)?.[1];
}

function init() {
  if (!existsSync("package.json")) {
    console.error("No package.json here. Run `npx ui-calling init` in your project's root.");
    process.exit(1);
  }
  const pkg = JSON.parse(readFileSync("package.json", "utf8"));
  const deps = { ...pkg.dependencies, ...pkg.devDependencies };
  if (isWorkspaceRoot(".") && !flag("--framework") && !force) {
    console.error("This is a monorepo root. Run `npx ui-calling init` in the app that serves your screens (e.g. apps/web), or pass --force.");
    process.exit(1);
  }
  const ownServer = Object.keys(OWN_SERVER).find((d) => deps[d]);
  const nodeServer = Object.keys(NODE_SERVER).find((d) => deps[d]);
  const framework = flag("--framework", deps.next ? "next" : deps["@react-router/dev"] ? "react-router" : ownServer || nodeServer ? "other" : deps.vite ? "vite" : "other");
  if (!["next", "vite", "react-router", "other"].includes(framework)) {
    console.error(`--framework is next, vite, react-router or other, not "${framework}".`);
    process.exit(1);
  }
  const src = existsSync("src");
  const lib = flag("--dir", raw?.surfacesDir ?? (framework === "react-router" ? "app/ui-calling" : src ? "src/ui-calling" : "ui-calling"));
  if (raw && relative(raw.surfacesDir, lib) !== "" && !force) {
    // `new` registers in the files the config points at: two setups would leave one of them unused.
    console.error(`Already set up in ${raw.surfacesDir} (see ${CONFIG_FILE}). To move it, move those files and edit ${CONFIG_FILE}, or pass --force to set up again in ${lib} (files you changed are saved in .ui-calling/backup/ first).`);
    process.exit(1);
  }
  // Next.js keeps server and browser code side by side; elsewhere `src/` is what gets bundled for the browser, so
  // the runtime (node:sqlite, process.env) and every .server.ts go in a server folder of their own.
  const serverLib = flag("--server-dir", raw?.serverDir ?? (framework === "next" ? lib : "server"));
  const runtime = join(serverLib, "ui.ts");
  const screen = join(lib, "surface-screen.tsx");
  // Set up already: what the first init chose (ui-calling.json, else ui.ts itself) stays unless a flag changes it.
  const previous = existsSync(runtime) ? readFileSync(runtime, "utf8") : "";
  const chosen = (option) => previous.match(SETTINGS[option][1])?.[3];
  // ui.ts first: it's what runs, and you may have edited it by hand.
  const deliver = flag("--deliver", chosen("--deliver") ?? raw?.deliver ?? "button");
  const baseUrlFlag = flag("--base-url");
  const isAddress = (v) => {
    try {
      return /^https?:$/.test(new URL(v).protocol) && !/["'`\\\s]/.test(v);
    } catch {
      return false;
    }
  };
  if (baseUrlFlag !== undefined && !isAddress(baseUrlFlag)) {
    console.error(`--base-url is an address like http://localhost:3000, not "${baseUrlFlag}".`);
    process.exit(1);
  }
  const detected = !flag("--framework") && (ownServer ? `${OWN_SERVER[ownServer]} (its own server: the API is yours to mount)` : nodeServer ? `${NODE_SERVER[nodeServer]} (the API and the screens' page are yours to mount)` : null);
  const label = { next: "Next.js", vite: "Vite", "react-router": "React Router" }[framework] ?? (detected || "your project");
  console.log(`Setting up ui-calling for ${label}\n`);
  if (framework === "other" && !flag("--framework") && !ownServer && !nodeServer) {
    console.log("No Next.js, Vite, React Router or Node server (Express, Fastify, Koa) found: using the generic setup. --framework next|vite|react-router picks one.\n");
  }

  // Flags become string literals in ui.ts: escape them, so a quote can't break the file.
  const literal = (v) => JSON.stringify(String(v)).slice(1, -1);
  if (!["button", "message", "sms"].includes(deliver)) {
    console.error(`--deliver is "button", "message" or "sms", not "${deliver}"${flag("--deliver") ? "" : ` (deliverLinks in ${runtime})`}.`);
    process.exit(1);
  }
  // Your dev address: --base-url, else the port in your dev script, else the framework's default.
  const guessedPort = devScriptPort(pkg) ?? (framework === "vite" || framework === "react-router" ? "5173" : "3000");
  const devUrl = flag("--base-url", raw?.devUrl ?? `http://localhost:${guessedPort}`);
  // The zone times are written in for the agent: --time-zone, else this machine's (usually the business's).
  const timeZone = flag("--time-zone", chosen("--time-zone") ?? raw?.timeZone ?? (Intl.DateTimeFormat().resolvedOptions().timeZone || "UTC"));
  try {
    // A typo (Europe/Madird) would only fail when the agent reads a time; a quote would break ui.ts.
    if (/["'`\\]/.test(timeZone)) throw new Error();
    new Intl.DateTimeFormat("en", { timeZone });
  } catch {
    console.error(`--time-zone is an IANA time zone like Europe/Madrid, not "${timeZone}"${flag("--time-zone") ? "" : ` (from ${runtime})`}.`);
    process.exit(1);
  }
  // The language screens open in when the agent passes none: --locale, else what ui.ts (or ui-calling.json) says, else
  // this machine's (usually the product's). Only the language: the region (es-ES) says where the developer is, not
  // where the users are. And only one the screens init and new write have texts for: on a German machine, "de" would
  // mix English labels (their fallback) with German dates and <html lang="de">. Intl says "und" for an empty LANG.
  const machineLanguage = (Intl.DateTimeFormat().resolvedOptions().locale || "en").split("-")[0].toLowerCase();
  const screenLanguages = ["en", "es"];
  const localeSource = flag("--locale") ? "--locale" : chosen("--locale") ? runtime : raw?.defaultLocale ? CONFIG_FILE : null;
  const defaultLocale = flag("--locale", chosen("--locale") ?? raw?.defaultLocale ?? (screenLanguages.includes(machineLanguage) ? machineLanguage : "en"));
  // The runtime's own rule for a tool call's locale: a typo would only fail when a screen opens; a quote would break ui.ts.
  if (typeof defaultLocale !== "string" || !/^[A-Za-z]{2,3}(-[A-Za-z0-9]{2,8})*$/.test(defaultLocale)) {
    console.error(`--locale is a language tag like es or pt-BR, not "${defaultLocale}"${localeSource && localeSource !== "--locale" ? ` (from ${localeSource})` : ""}.`);
    process.exit(1);
  }
  // Every flag is checked before anything is written. Postgres with --store postgres, or when @ui-calling/postgres is installed without @ui-calling/sqlite: several
  // instances, serverless hosts. Both installed (everything, to try it): SQLite, which runs with no database.
  const storeFlag = flag("--store", raw?.store ?? (deps["@ui-calling/postgres"] && !deps["@ui-calling/sqlite"] ? "postgres" : "sqlite"));
  if (!["sqlite", "postgres"].includes(storeFlag)) {
    console.error(`--store is "sqlite" or "postgres", not "${storeFlag}".`);
    process.exit(1);
  }
  const todo = [];
  // --replace is --force for init's own files.
  const rewrite = force || replace;
  // --force rewrites ui.ts and surface-screen.tsx: keep the surfaces `new` and `add` registered there. Copied before
  // they're written over (a crash midway loses nothing); a copy is dropped at the end if the file came out the same.
  const registered = [runtime, screen].map((f) => [f, existsSync(f) ? readFileSync(f, "utf8") : undefined]);
  const copies = rewrite ? registered.filter(([, before]) => before !== undefined).map(([file, before]) => [file, before, backUp(file, before)]) : [];
  write(runtime, fill("ui.ts", { __BASE_URL__: literal(devUrl), __DELIVER__: deliver, __TIME_ZONE__: literal(timeZone), __LOCALE__: defaultLocale }), { backup: false });
  // "use client" is a Next.js directive: elsewhere it only reads as if this were Next-only.
  write(screen, framework === "next" ? fill("surface-screen.tsx", {}) : fill("surface-screen.tsx", {}).replace(/^"use client";\n/, ""), { backup: false });
  if (rewrite) {
    for (const [file, before] of registered) if (before !== undefined) keepRegistrations(file, before);
  } else if (previous) {
    setInPlace(runtime, { baseUrl: literal(devUrl), deliverLinks: deliver, timeZone: literal(timeZone), defaultLocale }, todo);
    // Vite's port was written into vite.config at the first init; a later one leaves your vite.config alone.
    if (framework === "vite" && baseUrlFlag && raw?.devUrl && new URL(devUrl).port !== new URL(raw.devUrl).port) {
      todo.push(`Make Vite listen on ${devUrl}: server.port in vite.config (and strictPort: true).`);
    }
  }
  const postgres = storeFlag === "postgres";
  // Switching stores (init --store sqlite on a Postgres setup) rewrites store.ts without --force: it's the point.
  const switching = Boolean(raw?.store && flag("--store") && flag("--store") !== raw.store);
  // Next's dev server watches the project, so its development database lives in node_modules/.cache; elsewhere
  // .ui-calling/ (git-ignored) keeps it safe from a clean install.
  const storeCode = fill(postgres ? "store.postgres.ts" : "store.ts", {});
  (switching ? writeOver : write)(
    join(serverLib, "store.ts"),
    framework === "next" || postgres
      ? storeCode
      : storeCode
          .replace("or node_modules/.cache/ui-calling/ in development, where the\n * dev server doesn't watch it.", "or .ui-calling/dev.db in development.")
          .replace("sqliteStore();", `sqliteStore(process.env.UI_CALLING_DB ?? (process.env.NODE_ENV === "production" ? undefined : ".ui-calling/dev.db"));`),
  );
  write(join(lib, "tokens.css"), readFileSync(join(registryDir, registry.tokens), "utf8"));

  const done = [];
  const installFailed = [];
  let installMissing = null;
  if (framework === "next") {
    const app = existsSync("src/app") ? "src/app" : existsSync("app") ? "app" : src ? "src/app" : "app";
    const route = join(app, "api/ui/[...path]/route.ts");
    const page = join(app, "s/[token]/page.tsx");
    write(route, fill("next-route.ts", { __UI_IMPORT__: importPath(route, runtime) }));
    write(page, fill("next-page.tsx", { __SCREEN_IMPORT__: importPath(page, screen) }));
    done.push(`API routes at /api/ui (${route})`, `surface page at /s/[token] (${page})`);
    allowTunnelInNextDev(done);
  }
  const viteApi = framework === "vite" && setUpVite({ lib, serverLib, runtime, screen, done, todo, pkg, devUrl });
  if (framework === "react-router") setUpReactRouter({ runtime, screen, done, todo });
  // Compared once the framework's own lines are back in (React Router's env loading), so a file you never edited
  // isn't counted as changed.
  for (const [file, before, copyTo] of copies) {
    if (readFileSync(file, "utf8") !== before) console.log(`  saved  ${shown(file)} as ${shown(copyTo)}`);
    else dropBackup(copyTo);
  }
  done.push(`times for the agent in ${timeZone} (timeZone in ${runtime}; --time-zone to change)`);
  // A ui.ts from before init wrote defaultLocale: the runtime's default (English) applies until it has the line. One
  // that sets it through an expression (process.env.APP_LOCALE ?? "es") sets it: init only reads a literal.
  const finalRuntime = readFileSync(runtime, "utf8");
  const writtenLocale = finalRuntime.match(SETTINGS["--locale"][1])?.[3];
  const setsLocale = /\bdefaultLocale\s*:/.test(finalRuntime);
  if (writtenLocale) done.push(`screens in ${writtenLocale} when the agent passes no locale (defaultLocale in ${runtime}; --locale to change)`);
  else if (!setsLocale && !flag("--locale")) todo.push(`Add defaultLocale: "${defaultLocale}" to createUiCalling in ${runtime}: without it, screens open in English when the agent passes no locale.`);
  // Only when init chose from the machine, and the machine speaks a language the screens don't.
  if (!localeSource && writtenLocale === defaultLocale && !screenLanguages.includes(machineLanguage) && machineLanguage !== "und" && /^[a-z]{2,3}$/.test(machineLanguage)) {
    todo.push(`This machine's language is ${machineLanguage}, but the screens init and new write have texts in ${screenLanguages.join(" and ")} only: defaultLocale is ${defaultLocale}. Add ${machineLanguage} messages to your screens, then run init --locale ${machineLanguage}.`);
  }
  if (switching) done.push(`store switched to ${storeFlag} in ${join(serverLib, "store.ts")}`);
  else if (!postgres && deps["@ui-calling/postgres"]) done.push(`SQLite store, which needs no database (--store postgres for Postgres)`);
  if (importStyle === "ts" && !tsconfig) {
    todo.push(`Imports name their .ts files, so Node runs ${serverLib}/ as it is (node server.mjs, with its type stripping). To typecheck, add a tsconfig.json with "module": "nodenext", "jsx": "react-jsx", "types": ["node"], "noEmit": true and "allowImportingTsExtensions": true.`);
  }
  // A tsconfig resolving like Node reads .ts files as CommonJS unless package.json says "type": "module" (`npm init`
  // writes "commonjs"): tsc then refuses every import the generated files write (TS1295, TS1287). Changing "type" can
  // break the project's own .js files, so it's the user's call.
  if (importStyle && (tsconfig || workspaceTsconfig()) && pkg.type !== "module") {
    todo.unshift(`Set "type": "module" in package.json${pkg.type ? ` (it says "${pkg.type}")` : ""}: your tsconfig.json resolves like Node, which reads the generated .ts files as CommonJS without it, and tsc refuses their imports (TS1295). Any .js file of yours that uses require() then needs renaming to .cjs.`);
  }
  if (importStyle === "js") todo.push(JS_IMPORTS_HINT);
  // `tsc --init` writes `"types": []`: the server code's `process` then fails to typecheck (TS2591).
  const types = tsconfig.match(/"types"\s*:\s*\[([^\]]*)\]/)?.[1]?.replace(/\s+/g, " ").trim();
  if (types !== undefined && !/"node"/.test(types)) {
    todo.push(`tsconfig.json sets "types": [${types}] without "node": add "node" to it, or the server code's process.env won't typecheck.`);
  }
  if (framework === "other" && !flag("--base-url") && !raw?.devUrl) {
    todo.push(`Links and \`ui-calling link\` assume your dev server is at ${devUrl}. If it isn't, run init again with --base-url http://localhost:<port> (it changes only that address), or edit devUrl in ${CONFIG_FILE} and baseUrl in ${runtime}.`);
  }

  writeFileSync(CONFIG_FILE, JSON.stringify({ framework, runtime, screen, surfacesDir: lib, serverDir: serverLib, devUrl, deliver, timeZone, ...(writtenLocale ? { defaultLocale: writtenLocale } : {}), store: storeFlag }, null, 2) + "\n");
  console.log(`  write  ${CONFIG_FILE}`);

  // Point coding agents at the guide, in the instructions files they already read.
  const note = `\n<!-- ui-calling -->\n## ui-calling\n\nScreens the AI agent can open live in \`${lib}\`. To add one, run \`npx ui-calling new <name>\` and follow \`npx ui-calling guide\`.\n`;
  for (const f of ["AGENTS.md", "CLAUDE.md"]) {
    if (existsSync(f) && !readFileSync(f, "utf8").includes("<!-- ui-calling -->")) {
      appendFileSync(f, note);
      console.log(`  update ${f}`);
    }
  }

  // The database lives in .ui-calling/ (on Next.js, the development one is under node_modules/.cache). Tailwind v4
  // scans what git doesn't ignore: without this, every database write rebuilds the CSS.
  if (!existsSync(".gitignore")) {
    writeFileSync(".gitignore", "node_modules/\n\n# ui-calling's SQLite database\n.ui-calling/\n");
    console.log("  write  .gitignore");
  } else if (!/^\/?\.ui-calling\/?$/m.test(readFileSync(".gitignore", "utf8"))) {
    appendFileSync(".gitignore", "\n# ui-calling's SQLite database\n.ui-calling/\n");
    console.log("  update .gitignore");
  }

  // The screens are styled with Tailwind v4: a project without it gets it set up here (UIC-166).
  // init installs what's missing (UIC-185), in this folder, the app's package (see notInstallingReason).
  const notInstalling = notInstallingReason(".");
  const tailwindDeps = setUpTailwind({ framework, deps, pkg, done, todo, installing: notInstalling === null });

  // Without the tokens, the screens' classes (bg-primary, text-muted-foreground...) style nothing.
  const tokensFile = join(lib, "tokens.css");
  const css = globalCssFiles().find((f) => IMPORTS_TAILWIND.test(readFileSync(f, "utf8")));
  let tokensStep = `Import the design tokens after Tailwind in your global CSS: @import "<the path from that CSS file to ${tokensFile}>";${framework === "other" ? ` That's the CSS file the screens' page loads; if your app has none yet, add it with that page (typechecking doesn't need it).` : ""}`;
  if (css) {
    let s = readFileSync(css, "utf8");
    const rel = importPath(css, tokensFile);
    if (!s.includes("tokens.css")) {
      s = s.replace(/(@import\s+["']tailwindcss["'];?)/, `$1\n@import "${rel}";`);
      writeFileSync(css, s);
      console.log(`  update ${css}`);
    }
    tokensStep = null;
    // Rules after the import win: a starter's own --background/--foreground replace ui-calling's.
    if (/:root\s*{[^}]*--(background|foreground)\s*:/.test(s)) {
      done.push(`tokens imported in ${css}, but its own --background/--foreground override them; delete those to use ui-calling's`);
    } else done.push(`tokens imported in ${css}`);
    // create-vite's starter page styles bare elements (#root, h1, p…) outside Tailwind's layers, so they win on the
    // screens too: a centered, oversized title.
    // A starter's page colours on html/body (React Router's bg-white dark:bg-gray-950) paint over --background.
    if (/(html|body)[^{]*\{[^}]*@apply[^}]*\bbg-(?!background\b)/.test(s)) {
      todo.push(`${css} sets its own background on html/body (@apply bg-…): use bg-background text-foreground there, so the screens get your tokens.`);
    }
    if (framework === "vite" && /^(#root|h1|h2|p|body)\s*\{/m.test(s)) {
      todo.push(`${css} still has starter styles for #root, h1, p…, which also style the screens. Remove them when you replace the starter page.`);
    }
  }

  const { manager, pm } = installCommand(".", pkg);
  // Only what's missing. zod must be a direct dependency: contracts import it.
  // A Node server has no React yet: the screens' page needs it, Tailwind and a bundler (Vite, see the guide).
  const screenDeps = nodeServer && framework === "other" ? ["react", "react-dom", "vite", "@vitejs/plugin-react", "tailwindcss", "@tailwindcss/vite"] : tailwindDeps;
  const wanted = ["@ui-calling/core", "@ui-calling/server", "@ui-calling/react", ...(postgres ? ["@ui-calling/postgres", "pg"] : ["@ui-calling/sqlite"]), "zod", ...(framework === "vite" ? ["hono", "@hono/node-server", "tsx"] : []), ...screenDeps];
  const missing = wanted.filter((d) => !deps[d]).map((d) => (d === "hono" ? HONO : d));
  // A TypeScript project typechecks the server code (process.env) and the screens (React): it needs their types, for
  // development only. Unless something already provides them, like a workspace's root (npm may install react itself,
  // as a peer of @ui-calling/react, but never its types).
  const typesMissing = [...(tsconfig ? ["@types/node", "@types/react", "@types/react-dom"] : []), ...(postgres ? ["@types/pg"] : [])].filter((d) => !deps[d] && !installedUp(d));
  const installs = [missing.length && missing, typesMissing.length && ["-D", ...typesMissing]].filter(Boolean);
  const steps = [];
  if (installs.length && notInstalling !== null) {
    if (notInstalling) console.log(`\nNot installing: ${notInstalling}.`);
    steps.push(...installs.map((args) => `${pm} ${args.join(" ")}`));
  } else if (installs.length) {
    const result = runInstalls(".", pm, installs);
    for (const args of result.installed) done.push(`installed ${args.filter((a) => !a.startsWith("-")).join(", ")} with ${manager}`);
    steps.push(...result.failed);
    installFailed.push(...result.failed);
    if (result.managerMissing) installMissing = manager;
  }
  // Only an app that lists hono mounts a Hono app on it; a transitive copy can live next to the server's. Its installed
  // version if there is one (a lockfile can hold 4.6 under "^4.6"), else the lowest the range allows.
  const honoInstalled = deps.hono && (existsSync("node_modules/hono/package.json") ? JSON.parse(readFileSync("node_modules/hono/package.json", "utf8")).version : deps.hono);
  const honoNeeded = honoInstalled && versionParts(honoInstalled) && honoFix(honoInstalled);
  if (honoNeeded) {
    const accepted = HONO_MIN.map((m) => (m.endsWith(".0.0") ? `${m.split(".")[0]}.x` : `${m.replace(/\.0$/, "")}+`)).join(" or ");
    steps.push(`Your hono (${honoInstalled}) isn't one @ui-calling/server accepts (${accepted}), so two copies would be installed and your Hono app won't typecheck with uiCallingRoutes: ${pm} ${honoNeeded}${honoNeeded === HONO ? "" : ` (or ${HONO})`}`);
  }
  if (postgres) {
    steps.push(
      "Set DATABASE_URL (on Supabase, the transaction pooler's, port 6543). On a serverless host, set abandonTimers: false in ui.ts and call ui.sweep() from a cron: npx ui-calling guide toc, \"Serverless\".",
    );
  }
  if (tokensStep) steps.push(tokensStep);
  steps.push(...todo);
  if (framework === "vite" && !viteApi) steps.push(`Run the API next to Vite: ${manager} run dev:api (and ${manager} run dev). Vite proxies /api to it.`);
  // The page reads its brand from env: without it, the link's preview in WhatsApp or iMessage has none (UIC-146).
  if (framework === "next" || framework === "react-router") {
    steps.push(
      `Set UI_CALLING_PAGE_TITLE (e.g. your shop's name) in .env for the browser tab and the link preview's title in WhatsApp or iMessage${framework === "next" ? `, and change your layout's description from "Generated by create next app"` : ""}: npx ui-calling guide trust-the-link.`,
    );
  }
  if (framework === "vite") {
    steps.push(`Set VITE_UI_CALLING_PAGE_TITLE (e.g. your shop's name) in .env for the browser tab. The link preview's tags go in your index.html, which init doesn't touch: npx ui-calling guide trust-the-link.`);
  }
  if (framework === "other") {
    steps.push(
      nodeServer
        ? `Serve the API, before any body parser: app.use("/api/ui", uiCallingNodeHandler(ui, { dev: process.env.NODE_ENV !== "production" })), with uiCallingNodeHandler from "@ui-calling/server/node".`
        : `Serve the API at /api/ui: uiCallingHandler(ui) from "@ui-calling/server" for frameworks that take (Request) => Response, uiCallingRoutes(ui) for Hono, or uiCallingNodeHandler(ui) from "@ui-calling/server/node" for Express, Fastify and other Node servers.`,
      nodeServer
        ? `Serve the screens: a React entry that renders <SurfaceScreen token={token} /> from ${screen} on /s/:token, bundled with Vite (middleware mode in development, vite build for production), with Referrer-Policy: no-referrer on /s/*. Guide: npx ui-calling guide other.`
        : `Route /s/:token in your app to <SurfaceScreen token={token} /> from ${screen}, with Referrer-Policy: no-referrer on that page.`,
    );
    // Wiring an app is real work; say it isn't what stands between the generated code and a passing tsc.
    steps[steps.length - 1] += " These two make links work in your app; tsc passes without them.";
  }
  steps.push(
    deliver === "sms"
      ? `Give the tools to your phone agent: the whole server (Twilio, the SMS, a check with no phone) is in npx ui-calling guide voice-agent.`
      : `Give the tools to your agent: @ui-calling/anthropic, /ai-sdk, /openai, /bedrock, /adk or /mcp (see the guide).`,
    `Add your first screen: npx ui-calling new <name>`,
  );
  console.log(`\n${done.length ? `Done: ${done.join("; ")}.\n\n` : ""}Next:\n${steps.map((s, i) => `  ${i + 1}. ${s}`).join("\n")}\n\nGuide: npx ui-calling guide`);
  // node:sqlite warns that it's experimental until Node marked it a release candidate (25.7.0, backported to 24.15.0,
  // not in 22.x as of 22.24): it looks like ui-calling failing, and it isn't ours to silence (UIC-189).
  if (!postgres) {
    console.log(`\nNote: on Node 22, 23, 24 before 24.15 and 25 before 25.7, node:sqlite prints "ExperimentalWarning: SQLite is an experimental feature and might change at any time" the first time your server loads the store (on a Vite app, again each time the API restarts; also in next build). It's Node's own notice, not an error: ignore it.`);
  }
  if (installFailed.length) {
    // The files are written; only the install is left. Said last, on stderr, with an exit code a script or agent sees.
    console.error(`\nThe install failed: ${whyInstallFailed(manager, Boolean(installMissing))}. Run it yourself, then init's other steps:\n${installFailed.map((c) => `  ${c}`).join("\n")}`);
    process.exitCode = 1;
  }
}

/**
 * Why init and add don't install what's missing in `dir` (UIC-185, UIC-191): "" for --no-install (only print the
 * commands), a reason to print, or null: they install. Not at a monorepo root that --force or --dir set up (npm would
 * add them to the root, for every package), nor on CI unless --install says so: a pipeline that ran init before this
 * didn't change package.json or need the network.
 */
function notInstallingReason(dir) {
  const ci = !rest.includes("--install") && process.env.CI && !["false", "0"].includes(process.env.CI);
  return rest.includes("--no-install") ? "" : isWorkspaceRoot(dir) ? "this is a monorepo root, not an app's package: install them yourself in the app's folder" : ci ? "CI is set (--install installs anyway)" : null;
}

/** The package in `dir`'s manager and the start of its install command: `npm install`, `pnpm add -w`... */
function installCommand(dir, pkg) {
  const manager = packageManager(pkg, dir);
  // An app that is also its monorepo's root (vite or next at the root): pnpm and Yarn 1 refuse to add there without
  // saying so, with -w and -W. Yarn 2+ (a .yarnrc.yml, or packageManager yarn@2+) has no such flag.
  const yarnLock = join(dir, "yarn.lock");
  const yarnClassic = manager === "yarn" && !existsSync(join(dir, ".yarnrc.yml")) && !/^yarn@[2-9]/.test(pkg.packageManager ?? "") && !(existsSync(yarnLock) && readFileSync(yarnLock, "utf8").includes("__metadata:"));
  // Not at a root nothing is installed in (--force or --dir at a monorepo's root): the printed command is for the app's folder.
  const appRoot = !isWorkspaceRoot(dir);
  const rootFlag = !appRoot ? "" : manager === "pnpm" && existsSync(join(dir, "pnpm-workspace.yaml")) ? " -w" : yarnClassic && pkg.workspaces ? " -W" : "";
  return { manager, pm: `${manager} ${manager === "npm" ? "install" : "add"}${rootFlag}` };
}

/**
 * Runs `pm` with each argument list in `installs`, in `dir`, in order. After one fails the rest aren't tried: they're
 * returned with it, to run by hand. `managerMissing`: the manager itself isn't on this machine.
 */
function runInstalls(dir, pm, installs) {
  const installed = [];
  const failed = [];
  let managerMissing = false;
  for (const args of installs) {
    const command = `${pm} ${args.join(" ")}`;
    if (failed.length) {
      failed.push(command);
      continue;
    }
    console.log(`\nInstalling: ${command}`);
    // On Windows npm is npm.cmd, which needs a shell: one command line (an argument list with a shell is deprecated),
    // each word quoted so cmd leaves the ^ in hono@^5 alone.
    const win = process.platform === "win32";
    const [bin, ...words] = command.split(" ");
    const result = win ? spawnSync(command.split(" ").map((w) => `"${w}"`).join(" "), { stdio: "inherit", shell: true, cwd: dir }) : spawnSync(bin, words, { stdio: "inherit", cwd: dir });
    if (result.status !== 0) {
      // cmd says 9009 for a command it can't find.
      if (result.error?.code === "ENOENT" || (win && result.status === 9009)) managerMissing = true;
      failed.push(command);
    } else installed.push(args);
  }
  return { installed, failed, managerMissing };
}

const whyInstallFailed = (manager, managerMissing) =>
  managerMissing ? `${manager} isn't installed here (corepack enable, or install it)` : `offline, or a registry or version problem (see ${manager}'s output above)`;

/**
 * The package manager this project uses: a lockfile or `packageManager` in `dir`, else those of the workspace root
 * above (a pnpm monorepo's lockfile is at its root), else the one running this command (`pnpm dlx`), else npm.
 */
function packageManager(pkg, dir = ".") {
  const lockfile = (dir) =>
    existsSync(join(dir, "pnpm-lock.yaml")) ? "pnpm" : existsSync(join(dir, "yarn.lock")) ? "yarn" : existsSync(join(dir, "bun.lockb")) || existsSync(join(dir, "bun.lock")) ? "bun" : existsSync(join(dir, "package-lock.json")) ? "npm" : null;
  const declared = (p) => p?.packageManager?.match(/^(npm|pnpm|yarn|bun)@/)?.[1] ?? null;
  const here = lockfile(dir) ?? declared(pkg);
  if (here) return here;
  // The first workspace up decides (an app at its root or not), with its lockfile or packageManager. A lockfile in a
  // folder that isn't one (a repo this app was created inside, a stray one in ~) says nothing about this app.
  for (let d = dirname(resolve(dir)); d !== dirname(d); d = dirname(d)) {
    let up = null;
    try {
      up = existsSync(join(d, "package.json")) ? JSON.parse(readFileSync(join(d, "package.json"), "utf8")) : null;
    } catch {} // someone else's broken package.json says nothing about this project
    const pnpmWorkspace = existsSync(join(d, "pnpm-workspace.yaml"));
    if (up?.workspaces || pnpmWorkspace) return lockfile(d) ?? declared(up) ?? (pnpmWorkspace ? "pnpm" : "npm");
  }
  return process.env.npm_config_user_agent?.match(/^(npm|pnpm|yarn|bun)\//)?.[1] ?? "npm";
}

const LOCAL = ["localhost", "127.0.0.1", "[::1]"];

/**
 * The way out when no file can hold the key, or the server reads another one: the same UI_CALLING_DEV_KEY on both
 * sides, as commands to paste. A new key unless this run was given one (then the server is what lacks it).
 */
function sameKeyOnBoth(key = randomBytes(32).toString("hex")) {
  const args = process.argv.slice(2);
  let set, cli;
  if (process.platform === "win32") {
    // PowerShell, the default terminal there: `VAR=value command` is a POSIX shell's.
    const q = (v) => (/^[\w%+=:,./\\-]+$/.test(v) ? v : `'${v.replace(/'/g, "''")}'`);
    set = (cmd) => `$env:UI_CALLING_DEV_KEY='${key.replace(/'/g, "''")}'; ${cmd}`;
    cli = args.map(q).join(" ");
  } else {
    const q = (v) => (/^[\w@%+=:,./-]+$/.test(v) ? v : `'${v.replace(/'/g, `'\\''`)}'`);
    set = (cmd) => `UI_CALLING_DEV_KEY=${/^[\w-]+$/.test(key) ? `"${key}"` : q(key)} ${cmd}`;
    cli = args.map(q).join(" ");
  }
  return `Give your dev server and this command the same key, then restart the server:\n\n  ${set("npm run dev")}\n  ${set(`npx ui-calling ${cli}`)}\n`;
}

/**
 * What opens the dev routes of a server on this machine: a key only this user can read, made on the first run, in
 * ~/.ui-calling/dev-key, or in the project's .ui-calling/dev-key where ~ can't be written (a sandbox, a container,
 * CI). The server reads them in the same order (`dev-key.ts` in @ui-calling/server): UI_CALLING_DEV_KEY, the
 * project's file (in the folder it runs in), then ~'s. The variable is for a server that sees neither: a container,
 * another user.
 */
function devKey() {
  // It travels in a header: printable characters, no spaces.
  const valid = (key) => /^[\x21-\x7e]{16,}$/.test(key);
  const fromEnv = process.env.UI_CALLING_DEV_KEY?.trim();
  if (fromEnv) {
    if (valid(fromEnv)) return fromEnv;
    console.error(`UI_CALLING_DEV_KEY needs 16 characters or more, without spaces or accents, the same value for your dev server and this command. ${sameKeyOnBoth()}`);
    process.exit(1);
  }
  const stop = (why) => {
    console.error(`${why}\n\n${sameKeyOnBoth()}`);
    process.exit(1);
  };
  const inHome = join(homedir(), ".ui-calling", "dev-key");
  // Run in ~ itself (no package around it), the project's file is ~'s: one file, kept as ~'s. By real path: ~ can be
  // a link (/var on macOS).
  const real = (dir) => {
    try {
      return realpathSync(dir);
    } catch {
      return resolve(dir);
    }
  };
  const inProject = isAbsolute(inHome) && real(root) === real(homedir()) ? undefined : join(root, ".ui-calling", "dev-key");
  const saved = (file) => {
    let key;
    try {
      key = readFileSync(file, "utf8").trim();
    } catch (err) {
      if (err.code === "ENOENT" || err.code === "ENOTDIR") return undefined;
      throw err;
    }
    // Never replaced here: another run may be using it, or writing it.
    if (!valid(key)) stop(`The dev key in ${file} is damaged. Delete that file and run this again.`);
    if (process.platform === "win32") return key;
    if (file === inProject) {
      // A project's folder takes files from elsewhere (a commit, a copy, another user): only a file of its own (not a
      // link to one, whose text may be public) that this user owns and alone can read is a key. The server checks too.
      const st = lstatSync(file);
      if (st.isSymbolicLink() || st.uid !== process.getuid() || st.mode & 0o077) stop(`The dev key in ${file} isn't only yours (it came with the project, or others can read it), so it opens nothing. Delete it and run this again.`);
      return key;
    }
    try {
      if (statSync(file).mode & 0o077) chmodSync(file, 0o600);
    } catch {} // not ours to change (a mount, another owner): the key still works
    return key;
  };
  const create = (file) => {
    mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
    // Written aside, then linked into place, which fails if the file exists: of several first runs at once, one
    // wins, and all of them read its whole key.
    const draft = `${file}.${process.pid}`;
    try {
      writeFileSync(draft, randomBytes(32).toString("hex") + "\n", { mode: 0o600 });
      linkSync(draft, file);
    } catch (err) {
      if (err.code !== "EEXIST") throw err;
    } finally {
      rmSync(draft, { force: true });
    }
    return saved(file) ?? stop(`The dev key isn't in ${file} after saving it. Delete that file if it's a broken link.`);
  };
  // The project's key first, as on the server: once it's there, it's the one both use.
  try {
    const key = inProject && saved(inProject);
    if (key) return key;
  } catch (err) {
    stop(`Couldn't read the dev key in ${inProject} (${err.code ?? err.message}). Check its permissions, or delete it.`);
  }
  let why = "HOME isn't set to a full path";
  if (isAbsolute(inHome)) {
    let key;
    let readable = true;
    try {
      key = saved(inHome);
    } catch (err) {
      readable = false;
      why = `${inHome} can't be read (${err.code ?? err.message})`;
    }
    if (key) return key;
    if (readable) {
      try {
        return create(inHome);
      } catch (err) {
        why = `${inHome} can't be written (${err.code ?? err.message})`;
      }
    }
  }
  if (!inProject) stop(`Couldn't save a dev key: ${why}.`);
  // A monorepo's root runs no server of its own: a key here would be read by none (each app reads its own folder).
  if (isWorkspaceRoot(root)) stop(`Couldn't save a dev key: ${why}. ${shown(root)} is a monorepo root: run this in the app's folder, where its dev server runs, to keep the key there.`);
  try {
    // A key in the project must never be committed, even where init didn't write the .gitignore.
    mkdirSync(dirname(inProject), { recursive: true, mode: 0o700 });
    const ignore = join(dirname(inProject), ".gitignore");
    const ignored = existsSync(ignore) ? readFileSync(ignore, "utf8") : "";
    if (!/^(dev-key\*?|\*)$/m.test(ignored)) appendFileSync(ignore, `${ignored && !ignored.endsWith("\n") ? "\n" : ""}dev-key*\n`);
    const key = create(inProject);
    console.error(`Saved this project's dev key in ${shown(inProject)}: ${why}. Your dev server reads it there when it runs in ${root === process.cwd() ? "this folder" : shown(root)} (npm run dev does).`);
    return key;
  } catch (err) {
    stop(`Couldn't save a dev key: ${why}, and ${inProject} can't be written either (${err.code ?? err.message}).`);
  }
}

/**
 * `link` and `events`: talk to the dev routes of a running dev server (`uiCallingHandler(ui, { dev: true })`,
 * which `init` sets up for `next dev`), so you can click through a screen without an agent.
 */
async function devCommand(which) {
  // Where the app runs: --url, else ui-calling.json's devUrl (init writes it), else the framework's default port.
  const fallback = config?.devUrl ?? `http://localhost:${config?.framework === "vite" || config?.framework === "react-router" ? 5173 : 3000}`;
  const from = flag("--url") ? "--url" : config?.devUrl ? `devUrl in ${CONFIG_FILE}` : "the default";
  // --url can be the app (http://localhost:3100) or its API (http://localhost:3100/api/ui).
  const given = new URL(flag("--url", fallback));
  const base = (given.pathname === "/" ? `${given.origin}/api/ui` : given.href).replace(/\/$/, "");
  const subject = flag("--subject", "dev-user");
  // Your agent's conversation, so the screen's events reach it (default: a conversation of its own, dev:<subject>).
  const conversationId = flag("--conversation", `dev:${subject}`);
  if (!LOCAL.includes(given.hostname)) {
    console.error(`The dev routes answer on localhost only, and ${given.origin} (from ${from}) isn't. Pass --url http://localhost:<port>, where your dev server listens.`);
    process.exit(1);
  }
  const key = devKey();
  const reach = async (path, init) => {
    // A redirect within the dev server (a trailing slash) is followed by hand: fetch would take the key along to
    // any other site it points at.
    let at = base + path;
    let res = null;
    for (let hops = 0; hops < 5; hops++) {
      res = await fetch(at, { ...init, redirect: "manual", headers: { ...init?.headers, "X-UI-Calling-Dev-Key": key } }).catch(() => null);
      const to = res && res.status >= 300 && res.status < 400 && res.headers.get("location");
      if (!to || !URL.canParse(to, at) || new URL(to, at).origin !== given.origin) break;
      at = new URL(to, at).href;
    }
    if (!res) {
      console.error(`Couldn't reach ${base} (from ${from}). Start your dev server, or pass --url http://localhost:<port>; to remember it, set "devUrl" in ${CONFIG_FILE}.`);
      process.exit(1);
    }
    if (res.status >= 300 && res.status < 400) {
      console.error(`${at} redirects to ${res.headers.get("location")}. The screens' API has to answer there itself: leave ${new URL(base).pathname} out of redirects (a login, a canonical address).`);
      process.exit(1);
    }
    if (res.status === 403) {
      const { error } = await res.clone().json().catch(() => ({}));
      if (error === "dev_key_required") {
        // The key this run was given, if any: then it's the server that lacks it.
        console.error(`Your dev server doesn't have this run's dev key: it reads another one, or none (it runs in a container, as another user or in another folder, it has UI_CALLING_DEV_KEY set, or the .ui-calling/dev-key where it runs isn't only yours). ${sameKeyOnBoth(process.env.UI_CALLING_DEV_KEY?.trim() || undefined)}`);
        process.exit(1);
      }
    }
    if (res.status === 404 && !path.startsWith("/dev/links")) {
      console.error(`${base}${path} isn't there. The dev routes need uiCallingHandler(ui, { dev: true }) in development (init sets this up for Next.js, Vite and React Router).`);
      process.exit(1);
    }
    return res;
  };
  if (which === "events") {
    // Same clock as your agent: the runtime's timeZone, unless --time-zone asks for another.
    // Tab switches (left, returned) are noise to an agent, which usually filters them: --all shows them too.
    const tz = flag("--time-zone");
    const query = new URLSearchParams({ ...(tz ? { timeZone: tz } : {}), ...(rest.includes("--all") ? {} : { hide: "left,returned" }) });
    const res = await reach(`/dev/events/${encodeURIComponent(conversationId)}?${query}`);
    process.stdout.write((await res.text()) + "\n");
    return;
  }
  const [surface, ...pairs] = names;
  if (!surface) {
    console.error("Usage: ui-calling link <surface> [key=value...] [--subject id] [--conversation id] [--locale es] [--url http://localhost:3000]");
    process.exit(1);
  }
  // key=value pairs become the tool input. Values that read as JSON keep their type: numbers, true/false, and
  // arrays or objects (faulty='["door_seal"]'); anything else is a string.
  const asValue = (value) => {
    if (/^(-?\d+(\.\d+)?|true|false|null)$/.test(value) || /^[[{"]/.test(value)) {
      try {
        return JSON.parse(value);
      } catch {
        console.error(`Couldn't read ${value} as JSON. Quote it for your shell: key='["a","b"]'`);
        process.exit(1);
      }
    }
    return value;
  };
  const input = Object.fromEntries(
    pairs.map((p) => {
      const [k, ...v] = p.split("=");
      return [k, asValue(v.join("="))];
    }),
  );
  // --state and --fail (UIC-165): the screen's other states, forced by the runtime on this link only.
  for (const name of ["--state", "--fail"]) {
    const at = rest.indexOf(name);
    if (at !== -1 && (rest[at + 1] === undefined || rest[at + 1].startsWith("--"))) {
      console.error(`${name} needs a value: ${name === "--state" ? "--state expired or --state completed" : "--fail <reason> or --fail <event>:<reason>"}.`);
      process.exit(1);
    }
  }
  const state = flag("--state");
  const failArg = flag("--fail");
  if ((rest.includes("--retryable") || rest.includes("--refused")) && !failArg) {
    console.error("--retryable and --refused go with --fail <reason> or --fail <event>:<reason>.");
    process.exit(1);
  }
  if (rest.includes("--retryable") && rest.includes("--refused")) {
    console.error("--retryable or --refused, not both: a refusal (slot taken, wrong code) doesn't work on a second try.");
    process.exit(1);
  }
  const fail = failArg && (() => {
    const at = failArg.lastIndexOf(":");
    return {
      ...(at > 0 ? { event: failArg.slice(0, at).replaceAll("-", "_") } : {}),
      reason: at > 0 ? failArg.slice(at + 1) : failArg,
      ...(rest.includes("--retryable") ? { retryable: true } : {}),
      ...(rest.includes("--refused") ? { refused: true } : {}),
    };
  })();
  const res = await reach("/dev/links", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ surface: surface.replaceAll("-", "_"), input, subject, conversationId, locale: flag("--locale"), ...(state ? { state } : {}), ...(fail ? { fail } : {}) }),
  });
  const json = await res.json().catch(() => ({ message: `${base}/dev/links isn't there. The dev routes need uiCallingHandler(ui, { dev: true }) in development (init sets this up for Next.js, Vite and React Router).` }));
  if (!res.ok) {
    if (json.error === "invalid_payload" && Array.isArray(json.fields)) {
      // Say what the contract takes, so the next try works: link shift-picker id=<string>.
      const usage = json.fields.map((f) => (f.required ? `${f.name}=<${f.type}>` : `[${f.name}=<${f.type}>]`)).join(" ");
      console.error(`${json.message}\n\nThis screen takes: npx ui-calling link ${surface}${usage ? ` ${usage}` : ""}`);
    } else if (json.error === "unexpected") {
      // Not a refusal: the server failed. The cause is only in its log (the runtime never sends raw errors out).
      const db = raw?.store === "postgres" ? " With the Postgres store, the usual cause is a database that isn't reachable: check DATABASE_URL." : "";
      console.error(`The server failed opening the screen. The cause is in your dev server's log ("[ui-calling] unexpected error").${db}`);
    } else if (json.error && json.error !== "unknown_surface" && res.status === 422) {
      // A refusal from resolve: say which. Only a refusal about the account gets the linking hint; anything else
      // (an order that isn't theirs, a closed shift) is about the input.
      console.error(`The screen refused subject "${subject}": ${json.error}: ${json.message}`);
      if (/link|account|customer|identity|unknown_user/i.test(`${json.error}`)) {
        console.error(`In development, give "${subject}" a test account at startup (with the link-account block: identity.link("${subject}", "<customer id>"), or your own table of subject → customer), or pass --subject <a linked subject>.`);
      } else console.error(`That's your resolve refusing this input for "${subject}". Check the IDs you passed, or pass --subject for another test user.`);
    } else console.error(json.message ?? json.error ?? `HTTP ${res.status}`);
    process.exit(1);
  }
  // The link's address comes from the app's baseUrl. When both are on this machine but on different ports (the dev
  // server took another one), print the link on the one that answered: that's the one that opens.
  const linkUrl = new URL(json.url);
  const answered = new URL(base);
  const local = (u) => LOCAL.includes(u.hostname);
  const moved = linkUrl.origin !== answered.origin && local(linkUrl) && local(answered);
  console.log(moved ? `${answered.origin}${linkUrl.pathname}` : json.url);
  // What the agent is told the screen will show: your summarize() for the data it opens with.
  const seen = (() => {
    try {
      return JSON.parse(json.toolResult ?? "{}").what_they_will_see;
    } catch {}
  })();
  if (seen) console.log(`\nThe agent reads: ${seen}`);
  if (state || fail) {
    // A server from before UIC-165 makes a plain link and ignores the rest: say so rather than let it pass for one.
    if (!json.forced) console.log(`\nYour dev server ignored ${state ? "--state" : "--fail"}: this link is a plain one. Update @ui-calling/server and @ui-calling/core.`);
    else {
      if (state) console.log(`\nForced: this link opens ${state === "expired" ? "past its expiry" : "as already done"} (--state ${state}).`);
      if (fail) {
        const how = [fail.retryable ? "retryable" : "", fail.refused ? "a refusal" : ""].filter(Boolean).join(", ");
        console.log(`\nForced: on this link, ${fail.event ? `the ${fail.event} handler` : "resolve"} fails with ${fail.reason}${how ? ` (${how})` : ""}, without running your code. Development only.`);
      }
    }
  }
  // The language the screen opened in (UIC-164): without --locale it's defaultLocale in ui.ts, which a Spanish project
  // may not have set. An older server doesn't say: print nothing then.
  if (typeof json.locale === "string") {
    const other = json.locale.split("-")[0] === "en" ? "es" : "en";
    // Where it comes from, as far as ui.ts tells: it may set it through an expression (only a literal can be read), not
    // set it at all (one from before init wrote it: English), or say another than the server answered with (a dev
    // server that wasn't restarted, or --url pointing at another app).
    const file = config?.runtime && existsSync(config.runtime) ? readFileSync(config.runtime, "utf8") : undefined;
    const literal = file?.match(SETTINGS["--locale"][1])?.[3];
    const why =
      file === undefined ? "the runtime's defaultLocale"
      : !/\bdefaultLocale\s*:/.test(file) ? (json.locale === "en" ? `${raw.runtime} sets no defaultLocale, so the runtime's English; add defaultLocale: "${other}" to createUiCalling there` : "the server's defaultLocale")
      : literal !== undefined && literal !== json.locale ? `the server's defaultLocale, though ${raw.runtime} says ${literal}: restart your dev server?`
      : `defaultLocale in ${raw.runtime}`;
    if (flag("--locale")) console.log(`\nOpens in ${json.locale} (--locale).`);
    else console.log(`\nOpens in ${json.locale} (${why})${why.includes("add defaultLocale") ? "." : `; --locale ${other} for another.`}`);
  }
  if (moved) {
    console.log(`\nNote: your app's baseUrl is ${linkUrl.origin}, but the dev server answered at ${answered.origin}. Links your agent sends will point at ${linkUrl.origin}: set PUBLIC_URL=${answered.origin}, or devUrl in ${CONFIG_FILE} and baseUrl in ui.ts.`);
  } else if (linkUrl.origin !== answered.origin && !local(linkUrl)) {
    // A tunnel (PUBLIC_URL): the link is meant to point elsewhere. Say where it was opened.
    console.log(`\nNote: this link points at ${linkUrl.origin} (PUBLIC_URL); your dev server answered at ${answered.origin}.`);
  }
  const again = [conversationId !== `dev:${subject}` ? `--conversation ${conversationId}` : subject !== "dev-user" ? `--subject ${subject}` : ""].filter(Boolean).join(" ");
  console.log(`\nOpened for subject "${subject}" in conversation "${conversationId}". What the agent reads back: npx ui-calling events${again ? ` ${again}` : ""}`);
}

/**
 * The guide and recipes link to repo files by relative path, which works in the repo but goes nowhere from the
 * CLI: print them as GitHub links instead. A link to another recipe (x.md) becomes the command that prints it.
 */
function repoLinks(md, from = "packages/cli/recipes") {
  return md
    .replace(/\]\((\.\.\/[^)#]+)\)/g, (_, rel) => `](https://github.com/pausanchez/ui-calling/blob/main/${posix.normalize(posix.join(from, rel))})`)
    .replace(/\[([^\]]+)\]\(([a-z-]+)\.md\)/g, (_, text, name) => `${text} (npx ui-calling guide ${name})`);
}

// `<command> --help` shows that command's usage instead of running it.
switch (rest.includes("--help") || rest.includes("-h") ? "help" : cmd) {
  case "version":
  case "--version":
  case "-v":
    console.log(JSON.parse(readFileSync(join(pkgDir, "package.json"), "utf8")).version);
    break;
  case "init":
    init();
    break;
  case "list":
    console.log("Blocks: finished screens (contract, screen, server)");
    for (const [name, b] of Object.entries(registry.blocks)) console.log(`  ${name.padEnd(18)} ${b.description}`);
    console.log("\nParts: pieces to build screens from, copied into <dir>/parts/");
    for (const [name, p] of Object.entries(registry.parts)) console.log(`  ${name.padEnd(18)} ${p.description}`);
    console.log("\nAdd either with: npx ui-calling add <name>");
    break;
  case "tokens":
    copy(registry.tokens);
    console.log(`\nImport it after Tailwind in your CSS:\n  @import "tailwindcss";\n  @import "./components/ui-calling/tokens.css";`);
    break;
  case "add": {
    if (!names.length) {
      console.error("Usage: ui-calling add <block or part...> [--dir path] [--server-dir path] [--force] [--no-install]");
      process.exit(1);
    }
    refuseWorkspaceRoot("add");
    const deps = new Set();
    const unregistered = [];
    let wroteServer = false;
    for (const name of names) {
      if (registry.parts[name]) {
        console.log(`Adding part ${name}`);
        addPart(name).dependencies.forEach((d) => deps.add(d));
        continue;
      }
      const block = registry.blocks[name];
      if (!block) {
        console.error(`Unknown block or part "${name}". Run "ui-calling list".`);
        process.exit(1);
      }
      // Its identity helper (sqliteIdentity) keeps account links in SQLite: on the Postgres store it has no store.db.
      if (raw?.store === "postgres" && (block.dependencies ?? []).includes("@ui-calling/sqlite")) {
        console.error(
          `${name} keeps its data with sqliteIdentity, which needs the SQLite store, and this project uses Postgres. ` +
            `Keep account links and codes in your own tables instead: npx ui-calling guide link-account shows what to store.`,
        );
        process.exit(1);
      }
      console.log(`Adding block ${name}`);
      block.files.forEach(copy);
      block.dependencies.forEach((d) => deps.add(d));
      if (!block.server) continue;
      // Blocks import init's store from the registry (so the repo typechecks them); in your project it's ui-calling/store.ts.
      const libDir = config?.runtime ? dirname(config.runtime) : outDir;
      const storeFile = join(libDir, "store.ts");
      // Support files (e.g. identity.ts) go next to store.ts, for the whole app to import: written once, like the server file.
      const support = (block.support ?? []).map((rel) => ({ rel, target: join(libDir, basename(rel)) }));
      for (const { rel, target } of support) {
        if (existsSync(target) && !replace) console.log(`  keep   ${shown(target)} (yours now; --replace writes the block's again)`);
        else writeOver(target, readFileSync(join(registryDir, rel), "utf8").replaceAll(`"../../../templates/init/store"`, `"${importPath(target, storeFile)}"`));
      }
      // The server file is where your data comes from: written once, never overwritten, even with --force (--replace does).
      const serverFile = join(serverDir, basename(block.server));
      const contract = block.files.find((f) => f.endsWith(".surface.ts"));
      if (existsSync(serverFile) && !replace) console.log(`  keep   ${shown(serverFile)} (your data code; --replace writes the example again)`);
      else {
        let s = readFileSync(join(registryDir, block.server), "utf8")
          .replaceAll(`"./${basename(contract, ".ts")}"`, `"${importPath(serverFile, join(outDir, basename(contract)))}"`)
          .replaceAll(`"../../../templates/init/store"`, `"${importPath(serverFile, storeFile)}"`);
        for (const { rel, target } of support) s = s.replaceAll(`"./${basename(rel, ".ts")}"`, `"${importPath(serverFile, target)}"`);
        // A block that books (appointment) takes each time once with drafts.claim, in the project's store.ts. Only when
        // its server file is written: one you kept doesn't call it.
        if (s.includes("drafts.claim(")) ensureDraftsClaim(storeFile, name, deps);
        wroteServer = writeOver(serverFile, s);
      }
      const screenFile = join(outDir, basename(block.files.find((f) => f.endsWith(".tsx"))));
      // --identifier: what users type to be found (link-account). The screen is registered with it.
      const identifier = flag("--identifier");
      const kinds = block.options?.identifier;
      if (identifier && !kinds?.includes(identifier)) {
        console.error(kinds ? `--identifier is ${kinds.join(", ")}, not "${identifier}".` : `${name} has no --identifier.`);
        process.exit(1);
      }
      if (!registerSurface(block.register, serverFile, screenFile, identifier && identifier !== "email" ? ` identifier="${identifier}"` : "")) unregistered.push(block);
    }
    // Only what the app lacks (UIC-191), installed the way init installs it. The app is the package the files went
    // into (--dir from a monorepo's root reaches into one). The copied files import these, so like init it wants them
    // in the app's package.json: a copy something else hoisted can be another major (zod 3 for core's zod 4), and goes
    // when that goes. Listed by the workspace root above is fine too: that's how a monorepo shares them.
    let appDir = resolve(outDir);
    while (!existsSync(join(appDir, "package.json")) && appDir !== dirname(appDir)) appDir = dirname(appDir);
    const readPkg = (dir) => {
      try {
        return JSON.parse(readFileSync(join(dir, "package.json"), "utf8"));
      } catch {
        return null;
      }
    };
    const appPkg = existsSync(join(appDir, "package.json")) ? readPkg(appDir) : null;
    const lists = (p, d) => Boolean(p?.dependencies?.[d] || p?.devDependencies?.[d] || p?.peerDependencies?.[d]);
    const byWorkspaceRoot = (d) => {
      for (let dir = dirname(appDir); dir !== dirname(dir); dir = dirname(dir)) {
        const up = existsSync(join(dir, "package.json")) ? readPkg(dir) : null;
        // The first workspace up decides, as in packageManager.
        if (up?.workspaces || existsSync(join(dir, "pnpm-workspace.yaml"))) return lists(up, d);
      }
      return false;
    };
    const missing = [...deps].filter((d) => !lists(appPkg, d) && !byWorkspaceRoot(d));
    let failedInstall = null;
    if (missing.length) {
      const { manager, pm } = installCommand(appDir, appPkg ?? {});
      // Run from another folder (--dir into an app), a command printed to copy says where it goes.
      const where = appPkg && appDir !== process.cwd() ? `cd ${shown(appDir)} && ` : "";
      const notInstalling = appPkg ? notInstallingReason(appDir) : "there's no package.json above the files to add them to";
      if (notInstalling !== null) {
        if (notInstalling) console.log(`\nNot installing: ${notInstalling}.`);
        console.log(`${notInstalling ? "" : "\n"}Install the missing dependencies: ${where}${pm} ${missing.join(" ")}`);
      } else {
        const result = runInstalls(appDir, pm, [missing]);
        if (result.failed.length) failedInstall = { manager, ...result, failed: result.failed.map((c) => `${where}${c}`) };
        else console.log(`\nInstalled ${missing.join(", ")} with ${manager}${where ? ` in ${shown(appDir)}` : ""}.`);
      }
    }
    if (unregistered.length || wroteServer) console.log("");
    for (const { register: r } of unregistered) {
      console.log(`Register it: createUiCalling({ surfaces: [${r.impl}, ...] }), and render <${r.component} /> for "${r.surface}" on your surface route.`);
    }
    if (wroteServer) console.log(`Then load real data in the .server.ts file: it ships with an example so the screen renders.`);
    if (failedInstall) {
      // The files are written; only the install is left. Said last, on stderr, with an exit code a script or agent sees.
      console.error(`\nThe install failed: ${whyInstallFailed(failedInstall.manager, failedInstall.managerMissing)}. Run it yourself:\n${failedInstall.failed.map((c) => `  ${c}`).join("\n")}`);
      process.exitCode = 1;
    }
    break;
  }
  case "new":
    refuseWorkspaceRoot("new");
    if (names.length !== 1) {
      console.error("Usage: ui-calling new <name> [--template surface|steps] [--dir path] [--server-dir path] [--force]");
      process.exit(1);
    }
    newSurface(names[0]);
    break;
  case "whatsapp": {
    const { whatsapp } = await import("./whatsapp.mjs");
    await whatsapp(names[0], { flag, devCommand: passThrough, defaultPort: config?.devUrl ? new URL(config.devUrl).port || "80" : config?.framework === "vite" || config?.framework === "react-router" ? "5173" : "3000" });
    break;
  }
  case "link":
  case "events":
    await devCommand(cmd);
    break;
  case "guide": {
    // Piped into `head`: stop quietly once the reader has had enough.
    process.stdout.on("error", (err) => {
      if (err.code === "EPIPE") process.exit(0);
      throw err;
    });
    // `guide` is the whole guide; `guide recipes` lists the recipes; `guide <recipe>` prints one.
    // `guide toc` / `guide <recipe> toc` list sections; `guide <section>` / `guide <recipe> <section>` print one, so a
    // coding agent can read what it needs in one go (the guide is ~150 KB, the voice recipe ~50 KB).
    const recipesDir = join(pkgDir, "recipes");
    const recipes = readdirSync(recipesDir).filter((f) => f.endsWith(".md") && f !== "README.md").map((f) => f.slice(0, -3));
    const [topic, sub] = names;
    const guide = repoLinks(readFileSync(join(pkgDir, "GUIDE.md"), "utf8"), "packages/cli");
    const slug = (title) => title.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "");
    // A document's sections by their ## heading; a ### heading works too (guide vite), printing just that part.
    const cut = (md, level) =>
      md.split(new RegExp(`^(?=#{${level}} )`, "m")).flatMap((text) => {
        const title = text.match(new RegExp(`^#{${level}} (.*)`))?.[1].replace(/`/g, "");
        return title ? [{ title, slug: slug(title), text: level === 3 ? text.split(/^(?=## )/m)[0] : text }] : [];
      });
    // The whole slug, then its start (`what-went`), then words of it in a row anywhere (`went-wrong`, or one word).
    const find = (parts, word) => {
      const words = word.split("-").filter(Boolean);
      const at = (slug) => {
        const s = slug.split("-");
        for (let i = 0; i + words.length <= s.length; i++) if (words.every((w, j) => s[i + j] === w)) return i;
        return -1;
      };
      return parts.find((x) => x.slug === word) ?? (words.length ? parts.find((x) => at(x.slug) === 0) ?? parts.find((x) => at(x.slug) > 0) : undefined);
    };
    const kb = (text) => `${Math.max(1, Math.round(Buffer.byteLength(text) / 1024))} KB`;
    const toc = (parts, cmd) => {
      for (const x of parts) console.log(`  ${x.slug.padEnd(38)} ${x.title}  (${kb(x.text)})`);
      console.log(`\nPrint one: ${cmd} <section> (one word of it, or its start, is enough)`);
    };
    // A long document starts with its contents, so a reader that gets it cut off knows how to fetch the rest.
    const withContents = (md, parts, cmd) =>
      Buffer.byteLength(md) < 24 * 1024
        ? md
        : `<!-- ${kb(md)}. Sections: ${parts.map((x) => `${x.slug} (${kb(x.text)})`).join(", ")}. Print one: ${cmd} <section> -->\n\n${md}`;
    const sections = cut(guide, 2);
    const parts = [...sections, ...cut(guide, 3)];
    const fail = (what) => {
      console.error(what);
      process.exit(1);
    };
    // Only a recipe takes a second word: anything else would be silently ignored, and an agent would read the wrong part.
    if (sub && !recipes.includes(topic)) fail(`"guide ${topic}" takes no second word ("${sub}"). A section is one word: npx ui-calling guide ${sub}, or see npx ui-calling guide toc.`);
    if (!topic) process.stdout.write(withContents(guide, sections, "npx ui-calling guide"));
    else if (topic === "toc") {
      console.log("Sections (npx ui-calling guide <section>, or one word of it, e.g. guide agent):\n");
      for (const x of sections) console.log(`  ${x.slug.padEnd(38)} ${x.title}  (${kb(x.text)})`);
      console.log(`\nRecipes (npx ui-calling guide <recipe>; guide <recipe> toc lists its sections): ${recipes.join(", ")}`);
    } else if (topic === "recipes") process.stdout.write(repoLinks(readFileSync(join(recipesDir, "README.md"), "utf8")));
    else if (recipes.includes(topic)) {
      const recipe = repoLinks(readFileSync(join(recipesDir, `${topic}.md`), "utf8"));
      const own = cut(recipe, 2);
      const cmd = `npx ui-calling guide ${topic}`;
      if (!sub) process.stdout.write(withContents(recipe, own, cmd));
      else if (sub === "toc") {
        console.log(`Sections of ${topic} (${kb(recipe)}):\n`);
        toc(own, cmd);
      } else {
        const one = find([...own, ...cut(recipe, 3)], sub.toLowerCase());
        if (one) process.stdout.write(one.text);
        else fail(`No section "${sub}" in ${topic}. See ${cmd} toc.`);
      }
    } else {
      const section = find(parts, topic.toLowerCase());
      if (section) process.stdout.write(section.text);
      else fail(`No section or recipe "${topic}". See npx ui-calling guide toc.`);
    }
    break;
  }
  default: {
    const help = `ui-calling <command>

  init              set up ui-calling in this project (detects Next.js, Vite, React Router,
                    and Express, Fastify or Koa for the API step)
                    --dir (default src/ui-calling, app/ui-calling or ui-calling), --server-dir
                    (default: the same for Next.js, server/ otherwise), --deliver button|message|sms,
                    --framework next|vite|react-router|other, --base-url (your dev address, e.g.
                    http://localhost:5173), --time-zone (default: this machine's, e.g. Europe/Madrid),
                    --locale (screens' language when the agent passes none; default: this machine's if en or es, else en),
                    --store sqlite|postgres (default: postgres if @ui-calling/postgres is installed and @ui-calling/sqlite isn't; again later, switches store.ts)
                    Installs what's missing with your package manager (from the lockfile or packageManager);
                    --no-install only prints the command. Never at a monorepo root, nor on CI unless --install.
                    Again later: --base-url, --time-zone, --locale or --deliver change only their own line of ui.ts
                    (and ui-calling.json); existing files are skipped. --force writes them again: files you changed are copied to
                    .ui-calling/backup/ first, and listed
  new <name>        scaffold a surface (contract, screen, server) and register it
                    --template steps: a screen with several steps, a saved draft and Back
                    --dir, --server-dir (default: from ui-calling.json); --force rewrites the
                    contract and screen, never the .server.ts (--replace does); changed files are
                    copied to .ui-calling/backup/ first
  add <block...>    copy ready-made blocks and register them; their .server.ts is written once,
                    never overwritten (--dir, --server-dir, --force; --replace rewrites everything,
                    server file included, to swap your own screen for the block; changed files are
                    copied to .ui-calling/backup/ first). Installs what they need and your app's
                    package.json doesn't list, like init (--no-install only prints the command).
                    link-account: --identifier email|tel|text, what users type to be found
  list              show available blocks and parts
  tokens            copy the design tokens only
  link <surface> [key=value...]
                    open a screen for a test user on your running dev server and print its link,
                    e.g. link order-return order_id=A-0987; JSON values keep their type
                    (items='["A","B"]'). The test user's subject is dev-user unless you pass
                    --subject. --locale es, --url is your app (http://localhost:3100) or its API;
                    --conversation puts the screen in your agent's conversation.
                    To try the screen's other states (development only, no code of yours):
                    --state expired|completed opens it past its expiry or already done;
                    --fail <reason> makes resolve fail with that SurfaceError code, and
                    --fail <event>:<reason> that event's handler, with a reason its contract lists
                    (--retryable: the screen offers to try again; --refused: a refusal, not an outage)
  events            print what the agent would read from that test user's screens
                    (--subject, --conversation, --url, --time-zone Europe/Madrid; --all keeps
                    the left/returned tab switches, hidden by default)
  whatsapp check    is the WhatsApp setup right? (token, where Meta delivers; --url, --webhook-path)
  whatsapp dev      tunnel + your dev server with PUBLIC_URL + point Meta's webhook there
                    (--port 3000, --webhook-path /api/whatsapp/webhook, -- your dev command)
  guide             print the guide for building surfaces (for people and coding agents)
  guide toc         list its sections and the recipes; "guide <section>" prints one section
                    (a word is enough: guide vite, guide testing), "guide <recipe>" one recipe,
                    "guide <recipe> toc" its sections, "guide <recipe> <section>" one of them
  version           print the installed version (also --version, -v)`;
    // `init --help`: only that command's lines (a command starts at two spaces of indent; its options at more).
    const lines = help.split("\n");
    const start = cmd && cmd !== "help" ? lines.findIndex((l) => l.startsWith(`  ${cmd} `) || l === `  ${cmd}`) : -1;
    if (start === -1) console.log(help);
    else {
      let end = start + 1;
      while (end < lines.length && /^ {3,}/.test(lines[end])) end++;
      // `whatsapp` and `guide` have two entries each.
      while (end < lines.length && lines[end].startsWith(`  ${cmd} `)) for (end++; end < lines.length && /^ {3,}/.test(lines[end]); end++);
      console.log(`ui-calling ${cmd}\n\n${lines.slice(start, end).join("\n")}\n\nAll commands: npx ui-calling help`);
    }
  }
}
