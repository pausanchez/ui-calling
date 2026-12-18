// Runs the CLI the way a developer (or coding agent) would, in throwaway projects, and typechecks the result.
// Layouts deliberately differ in depth: an import path that's only right by accident fails here.
import assert from "node:assert/strict";
import { execFile, execFileSync, spawn } from "node:child_process";
import { chmodSync, copyFileSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, renameSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { basename, delimiter, dirname, join, resolve } from "node:path";

const root = resolve(import.meta.dirname, "..");
const tmp = join(root, ".tmp-cli-test");
const cli = join(root, "packages/cli/bin/ui-calling.mjs");
const run = (cwd, ...args) => execFileSync("node", [cli, ...args], { cwd, stdio: "pipe" }).toString();
const fails = (cwd, ...args) => {
  try {
    run(cwd, ...args);
  } catch (e) {
    return e.stderr.toString();
  }
  assert.fail(`expected "ui-calling ${args.join(" ")}" to fail`);
};
const read = (...p) => readFileSync(join(tmp, ...p), "utf8");

/**
 * Runs the voice recipe's live-call.ts on `port`, taps its screen over HTTP at the printed link, waits for the
 * agent's words, then Ctrl+C. In its own process group, so a failure kills the script's node too, not only tsx.
 */
async function liveCall(cwd, env, port) {
  // tsx itself, not npx: Ctrl+C goes to tsx, which passes it on to the script, as in a terminal.
  const child = spawn(join(root, "node_modules/.bin/tsx"), ["-C", "ui-calling-source", "server/live-call.ts"], { cwd, env: { ...env, PORT: String(port) }, stdio: ["ignore", "pipe", "pipe"], detached: true });
  const kill = (signal) => {
    try {
      process.kill(-child.pid, signal);
    } catch {} // already gone
  };
  let out = "";
  child.stdout.on("data", (d) => (out += d));
  child.stderr.on("data", (d) => (out += d));
  const exited = new Promise((resolve) => child.on("exit", (code, signal) => resolve(code ?? signal)));
  const until = async (re, what) => {
    for (const start = Date.now(); !re.test(out); await new Promise((r) => setTimeout(r, 20))) {
      if (Date.now() - start > 30_000) {
        assert.fail(`live-call.ts: no ${what} after 30 s\n${out}`);
      }
    }
  };
  try {
    await until(/Open at 375 px: (\S+)/, "link");
    // The printed link itself: it reaches the server only when PORT and baseUrl agree.
    const link = new URL(out.match(/Open at 375 px: (\S+)/)[1]);
    assert.equal(link.port, String(port), "the link points at the port the server listens on");
    const token = link.pathname.split("/").pop();
    const lines = out.split("\n").length;
    for (const [type, payload] of [["opened"], ["confirmed", { note: "" }]]) {
      const r = await fetch(`${link.origin}/api/ui/sessions/${token}/events`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ type, payload }) });
      assert.ok(r.ok, `${type}: ${r.status}`);
    }
    await until({ test: (o) => o.split("\n").slice(lines - 1).some((l) => l.startsWith("agent: ")) }, "words about the tap");
    child.kill("SIGINT");
    const code = await Promise.race([exited, new Promise((r) => setTimeout(() => r("still running after 10 s"), 10_000))]);
    assert.equal(code, 0, `live-call.ts hangs up on Ctrl+C\n${out}`);
  } finally {
    kill("SIGKILL");
  }
}

/**
 * Runs Vite with the uiCallingApi() plugin init wrote in `cwd`, waits for the API, stops it the way `how` says, and
 * returns what it printed and the API's processes still alive (UIC-188). `group-INT`: Ctrl+C in a terminal, SIGINT
 * to Vite and everything in its process group; `group-KILL`: SIGKILL to that group (Playwright's webServer, a stuck
 * IDE); `INT`, `TERM`, `KILL`: that signal to Vite alone (kill -INT, an IDE's stop button, kill -9).
 */
async function stopVite(cwd, how, { restart = false } = {}) {
  const vite = spawn(process.execPath, [join(root, "node_modules/vite/bin/vite.js"), "--port", "0", "--clearScreen", "false"], { cwd, env: { ...process.env, NO_COLOR: "1" }, stdio: ["ignore", "pipe", "pipe"], detached: true });
  // Without colors: in CI, Vite colors its output anyway, and "Local:" comes with escape codes inside.
  let raw = "";
  vite.stdout.on("data", (d) => (raw += d));
  vite.stderr.on("data", (d) => (raw += d));
  const text = () => raw.replace(/\x1b\[[0-9;]*m/g, "");
  const exited = new Promise((resolve) => vite.on("exit", (code, signal) => resolve(code ?? signal)));
  const alive = (pid) => {
    try {
      process.kill(pid, 0);
      return true;
    } catch {
      return false;
    }
  };
  // Everything Vite started (the API and whatever runs it), while Vite is still their parent.
  const descendants = () => {
    const children = new Map();
    for (const line of execFileSync("ps", ["-A", "-o", "pid=,ppid="]).toString().trim().split("\n")) {
      const [pid, ppid] = line.trim().split(/\s+/).map(Number);
      children.set(ppid, [...(children.get(ppid) ?? []), pid]);
    }
    const all = [];
    for (let next = [vite.pid]; next.length; ) next = next.flatMap((p) => children.get(p) ?? []).filter((p) => !all.includes(p) && all.push(p));
    return all;
  };
  let pids = [];
  try {
    for (const start = Date.now(); !/API pid \d+/.test(text()) || !/Local:/.test(text()); await new Promise((r) => setTimeout(r, 50))) {
      if (Date.now() - start > 20_000) {
        pids = descendants();
        assert.fail(`vite (${how}): no API after 20 s\n${text()}`);
      }
    }
    pids = descendants();
    const server = Number(text().match(/API pid (\d+)/)[1]);
    assert.ok(pids.includes(server), `vite (${how}): the API runs under Vite`);
    if (restart) {
      // Two config changes in a row (a double save) restart Vite twice: the old API stops, then the last one starts
      // on the same port, and answers.
      for (const _ of [1, 2]) {
        writeFileSync(join(cwd, "vite.config.ts"), `${readFileSync(join(cwd, "vite.config.ts"), "utf8")}\n`);
        await new Promise((r) => setTimeout(r, 100));
      }
      for (const start = Date.now(); (text().match(/API pid \d+/g) ?? []).length < 2; await new Promise((r) => setTimeout(r, 50))) {
        if (Date.now() - start > 20_000) assert.fail(`vite (${how}): no new API after a config change\n${text()}`);
      }
      await new Promise((r) => setTimeout(r, 1_500)); // the second restart, if it waits for the first
      assert.deepEqual(pids.filter(alive), [], `vite (${how}): the old API still runs after the restart\n${text()}`);
      assert.doesNotMatch(text(), /EADDRINUSE/, `vite (${how}): a new API started before the old one let go of its port\n${text()}`);
      const port = text().match(/API pid \d+ under \d+ on (\d+)/)[1];
      assert.equal(await fetch(`http://localhost:${port}`).then((r) => r.text(), (e) => e.message), "ok", `vite (${how}): no API after the restarts\n${text()}`);
      pids = descendants();
    }
    const [, group, sig] = how.match(/^(group-)?(\w+)$/);
    process.kill(group ? -vite.pid : vite.pid, `SIG${sig}`);
    const code = await Promise.race([exited, new Promise((r) => setTimeout(() => r("still running after 10 s"), 10_000))]);
    // tsx watch waits up to 5 s for the server before it forces it.
    for (const start = Date.now(); pids.some(alive) && Date.now() - start < 7_000; ) await new Promise((r) => setTimeout(r, 50));
    await new Promise((r) => setTimeout(r, 100)); // the last lines still in the pipe
    return { out: text(), code, left: pids.filter(alive) };
  } finally {
    for (const pid of [-vite.pid, ...pids.filter(alive)]) {
      try {
        process.kill(pid, "SIGKILL");
      } catch {} // already gone
    }
  }
}

function project(name, pkg, dirs = [], files = {}) {
  const dir = join(tmp, name);
  for (const d of ["", ...dirs]) mkdirSync(join(dir, d), { recursive: true });
  writeFileSync(join(dir, "package.json"), JSON.stringify(pkg));
  for (const [f, s] of Object.entries(files)) writeFileSync(join(dir, f), s);
  return dir;
}

rmSync(tmp, { recursive: true, force: true });
// npm 11 rewrites a bin path that starts with "./" on publish, with a warning that it "was invalid and removed".
const cliPkg = JSON.parse(readFileSync(join(root, "packages/cli/package.json"), "utf8"));
for (const [name, path] of Object.entries(cliPkg.bin)) assert.ok(!path.startsWith("./"), `bin ${name}: write "${path.slice(2)}", not "${path}"`);
// A coding agent checks what it installed: `--version`, `-v` and `version` print the package's version, nothing else.
for (const v of ["--version", "-v", "version"]) assert.equal(run(root, v).trim(), cliPkg.version, `ui-calling ${v}`);
assert.match(run(root, "help"), /^  version /m);
// init asks Vite apps for hono: a major @ui-calling/server doesn't accept installs a second copy, and the generated
// API server stops typechecking (UIC-21). The CLI's list must follow the server's range.
const serverHono = JSON.parse(readFileSync(join(root, "packages/server/package.json"), "utf8")).dependencies.hono;
const cliHono = readFileSync(cli, "utf8").match(/const HONO_MIN = \[([^\]]*)\]/)[1];
assert.deepEqual(cliHono.split(",").map((v) => v.trim().replace(/"/g, "")), [...serverHono.matchAll(/\^(\S+)/g)].map((m) => m[1]), `HONO_MIN in the CLI must list the lower bounds of @ui-calling/server's hono range (${serverHono})`);
// npm test typechecks the server on hono 5 too (tsconfig.hono5.json); an unmapped subpath would quietly use hono 4.
const hono5Paths = Object.keys(JSON.parse(readFileSync(join(root, "tsconfig.hono5.json"), "utf8").replace(/^\s*\/\/.*$/gm, "")).compilerOptions.paths);
for (const f of readdirSync(join(root, "packages/server/src"))) {
  for (const [, spec] of readFileSync(join(root, "packages/server/src", f), "utf8").matchAll(/from "(hono(?:\/[^"]*)?)"/g)) {
    assert.ok(hono5Paths.includes(spec), `packages/server/src/${f} imports "${spec}": map it in tsconfig.hono5.json`);
  }
}
// FEATURES.md, the feature map agents read before a change. Its API lines list every export, runtime method and
// createUiCalling option exactly once; it links every source file and recipe; its links resolve; every capability has
// its fields in order; and every test word after test-guarantees.ts selects a check.
{
  const map = readFileSync(join(root, "FEATURES.md"), "utf8");
  // GitHub's anchors: lowercase, punctuation but `-` and `_` dropped, spaces to `-`.
  const slug = (h) => h.toLowerCase().replace(/[^\p{L}\p{N} _-]/gu, "").replace(/ /g, "-");
  const sections = map.split(/^## /m).slice(1).map((s) => ({ title: s.split("\n")[0].trim(), body: s }));
  const anchors = sections.map((s) => slug(s.title));
  assert.equal(new Set(anchors).size, anchors.length, "FEATURES.md: two capabilities with the same title");
  const FIELDS = ["Promise", "Code", "API", "Tests", "Crosses"];
  for (const { title, body } of sections) {
    const fields = [...body.matchAll(/^- \*\*(\w+):\*\* \S/gm)].map((m) => m[1]);
    assert.deepEqual(fields, FIELDS, `FEATURES.md, "${title}": the fields are ${FIELDS.join(", ")}, in that order`);
  }
  for (const [, target] of map.matchAll(/\]\(([^)\s]+)\)/g)) {
    if (target.startsWith("#")) assert.ok(anchors.includes(target.slice(1)), `FEATURES.md links to ${target}, which isn't a capability on it`);
    else if (!/^https?:/.test(target)) assert.ok(existsSync(join(root, target.split("#")[0])), `FEATURES.md links to ${target}, which doesn't exist`);
  }
  // What the API lines must hold: api.json's exports and methods, and createUiCalling's options.
  const api = JSON.parse(readFileSync(join(root, "scripts/api.json"), "utf8"));
  const runtimeSrc = readFileSync(join(root, "packages/core/src/runtime.ts"), "utf8");
  const optionsType = runtimeSrc.match(/^export type UiCallingOptions = \{\n([\s\S]*?)^\};/m);
  assert.ok(optionsType, "test-cli.mjs reads createUiCalling's options from `export type UiCallingOptions = {` in runtime.ts: update it if that moved");
  const options = [...optionsType[1].matchAll(/^  (\w+)\??[(:]/gm)].map((m) => `opts.${m[1]}`);
  const want = [...Object.entries(api).flatMap(([pkg, names]) => names.map((n) => (pkg === "createUiCalling()" ? `ui.${n}` : n))), ...options];
  const listed = sections.flatMap((s) => [...s.body.matchAll(/^- \*\*API:\*\* (.*)$/gm)]).flatMap((m) => [...m[1].matchAll(/`([^`]+)`/g)].map((c) => c[1]));
  const placeholders = new Set(["link", "ui-calling"]);
  const names = listed.filter((n) => !placeholders.has(n));
  for (const n of want) assert.equal(names.filter((x) => x === n).length, 1, `FEATURES.md lists \`${n}\` on ${names.filter((x) => x === n).length} API lines: put it on the one capability it belongs to`);
  for (const n of names) assert.ok(want.includes(n), `FEATURES.md lists \`${n}\`, which isn't in scripts/api.json or createUiCalling's options`);
  const sources = (dir) => readdirSync(join(root, dir), { withFileTypes: true }).flatMap((e) => (e.isDirectory() ? sources(join(dir, e.name)) : [join(dir, e.name)]));
  for (const pkg of readdirSync(join(root, "packages"))) {
    if (!existsSync(join(root, "packages", pkg, "src"))) continue;
    for (const f of sources(join("packages", pkg, "src"))) assert.ok(map.includes(`(${f})`), `FEATURES.md doesn't link ${f} (a bare link, no #fragment): add it to the capability it belongs to`);
  }
  for (const f of readdirSync(join(root, "packages/cli/recipes"))) {
    if (f.endsWith(".md")) assert.ok(map.includes(`(packages/cli/recipes/${f})`), `FEATURES.md doesn't link the recipe ${f}`);
  }
  const guarantees = readFileSync(join(root, "scripts/test-guarantees.ts"), "utf8");
  // Names in backticks or quotes; what a `${…}` fills in at run time can't be matched here, so it's left out.
  const checkNames = [...guarantees.matchAll(/check\((["`])((?:(?!\1).)*)\1/g)].map((m) => m[2].replace(/\$\{[^}]*\}/g, "\u0000"));
  for (const [, words] of map.matchAll(/\[test-guarantees\.ts\]\(scripts\/test-guarantees\.ts\) \(([^)]*)\)/g)) {
    for (const [, w] of words.matchAll(/`([^`]+)`/g)) assert.ok(checkNames.some((n) => n.includes(w)), `FEATURES.md: GUARANTEES_CHECK="${w}" selects no check in test-guarantees.ts`);
  }
  // The names in parentheses after a Code link are in that file, so a rename can't leave the entry behind.
  for (const [, file, names] of map.matchAll(/\]\(([^)#\s]+\.tsx?)\) \(((?:`[^`]+`(?:, )?)+)\)/g)) {
    if (file === "scripts/test-guarantees.ts") continue; // test words, checked above
    const src = readFileSync(join(root, file), "utf8");
    for (const [, n] of names.matchAll(/`([^`]+)`/g)) {
      const id = n.split(".").at(-1);
      assert.ok(new RegExp(`\\b${id}\\b`).test(src), `FEATURES.md says ${file} has \`${n}\`, which isn't in it`);
    }
  }
  console.log(`ok         FEATURES.md: ${sections.length} capabilities, ${want.length} exports, methods and options each listed once, every source file and recipe linked`);
}

// init installs what's missing (UIC-185) with the project's package manager. Every init here runs one of these
// instead of the real one: it prints what it was asked to do, in which folder, and fails when FAKE_PM_FAIL is set.
const fakePm = join(tmp, ".fake-pm");
const lastInstall = () => readFileSync(join(fakePm, "log"), "utf8").trim().split("\n").at(-1);
mkdirSync(fakePm, { recursive: true });
for (const name of ["npm", "pnpm", "yarn", "bun"]) {
  const file = join(fakePm, name);
  writeFileSync(
    file,
    `#!/usr/bin/env node\nconst args = process.argv.slice(2).join(" ");\nconsole.log("[fake ${name}] " + args);\nprocess.getBuiltinModule("node:fs").appendFileSync(${JSON.stringify(join(fakePm, "log"))}, "${name} " + args + " | " + process.cwd() + "\\n");\nif (process.env.FAKE_PM_FAIL) process.exit(1);\n`,
  );
  chmodSync(file, 0o755);
}
process.env.PATH = `${fakePm}${delimiter}${process.env.PATH}`;
// On CI init doesn't install unless --install (UIC-185): these runs act as a laptop's, and the CI case is checked below.
delete process.env.CI;
{
  const viteApp = (name, extra = {}) =>
    project(name, { scripts: { dev: "vite" }, dependencies: { react: "19", "react-dom": "19" }, devDependencies: { vite: "7", "@vitejs/plugin-react": "5", tailwindcss: "4", "@tailwindcss/vite": "4", typescript: "5" }, ...extra }, ["src"], {
      "tsconfig.json": "{}\n",
      "src/index.css": '@import "tailwindcss";\n',
    });
  // A fresh app: one install of the dependencies, in this folder. npm here because the repo around these projects is an
  // npm workspace; npm when nothing says otherwise is checked outside it, below.
  const app = viteApp("install-npm");
  const out = run(app, "init");
  assert.match(out, /\[fake npm\] install @ui-calling\/core @ui-calling\/server @ui-calling\/react @ui-calling\/sqlite zod hono@\^5 @hono\/node-server tsx\n/);
  assert.equal(lastInstall(), `npm install @ui-calling/core @ui-calling/server @ui-calling/react @ui-calling/sqlite zod hono@^5 @hono/node-server tsx | ${app}`);
  assert.doesNotMatch(out, /Next:\n {2}1\. npm install/, "nothing left to install by hand");
  assert.match(out, /Done: [^\n]*installed @ui-calling\/core/);
  // Again with everything listed: nothing to install.
  const pkg = JSON.parse(readFileSync(join(app, "package.json"), "utf8"));
  for (const d of ["@ui-calling/core", "@ui-calling/server", "@ui-calling/react", "@ui-calling/sqlite", "zod", "hono", "@hono/node-server", "tsx"]) pkg.dependencies[d] = "*";
  writeFileSync(join(app, "package.json"), JSON.stringify(pkg));
  assert.doesNotMatch(run(app, "init"), /\[fake /);

  // --no-install: today's behaviour, the command printed and nothing run.
  const printed = run(viteApp("install-no-install"), "init", "--no-install");
  assert.doesNotMatch(printed, /\[fake /);
  assert.match(printed, /Next:\n {2}1\. npm install @ui-calling\/core /);

  // The lockfile names the manager, also a workspace's at its root; packageManager too. The install runs in the app.
  const ws = project("install-pnpm-ws", { name: "root", private: true }, [], { "pnpm-workspace.yaml": "packages:\n  - apps/*\n", "pnpm-lock.yaml": "" });
  mkdirSync(join(ws, "apps"));
  const member = join(ws, "apps/web");
  renameSync(viteApp("install-pnpm-member"), member);
  assert.match(run(member, "init"), /\[fake pnpm\] add @ui-calling\/core /);
  assert.match(lastInstall(), new RegExp(`^pnpm add @ui-calling/core .* \\| ${member}$`), "in the app, not the workspace root");
  assert.match(run(viteApp("install-yarn", { packageManager: "yarn@4.5.0" }), "init"), /\[fake yarn\] add @ui-calling\/core /);
  assert.match(run(viteApp("install-bun", {}), "init"), /\[fake npm\] install /);
  writeFileSync(join(tmp, "install-bun", "bun.lock"), "");
  assert.match(run(join(tmp, "install-bun"), "init"), /\[fake bun\] add @ui-calling\/core /);

  // The manager fails (no network): the command to run by hand, and an exit code that says it.
  let failed;
  try {
    execFileSync("node", [cli, "init"], { cwd: viteApp("install-fails"), stdio: "pipe", env: { ...process.env, FAKE_PM_FAIL: "1" } });
  } catch (e) {
    failed = e;
  }
  assert.ok(failed, "init exits with an error when the install fails");
  assert.notEqual(failed.status, 0);
  assert.match(failed.stderr.toString(), /The install failed[^\n]*\n\s*npm install @ui-calling\/core /);
  assert.ok(existsSync(join(tmp, "install-fails", "ui-calling.json")), "the files are written before the install");

  // A pnpm monorepo whose root has vite too (an app at the root): the member still installs with pnpm, in its folder.
  const viteRoot = project("install-pnpm-vite-root", { private: true, devDependencies: { vite: "7" } }, ["apps"], { "pnpm-workspace.yaml": "packages:\n  - apps/*\n" });
  const viteMember = join(viteRoot, "apps/web");
  renameSync(viteApp("install-pnpm-vite-member"), viteMember);
  run(viteMember, "init");
  assert.match(lastInstall(), new RegExp(`^pnpm add @ui-calling/core .* \\| ${viteMember}$`));
  // That root is the app: pnpm refuses to add to a workspace root without -w, Yarn 1 without -W.
  writeFileSync(join(viteRoot, "pnpm-lock.yaml"), "");
  writeFileSync(join(viteRoot, "package.json"), JSON.stringify({ private: true, scripts: { dev: "vite" }, devDependencies: { vite: "7", "@vitejs/plugin-react": "5", tailwindcss: "4", "@tailwindcss/vite": "4" } }));
  assert.match(run(viteRoot, "init"), /\[fake pnpm\] add -w @ui-calling\/core /);
  const yarnRoot = viteApp("install-yarn-root", { workspaces: ["packages/*"] });
  writeFileSync(join(yarnRoot, "yarn.lock"), "");
  assert.match(run(yarnRoot, "init"), /\[fake yarn\] add -W @ui-calling\/core /);
  writeFileSync(join(yarnRoot, ".yarnrc.yml"), "nodeLinker: node-modules\n");
  assert.match(run(yarnRoot, "init"), /\[fake yarn\] add @ui-calling\/core /, "Yarn 2+ has no -W");

  // On CI (a pipeline that ran init before this changed nothing in package.json): printed, unless --install.
  const onCi = (dir, ...args) => execFileSync("node", [cli, "init", ...args], { cwd: dir, stdio: "pipe", env: { ...process.env, CI: "true" } }).toString();
  const ciOut = onCi(viteApp("install-ci"));
  assert.doesNotMatch(ciOut, /\[fake /);
  assert.match(ciOut, /Not installing: CI is set \(--install installs anyway\)\.[\s\S]*Next:\n {2}1\. npm install @ui-calling\/core /);
  assert.match(onCi(viteApp("install-ci-forced"), "--install"), /\[fake npm\] install @ui-calling\/core /);

  // The lockfile names a manager this machine doesn't have: said so, not "offline".
  let missingPm;
  const noPm = viteApp("install-no-pnpm");
  writeFileSync(join(noPm, "pnpm-lock.yaml"), "");
  try {
    execFileSync(process.execPath, [cli, "init"], { cwd: noPm, stdio: "pipe", env: { ...process.env, PATH: join(tmp, "install-no-pnpm", "src") } });
  } catch (e) {
    missingPm = e;
  }
  assert.equal(missingPm?.status, 1);
  assert.match(missingPm.stderr.toString(), /pnpm isn't installed here \(corepack enable, or install it\)\. Run it yourself[^\n]*\n {2}pnpm add @ui-calling\/core /);

  // Outside any workspace and lockfile: the manager running the command (pnpm dlx), else npm.
  const alone = mkdtempSync(join(tmpdir(), "ui-calling-install-"));
  try {
    writeFileSync(join(alone, "package.json"), JSON.stringify({ devDependencies: { vite: "7" } }));
    const outside = (agent) => execFileSync("node", [cli, "init", "--force"], { cwd: alone, stdio: "pipe", env: { ...process.env, npm_config_user_agent: agent } }).toString();
    assert.match(outside("pnpm/9.12.0 npm/? node/v24.6.0 darwin arm64"), /\[fake pnpm\] add @ui-calling\/core /);
    assert.match(outside(""), /\[fake npm\] install @ui-calling\/core /);
  } finally {
    rmSync(alone, { recursive: true, force: true });
  }
  // Out of the repo, where nothing up the folders provides anything.
  const away = mkdtempSync(join(tmpdir(), "ui-calling-install-"));
  const npmAgent = { ...process.env, npm_config_user_agent: "npm/11.0.0 node/v24.6.0 darwin arm64" };
  const initAway = (dir, args = [], env = {}) => execFileSync("node", [cli, "init", ...args], { cwd: dir, stdio: "pipe", env: { ...npmAgent, ...env } }).toString();
  try {
    // A lockfile in a folder that isn't a workspace (the repo this app was created in, a stray one in ~): not the app's.
    writeFileSync(join(away, "yarn.lock"), "");
    const nested = join(away, "examples", "app");
    mkdirSync(join(nested, "src"), { recursive: true });
    writeFileSync(join(nested, "package.json"), JSON.stringify({ scripts: { dev: "vite" }, devDependencies: { vite: "7" } }));
    writeFileSync(join(nested, "src/index.css"), ":root {}\n");
    assert.match(initAway(nested, ["--no-install"]), /Next:\n {2}1\. npm install @ui-calling\/core [^\n]*\btailwindcss @tailwindcss\/vite\b/);
    // That init set Tailwind up and installed nothing: again, the install still has Tailwind (the CSS imports it now).
    assert.match(initAway(nested), /\[fake npm\] install [^\n]*\btailwindcss @tailwindcss\/vite\b/);
    // A root above with Tailwind 3 only: the app still gets the v4 plugin, the one thing found nowhere.
    const v3 = join(away, "v3");
    mkdirSync(join(v3, "node_modules", "tailwindcss"), { recursive: true });
    writeFileSync(join(v3, "node_modules", "tailwindcss", "package.json"), JSON.stringify({ name: "tailwindcss", version: "3.4.0" }));
    const v3app = join(v3, "app");
    mkdirSync(join(v3app, "src"), { recursive: true });
    writeFileSync(join(v3app, "package.json"), JSON.stringify({ scripts: { dev: "vite" }, devDependencies: { vite: "7" } }));
    writeFileSync(join(v3app, "src/index.css"), '@import "tailwindcss";\n');
    assert.match(initAway(v3app), /\[fake npm\] install [^\n]* @tailwindcss\/vite\n/);
    // After a failed install, the next one (the types) isn't tried: both are left to run by hand.
    const typed = join(away, "typed");
    mkdirSync(typed);
    writeFileSync(join(typed, "package.json"), JSON.stringify({ type: "module" }));
    writeFileSync(join(typed, "tsconfig.json"), "{}\n");
    const before = readFileSync(join(fakePm, "log"), "utf8").split("\n").length;
    let typedFail;
    try {
      initAway(typed, ["--framework", "other"], { FAKE_PM_FAIL: "1" });
    } catch (e) {
      typedFail = e;
    }
    assert.equal(typedFail?.status, 1);
    assert.equal(readFileSync(join(fakePm, "log"), "utf8").split("\n").length, before + 1, "one install tried");
    assert.match(typedFail.stderr.toString(), /\n {2}npm install @ui-calling\/core [^\n]*\n {2}npm install -D @types\/node @types\/react @types\/react-dom\n/);
    // Postgres: pg with the dependencies, its types with the development ones.
    const pgAway = join(away, "pg");
    mkdirSync(pgAway);
    writeFileSync(join(pgAway, "package.json"), JSON.stringify({ type: "module" }));
    assert.match(initAway(pgAway, ["--framework", "other", "--store", "postgres"]), /\[fake npm\] install [^\n]* pg zod\n[\s\S]*\[fake npm\] install -D @types\/pg\n/);
  } finally {
    rmSync(away, { recursive: true, force: true });
  }

  // A monorepo root that init was forced into: not the app's package, so nothing is installed there.
  const forcedRoot = project("install-forced-root", { private: true, workspaces: ["apps/*"], devDependencies: { typescript: "5" } }, [], { "tsconfig.json": "{}\n" });
  const forcedOut = run(forcedRoot, "init", "--force", "--framework", "other");
  assert.doesNotMatch(forcedOut, /\[fake /);
  assert.match(forcedOut, /a monorepo root[^\n]*install them yourself/);
  assert.match(forcedOut, /npm install @ui-calling\/core /);
  // A forced pnpm root: the printed command is for the app's folder, so no -w.
  const forcedPnpm = project("install-forced-pnpm-root", { private: true }, [], { "pnpm-workspace.yaml": "packages:\n  - apps/*\n", "pnpm-lock.yaml": "" });
  assert.match(run(forcedPnpm, "init", "--force", "--framework", "other"), /Next:\n {2}1\. pnpm add @ui-calling\/core /);
  console.log("ok         init installs what's missing with the project's package manager; --no-install prints it");
}

// add installs what a block needs and the app lacks (UIC-191), the way init does: nothing at all when it's all there.
// Out of the repo, whose node_modules would provide every @ui-calling package.
{
  const away = realpathSync(mkdtempSync(join(tmpdir(), "ui-calling-add-")));
  const npmAgent = { ...process.env, npm_config_user_agent: "npm/11.0.0 node/v24.6.0 darwin arm64" };
  const addThese = (dir, names, args = [], env = {}) => execFileSync("node", [cli, "add", ...names, ...args], { cwd: dir, stdio: "pipe", env: { ...npmAgent, ...env } }).toString();
  const addIn = (dir, args = [], env = {}) => addThese(dir, ["appointment"], args, env);
  const addFails = (dir, args = [], env = {}) => {
    try {
      addIn(dir, args, env);
    } catch (e) {
      return e;
    }
    assert.fail("expected add to fail");
  };
  // Each app lists the store's package, as init leaves it: appointment books in init's store.ts, which add writes
  // when there's none (UIC-193), and then wants @ui-calling/sqlite too.
  const withStore = (pkg) => ({ ...pkg, dependencies: { ...pkg.dependencies, "@ui-calling/sqlite": "*" } });
  const app = (name, pkg, files = {}) => {
    const dir = join(away, name);
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, "package.json"), JSON.stringify(withStore(pkg)));
    for (const [f, s] of Object.entries(files)) {
      mkdirSync(dirname(join(dir, f)), { recursive: true });
      writeFileSync(join(dir, f), s);
    }
    return dir;
  };
  const logLines = () => readFileSync(join(fakePm, "log"), "utf8").split("\n").length;
  try {
    // What init leaves: everything listed. Nothing said about dependencies, nothing run. Without a store.ts yet, add
    // writes init's.
    const full = app("full", { dependencies: { "@ui-calling/core": "*", "@ui-calling/react": "*", zod: "*" } });
    const before = logLines();
    const fullOut = addIn(full);
    assert.doesNotMatch(fullOut, /Make sure|install/i, "nothing to install, nothing said");
    assert.equal(logLines(), before, "no install run");
    // In node_modules without being listed (a zod some other package hoisted, maybe zod 3): the contracts import it, so
    // like init, add wants it in the app's package.json.
    const hoisted = app("hoisted", { dependencies: { "@ui-calling/core": "*", "@ui-calling/react": "*" } }, { "node_modules/zod/package.json": '{"name":"zod","version":"3.23.0"}' });
    assert.match(addIn(hoisted), /\[fake npm\] install zod\n[\s\S]*Installed zod with npm\./);
    // Listed by the workspace root above: how a monorepo shares them, installed or not yet (a fresh clone). Nothing to install.
    const shared = app("shared", { private: true, workspaces: ["apps/*"], dependencies: { zod: "*" } }, { "apps/web/package.json": JSON.stringify(withStore({ dependencies: { "@ui-calling/core": "*", "@ui-calling/react": "*" } })) });
    assert.doesNotMatch(addIn(join(shared, "apps/web")), /install/i);
    // Several blocks and parts: what they need, once.
    const empty = app("empty", { private: true });
    assert.match(addThese(empty, ["appointment", "order-status", "photo-picker", "step-bar"]), /\[fake npm\] install @ui-calling\/core @ui-calling\/react zod\n/);
    // No package.json at all, or --dir to a folder no package is above: nothing to add them to (not the app add ran
    // in, whose node_modules those files would never see), so the command.
    const bare = join(away, "bare");
    mkdirSync(bare);
    const noPackage = /Not installing: there's no package\.json above the files to add them to\.\nInstall the missing dependencies: npm install @ui-calling\/core @ui-calling\/react zod @ui-calling\/sqlite\n/;
    assert.match(addIn(bare), noPackage);
    assert.match(addIn(empty, ["--dir", "../bare/ui"]), noPackage);
    // One missing: only it, with the project's manager, in the app's folder (also when add runs in a subfolder).
    const lacks = app("lacks", { dependencies: { "@ui-calling/core": "*", zod: "*" } }, { "pnpm-lock.yaml": "", "src/.keep": "" });
    const lacksOut = addIn(lacks);
    assert.match(lacksOut, /Installing: pnpm add @ui-calling\/react\n/);
    assert.match(lacksOut, /\[fake pnpm\] add @ui-calling\/react\n/);
    assert.equal(lastInstall(), `pnpm add @ui-calling/react | ${lacks}`);
    const beforeSub = logLines();
    assert.match(addIn(join(lacks, "src"), ["--force"]), /\[fake pnpm\] add @ui-calling\/react\n/);
    assert.equal(logLines(), beforeSub + 1);
    assert.equal(lastInstall(), `pnpm add @ui-calling/react | ${lacks}`, "in the app's folder, not the subfolder");
    // --no-install, and CI unless --install: the command, printed.
    const printed = addIn(lacks, ["--force", "--no-install"]);
    assert.doesNotMatch(printed, /\[fake /);
    assert.match(printed, /Install the missing dependencies: pnpm add @ui-calling\/react\n/);
    const ciOut = addIn(lacks, ["--force"], { CI: "true" });
    assert.doesNotMatch(ciOut, /\[fake /);
    assert.match(ciOut, /Not installing: CI is set \(--install installs anyway\)\.\nInstall the missing dependencies: pnpm add @ui-calling\/react\n/);
    assert.match(addIn(lacks, ["--force", "--install"], { CI: "true" }), /\[fake pnpm\] add @ui-calling\/react\n/);
    // The manager fails: the command to run by hand, on stderr, and an exit code that says it.
    const failed = addFails(lacks, ["--force"], { FAKE_PM_FAIL: "1" });
    assert.equal(failed.status, 1);
    assert.match(failed.stderr.toString(), /The install failed: [^\n]*\. Run it yourself:\n {2}pnpm add @ui-calling\/react\n/);
    assert.ok(existsSync(join(lacks, "src/components/ui-calling/appointment.tsx")), "the files are written before the install");
    // An app at its pnpm monorepo's root: -w, as init adds it.
    const viteRoot = app("vite-root", { private: true, devDependencies: { vite: "7", "@ui-calling/core": "*", zod: "*" } }, { "pnpm-workspace.yaml": "packages:\n  - apps/*\n", "pnpm-lock.yaml": "" });
    assert.match(addIn(viteRoot), /\[fake pnpm\] add -w @ui-calling\/react\n/);
    const yarnRoot = app("yarn-root", { workspaces: ["packages/*"], devDependencies: { vite: "7", "@ui-calling/core": "*", zod: "*" } }, { "yarn.lock": "" });
    assert.match(addIn(yarnRoot), /\[fake yarn\] add -W @ui-calling\/react\n/);
    // A monorepo root with --dir: not the app's package, so printed, not installed there.
    const mono = app("mono", { private: true, workspaces: ["apps/*"] });
    const monoOut = addIn(mono, ["--dir", "apps/web/src/ui-calling"]);
    assert.doesNotMatch(monoOut, /\[fake /);
    assert.match(monoOut, /Not installing: this is a monorepo root[^\n]*\nInstall the missing dependencies: npm install @ui-calling\/core @ui-calling\/react zod\n/);
    // --dir from the root into an app: that app's package.json is the one that counts, and it installs there.
    const web = join(mono, "apps/web");
    mkdirSync(web, { recursive: true });
    writeFileSync(join(web, "package.json"), JSON.stringify(withStore({ dependencies: { "@ui-calling/core": "*", "@ui-calling/react": "*", zod: "*" } })));
    assert.doesNotMatch(addIn(mono, ["--dir", "apps/web/src/ui-calling", "--force"]), /install/i);
    writeFileSync(join(web, "package.json"), JSON.stringify(withStore({ dependencies: { "@ui-calling/core": "*", zod: "*" } })));
    assert.match(addIn(mono, ["--dir", "apps/web/src/ui-calling", "--force"]), /\[fake npm\] install @ui-calling\/react\n/);
    assert.equal(lastInstall(), `npm install @ui-calling/react | ${web}`);
    // Printed or failed from the root, the command says where it goes: run as printed at the root, it'd add to the root.
    assert.match(addIn(mono, ["--dir", "apps/web/src/ui-calling", "--force", "--no-install"]), /Install the missing dependencies: cd apps\/web && npm install @ui-calling\/react\n/);
    const monoFailed = addFails(mono, ["--dir", "apps/web/src/ui-calling", "--force"], { FAKE_PM_FAIL: "1" });
    assert.match(monoFailed.stderr.toString(), /Run it yourself:\n {2}cd apps\/web && npm install @ui-calling\/react\n/);
  } finally {
    rmSync(away, { recursive: true, force: true });
  }
  console.log("ok         add installs only what a block needs and the app lacks, like init; nothing when it's all there");
}

try {
  // `new` on its own, in three layouts (no ui-calling.json).
  for (const [name, args] of [
    ["new-same-dir", ["--dir", "components"]],
    ["new-server-shallower", ["--dir", "src/components/ui-calling", "--server-dir", "server"]],
    ["new-server-deeper", ["--dir", "ui", "--server-dir", "server/api/surfaces"]],
  ]) {
    run(project(name, {}), "new", "shift-picker", ...args);
    console.log(`generated  ${name}`);
  }

  // `init` then `new`, in the project shapes people have.
  const next = project("init-next-src", { dependencies: { next: "15" } }, ["src/app"], {
    "AGENTS.md": "# Agents\n",
    ".gitignore": "node_modules\n",
    "src/app/globals.css": '@import "tailwindcss";\n\n:root {\n  --background: #ffffff;\n}\n',
    // .mjs: the generated .ts files are typechecked, and the repo doesn't install next.
    "next.config.mjs": "/** @type {import('next').NextConfig} */\nconst nextConfig = {\n  reactStrictMode: true,\n};\n\nexport default nextConfig;\n",
  });
  const out = run(next, "init");
  assert.match(out, /Next\.js/);
  // The link preview's brand comes from an env var the page reads: init says so (UIC-146).
  assert.match(out, /(?<!VITE_)UI_CALLING_PAGE_TITLE[^\n]*link preview[^\n]*Generated by create next app/);
  assert.doesNotMatch(out, /VITE_UI_CALLING_PAGE_TITLE/);
  // The tokens go in right after Tailwind, and the starter's own --background is pointed out.
  assert.match(read("init-next-src", "src/app/globals.css"), /@import "tailwindcss";\n@import "\.\.\/ui-calling\/tokens\.css";/);
  assert.match(out, /override them/);
  assert.match(read("init-next-src", ".gitignore"), /^\.ui-calling\/$/m);
  // The store is its own file, so server code can use store.db without importing ui.ts.
  assert.match(read("init-next-src", "src/ui-calling/store.ts"), /export const store = sqliteStore\(\)/);
  assert.match(read("init-next-src", "src/ui-calling/ui.ts"), /import \{ store \} from "\.\/store";/);
  run(next, "new", "shift-picker");
  run(next, "new", "link-account");
  run(next, "new", "shift-picker"); // again: files are skipped, registration stays single
  const runtime = read("init-next-src", "src/ui-calling/ui.ts");
  assert.equal(runtime.match(/shiftPickerImpl,/g)?.length, 1, "registered once");
  // One line per surface, so each `new` is a one-line diff.
  assert.match(runtime, /\n    shiftPickerImpl,\n    linkAccountImpl,\n    \/\* ui-calling:surfaces \*\//);
  assert.match(runtime, /linkAccountImpl,/);
  const screen = read("init-next-src", "src/ui-calling/surface-screen.tsx");
  assert.match(screen, /shift_picker: \(\) => <ShiftPicker \/>/);
  assert.match(read("init-next-src", "src/app/api/ui/[...path]/route.ts"), /from "\.\.\/\.\.\/\.\.\/\.\.\/ui-calling\/ui"/);
  // The link preview (recipe trust-the-link): brand and title from UI_CALLING_PAGE_TITLE, the same for every link, and
  // never in search. A Vite app's index.html is its own: the recipe says what to add there.
  const nextPage = read("init-next-src", "src/app/s/[token]/page.tsx");
  assert.match(nextPage, /const title = process\.env\.UI_CALLING_PAGE_TITLE;/);
  assert.match(nextPage, /openGraph: \{ title, siteName: title \}/);
  assert.match(nextPage, /robots: \{ index: false, follow: false \}/);
  assert.equal(read("init-next-src", "AGENTS.md").match(/<!-- ui-calling -->/g)?.length, 1);
  run(next, "init"); // re-running init doesn't clobber or duplicate
  assert.equal(read("init-next-src", "AGENTS.md").match(/<!-- ui-calling -->/g)?.length, 1);
  assert.equal(read("init-next-src", "src/app/globals.css").match(/tokens\.css/g)?.length, 1);
  assert.equal(read("init-next-src", ".gitignore").match(/\.ui-calling/g)?.length, 1);
  // A phone opens screens through a tunnel: next dev must serve its scripts to PUBLIC_URL's host. Added once.
  assert.equal(read("init-next-src", "next.config.mjs").match(/allowedDevOrigins: process\.env\.PUBLIC_URL/g)?.length, 1);
  assert.match(read("init-next-src", "src/ui-calling/ui.ts"), /shiftPickerImpl,/, "init without --force keeps registrations");
  // A block brings its server file and is registered; re-adding it updates the screen, never your data code.
  run(next, "add", "order-status");
  assert.match(read("init-next-src", "src/ui-calling/ui.ts"), /orderStatusImpl,/);
  assert.match(read("init-next-src", "src/ui-calling/surface-screen.tsx"), /order_status: \(\) => <OrderStatus \/>/);
  writeFileSync(join(next, "src/ui-calling/order-status.server.ts"), read("init-next-src", "src/ui-calling/order-status.server.ts") + "// mine\n");
  assert.match(run(next, "add", "order-status", "--force"), /keep/);
  assert.match(read("init-next-src", "src/ui-calling/order-status.server.ts"), /\/\/ mine/);
  assert.equal(read("init-next-src", "src/ui-calling/ui.ts").match(/orderStatusImpl,/g)?.length, 1, "registered once");
  // From a subfolder, `new` still finds ui-calling.json and registers in the files it names.
  run(join(next, "src/app"), "new", "payslip");
  assert.match(read("init-next-src", "src/ui-calling/ui.ts"), /payslipImpl,/);
  assert.match(read("init-next-src", "src/ui-calling/payslip.tsx"), /Payslip/);
  // A screen with several steps brings the parts it uses; parts can also be added on their own.
  run(next, "new", "claim-form", "--template", "steps");
  assert.match(read("init-next-src", "src/ui-calling/claim-form.tsx"), /from "\.\/parts\/step-bar"/);
  assert.match(read("init-next-src", "src/ui-calling/parts/action-bar.tsx"), /export function ActionBar/);
  assert.match(read("init-next-src", "src/ui-calling/ui.ts"), /claimFormImpl,/);
  assert.match(run(next, "add", "step-bar", "photo-picker", "quantity-stepper"), /keep .*step-bar\.tsx/);
  assert.match(read("init-next-src", "src/ui-calling/parts/photo-picker.tsx"), /export function PhotoPicker/);
  assert.match(fails(next, "new", "x", "--template", "nope"), /Unknown template/);
  // A name the template already uses for a variable would generate code that doesn't compile.
  assert.match(fails(next, "new", "note"), /clashes with a name/);
  // Setting up again somewhere else would leave the registrations behind.
  assert.match(fails(next, "init", "--dir", "lib/ui"), /Already set up in src\/ui-calling/);
  console.log("generated  init-next-src (+4 surfaces)");

  const nextRoot = project("init-next-app", { dependencies: { next: "15" } }, ["app"]);
  run(nextRoot, "init", "--deliver", "message");
  run(nextRoot, "new", "payslip");
  assert.match(read("init-next-app", "ui-calling/ui.ts"), /deliverLinks: "message"/);
  // The link-account block's server uses init's store; its import is pointed at this project's store.ts.
  run(nextRoot, "add", "link-account", "--server-dir", "server");
  assert.match(read("init-next-app", "server/link-account.server.ts"), /from "\.\.\/ui-calling\/identity";/);
  assert.match(read("init-next-app", "ui-calling/identity.ts"), /from "\.\/store";/);
  // --replace swaps your own server file for the block's; without it, yours stays.
  writeFileSync(join(nextRoot, "server/link-account.server.ts"), "// mine\n");
  assert.match(run(nextRoot, "add", "link-account", "--server-dir", "server"), /keep .*link-account\.server\.ts/);
  run(nextRoot, "add", "link-account", "--server-dir", "server", "--replace");
  assert.match(read("init-next-app", "server/link-account.server.ts"), /linkAccountImpl/);
  assert.match(read("init-next-app", "ui-calling/ui.ts"), /linkAccountImpl,/);
  console.log("generated  init-next-app (+1 surface, +1 block)");

  // Your edits survive running the CLI again (UIC-116). A new address needs no --force: only baseUrl and devUrl change.
  const kept = project("force-keeps-changes", { dependencies: { next: "15" } }, ["app"]);
  run(kept, "init", "--deliver", "message", "--time-zone", "America/New_York");
  run(kept, "new", "shift-picker");
  const edit = (file, from, to) => {
    const s = readFileSync(join(kept, file), "utf8");
    assert.ok(s.includes(from), `${file} has "${from}"`);
    writeFileSync(join(kept, file), s.replace(from, to));
  };
  edit("ui-calling/ui.ts", "abandonAfterMs: 10 * 60_000,", "abandonAfterMs: 5 * 60_000, // mine");
  edit("ui-calling/tokens.css", ":root {", ":root {\n  /* brand */");
  edit("ui-calling/shift-picker.server.ts", "export const", "// my data\nexport const");
  edit("ui-calling/shift-picker.tsx", "export function", "// my screen\nexport function");
  const moved = run(kept, "init", "--base-url", "http://localhost:3100");
  assert.match(read("force-keeps-changes", "ui-calling/ui.ts"), /\/\/ mine/, "a new address keeps your edits");
  assert.match(read("force-keeps-changes", "ui-calling/ui.ts"), /baseUrl: process\.env\.PUBLIC_URL \?\? "http:\/\/localhost:3100"/);
  assert.equal(JSON.parse(read("force-keeps-changes", "ui-calling.json")).devUrl, "http://localhost:3100");
  assert.match(moved, /update ui-calling\/ui\.ts/);
  assert.doesNotMatch(moved, /use --force|--base-url[^\n]*--force/, "nothing sends you to --force for a new address");
  assert.match(read("force-keeps-changes", "ui-calling/tokens.css"), /\/\* brand \*\//);
  // So do --time-zone and --deliver: each changes its own line.
  assert.match(run(kept, "init", "--time-zone", "Asia/Tokyo", "--deliver", "sms"), /update ui-calling\/ui\.ts/);
  assert.match(read("force-keeps-changes", "ui-calling/ui.ts"), /deliverLinks: "sms"[\s\S]*timeZone: "Asia\/Tokyo"/);
  run(kept, "init", "--time-zone", "America/New_York", "--deliver", "message");
  assert.match(read("force-keeps-changes", "ui-calling/ui.ts"), /\/\/ mine/);
  assert.match(read("force-keeps-changes", "ui-calling/ui.ts"), /deliverLinks: "message"[\s\S]*timeZone: "America\/New_York"/);
  // A --base-url that isn't an address is refused before anything changes.
  assert.match(fails(kept, "init", "--base-url", "localhost:3200"), /--base-url/);
  assert.match(read("force-keeps-changes", "ui-calling/ui.ts"), /"http:\/\/localhost:3100"/);
  // `new` again names the flag that would rewrite your data code: --replace, not --force.
  assert.match(run(kept, "new", "shift-picker"), /skip +ui-calling\/shift-picker\.server\.ts[^\n]*--replace/);
  // --force still rewrites, but what you changed is saved first, and the output names it.
  const backups = () => {
    const dir = join(kept, ".ui-calling/backup");
    const walk = (d) => readdirSync(d, { withFileTypes: true }).flatMap((e) => (e.isDirectory() ? walk(join(d, e.name)) : [join(d, e.name)]));
    return existsSync(dir) ? walk(dir).map((f) => [f.slice(dir.length + 1).split(/[\\/]/).slice(1).join("/"), readFileSync(f, "utf8")]) : [];
  };
  const forced = run(kept, "init", "--force");
  assert.doesNotMatch(read("force-keeps-changes", "ui-calling/ui.ts"), /\/\/ mine/);
  assert.match(read("force-keeps-changes", "ui-calling/ui.ts"), /shiftPickerImpl,/, "registrations come back");
  assert.match(read("force-keeps-changes", "ui-calling/ui.ts"), /"http:\/\/localhost:3100"/, "the saved address stays");
  assert.match(read("force-keeps-changes", "ui-calling/ui.ts"), /deliverLinks: "message"[\s\S]*timeZone: "America\/New_York"/, "and the first init's choices");
  const saved = new Map(backups());
  assert.match(saved.get("ui-calling/ui.ts.bak") ?? "", /\/\/ mine/, "ui.ts saved before --force rewrote it");
  assert.match(saved.get("ui-calling/tokens.css.bak") ?? "", /\/\* brand \*\//);
  // Files you didn't change (registrations aside) aren't saved: the list is only what you'd lose.
  assert.deepEqual([...saved.keys()].sort(), ["ui-calling/tokens.css.bak", "ui-calling/ui.ts.bak"]);
  assert.match(forced, /ui-calling\/ui\.ts[^\n]*\.ui-calling\/backup\/[^\n]*ui\.ts\.bak/, "says where your version went");
  assert.match(forced, /2 files you had changed/);
  // `new --force` updates the screen and keeps your data code, like `add --force`; --replace rewrites it, saved first.
  const renewed = run(kept, "new", "shift-picker", "--force");
  assert.match(renewed, /keep .*shift-picker\.server\.ts/);
  assert.match(read("force-keeps-changes", "ui-calling/shift-picker.server.ts"), /\/\/ my data/);
  assert.doesNotMatch(read("force-keeps-changes", "ui-calling/shift-picker.tsx"), /\/\/ my screen/);
  assert.ok(backups().some(([f, s]) => f === "ui-calling/shift-picker.tsx.bak" && s.includes("// my screen")));
  run(kept, "new", "shift-picker", "--replace");
  assert.doesNotMatch(read("force-keeps-changes", "ui-calling/shift-picker.server.ts"), /\/\/ my data/);
  assert.ok(backups().some(([f, s]) => f === "ui-calling/shift-picker.server.ts.bak" && s.includes("// my data")));
  // A flag init refuses, after --force: nothing is rewritten, so nothing of yours is lost.
  edit("ui-calling/ui.ts", "abandonAfterMs: 10 * 60_000,", "abandonAfterMs: 5 * 60_000, // mine before a typo");
  assert.match(fails(kept, "init", "--force", "--store", "mysql"), /--store/);
  assert.match(read("force-keeps-changes", "ui-calling/ui.ts"), /\/\/ mine before a typo/);
  // So is a time zone that isn't one (a typo, or a quote that would break ui.ts).
  assert.match(fails(kept, "init", "--time-zone", "Europe/Madird"), /--time-zone/);
  assert.match(fails(kept, "init", "--time-zone", 'Europe/X"y'), /--time-zone/);
  // The language screens open in when the agent passes none (UIC-164): --locale, else this machine's language, like
  // --time-zone. Without it, `link` opened a Spanish project's screens in English.
  {
    const machine = (lang) => ({ ...process.env, LC_ALL: lang, LANG: lang });
    const lang = project("locale-init", { dependencies: { next: "15" } }, ["app"]);
    const first = execFileSync("node", [cli, "init"], { cwd: lang, stdio: "pipe", env: machine("es_ES.UTF-8") }).toString();
    assert.match(read("locale-init", "ui-calling/ui.ts"), /defaultLocale: "es",/, "a Spanish machine: es");
    assert.match(first, /screens in es when the agent passes no locale \(defaultLocale in ui-calling\/ui\.ts; --locale to change\)/);
    assert.doesNotMatch(first, /Add defaultLocale|This machine's language/, "a fresh init has nothing to add");
    assert.doesNotMatch(execFileSync("node", [cli, "init"], { cwd: lang, stdio: "pipe", env: machine("en_US.UTF-8") }).toString(), /Add defaultLocale|This machine's language/, "nor does a re-run");
    assert.equal(JSON.parse(read("locale-init", "ui-calling.json")).defaultLocale, "es");
    // Again on another machine, without the flag: ui.ts keeps what it says.
    execFileSync("node", [cli, "init"], { cwd: lang, stdio: "pipe", env: machine("fr_FR.UTF-8") });
    assert.match(read("locale-init", "ui-calling/ui.ts"), /defaultLocale: "es",/);
    assert.match(run(lang, "init", "--locale", "pt-BR"), /update ui-calling\/ui\.ts \(defaultLocale\)/);
    assert.match(read("locale-init", "ui-calling/ui.ts"), /defaultLocale: "pt-BR",/);
    assert.match(fails(lang, "init", "--locale", "spanish!"), /--locale is a language tag like es or pt-BR/);
    assert.match(fails(lang, "init", "--locale", 'es"x'), /--locale/);
    assert.match(read("locale-init", "ui-calling/ui.ts"), /defaultLocale: "pt-BR",/, "a refused --locale changes nothing");
    // A machine with no language set (the C locale of a CI runner or a container, or LANG set empty, which Intl
    // reads as "und") gets English.
    for (const [name, env] of [["locale-plain", machine("C")], ["locale-empty", { PATH: process.env.PATH, LANG: "" }]]) {
      const dir = project(name, { dependencies: { next: "15" } }, ["app"]);
      execFileSync("node", [cli, "init"], { cwd: dir, stdio: "pipe", env });
      assert.match(read(name, "ui-calling/ui.ts"), /defaultLocale: "en",/, name);
    }
    // A machine language the generated screens have no texts for (they ship en and es) would mix English labels with
    // German dates: English, and init says so. --locale takes it anyway, for when you add those messages.
    const german = project("locale-german", { dependencies: { next: "15" } }, ["app"]);
    const de = execFileSync("node", [cli, "init"], { cwd: german, stdio: "pipe", env: machine("de_DE.UTF-8") }).toString();
    assert.match(read("locale-german", "ui-calling/ui.ts"), /defaultLocale: "en",/);
    assert.match(de, /This machine's language is de, but the screens init and new write have texts in en and es only: defaultLocale is en\. Add de messages to your screens, then run init --locale de\./);
    assert.doesNotMatch(de, /Add defaultLocale/);
    run(german, "init", "--locale", "de");
    assert.match(read("locale-german", "ui-calling/ui.ts"), /defaultLocale: "de",/);
    // A ui.ts from before init wrote defaultLocale: a to-do, and ui-calling.json doesn't claim a language ui.ts hasn't.
    const older = project("locale-older", { dependencies: { next: "15" } }, ["app"]);
    run(older, "init");
    const strip = (file, re) => writeFileSync(join(older, file), readFileSync(join(older, file), "utf8").replace(re, ""));
    strip("ui-calling/ui.ts", /\n  \/\/ The language screens open in[^\n]*\n  defaultLocale: "[^"]*",/);
    strip("ui-calling.json", /\n  "defaultLocale": "[^"]*",/);
    const again = execFileSync("node", [cli, "init"], { cwd: older, stdio: "pipe", env: machine("es_ES.UTF-8") }).toString();
    assert.match(again, /Add defaultLocale: "es" to createUiCalling in ui-calling\/ui\.ts/);
    assert.equal(JSON.parse(read("locale-older", "ui-calling.json")).defaultLocale, undefined, "ui-calling.json says what ui.ts says");
    // On a German machine the older ui.ts still gets its to-do (with English, the language the screens have).
    assert.match(execFileSync("node", [cli, "init"], { cwd: older, stdio: "pipe", env: machine("de_DE.UTF-8") }).toString(), /Add defaultLocale: "en" to createUiCalling/);
    // Set through an expression, it's yours: no to-do, and nothing claims it's missing.
    writeFileSync(join(older, "ui-calling/ui.ts"), read("locale-older", "ui-calling/ui.ts").replace("  store,", '  store,\n  defaultLocale: process.env.APP_LOCALE ?? "es",'));
    assert.doesNotMatch(run(older, "init"), /Add defaultLocale/);
    // A bad value names the file it came from.
    writeFileSync(join(older, "ui-calling.json"), read("locale-older", "ui-calling.json").replace('"timeZone"', '"defaultLocale": "es-", "timeZone"'));
    assert.match(fails(older, "init"), /not "es-" \(from ui-calling\.json\)/);
    console.log("generated  locale-init, locale-plain, locale-empty, locale-german, locale-older (defaultLocale from --locale or the machine)");
  }
  // A port no address can have is refused too.
  assert.match(fails(kept, "init", "--base-url", "http://localhost:99999"), /--base-url/);
  // ui.ts is what runs: a time zone you set there by hand survives --force, though ui-calling.json says another.
  edit("ui-calling/ui.ts", 'timeZone: "America/New_York"', 'timeZone: "Asia/Tokyo"');
  run(kept, "init", "--force");
  assert.match(read("force-keeps-changes", "ui-calling/ui.ts"), /timeZone: "Asia\/Tokyo"/);
  // init --replace is --force for init's files: saved, and the registrations come back.
  edit("ui-calling/ui.ts", "abandonAfterMs: 10 * 60_000,", "abandonAfterMs: 5 * 60_000, // mine again");
  run(kept, "init", "--replace");
  assert.match(read("force-keeps-changes", "ui-calling/ui.ts"), /shiftPickerImpl,/);
  assert.ok(backups().some(([f, s]) => f === "ui-calling/ui.ts.bak" && s.includes("// mine again")));
  console.log("ok         init/new --force save what you changed; a new --base-url keeps your edits");

  // Vite: server code goes in server/ (src/ is bundled for the browser), with a Hono entry, the /api proxy and
  // the /s/:token route wired into create-vite's files.
  const vite = project("init-vite", { scripts: { dev: "vite" }, devDependencies: { vite: "7" } }, ["src"], {
    "vite.config.ts": "import { defineConfig } from 'vite'\nimport react from '@vitejs/plugin-react'\n\n// https://vite.dev/config/\nexport default defineConfig({\n  plugins: [react()],\n})\n",
    "src/main.tsx": "import { StrictMode } from 'react'\nimport { createRoot } from 'react-dom/client'\nimport App from './App'\n\ncreateRoot(document.getElementById('root')!).render(\n  <StrictMode>\n    <App />\n  </StrictMode>,\n)\n",
    "src/App.tsx": "export default function App() {\n  return <p>app</p>;\n}\n",
    "tsconfig.json": '{\n  "files": [],\n  "references": [\n    { "path": "./tsconfig.app.json" },\n    { "path": "./tsconfig.node.json" }\n  ]\n}\n',
  });
  const viteOut = run(vite, "init");
  // Node's own warning about node:sqlite isn't ui-calling's error (UIC-189): said with SQLite, not with Postgres.
  const sqliteNote = /\nNote: on Node 22, 23, 24 before 24\.15 and 25 before 25\.7, node:sqlite prints "ExperimentalWarning: SQLite is an experimental feature and might change at any time" the first time your server loads the store[^\n]*Node's own notice, not an error: ignore it\./;
  assert.match(viteOut, sqliteNote);
  // One `npm run dev` (UIC-167): a plugin in vite.config starts the API with Vite's dev server, and stops it with it.
  assert.match(viteOut, /npm run dev starts the API too \(uiCallingApi in vite\.config\.ts\)/);
  assert.doesNotMatch(viteOut, /Run the API next to Vite/);
  {
    const c = read("init-vite", "vite.config.ts");
    assert.match(c, /^import \{ spawn \} from 'node:child_process'\nimport \{ createRequire \} from 'node:module'$/m);
    assert.match(c, /^import \{ defineConfig, type Plugin \} from 'vite'$/m);
    assert.match(c, /plugins: \[react\(\), uiCallingApi\(\)(, tailwindcss\(\))?\],/);
    // tsx straight from Node, its own process restarted on each change, under the lifeline that stops it when Vite
    // ends; stdin stays Vite's; nothing under Vitest.
    assert.match(c, /^const LIFELINE = \[\n  'const \{ spawn, spawnSync \} = process\.getBuiltinModule\("node:child_process"\)',\n[\s\S]*process\.stdin\.on\("end", stop\)[\s\S]*\]\.join\(';'\)$/m);
    assert.match(c, /function uiCallingApi\(\): Plugin \{[\s\S]*apply: 'serve'[\s\S]*if \(!http \|\| process\.env\.VITEST\) return[\s\S]*let tsx: string\n\s*try \{\n\s*tsx = createRequire\(import\.meta\.url\)\.resolve\('tsx\/cli'\)\n\s*\} catch \{[\s\S]*npm install -D tsx[\s\S]*return\n\s*\}[\s\S]*spawn\(process\.execPath, \['-e', LIFELINE, '--', tsx, 'watch', '--clear-screen=false', '--env-file-if-exists=\.env', 'server\/index\.ts'\], \{ stdio: \['pipe', 'inherit', 'inherit'\], detached: process\.platform !== 'win32', env: \{ \.\.\.process\.env, UI_CALLING_API_AFTER: after \} \}\)[\s\S]*api\.on\('error'[\s\S]*http\.once\('close', \(\) => api\.stdin\?\.end\(\)\)/);
    assert.doesNotMatch(c, /process\.(once|on)\('SIG/, "no signal handlers: the lifeline sees Vite end, however it ends");
    assert.match(c, /\n\/\/ https:\/\/vite\.dev\/config\/\nexport default defineConfig/, "create-vite's comment stays on defineConfig");
    assert.doesNotMatch(c, /\n\n\n/, "no double blank lines");
  }
  // Vite reads the tab title from VITE_UI_CALLING_PAGE_TITLE; the preview's tags go in index.html, which init doesn't touch.
  assert.match(viteOut, /VITE_UI_CALLING_PAGE_TITLE[^\n]*index\.html/);
  assert.doesNotMatch(viteOut, /(?<!VITE_)UI_CALLING_PAGE_TITLE/);
  assert.match(viteOut, /npm install [^\n]*hono@\^5 /, "a hono major @ui-calling/server accepts, not latest");
  assert.doesNotMatch(viteOut, /isn't one @ui-calling\/server accepts/);
  // Tailwind (UIC-166): the screens are styled with it, so a project without it gets it set up, not a step to find
  // out about. Vite: the plugin in vite.config and the import in the CSS main.tsx loads; Next.js: PostCSS's plugin.
  {
    const bare = project("init-vite-no-tailwind", { scripts: { dev: "vite" }, devDependencies: { vite: "7", "@vitejs/plugin-react": "5" } }, ["src"], {
      "vite.config.ts": "import { defineConfig } from 'vite'\nimport react from '@vitejs/plugin-react'\n\n// https://vite.dev/config/\nexport default defineConfig({\n  plugins: [react()],\n})\n",
      "src/main.tsx": "import { StrictMode } from 'react'\nimport { createRoot } from 'react-dom/client'\nimport './index.css'\nimport App from './App'\n\ncreateRoot(document.getElementById('root')!).render(\n  <StrictMode>\n    <App />\n  </StrictMode>,\n)\n",
      "src/index.css": ":root {\n  font-family: system-ui;\n}\n",
      "src/App.tsx": "export default function App() {\n  return <p>app</p>;\n}\n",
    });
    const out = run(bare, "init");
    assert.match(read("init-vite-no-tailwind", "vite.config.ts"), /^import tailwindcss from '@tailwindcss\/vite'$/m);
    assert.match(read("init-vite-no-tailwind", "vite.config.ts"), /plugins: \[react\(\), (uiCallingApi\(\), )?tailwindcss\(\)\],/);
    assert.match(read("init-vite-no-tailwind", "src/index.css"), /^@import "tailwindcss";\n@import "\.\/ui-calling\/tokens\.css";\n/, "Tailwind first, then the tokens");
    assert.match(out, /npm install [^\n]*\btailwindcss @tailwindcss\/vite\b/);
    assert.match(out, /Tailwind CSS v4 set up for the screens \(vite\.config\.ts, src\/index\.css\)/);
    assert.doesNotMatch(out, /Import the design tokens after Tailwind/, "no manual step left");
    // Again: nothing twice. The CSS imports Tailwind already and this repo's root provides it, as a workspace root
    // would: no second copy in the app (UIC-185).
    assert.doesNotMatch(run(bare, "init"), /install [^\n]*\btailwindcss\b/);
    assert.equal(read("init-vite-no-tailwind", "vite.config.ts").match(/tailwindcss\(\)/g).length, 1);
    assert.equal(read("init-vite-no-tailwind", "src/index.css").match(/@import "tailwindcss"/g).length, 1);

    // create-next-app --no-tailwind: globals.css and no PostCSS config.
    const plainNext = project("init-next-no-tailwind", { dependencies: { next: "16", react: "19" } }, ["app"], {
      "app/globals.css": ":root {\n  --background: #ffffff;\n}\n\n* {\n  box-sizing: border-box;\n  padding: 0;\n  margin: 0;\n}\n",
    });
    const nextOut = run(plainNext, "init");
    // create-next-app's reset sits outside Tailwind's layers, so it beats the screens' px-4, py-6…
    assert.match(nextOut, /app\/globals\.css has styles outside Tailwind's layers \(\* \{ padding: 0 \}\.\.\.\)[^\n]*@layer base/);
    assert.match(read("init-next-no-tailwind", "postcss.config.mjs"), /"@tailwindcss\/postcss": \{\}/);
    assert.match(read("init-next-no-tailwind", "app/globals.css"), /^@import "tailwindcss";\n@import "\.\.\/ui-calling\/tokens\.css";\n/);
    assert.match(nextOut, /npm install [^\n]*\btailwindcss @tailwindcss\/postcss\b/);
    // A PostCSS config of its own is the project's: init says what to add instead of writing over it.
    const ownPostcss = project("init-next-own-postcss", { dependencies: { next: "16" } }, ["app"], {
      "app/globals.css": "body {}\n",
      "postcss.config.js": "module.exports = { plugins: { autoprefixer: {} } };\n",
    });
    const ownOut = run(ownPostcss, "init");
    // PostCSS settings in package.json win over a config file, so init doesn't write one.
    const pkgPostcss = project("init-next-pkg-postcss", { dependencies: { next: "16" }, postcss: { plugins: { autoprefixer: {} } } }, ["app"], { "app/globals.css": "body {}\n" });
    assert.match(run(pkgPostcss, "init"), /Add "@tailwindcss\/postcss" to the plugins in package\.json \("postcss"\)/);
    assert.ok(!existsSync(join(pkgPostcss, "postcss.config.mjs")));
    assert.equal(read("init-next-own-postcss", "postcss.config.js"), "module.exports = { plugins: { autoprefixer: {} } };\n");
    assert.match(ownOut, /Add "@tailwindcss\/postcss" to the plugins in postcss\.config\.js/);

    // React Compiler's shape: the top-level list spans lines, and react()'s babel has a plugins list of its own. The
    // plugin isn't put in babel's: a to-do instead.
    const compiler = project("init-vite-compiler-tailwind", { scripts: { dev: "vite" }, devDependencies: { vite: "7" } }, ["src"], {
      "vite.config.js": "import { defineConfig } from 'vite'\nimport react from '@vitejs/plugin-react'\n\nexport default defineConfig({\n  plugins: [\n    react({\n      babel: { plugins: [['babel-plugin-react-compiler']] },\n    }),\n  ],\n})\n",
      "src/index.css": "body {}\n",
    });
    assert.match(run(compiler, "init"), /Add tailwindcss\(\) from @tailwindcss\/vite to the plugins in vite\.config\.js/);
    assert.doesNotMatch(read("init-vite-compiler-tailwind", "vite.config.js"), /tailwindcss\(\)/);
    // An import over several lines: the new one doesn't land inside its braces.
    const multi = project("init-vite-multiline-import", { scripts: { dev: "vite" }, devDependencies: { vite: "7" } }, ["src"], {
      "vite.config.js": "import {\n  defineConfig,\n} from 'vite'\n\nexport default defineConfig({\n  plugins: [],\n})\n",
      "src/index.css": "body {}\n",
    });
    assert.match(run(multi, "init"), /Add tailwindcss\(\) from @tailwindcss\/vite to the plugins in vite\.config\.js/);
    assert.doesNotMatch(read("init-vite-multiline-import", "vite.config.js"), /tailwindcss/);
    // A stylesheet in a subfolder: Tailwind and the tokens once each, however many runs.
    const nested = project("init-vite-nested-css", { scripts: { dev: "vite" }, devDependencies: { vite: "7" } }, ["src/styles"], {
      "vite.config.ts": "import { defineConfig } from 'vite'\n\nexport default defineConfig({\n  plugins: [],\n})\n",
      "src/main.tsx": "import './styles/main.css'\n",
      "src/styles/main.css": "body {}\n",
    });
    run(nested, "init");
    run(nested, "init");
    assert.match(read("init-vite-nested-css", "src/styles/main.css"), /^@import "tailwindcss";\n@import "\.\.\/ui-calling\/tokens\.css";\nbody \{\}\n$/);
    // A stylesheet outside the project (a monorepo's shared one) is never edited: other apps load it too.
    const mono = project("init-vite-shared-css", { scripts: { dev: "vite" }, devDependencies: { vite: "7" } }, ["src"], {
      "vite.config.ts": "import { defineConfig } from 'vite'\n\nexport default defineConfig({\n  plugins: [],\n})\n",
      "src/main.tsx": "import '../../init-vite-shared-theme.css'\n",
    });
    writeFileSync(join(tmp, "init-vite-shared-theme.css"), "body {}\n");
    run(mono, "init");
    assert.equal(readFileSync(join(tmp, "init-vite-shared-theme.css"), "utf8"), "body {}\n");
    // A comment line starting with * isn't a reset.
    const comment = project("init-next-css-comment", { dependencies: { next: "16" } }, ["app"], {
      "app/globals.css": "/*\n* Site styles\n*/\nh1 { margin: 0 }\n",
    });
    assert.doesNotMatch(run(comment, "init"), /outside Tailwind's layers/);
    // A selector list starting with * is a reset too.
    const listReset = project("init-next-list-reset", { dependencies: { next: "16" } }, ["app"], {
      "app/globals.css": "*,\n*::before,\n*::after {\n  margin: 0;\n}\n",
    });
    assert.match(run(listReset, "init"), /outside Tailwind's layers/);

    // Tailwind v3 has another setup (tailwind.config.js, @tailwind directives): left alone, with what to do.
    const v3 = project("init-next-tailwind-3", { dependencies: { next: "15" }, devDependencies: { tailwindcss: "^3.4.1" } }, ["app"], {
      "app/globals.css": "@tailwind base;\n@tailwind components;\n@tailwind utilities;\n",
    });
    const v3Out = run(v3, "init");
    assert.match(v3Out, /Tailwind CSS 3[^\n]*the screens need v4/);
    const v3Major = project("init-next-tailwind-3-major", { dependencies: { next: "15" }, devDependencies: { tailwindcss: "^3" } }, ["app"], { "app/globals.css": "body {}\n" });
    assert.match(run(v3Major, "init"), /Tailwind CSS 3 is installed \(\^3\)/);
    assert.doesNotMatch(read("init-next-tailwind-3", "app/globals.css"), /@import "tailwindcss"/);
    assert.ok(!existsSync(join(v3, "postcss.config.mjs")));

    // Already there (create-next-app's default): nothing added.
    const has = project("init-next-has-tailwind", { dependencies: { next: "16" }, devDependencies: { tailwindcss: "^4", "@tailwindcss/postcss": "^4" } }, ["app"], {
      "app/globals.css": '@import "tailwindcss";\n',
      "postcss.config.mjs": 'const config = { plugins: { "@tailwindcss/postcss": {} } };\nexport default config;\n',
    });
    const hasOut = run(has, "init");
    assert.doesNotMatch(hasOut, /outside Tailwind's layers/);
    assert.doesNotMatch(hasOut, /Tailwind CSS v4 set up|npm install [^\n]*\btailwindcss\b/);
    console.log("generated  init-vite-no-tailwind, init-next-no-tailwind, init-next-own-postcss, init-next-tailwind-3, init-next-has-tailwind");
  }
  const oldHono = project("init-vite-old-hono", { scripts: { dev: "vite" }, dependencies: { hono: "^3.12.0" }, devDependencies: { vite: "7" } }, ["src"]);
  assert.match(run(oldHono, "init"), /Your hono \(\^3\.12\.0\) isn't one @ui-calling\/server accepts \(4\.13\+ or 5\.x\)[^\n]*npm install hono@\^5\n/);
  // Hono 4 below 4.13: npm nests a hono 5 under the server. The installed version counts, not the range.
  const hono46 = project("init-vite-hono-4-6", { scripts: { dev: "vite" }, dependencies: { hono: "^4.6.0" }, devDependencies: { vite: "7" } }, ["src", "node_modules/hono"], {
    "node_modules/hono/package.json": JSON.stringify({ name: "hono", version: "4.6.3" }),
  });
  assert.match(run(hono46, "init"), /Your hono \(4\.6\.3\) isn't one[^\n]*npm install hono@\^4\.13 \(or hono@\^5\)/);
  writeFileSync(join(hono46, "node_modules/hono/package.json"), JSON.stringify({ name: "hono", version: "4.13.24" }));
  assert.doesNotMatch(run(hono46, "init"), /Your hono/, "an installed 4.13+ is fine under a ^4.6 range");
  // A hono the app doesn't list (a dependency's) isn't the app's to change: no warning, and Vite still gets hono@^5.
  const transitive = { "node_modules/hono/package.json": JSON.stringify({ name: "hono", version: "4.6.3" }) };
  const viteTransitive = run(project("init-vite-hono-transitive", { scripts: { dev: "vite" }, devDependencies: { vite: "7" } }, ["src", "node_modules/hono"], transitive), "init");
  assert.doesNotMatch(viteTransitive, /Your hono/);
  assert.match(viteTransitive, /npm install [^\n]*hono@\^5 /);
  const nextTransitive = project("init-next-hono-transitive", { dependencies: { next: "16", react: "19" } }, ["app", "node_modules/hono"], transitive);
  assert.doesNotMatch(run(nextTransitive, "init"), /hono/);
  const hono4Range = project("init-vite-hono-4-range", { scripts: { dev: "vite" }, dependencies: { hono: "~4.12.0" }, devDependencies: { vite: "7" } }, ["src"]);
  assert.match(run(hono4Range, "init"), /Your hono \(~4\.12\.0\)[^\n]*hono@\^4\.13/);
  assert.match(read("init-vite", "server/ui.ts"), /http:\/\/localhost:5173/);
  assert.match(read("init-vite", "server/store.ts"), /\.ui-calling\/dev\.db/, "a clean install doesn't wipe the dev database");
  assert.match(read("init-vite", "server/index.ts"), /from "\.\/ui"/);
  assert.ok(!read("init-vite", "src/ui-calling/surface-screen.tsx").includes("use client"), "no Next.js directive outside Next.js");
  assert.match(read("init-vite", "vite.config.ts"), /proxy: \{ "\/api": \{ target: `http:\/\/localhost:\$\{process\.env\.API_PORT \?\? 8787\}`, changeOrigin: false \} \}/, "the API sees the Host the browser asked for");
  assert.match(read("init-vite", "src/main.tsx"), /import \{ surfaceRoute \} from "\.\/ui-calling\/surface-route";\n[\s\S]*\{surfaceRoute\(\) \?\? <App \/>\}/);
  assert.match(read("init-vite", "package.json"), /"dev:api": "tsx watch --env-file-if-exists=\.env server\/index\.ts"/);
  // `tsc -b` covers the server too.
  assert.match(read("init-vite", "tsconfig.json"), /\{ "path": "\.\/tsconfig\.server\.json" \}/);
  assert.match(read("init-vite", "tsconfig.server.json"), /"include": \["server"\]/);
  const viteConfig = JSON.parse(read("init-vite", "ui-calling.json"));
  assert.equal(viteConfig.serverDir, "server");
  assert.equal(viteConfig.devUrl, "http://localhost:5173");
  run(vite, "init"); // again: nothing patched twice
  assert.equal(read("init-vite", "src/main.tsx").match(/surfaceRoute/g)?.length, 2);
  assert.equal(read("init-vite", "vite.config.ts").match(/proxy/g)?.length, 1);
  assert.equal(read("init-vite", "vite.config.ts").match(/uiCallingApi\(\)/g)?.length, 2, "defined once, used once");
  assert.equal(read("init-vite", "vite.config.ts").match(/^import \{ spawn \}/gm)?.length, 1);
  {
    // A project from an earlier init (proxy, no plugin) gets the plugin on the next run.
    const older = project("init-vite-older", { scripts: { dev: "vite", "dev:api": "tsx watch server/index.ts" }, devDependencies: { vite: "7" } }, ["src"], {
      "vite.config.ts": "import { defineConfig } from 'vite'\nimport react from '@vitejs/plugin-react'\n\nexport default defineConfig({\n  // ui-calling: the screens call /api/ui, served by server/index.ts (npm run dev:api).\n  server: { proxy: { \"/api\": { target: `http://localhost:${process.env.API_PORT ?? 8787}`, changeOrigin: false } } },\n  plugins: [react()],\n})\n",
    });
    assert.match(run(older, "init"), /npm run dev starts the API too/);
    assert.match(read("init-vite-older", "vite.config.ts"), /plugins: \[react\(\), uiCallingApi\(\)(, tailwindcss\(\))?\]/);
    // A config it can't patch: the two commands, as before.
    const odd = project("init-vite-odd-config", { scripts: { dev: "vite" }, devDependencies: { vite: "7" } }, ["src"], {
      "vite.config.ts": "import { defineConfig } from 'vite'\nimport react from '@vitejs/plugin-react'\n\nconst plugins = [react()]\nexport default defineConfig(() => ({ plugins }))\n",
    });
    // React Compiler's shape: the top-level list spans lines, and react()'s babel has a plugins list of its own.
    const compiler = project("init-vite-compiler", { scripts: { dev: "vite" }, devDependencies: { vite: "7" } }, ["src"], {
      "vite.config.js": "import { defineConfig } from 'vite'\nimport react from '@vitejs/plugin-react'\n\nexport default defineConfig({\n  plugins: [\n    react({\n      babel: { plugins: [['babel-plugin-react-compiler']] },\n    }),\n  ],\n})\n",
    });
    assert.match(run(compiler, "init"), /Run the API next to Vite/);
    assert.doesNotMatch(read("init-vite-compiler", "vite.config.js"), /uiCallingApi/);
    const oddOut = run(odd, "init");
    assert.match(oddOut, /Run the API next to Vite: npm run dev:api \(and npm run dev\)/);
    assert.doesNotMatch(read("init-vite-odd-config", "vite.config.ts"), /uiCallingApi/);
    // Shapes it leaves alone: Rollup's plugins on one line before the config's own, names the plugin brings. And a `$&`
    // in the config stays as written.
    const rollup = project("init-vite-rollup-plugins", { scripts: { dev: "vite" }, devDependencies: { vite: "7" } }, ["src"], {
      "vite.config.js": "import { defineConfig } from 'vite'\n\nexport default defineConfig({\n  build: { rollupOptions: { plugins: [] } },\n  plugins: [],\n})\n",
    });
    assert.match(run(rollup, "init"), /Run the API next to Vite/);
    assert.doesNotMatch(read("init-vite-rollup-plugins", "vite.config.js"), /uiCallingApi/);
    const own = project("init-vite-own-spawn", { scripts: { dev: "vite" }, devDependencies: { vite: "7" } }, ["src"], {
      "vite.config.js": "import { spawn } from 'node:child_process'\nimport { defineConfig } from 'vite'\n\nexport default defineConfig({\n  plugins: [],\n})\n",
    });
    assert.match(run(own, "init"), /Run the API next to Vite/);
    const dollar = project("init-vite-dollar", { scripts: { dev: "vite" }, devDependencies: { vite: "7" } }, ["src"], {
      "vite.config.js": "import { defineConfig } from 'vite'\n\nexport default defineConfig({\n  plugins: [x('$&')],\n})\n",
    });
    run(dollar, "init");
    assert.match(read("init-vite-dollar", "vite.config.js"), /plugins: \[x\('\$&'\), uiCallingApi\(\)\]/);
    assert.doesNotMatch(read("init-vite-dollar", "vite.config.js"), /: Plugin/, "a .js config gets no types");
    console.log("generated  init-vite-older, init-vite-odd-config, init-vite-compiler, init-vite-rollup-plugins, init-vite-own-spawn, init-vite-dollar");
  }
  {
    // Stopping `npm run dev` stops the API with it, quietly (UIC-188): with Ctrl+C the terminal signals the whole
    // group, and a second signal from the plugin made tsx watch print "Force killing..." and SIGKILL the server.
    // Real Vite and tsx (the repo's), with a plain server in place of init's (its packages aren't built under npm test).
    const stop = project("init-vite-stop", { type: "module", scripts: { dev: "vite" }, devDependencies: { vite: "*" } }, ["src"], {
      "vite.config.ts": "import { defineConfig } from 'vite'\n\nexport default defineConfig({\n  plugins: [],\n})\n",
    });
    run(stop, "init");
    // It keeps its port a moment after SIGTERM, as a server that finishes its requests does: a new API started before
    // it's gone can't have it. The port is free when the test starts.
    const apiPort = await new Promise((resolve) => {
      const probe = createServer().listen(0, () => {
        const { port } = probe.address();
        probe.close(() => resolve(port));
      });
    });
    writeFileSync(join(stop, "server/index.ts"), `import { createServer } from "node:http";\n\nconst server = createServer((_, res) => res.end("ok")).listen(${apiPort}, () => console.log(\`API pid \${process.pid} under \${process.ppid} on ${apiPort}\`));\nprocess.once("SIGTERM", () => setTimeout(() => server.close(() => process.exit(0)), 500));\n`);
    for (const [how, opts] of [["group-INT"], ["group-KILL"], ["INT"], ["TERM"], ["KILL"], ["group-INT", { restart: true }]]) {
      const { out, code, left } = await stopVite(stop, how, opts);
      assert.doesNotMatch(out, /Force killing|Killing process/, `vite stopped with ${how}: tsx forced the API\n${out}`);
      assert.notEqual(code, "still running after 10 s", `vite stopped with ${how}: still running\n${out}`);
      assert.deepEqual(left, [], `vite stopped with ${how}: API processes left running\n${out}`);
    }
    rmSync(stop, { recursive: true, force: true }); // only here to run: its server isn't init's, so it's not typechecked
    console.log("ok         Vite's plugin stops the API with Vite (Ctrl+C, kill -INT, kill -TERM, kill -9 to Vite or its group) and on a restart");
  }
  run(vite, "new", "order-tracker");
  assert.match(read("init-vite", "server/order-tracker.server.ts"), /from "\.\.\/src\/ui-calling\/order-tracker\.surface"/);
  assert.match(read("init-vite", "server/ui.ts"), /orderTrackerImpl,/);
  // The steps template keeps its drafts in init's store.
  run(vite, "new", "stock-count", "--template", "steps");
  assert.match(read("init-vite", "server/stock-count.server.ts"), /import \{ drafts \} from "\.\/store";/);
  assert.match(read("init-vite", "server/stock-count.server.ts"), /`stock_count:\$\{subject\}/);
  // link-account for users who type an employee number: registered with it, and again with another replaces it.
  run(vite, "add", "link-account", "--identifier", "text");
  assert.match(read("init-vite", "src/ui-calling/surface-screen.tsx"), /link_account: \(\) => <LinkAccount identifier="text" \/>,/);
  run(vite, "add", "link-account", "--identifier", "tel");
  assert.equal(read("init-vite", "src/ui-calling/surface-screen.tsx").match(/link_account:/g)?.length, 1);
  assert.match(read("init-vite", "server/identity.ts"), /from "\.\/store";/);
  assert.match(fails(vite, "add", "link-account", "--identifier", "fax"), /email, tel, text/);
  // --base-url on another port: Vite is told to listen there, so links open.
  const vitePort = project("init-vite-port", { scripts: { dev: "vite" }, devDependencies: { vite: "7" } }, ["src"], {
    "vite.config.ts": "import { defineConfig } from 'vite'\n\nexport default defineConfig({\n  plugins: [],\n})\n",
  });
  run(vitePort, "init", "--base-url", "http://localhost:5181");
  assert.match(read("init-vite-port", "vite.config.ts"), /server: \{ port: 5181, strictPort: true, proxy:/);
  console.log("generated  init-vite (+2 surfaces, +1 block), init-vite-port");

  // Postgres: installed, so init writes the Postgres store; the steps template uses its drafts the same way, and a
  // block that needs SQLite is refused with a reason.
  const pgApp = project("init-next-postgres", { dependencies: { next: "16", "@ui-calling/postgres": "0.0.1" } }, ["app"]);
  const pgOut = run(pgApp, "init");
  assert.doesNotMatch(pgOut, /ExperimentalWarning/, "no SQLite note on Postgres");
  assert.match(pgOut, /UI_CALLING_PAGE_TITLE/, "the hint doesn't depend on the store");
  assert.match(read("init-next-postgres", "ui-calling/store.ts"), /export const store = postgresStore\(pool\)/);
  assert.match(pgOut, /DATABASE_URL/);
  // pg's types are for development, and here the repo's node_modules has them, as a workspace root would.
  assert.match(pgOut, /npm install [^\n]* pg\b(?![^\n]*@types)/);
  assert.doesNotMatch(pgOut, /@types\/pg/);
  assert.doesNotMatch(pgOut, /@ui-calling\/sqlite/);
  assert.equal(JSON.parse(read("init-next-postgres", "ui-calling.json")).store, "postgres");
  run(pgApp, "new", "intake", "--template", "steps");
  assert.match(read("init-next-postgres", "ui-calling/intake.server.ts"), /import \{ drafts \} from "\.\/store";/);
  assert.match(fails(pgApp, "add", "link-account"), /needs the SQLite store/);
  assert.match(fails(pgApp, "init", "--store", "mysql"), /"sqlite" or "postgres"/);
  // Switching back to SQLite rewrites store.ts without --force, and the surface stays registered.
  const backToSqlite = run(pgApp, "init", "--store", "sqlite");
  assert.match(backToSqlite, /store switched to sqlite/);
  assert.match(backToSqlite, sqliteNote, "the SQLite note once the store is SQLite again");
  assert.match(read("init-next-postgres", "ui-calling/store.ts"), /export const store = sqliteStore\(/);
  assert.match(read("init-next-postgres", "ui-calling/ui.ts"), /intakeImpl,/);
  assert.equal(JSON.parse(read("init-next-postgres", "ui-calling.json")).store, "sqlite");
  // Every package installed (to try it out): SQLite, which runs without a database.
  const both = project("init-next-both", { dependencies: { next: "16", "@ui-calling/postgres": "0.0.1", "@ui-calling/sqlite": "0.0.1" } }, ["app"]);
  assert.match(run(both, "init"), /--store postgres for Postgres/);
  assert.equal(JSON.parse(read("init-next-both", "ui-calling.json")).store, "sqlite");
  console.log("generated  init-next-postgres (+1 surface), init-next-both");

  // React Router 7 builds on Vite but has its own server: two routes, no Hono, no proxy.
  const rr = project("init-react-router", { scripts: { dev: "react-router dev --port 5320" }, dependencies: { "react-router": "7" }, devDependencies: { "@react-router/dev": "7", vite: "7" } }, ["app/routes/+types"], {
    "app/routes.ts": 'import { type RouteConfig, index } from "@react-router/dev/routes";\n\nexport default [index("routes/home.tsx")] satisfies RouteConfig;\n',
    "app/app.css": '@import "tailwindcss";\n\nhtml,\nbody {\n  @apply bg-white dark:bg-gray-950;\n}\n',
    // What `react-router typegen` would generate for the two routes, so the typecheck below covers them.
    "app/routes/+types/api.ui.ts": "export namespace Route {\n  export type LoaderArgs = { request: Request };\n  export type ActionArgs = { request: Request };\n}\n",
    "app/routes/+types/s.$token.ts":
      "export namespace Route {\n  type Data = { returnUrl?: string; title?: string };\n  export type HeadersFunction = () => Record<string, string>;\n  export type MetaFunction = (args: { loaderData: Data | undefined }) => unknown[];\n  export type ComponentProps = { params: { token: string }; loaderData: Data };\n}\n",
  });
  const rrOut = run(rr, "init", "--time-zone", "Europe/Madrid");
  assert.match(rrOut, /Setting up ui-calling for React Router/);
  assert.match(rrOut, /(?<!VITE_)UI_CALLING_PAGE_TITLE[^\n]*link preview/);
  assert.doesNotMatch(rrOut, /VITE_UI_CALLING_PAGE_TITLE|Generated by create next app/);
  assert.doesNotMatch(rrOut, /dev:api/);
  assert.ok(!existsSync(join(rr, "server/index.ts")), "no Hono server: React Router has its own");
  assert.match(read("init-react-router", "app/routes.ts"), /import \{ type RouteConfig, index, route \}[\s\S]*route\("api\/ui\/\*", "routes\/api\.ui\.ts"\),\n  route\("s\/:token", "routes\/s\.\$token\.tsx"\),\n  index\("routes\/home\.tsx"\)\] satisfies/);
  assert.match(read("init-react-router", "app/routes/api.ui.ts"), /from "\.\.\/\.\.\/server\/ui"/);
  assert.match(read("init-react-router", "app/routes/s.$token.tsx"), /from "\.\.\/ui-calling\/surface-screen"/);
  const rrPage = read("init-react-router", "app/routes/s.$token.tsx");
  assert.match(rrPage, /\{ property: "og:title", content: loaderData\.title \}, \{ property: "og:site_name", content: loaderData\.title \}/);
  assert.match(rrPage, /\{ name: "robots", content: "noindex, nofollow" \}/);
  assert.match(read("init-react-router", "server/ui.ts"), /http:\/\/localhost:5320/, "the port from the dev script");
  assert.match(read("init-react-router", "server/ui.ts"), /timeZone: "Europe\/Madrid"/);
  assert.match(read("init-react-router", "server/ui.ts"), /process\.loadEnvFile\(\)/);
  assert.match(read("init-react-router", "app/app.css"), /@import "\.\/ui-calling\/tokens\.css";/);
  assert.match(rrOut, /bg-background text-foreground/, "the starter's html/body background is pointed out");
  // again: routes.ts isn't patched twice, and an untouched ui.ts isn't reported as yours
  assert.doesNotMatch(run(rr, "init", "--force"), /saved|you had changed/);
  assert.equal(read("init-react-router", "app/routes.ts").match(/api\/ui/g)?.length, 1);
  run(rr, "new", "todays-route");
  assert.match(read("init-react-router", "server/ui.ts"), /todaysRouteImpl,/);
  // init --force after new: the files are rewritten, and the surface is registered again.
  run(rr, "init", "--force");
  assert.match(read("init-react-router", "server/ui.ts"), /import \{ todaysRouteImpl \} from "[^"]+";[\s\S]*todaysRouteImpl,\n\s*\/\* ui-calling:surfaces \*\//);
  assert.equal(read("init-react-router", "server/ui.ts").match(/todaysRouteImpl,/g)?.length, 1);
  assert.match(read("init-react-router", "app/ui-calling/surface-screen.tsx"), /todays_route: \(\) => <TodaysRoute \/>,/);
  // `<command> --help` prints that command only.
  const help = run(rr, "init", "--help");
  assert.match(help, /--framework next\|vite\|react-router\|other/);
  assert.doesNotMatch(help, /whatsapp dev/);
  rmSync(join(rr, "app/routes.ts")); // the fixture's own file: it imports @react-router/dev, which the repo doesn't install
  console.log("generated  init-react-router (+1 surface)");

  // A plain Express app: the Node handler, the screens' page, and a .gitignore when there's none.
  const ex = project("init-express", { scripts: { dev: "tsx watch server.ts" }, dependencies: { express: "5" } });
  // A voice agent texts the link: --deliver sms, never "message" (the model would read the URL out on the call).
  assert.match(fails(ex, "init", "--deliver", "whatsapp"), /--deliver is "button", "message" or "sms"/);
  const exOut = run(ex, "init", "--time-zone", "Europe/Madrid", "--deliver", "sms");
  assert.doesNotMatch(exOut, /PAGE_TITLE/, "init writes no page here, so nothing reads the title");
  assert.match(read("init-express", "server/ui.ts"), /deliverLinks: "sms"/);
  assert.match(read("init-express", "server/ui.ts"), /"sms": your code texts the link/);
  assert.doesNotMatch(read("init-express", "server/ui.ts"), /\(MCP, SMS\)/);
  assert.match(exOut, /Setting up ui-calling for Express/);
  assert.match(exOut, /uiCallingNodeHandler\(ui, \{ dev:/);
  assert.match(exOut, /before any body parser/);
  assert.match(exOut, /react react-dom vite @vitejs\/plugin-react tailwindcss @tailwindcss\/vite/, "the screens' page needs React and a bundler");
  assert.match(read("init-express", ".gitignore"), /^\.ui-calling\/$/m, "created when missing: Tailwind v4 scans what git doesn't ignore");
  // Express on "module": "nodenext": every relative import the CLI writes ends in .js (the final typecheck resolves them).
  const nn = project("init-express-nodenext", { type: "module", dependencies: { express: "5" } }, [], {
    // As `tsc --init` writes it: comments, and options left commented out (not set).
    "tsconfig.json": '{\n  // Visit https://aka.ms/tsconfig\n  "compilerOptions": {\n    "module": "nodenext",\n    // "allowImportingTsExtensions": true,\n    /* "rewriteRelativeImportExtensions": true, */\n    "moduleResolution": "nodenext"\n  }\n}\n',
  });
  // Like `tsc --init`: .js, which Node itself can't load, so init says how to get .ts imports.
  assert.match(run(nn, "init"), /"allowImportingTsExtensions": true/);
  run(nn, "new", "shift-picker");
  run(nn, "new", "intake", "--template", "steps");
  assert.match(read("init-express-nodenext", "server/ui.ts"), /from "\.\/store\.js";/);
  assert.match(read("init-express-nodenext", "server/ui.ts"), /from "\.\/shift-picker\.server\.js";/);
  assert.match(read("init-express-nodenext", "ui-calling/shift-picker.tsx"), /from "\.\/shift-picker\.surface\.js";/);
  assert.match(read("init-express-nodenext", "ui-calling/surface-screen.tsx"), /from "\.\/shift-picker\.js";/);
  // Node ESM without a bundler: Node runs the server's .ts files itself (type stripping) and finds a module only by its
  // real file name, so imports name their .ts/.tsx files. With the app's tsconfig, and with none at all.
  const nodeEsm = [];
  const nodeTs = { compilerOptions: { module: "nodenext", moduleResolution: "nodenext", allowImportingTsExtensions: true, noEmit: true } };
  for (const [name, files, pkg = { type: "module" }] of [
    ["node-esm", { "tsconfig.json": JSON.stringify(nodeTs) }],
    ["node-esm-no-tsconfig", {}],
    // The settings come from the file tsconfig.json extends.
    ["node-esm-extends", { "tsconfig.json": JSON.stringify({ extends: "./tsconfig.base.json" }), "tsconfig.base.json": JSON.stringify(nodeTs) }],
    // An array: later entries override earlier ones (here, a package's Node settings over a bundler base).
    ["node-esm-extends-array", {
      "tsconfig.json": JSON.stringify({ extends: ["./tsconfig.bundler.json", "@tsconfig/node-ts"] }),
      "tsconfig.bundler.json": JSON.stringify({ compilerOptions: { module: "esnext", moduleResolution: "bundler" } }),
      "node_modules/@tsconfig/node-ts/tsconfig.json": JSON.stringify(nodeTs),
    }],
    // ESM by its .mjs files, with no "type": Node still runs .ts with import syntax.
    ["node-mjs", { "server.mjs": "" }, { scripts: { dev: "node server.mjs" } }],
  ]) {
    const dir = project(name, { ...pkg, devDependencies: { vite: "7" } }, [...new Set(Object.keys(files).map((f) => dirname(f)))], files);
    const out = run(dir, "init", "--framework", "other");
    if (!files["tsconfig.json"]) assert.match(out, /allowImportingTsExtensions/, "says how to typecheck .ts imports");
    run(dir, "new", "my-case");
    run(dir, "new", "intake", "--template", "steps");
    // `export const case` doesn't parse; `Card` would clash with the screen's own import.
    assert.match(fails(dir, "new", "case"), /reserves/);
    assert.match(fails(dir, "new", "card"), /clashes with a name/);
    assert.match(read(name, "server/ui.ts"), /from "\.\/store\.ts";/);
    assert.match(read(name, "server/ui.ts"), /from "\.\/my-case\.server\.ts";/);
    assert.match(read(name, "server/intake.server.ts"), /from "\.\.\/ui-calling\/intake\.surface\.ts";/);
    assert.match(read(name, "ui-calling/surface-screen.tsx"), /from "\.\/intake\.tsx";/);
    assert.match(read(name, "ui-calling/intake.tsx"), /from "\.\/parts\/step-bar\.tsx";/);
    // What Node does: every relative import is a file that exists under exactly that name.
    const walk = (d) => readdirSync(d, { withFileTypes: true }).flatMap((e) => (e.isDirectory() ? walk(join(d, e.name)) : /\.tsx?$/.test(e.name) ? [join(d, e.name)] : []));
    for (const f of walk(dir)) {
      for (const [, p] of readFileSync(f, "utf8").matchAll(/from "(\.\.?\/[^"]+)"/g)) {
        if (!p.endsWith(".css")) assert.ok(existsSync(join(f, "..", p)) && /\.tsx?$/.test(p), `${f.slice(tmp.length + 1)} imports "${p}", which Node can't load`);
      }
    }
    nodeEsm.push(name);
  }
  // tsconfig.json gains the flag after init wrote .js imports: new ones name .ts, and the old ones are pointed out.
  writeFileSync(join(nn, "tsconfig.json"), JSON.stringify(nodeTs));
  assert.match(run(nn, "new", "payslip"), /server\/ui\.ts and ui-calling\/surface-screen\.tsx still import/);
  assert.match(read("init-express-nodenext", "server/ui.ts"), /from "\.\/payslip\.server\.ts";/);
  nodeEsm.push("init-express-nodenext");
  // The voice-agent recipe as a newcomer follows it (UIC-41..46): install, init --deliver sms, new, its files pasted in.
  // The final typecheck covers them; the check runs a whole simulated call, with no API key and no network.
  const voice = project("voice-agent", { type: "module", dependencies: { express: "5" } }, ["ui-calling"]);
  assert.match(run(voice, "init", "--deliver", "sms"), /npx ui-calling guide voice-agent/);
  run(voice, "new", "pick-slot");
  const recipe = readFileSync(join(root, "packages/cli/recipes/voice-agent.md"), "utf8");
  // Each file's block starts with a comment naming it: // in code, <!-- --> in HTML, /* */ in CSS.
  for (const file of ["server/voice.ts", "server/voice.check.ts", "server/live-call.ts", "vite.config.ts", "index.html", "ui-calling/screen.tsx", "ui-calling/screen.css"]) {
    const block = recipe.match(new RegExp("```\\w+\\n((?://|<!--|/\\*) " + file.replace(/\./g, "\\.") + ":[^]*?)```"))?.[1];
    assert.ok(block, `voice-agent.md has a \`${file}\` block`);
    writeFileSync(join(voice, file), block);
  }
  const env = { ...process.env, ANTHROPIC_API_KEY: "", TWILIO_ACCOUNT_SID: "" };
  const checked = execFileSync("npx", ["tsx", "-C", "ui-calling-source", "server/voice.check.ts"], { cwd: voice, stdio: "pipe", env }).toString();
  assert.match(checked, /^ok: /m, checked);
  assert.match(checked, /\[sms to \+34600000001\] Abrir: http:\/\/localhost:\d+\/s\//, "the SMS has the link's label, in the caller's language");
  // "Try the screen in a browser" (UIC-74): the call stays open, prints the link, says what a tap did, and hangs up
  // on Ctrl+C. On its own port, with baseUrl changed to match, as "One port, two places" says.
  const livePort = 3198;
  const uiTs = join(voice, "server/ui.ts");
  const initUi = readFileSync(uiTs, "utf8");
  assert.match(initUi, /"http:\/\/localhost:3000"/);
  writeFileSync(uiTs, initUi.replace('"http://localhost:3000"', `"http://localhost:${livePort}"`));
  try {
    await liveCall(voice, env, livePort);
  } finally {
    writeFileSync(uiTs, initUi);
  }
  nodeEsm.push("voice-agent");
  // "Photos" gives a whole woken() and answer() (UIC-71): swapped into the server, they typecheck and the call still
  // passes the same check. Photos themselves are tested in scripts/test-twilio.ts ("speakScreenEvents photo").
  const photos = project("voice-agent-photos", { type: "module", dependencies: { express: "5" } }, ["ui-calling"]);
  run(photos, "init", "--deliver", "sms");
  run(photos, "new", "pick-slot");
  for (const file of ["server/voice.check.ts", "vite.config.ts", "index.html", "ui-calling/screen.tsx", "ui-calling/screen.css"]) copyFileSync(join(voice, file), join(photos, file));
  const photoBlocks = [...recipe.slice(recipe.indexOf("**Photos.**")).matchAll(/```ts\n([^]*?)```/g)].slice(0, 2).map((m) => m[1]);
  const [photoImport, ...photoWoken] = photoBlocks[0].split("\n\n");
  let server = readFileSync(join(voice, "server/voice.ts"), "utf8");
  const swap = (from, to, by) => {
    const start = server.indexOf(from);
    const end = server.indexOf(to, start);
    assert.ok(start >= 0 && end > start, `voice.ts has ${from.trim()}`);
    server = server.slice(0, start) + by + server.slice(end);
  };
  swap('import { anthropicToolResult, anthropicTools } from "@ui-calling/anthropic";', "\n", photoImport.trim());
  swap("  async function woken(", "\n});", photoWoken.join("\n\n").trimEnd());
  swap("  async function answer(", "\n\n  async function runTools(", photoBlocks[1].trimEnd());
  writeFileSync(join(photos, "server/voice.ts"), server);
  const photoChecked = execFileSync("npx", ["tsx", "-C", "ui-calling-source", "server/voice.check.ts"], { cwd: photos, stdio: "pipe", env }).toString();
  assert.match(photoChecked, /^ok: /m, photoChecked);
  nodeEsm.push("voice-agent-photos");
  console.log("ok         voice-agent recipe: its server typechecks and passes its own check, also with the Photos woken() and answer(), and live-call.ts keeps a call open");
  // The appointment block (UIC-187): in a new app, `add appointment` alone is a screen that books a made-up
  // appointment end to end, and `events` shows the booking's reference. On a real server, through the dev routes and
  // the commands a newcomer runs (`link`, then `events`), with the screen's taps sent over HTTP.
  {
    const appt = project("appointment", { type: "module", dependencies: { express: "5" } }, ["ui-calling"]);
    run(appt, "init");
    // A store.ts from an init before drafts.claim (UIC-193): add puts claim and delete in, and leaves the rest alone.
    const storePath = join(appt, "server/store.ts");
    const older = readFileSync(storePath, "utf8").replace(/\n  \/\*\* Keep `value` only[\s\S]*?\n(?=};)/, "\n");
    assert.doesNotMatch(older, /async claim\(/, "the store.ts of an older init");
    writeFileSync(storePath, older);
    const added = run(appt, "add", "appointment");
    assert.match(added, /appointment/);
    assert.match(added, /update +server\/store\.ts \(drafts\.claim and drafts\.delete, which appointment books with; before: \.ui-calling\/backup\/[^)]*store\.ts\.bak\)/);
    assert.doesNotMatch(added, /files you had changed/, "completing store.ts isn't rewriting a file of yours");
    const upgraded = readFileSync(storePath, "utf8");
    assert.match(upgraded, /async claim\(key: string, value: unknown\)/);
    assert.equal(upgraded.replace(/\n  \/\*\* Keep `value` only[\s\S]*?\n(?=};)/, "\n"), older, "nothing else in it changed");
    assert.doesNotMatch(run(appt, "add", "appointment", "--force"), /store\.ts/, "once it has claim, add leaves it");
    // From before init wrote drafts (only the store), on SQLite and Postgres: add appends init's whole drafts.
    for (const [name, deps] of [["appointment-nodrafts", {}], ["appointment-nodrafts-pg", { "@ui-calling/postgres": "*", pg: "8" }]]) {
      const dir = project(name, { type: "module", dependencies: { express: "5", ...deps } }, ["ui-calling"]);
      run(dir, "init");
      const file = join(dir, "server/store.ts");
      const full = readFileSync(file, "utf8");
      const bare = full.slice(0, full.lastIndexOf("\n/**", full.indexOf("export const drafts")) + 1);
      assert.doesNotMatch(bare, /export const drafts/);
      assert.match(bare, name.endsWith("-pg") ? /export const store = postgresStore\(/ : /export const store = sqliteStore\(/);
      writeFileSync(file, bare);
      assert.match(run(dir, "add", "appointment"), /update +server\/store\.ts/);
      const now = readFileSync(file, "utf8");
      assert.ok(now.startsWith(bare.trimEnd()), "what it had is kept");
      assert.match(now, /export const drafts = \{[^]*async claim\(/);
      nodeEsm.push(name); // typechecked with the rest: the drafts add appended must compile
    }
    // A store.ts add can't read: it says what to do and changes nothing.
    {
      const dir = project("appointment-ownstore", { type: "module", dependencies: { express: "5" } }, ["ui-calling"]);
      run(dir, "init");
      const mine = 'export const drafts = { get: async () => undefined, set: async () => {} };\n';
      writeFileSync(join(dir, "server/store.ts"), mine);
      assert.match(run(dir, "add", "appointment"), /todo +server\/store\.ts: appointment books with drafts\.claim/);
      assert.equal(readFileSync(join(dir, "server/store.ts"), "utf8"), mine);
      rmSync(dir, { recursive: true, force: true }); // left without claim on purpose: it wouldn't typecheck
    }
    assert.match(read("appointment", "server/ui.ts"), /appointmentImpl,/);
    assert.match(read("appointment", "ui-calling/surface-screen.tsx"), /Appointment/);
    assert.match(read("appointment", "server/appointment.server.ts"), /Acme Clinic/, "made-up data, ready to replace");
    writeFileSync(
      join(appt, "server/serve.ts"),
      'import { createServer } from "node:http";\nimport { uiCallingNodeHandler } from "@ui-calling/server/node";\nimport { ui } from "./ui.ts";\n\n' +
        'const server = createServer(uiCallingNodeHandler(ui, { dev: true }));\nserver.listen(0, "127.0.0.1", () => console.log(`listening on ${(server.address() as { port: number }).port}`));\n',
    );
    // One database for every instance started here: the runtime's sessions and events, and the block's bookings.
    const env = { ...process.env, UI_CALLING_DEV_KEY: "appointment-check-0123456789", UI_CALLING_DB: join(appt, ".ui-calling/check.db") };
    const servers = [];
    /** Start an instance of the app's server: a restart, or a second instance next to the first. */
    const start = async () => {
      const child = spawn(join(root, "node_modules/.bin/tsx"), ["-C", "ui-calling-source", "server/serve.ts"], { cwd: appt, env, stdio: ["ignore", "pipe", "pipe"], detached: true });
      const server = { child, out: "" };
      servers.push(server);
      child.stdout.on("data", (d) => (server.out += d));
      child.stderr.on("data", (d) => (server.out += d));
      child.on("error", (err) => (server.out += `\nspawn failed: ${err.message}`));
      for (const t = Date.now(); !/listening on \d+/.test(server.out); await new Promise((r) => setTimeout(r, 20))) {
        if (Date.now() - t > 30_000) assert.fail(`appointment server didn't start\n${server.out}`);
      }
      server.url = `http://127.0.0.1:${server.out.match(/listening on (\d+)/)[1]}`;
      return server;
    };
    const stop = async (server) => {
      if (server.child.exitCode !== null || server.child.signalCode !== null) return;
      const gone = new Promise((r) => server.child.once("exit", r));
      try {
        process.kill(-server.child.pid, "SIGKILL");
      } catch {} // already gone
      await gone;
    };
    const logs = () => servers.map((s) => s.out).join("\n---\n");
    try {
      let server = await start();
      const cmd = (...args) => execFileSync("node", [cli, ...args, "--url", server.url], { cwd: appt, env, stdio: "pipe" }).toString();
      // No input needed: `link appointment` opens it, and what the agent is told lists free times, not a TODO.
      const linked = cmd("link", "appointment");
      assert.doesNotMatch(linked, /TODO/);
      assert.match(linked, /Free times/);
      // Made-up data says so (UIC-192): the server file marks it, so the agent doesn't confirm it as a real booking.
      assert.match(linked, /Sample data: the clinic and its times are made up, and a booking here isn't saved in any calendar/);
      const tokenOf = (printed) => printed.match(/\/s\/([\w-]+)/)[1];
      const token = tokenOf(linked);
      const api = (t, at = server) => `${at.url}/api/ui/sessions/${t}`;
      const post = async (t, type, payload = {}, at = server) => {
        const r = await fetch(`${api(t, at)}/events`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ type, payload }) });
        const answer = { status: r.status, body: await r.json() };
        if (answer.status >= 500 && !answer.body.retryable) assert.fail(`${type}: ${JSON.stringify(answer)}\n${logs()}`);
        return answer;
      };
      const open = async (t, at = server) => (await fetch(api(t, at))).json();
      const offered = (data) => data.days.flatMap((d) => d.slots.map((s) => s.id));
      const { data } = await open(token);
      assert.equal(data.booking, null);
      assert.equal(data.sample, true, "the server file decides the screen's sample note");
      // From the last day: today's times run out as the clock moves, and the test mustn't race it.
      const [first, second, third] = data.days.at(-1).slots;
      assert.ok(first && second && third, "at least three free times");
      assert.equal((await post(token, "opened")).status, 200);
      // The choice is checked on the server: a time that isn't offered is refused with a reason the screen explains.
      const gone = await post(token, "book", { slot_id: "2000-01-01T09:00" });
      assert.equal(gone.body.reason, "slot_unavailable", JSON.stringify(gone));
      const booked = await post(token, "book", { slot_id: first.id });
      assert.equal(booked.status, 200, JSON.stringify(booked));
      const reference = booked.body.data.booking?.reference;
      assert.match(reference ?? "", /^APT-[A-Z0-9]{6}$/);
      assert.equal(booked.body.data.booking.slotId, first.id);
      // once: true: the same tap again (a reload, a double tap) is the same booking, and another time is refused.
      const again = await post(token, "book", { slot_id: first.id });
      assert.equal(again.body.repeat, true);
      assert.equal(again.body.data.booking.reference, reference);
      assert.equal((await post(token, "book", { slot_id: second.id })).body.reason, "already_booked");
      // What the agent reads: the booking and its reference, as the final event's outcome.
      const events = cmd("events");
      assert.match(events, new RegExp(`User asked to book ${first.id.replace("T", " at ")}`));
      assert.match(events, new RegExp(`Reference ${reference}`));
      assert.match(events, /Sample data: the clinic and its times are made up, and a booking here isn't saved in any calendar/);

      // UIC-193: a restart after booking, before the user taps Finish. The link still shows the booking, its time
      // isn't offered again, and nothing reaches the agent as a second booking.
      await stop(server);
      server = await start();
      const reopened = await open(token);
      assert.equal(reopened.data?.booking?.reference, reference, `after a restart the link shows its booking: ${JSON.stringify(reopened)}`);
      assert.ok(!offered(reopened.data).includes(first.id), "a booked time isn't offered again after a restart");
      assert.equal((await post(token, "book", { slot_id: first.id })).body.data?.booking?.reference, reference, "the same tap after a restart: the same booking");
      assert.equal((await post(token, "book", { slot_id: third.id })).body.reason, "already_booked", "another time after a restart: refused");
      const fresh = await open(tokenOf(cmd("link", "appointment")));
      assert.ok(!offered(fresh.data).includes(first.id), "nor on another link");
      assert.deepEqual([...new Set(cmd("events").match(/Reference APT-\w+/g))], [`Reference ${reference}`], "the agent read one booking, never a second");

      // Two instances, two links, the same free time at once: one books it, the other is refused with
      // slot_unavailable, and that link no longer offers it. In memory, each instance had its own diary: both booked.
      const other = await start();
      const [one, two] = [tokenOf(cmd("link", "appointment")), tokenOf(cmd("link", "appointment"))];
      for (const t of [one, two]) assert.equal((await post(t, "opened")).status, 200);
      const last = offered((await open(one)).data).at(-1);
      const raced = await Promise.all([post(one, "book", { slot_id: last }, server), post(two, "book", { slot_id: last }, other)]);
      assert.deepEqual(raced.map((r) => r.status).sort(), [200, 422], `one booking for one time: ${JSON.stringify(raced)}`);
      const loser = raced[0].status === 422 ? one : two;
      assert.equal(raced.find((r) => r.status === 422).body.reason, "slot_unavailable");
      assert.ok(!offered((await open(loser, other)).data).includes(last), "the refused link no longer offers the time");
      assert.equal((await open(loser, other)).data.booking, null, "and booked nothing");

      // Forced states (UIC-165), on this block: each link answers as the screen expects, and the agent reads it.
      const forced = (...args) => tokenOf(cmd("link", "appointment", ...args));
      const expired = await fetch(api(forced("--state", "expired")));
      assert.equal(expired.status, 410);
      assert.equal((await expired.json()).error, "expired");
      const done = await fetch(api(forced("--state", "completed")));
      assert.equal(done.status, 410, "a link already done is gone, like an expired one");
      assert.equal((await done.json()).error, "completed");
      const refused = await fetch(api(forced("--fail", "slot_unavailable", "--refused")));
      assert.equal(refused.status, 422);
      assert.deepEqual(await refused.json().then((b) => [b.error, b.reason]), ["refused", "slot_unavailable"]);
      const down = forced("--fail", "book:calendar_unavailable", "--retryable");
      const slot = offered((await open(down)).data).at(-1); // the last day: no time crosses the notice period mid-test
      const failed = await post(down, "book", { slot_id: slot });
      assert.equal(failed.status, 502);
      assert.equal(failed.body.retryable, true, "the screen offers to try again");
      assert.ok(offered((await open(down)).data).includes(slot), "a failed booking holds no time");
      const read = cmd("events");
      assert.match(read, /The screen couldn't load its data\. slot_unavailable/);
      assert.match(read, /The user's action did NOT go through\. Attempted: User asked to book .* calendar_unavailable, retryable/);
    } finally {
      for (const s of servers) await stop(s).catch(() => {});
    }
    nodeEsm.push("appointment");
    console.log("ok         appointment block: add, link, book (checked, once), events shows the reference, the data says it's made up; bookings survive a restart, one instance of two wins the same time, forced states");
  }
  // A bundler's tsconfig with allowImportingTsExtensions (create-vite sets it): still no extensions, so the server
  // tsconfig init adds (bundler, without the flag) passes `tsc -b`.
  const viteTs = project("init-vite-ts-ext", { scripts: { dev: "vite" }, devDependencies: { vite: "7" } }, ["src"], {
    "tsconfig.json": JSON.stringify({ compilerOptions: { module: "esnext", moduleResolution: "bundler", allowImportingTsExtensions: true, noEmit: true } }),
  });
  run(viteTs, "init");
  run(viteTs, "new", "order-tracker");
  assert.match(read("init-vite-ts-ext", "server/ui.ts"), /from "\.\/order-tracker\.server";/);
  assert.match(read("init-vite-ts-ext", "server/index.ts"), /from "\.\/ui";/);
  // A workspace member with no tsconfig of its own, typechecked by the workspace root's bundler tsconfig (this repo's
  // apps/demo): no extensions, though it's "type": "module". A .ts suffix would fail that typecheck (TS5097).
  project("workspace", { workspaces: ["apps/*"] }, [], {
    "tsconfig.json": JSON.stringify({ compilerOptions: { module: "esnext", moduleResolution: "bundler", noEmit: true } }),
  });
  const member = project("workspace/apps/web", { type: "module", devDependencies: { vite: "7" } }, ["server", "src"]);
  run(member, "new", "receipt-photo", "--server-dir", "server");
  assert.match(read("workspace/apps/web", "server/receipt-photo.server.ts"), /from "\.\.\/[^"]*receipt-photo\.surface";/);
  console.log("generated  node-esm, node-esm-no-tsconfig, node-esm-extends(-array), node-mjs (+2 surfaces each), init-vite-ts-ext, workspace member");
  // tsconfig `extends`, read as tsc reads it (UIC-23). Two entries sharing a base: tsc resolves each entry with its
  // bases, then lays them over each other in order, so the shared base reached through the last entry overrides the
  // first entry (here: bundler, though the first entry says nodenext). tsc --showConfig is the reference.
  const shared = project("extends-shared-base", { type: "module" }, [], {
    "tsconfig.json": JSON.stringify({ extends: ["./a.json", "./b.json"], files: [] }),
    "base.json": JSON.stringify({ compilerOptions: { module: "esnext", moduleResolution: "bundler" } }),
    "a.json": JSON.stringify({ extends: "./base.json", compilerOptions: { module: "nodenext", moduleResolution: "nodenext" } }),
    "b.json": JSON.stringify({ extends: "./base.json", compilerOptions: { strict: true } }),
  });
  const shown = JSON.parse(execFileSync(join(root, "node_modules/.bin/tsc"), ["--showConfig"], { cwd: shared }).toString());
  assert.equal(shown.compilerOptions.moduleResolution, "bundler", "tsc's own reading of the fixture");
  run(shared, "init", "--framework", "other");
  assert.match(read("extends-shared-base", "server/ui.ts"), /from "\.\/store";/, "bundler: no extension, as tsc resolves it");
  // Swapped, the first entry's own settings come last and win: nodenext, so .js.
  writeFileSync(join(shared, "tsconfig.json"), JSON.stringify({ extends: ["./b.json", "./a.json"], files: [] }));
  assert.equal(JSON.parse(execFileSync(join(root, "node_modules/.bin/tsc"), ["--showConfig"], { cwd: shared }).toString()).compilerOptions.moduleResolution, "nodenext");
  run(shared, "init", "--framework", "other", "--force");
  assert.match(read("extends-shared-base", "server/ui.ts"), /from "\.\/store\.js";/);
  // An `extends` package that isn't installed adds nothing and doesn't throw: the file's own options still count.
  const missingBase = project("extends-missing-package", { type: "module" }, [], {
    "tsconfig.json": JSON.stringify({ extends: ["@tsconfig/not-installed", "./missing.json"], compilerOptions: { module: "nodenext", moduleResolution: "nodenext" } }),
  });
  run(missingBase, "init", "--framework", "other");
  assert.match(read("extends-missing-package", "server/ui.ts"), /from "\.\/store\.js";/);
  // tsc --init writes `"types": []`: init says to add "node" (process.env in the server code), and installs its types.
  const initTs = project("init-tsc-init", { type: "module" }, [], {
    "tsconfig.json": '{\n  "compilerOptions": {\n    "module": "nodenext",\n    "types": [],\n    "exactOptionalPropertyTypes": true\n  }\n}\n',
  });
  const initTsOut = run(initTs, "init", "--framework", "other");
  assert.match(initTsOut, /"types": \[\] without "node"/);
  // Here the repo's node_modules provides the types, as a workspace root would: nothing to install.
  assert.doesNotMatch(initTsOut, /-D @types\//);
  assert.match(initTsOut, /in your global CSS[^\n]*if your app has none yet/);
  assert.match(initTsOut, /tsc passes without them/);
  // Outside any node_modules (`npm init -y`, `tsc --init`): Node's and React's types, as dev dependencies on their own
  // line. npm installs react as a peer of @ui-calling/react, but never @types/react.
  const outside = mkdtempSync(join(tmpdir(), "ui-calling-cli-"));
  try {
    writeFileSync(join(outside, "package.json"), JSON.stringify({ type: "module", dependencies: { react: "19" } }));
    writeFileSync(join(outside, "tsconfig.json"), '{\n  "compilerOptions": {\n    "module": "nodenext",\n    "types": [],\n    "jsx": "react-jsx"\n  }\n}\n');
    // npm_config_user_agent pinned: run by \`pnpm test\`, init would rightly say pnpm here.
    const outsideOut = execFileSync("node", [cli, "init", "--framework", "other"], { cwd: outside, stdio: "pipe", env: { ...process.env, npm_config_user_agent: "npm/11.0.0" } }).toString();
    assert.match(outsideOut, /npm install -D @types\/node @types\/react @types\/react-dom\n/);
  } finally {
    rmSync(outside, { recursive: true, force: true });
  }
  assert.doesNotMatch(initTsOut, /"type": "module" in package\.json/);
  // `npm init -y` writes "type": "commonjs" (and no "type" reads the same): under a Node-resolving tsconfig, tsc reads
  // the generated files as CommonJS and refuses their imports. init says to set "type": "module", first.
  for (const [name, pkg] of [["init-tsc-init-commonjs", { type: "commonjs" }], ["init-tsc-init-no-type", {}]]) {
    const dir = project(name, pkg, [], { "tsconfig.json": '{\n  "compilerOptions": {\n    "module": "nodenext",\n    "types": [\n      "node"\n    ]\n  }\n}\n' });
    const out = run(dir, "init", "--framework", "other");
    assert.match(out, /\d\. Set "type": "module" in package\.json[^]*\d\. Imports end in \.js/, `${name}: says so, before the import notes`);
    if (pkg.type) assert.match(out, /\(it says "commonjs"\)/);
    assert.doesNotMatch(out, /without "node"/);
    assert.equal(JSON.parse(read(name, "package.json")).type, pkg.type, "package.json is the user's to change");
  }
  // A bundler tsconfig doesn't care about "type".
  assert.doesNotMatch(run(project("init-bundler-commonjs", { type: "commonjs" }, [], { "tsconfig.json": JSON.stringify({ compilerOptions: { module: "esnext", moduleResolution: "bundler", types: ["a", "b"] } }) }), "init", "--framework", "other"), /"type": "module"/);
  // An `extends` package hoisted to the workspace root, as npm installs it: found up the folders, as tsc finds it.
  project("hoisted", { workspaces: ["apps/*"] }, ["node_modules/@tsconfig/node16"], {
    "node_modules/@tsconfig/node16/tsconfig.json": JSON.stringify({ compilerOptions: { module: "node16", moduleResolution: "node16" } }),
  });
  const hoisted = project("hoisted/apps/api", { type: "module" }, [], { "tsconfig.json": JSON.stringify({ extends: "@tsconfig/node16/tsconfig.json", files: [] }) });
  assert.equal(JSON.parse(execFileSync(join(root, "node_modules/.bin/tsc"), ["--showConfig"], { cwd: hoisted }).toString()).compilerOptions.moduleResolution, "node16");
  run(hoisted, "init", "--framework", "other");
  assert.match(read("hoisted/apps/api", "server/ui.ts"), /from "\.\/store\.js";/);
  console.log("generated  extends-shared-base (both orders, as tsc --showConfig), extends-missing-package, hoisted extends, init-tsc-init (module, commonjs, no type), init-bundler-commonjs");
  const bare = project("init-bare", {});
  assert.match(run(bare, "init"), /using the generic setup/);
  console.log("generated  init-express, init-express-nodenext, init-bare");

  // A monorepo root isn't an app: refuse instead of writing files nothing uses.
  const mono = project("monorepo", { workspaces: ["apps/*"] }, ["apps/web"]);
  assert.match(fails(mono, "init"), /monorepo root/);
  assert.match(fails(mono, "new", "payslip"), /monorepo root/);
  writeFileSync(join(mono, "apps/web/package.json"), JSON.stringify({ dependencies: { next: "15" } }));
  mkdirSync(join(mono, "apps/web/app"));
  run(join(mono, "apps/web"), "init");
  run(join(mono, "apps/web"), "add", "order-status");
  assert.match(read("monorepo", "apps/web/ui-calling/ui.ts"), /orderStatusImpl,/);
  console.log("generated  monorepo/apps/web (+1 block)");

  // README (UIC-76): every relative link, image and srcset is a real file, every #anchor a heading (GitHub's slugs,
  // the same rule as build-docs.mjs), and the loop diagram's alt is the text build-brand.mjs puts in loop.svg.
  {
    const readme = readFileSync(join(root, "README.md"), "utf8").replace(/^```[\s\S]*?^```/gm, "").replace(/`[^`\n]*`/g, "");
    const slug = (t) => t.toLowerCase().replace(/<[^>]+>/g, "").replace(/&#?\w+;/g, "").replace(/[^\w\s-]/g, "").trim().replace(/\s+/g, "-");
    const anchors = new Set([...readme.matchAll(/^#{1,6} (.+)$/gm)].map(([, h]) => slug(h)));
    const targets = [
      ...[...readme.matchAll(/\]\(([^)\s]+)\)/g)].map((m) => m[1]),
      ...[...readme.matchAll(/\b(?:href|src|srcset)="([^"]+)"/g)].map((m) => m[1]),
    ];
    assert.ok(targets.includes("docs/brand/loop.svg"), "README shows docs/brand/loop.svg");
    for (const target of targets) {
      if (/^(https?:|mailto:)/.test(target)) continue;
      const [path, hash] = target.split("#");
      if (path) assert.ok(existsSync(join(root, path)), `README links to ${path}, which doesn't exist`);
      else assert.ok(anchors.has(hash), `README links to #${hash}, which no heading has`);
    }
    const quotes = (s) => s.replace(/[“”‘’"]/g, "'");
    const alt = readme.match(/<img src="docs\/brand\/loop\.svg"[^>]*\balt="([^"]*)"/)[1];
    const title = readFileSync(join(root, "docs/brand/loop.svg"), "utf8").match(/<title>([^<]*)<\/title>/)[1];
    assert.equal(quotes(alt), quotes(title), "README's loop alt matches LOOP_ALT in build-brand.mjs (run npm run brand, then copy it)");
    console.log(`checked    README: ${targets.length} links, the loop diagram's alt`);
  }

  // npm READMEs (UIC-163): the two pages people land on from npm show the loop, the demo, the quickstart, what's
  // guaranteed (UIC-172) and the repo. npm resolves no relative path, so every link and image there is absolute,
  // and each points at a real file.
  {
    const repo = "https://github.com/pausanchez/ui-calling";
    const raw = "https://raw.githubusercontent.com/pausanchez/ui-calling/main/";
    for (const dir of ["cli", "core"]) {
      const md = readFileSync(join(root, "packages", dir, "README.md"), "utf8");
      const prose = md.replace(/^```[\s\S]*?^```/gm, "");
      const targets = [
        ...[...prose.matchAll(/\]\(([^)\s]+)\)/g)].map((m) => m[1]),
        ...[...prose.matchAll(/\b(?:href|src|srcset)="([^"]+)"/g)].map((m) => m[1]),
      ];
      for (const target of targets) {
        assert.match(target, /^https:\/\//, `packages/${dir}/README.md links to ${target}: npm needs absolute URLs`);
        const local = target.startsWith(raw) ? target.slice(raw.length) : target.startsWith(`${repo}/blob/main/`) ? target.slice(`${repo}/blob/main/`.length) : null;
        if (local) assert.ok(existsSync(join(root, local.split("#")[0])), `packages/${dir}/README.md links to ${local}, which doesn't exist`);
        // A link to the repo's front page with a #section points at a heading of README.md (GitHub's slugs).
        if (target.startsWith(`${repo}#`)) {
          const slug = (t) => t.toLowerCase().replace(/<[^>]+>/g, "").replace(/&#?\w+;/g, "").replace(/[^\w\s-]/g, "").trim().replace(/\s+/g, "-");
          const headings = [...readFileSync(join(root, "README.md"), "utf8").replace(/^```[\s\S]*?^```/gm, "").matchAll(/^#{1,6} (.+)$/gm)].map(([, h]) => slug(h));
          assert.ok(headings.includes(target.slice(repo.length + 1)), `packages/${dir}/README.md links to ${target}, which no heading of README.md has`);
        }
      }
      for (const [what, url] of [["the demo GIF", `${raw}docs/demo.gif`], ["the public demo", "https://ui-calling-try.vercel.app"], ["the quickstart", `${repo}/blob/main/docs/quickstart.md`], ["the repo", repo], ["what's guaranteed (UIC-172)", `${repo}/blob/main/docs/guarantees.md`]])
        assert.ok(targets.includes(url), `packages/${dir}/README.md shows ${what} (${url})`);
    }
    // The production notes are the same on both pages: edit one, copy it to the other.
    const notes = (dir) => readFileSync(join(root, "packages", dir, "README.md"), "utf8").match(/^## Before production\n[\s\S]*?(?=\n\*\*Preview\*\*)/m)?.[0];
    assert.ok(notes("core"), "packages/core/README.md has a ## Before production section");
    assert.equal(notes("cli"), notes("core"), "packages/cli/README.md and packages/core/README.md have the same ## Before production section");
    // The preview notice (UIC-184): the same words on GitHub and on both npm pages, starting with what's already firm,
    // and from npm one click to what's left before stable and to the release notes.
    const notice = (file) => readFileSync(join(root, file), "utf8").match(/^\*\*Preview\b.*$/m)?.[0];
    const words = (line) => line?.replace(/\[([^\]]+)\]\([^)]+\)/g, "$1");
    for (const file of ["README.md", "packages/core/README.md", "packages/cli/README.md"]) {
      assert.ok(notice(file), `${file} has a **Preview** notice`);
      assert.equal(words(notice(file)), words(notice("README.md")), `${file}'s preview notice says what README.md's does`);
      assert.doesNotMatch(notice(file), /not ready for production/i, `${file}'s preview notice leads with what's firm`);
    }
    for (const dir of ["cli", "core"]) {
      const line = notice(`packages/${dir}/README.md`);
      assert.ok(line.includes(`${repo}/blob/main/ROADMAP.md#toward-010-stable`), `packages/${dir}/README.md links to what's left before stable`);
      assert.ok(line.includes(`${repo}/releases`), `packages/${dir}/README.md links to the release notes`);
    }
    assert.match(readFileSync(join(root, "ROADMAP.md"), "utf8"), /^## Toward 0\.1\.0 \(stable\)$/m, "ROADMAP.md keeps the heading the notice links to");
    console.log("checked    npm READMEs: cli and core, absolute links to the GIF, demo, quickstart, guarantees and repo; one preview notice");
  }

  // Docs landing (UIC-77): the site builds, the home page has the landing and its script, and the SDK tabs (each
  // adapter README's snippet) import only names the package exports, as pinned in scripts/api.json.
  {
    const site = join(tmp, "docs-site");
    execFileSync(process.execPath, [join(root, "scripts/build-docs.mjs")], { env: { ...process.env, DOCS_OUT: site } });
    const home = readFileSync(join(site, "index.html"), "utf8");
    assert.ok(home.includes('id="loop"') && existsSync(join(site, "landing.js")), "index.html has the live loop and landing.js");
    assert.ok(!home.includes("{{"), "every placeholder in docs-landing.html is filled");
    assert.ok(!home.includes("docs/brand/banner.svg"), "the landing replaces README's banner on the home page");
    const api = JSON.parse(readFileSync(join(root, "scripts/api.json"), "utf8"));
    const sdks = [...home.matchAll(/data-sdk="([a-z-]+)"/g)].map((m) => m[1]);
    assert.deepEqual(sdks, ["anthropic", "openai", "ai-sdk", "bedrock", "adk", "mcp"]);
    for (const dir of sdks) {
      const readmeMd = readFileSync(join(root, "packages", dir, "README.md"), "utf8");
      assert.match(readmeMd, /^<!-- landing\b.*-->\n```ts\n/m, `packages/${dir}/README.md marks its landing snippet with <!-- landing -->`);
      const panel = home.match(new RegExp(`id="sdk-${dir}"[\\s\\S]*?</code>`))[0].replace(/&quot;/g, '"');
      const imports = [...panel.matchAll(/import (?:type )?\{([^}]+)\} from "(@ui-calling\/[^"]+)"/g)];
      assert.ok(imports.length, `the ${dir} tab imports from @ui-calling`);
      for (const [, names, pkg] of imports)
        for (const name of names.split(",").map((n) => n.trim().replace(/^type\s+/, "").replace(/\s+as\s+\w+$/, "")).filter(Boolean)) {
          // Types aren't in api.json (it pins runtime exports): check them against the package's source instead.
          const src = readFileSync(join(root, "packages", pkg.split("/")[1], "src/index.ts"), "utf8");
          assert.ok(api[pkg]?.includes(name) || new RegExp(`\\b${name}\\b`).test(src), `the ${dir} tab (packages/${dir}/README.md) imports ${name} from ${pkg}, which isn't exported`);
        }
    }
    console.log(`checked    docs landing: the loop, ${sdks.length} SDK tabs against scripts/api.json`);
  }

  // Docs site (UIC-78), on the site built above: every page has the theme, search, "Copy as Markdown" and "For
  // agents" controls; the Markdown next to each page is its source with absolute links, which resolve; llms.txt lists every page and its
  // links resolve; the search index has every recipe; the recipes page shows the README table as cards; callouts.
  {
    const site = join(tmp, "docs-site");
    const docs = await import(new URL("./build-docs.mjs", import.meta.url));
    const htmlPages = [];
    const walk = (dir) => {
      for (const f of readdirSync(join(site, dir), { withFileTypes: true })) {
        if (f.isDirectory() && f.name !== "docs") walk(join(dir, f.name));
        else if (f.name.endsWith(".html")) htmlPages.push(join(dir, f.name));
      }
    };
    walk("");
    assert.equal(htmlPages.length, 22, "the site has its 22 pages");
    const llms = readFileSync(join(site, "llms.txt"), "utf8");
    const llmsLinks = [...llms.matchAll(/^- \[[^\]]+\]\(([^)]+)\): \S/gm)].map((m) => m[1]);
    let mdLinks = 0;
    for (const page of htmlPages) {
      const html = readFileSync(join(site, page), "utf8");
      const md = page.replace(/\.html$/, ".md");
      for (const needle of ['class="theme-btn"', 'class="search-btn"', '<dialog class="search"', `data-copy-md="${md.split("/").pop()}"`, 'class="agents"', "llms.txt", 'localStorage.getItem("uic-theme")'])
        assert.ok(html.includes(needle), `${page} has ${needle}`);
      // The inline theme script runs before the stylesheet, so the page never paints in the wrong scheme.
      assert.ok(html.indexOf('localStorage.getItem("uic-theme")') < html.indexOf('rel="stylesheet"'), `${page}: the theme is set before the stylesheet`);
      assert.ok(!html.includes("<picture>"), `${page}: <picture>s are rendered per theme (themedPictures)`);
      const src = html.match(/<p class="source">Source: <a href="https:\/\/github\.com\/pausanchez\/ui-calling\/blob\/main\/([^"]+)"/)[1];
      // The served Markdown is the source with only its link targets changed.
      const served = readFileSync(join(site, md), "utf8");
      const page_ = docs.docsPages.find((p) => p.src === src);
      assert.equal(served, docs.servedMarkdown(page_), `${md} is servedMarkdown(${src})`);
      const targetsOut = (s) => s.replace(/\]\([^)\s]+/g, "](L").replace(/\b(href|src|srcset)="[^"]+"/g, '$1="L"');
      assert.equal(targetsOut(served), targetsOut(readFileSync(join(root, src), "utf8")), `${md} differs from ${src} only in link targets`);
      // Every link an agent can follow resolves: no relative ones left, the site's to a built file and heading.
      const prose = served.replace(/^[ \t]*```[\s\S]*?^[ \t]*```[ \t]*$/gm, "").replace(/`[^`\n]*`/g, "");
      for (const link of [...prose.matchAll(/\]\(([^)\s]+)/g), ...prose.matchAll(/\b(?:href|src|srcset)="([^"]+)"/g)].map((m) => m[1])) {
        if (/^(mailto:|\/)/.test(link) || (/^https?:/.test(link) && !link.startsWith(docs.SITE))) continue;
        assert.ok(link.startsWith("#") || link.startsWith(docs.SITE), `${md} links to ${link}: relative, so it breaks outside the repo`);
        const [path, hash] = link.startsWith("#") ? [md, link.slice(1)] : link.slice(docs.SITE.length).split("#");
        const file = path || "index.html";
        assert.ok(existsSync(join(site, file)), `${md} links to ${link}, which the site doesn't have`);
        if (hash) assert.ok(readFileSync(join(site, file.replace(/\.md$/, ".html")), "utf8").includes(`id="${hash}"`), `${md} links to ${link}, which no heading has`);
        mdLinks++;
      }
      assert.ok(llmsLinks.includes(`${docs.SITE}${md}`), `llms.txt lists ${md}`);
      const recipe = page.match(/^recipes\/(?!index)(.+)\.html$/)?.[1];
      if (recipe) assert.ok(html.includes(`<code>npx ui-calling guide ${recipe}</code>`), `${page} shows npx ui-calling guide ${recipe}`);
    }
    for (const link of llmsLinks) assert.ok(link.startsWith(docs.SITE) && existsSync(join(site, link.slice(docs.SITE.length))), `llms.txt links to ${link}, which the site doesn't have`);
    assert.equal(llmsLinks.length, htmlPages.length, "llms.txt lists each page once");

    const searchJs = readFileSync(join(site, "search.js"), "utf8");
    assert.match(searchJs, /^window\.__uicSearch = \[/, "search.js sets window.__uicSearch (a script, so it loads on file://)");
    const index = JSON.parse(searchJs.replace(/^window\.__uicSearch = /, "").replace(/;\n$/, ""));
    const recipesPage = readFileSync(join(site, "recipes/index.html"), "utf8");
    const rows = docs.recipeIndex();
    assert.equal(rows.length, readdirSync(join(root, "packages/cli/recipes")).filter((f) => f.endsWith(".md") && f !== "README.md").length, "recipes/README.md's table has a row for every recipe");
    for (const { name } of rows) {
      const title = readFileSync(join(root, "packages/cli/recipes", `${name}.md`), "utf8").match(/^# (.+)$/m)[1];
      assert.ok(index.some((e) => e.u === `recipes/${name}.html` && e.h === title && e.k?.includes(name)), `search.json has the recipe ${name} ("${title}")`);
      assert.match(recipesPage, new RegExp(`<a class="recipe-card" href="${name}\\.html" data-recipe="${name}"><svg [^>]*>`), `recipes/index.html has a card with an icon for ${name}`);
    }
    for (const e of index) assert.ok(existsSync(join(site, e.u.split("#")[0])), `search.json points at ${e.u}`);
    assert.ok(!recipesPage.includes("<table>"), "the recipes table is cards on the site");

    assert.match(docs.callout("<p>[!WARNING]\nMind the gap.</p>\n"), /^<div class="callout callout-warning" role="note"><p class="callout-title"><svg[^>]*>.*<\/svg>Warning<\/p><p>Mind the gap\.<\/p>/);
    assert.match(docs.callout("<p>[!NOTE]</p>\n<p>On its own line.</p>\n"), /callout-note.*Note<\/p><p>On its own line\.<\/p>/s);
    // As marked renders a quote's inside: the alert's text may start with inline HTML.
    const { marked } = await import("marked");
    assert.match(docs.callout(marked.parse("[!NOTE]\n`x` is a value.")), /Note<\/p><p><code>x<\/code> is a value\.<\/p>\n?<\/div>/);
    assert.match(docs.callout(marked.parse("[!TIP]\n**Bold** start.")), /Tip<\/p><p><strong>Bold<\/strong> start\.<\/p>\n?<\/div>/);
    assert.match(docs.callout(marked.parse("[!CAUTION]\n\n- one\n- two")), /Caution<\/p><ul>/);
    assert.match(docs.callout("<p><strong>Preview.</strong> Not stable yet.</p>\n"), /^<div class="callout callout-preview"/);
    assert.match(docs.callout("<p><strong>Use it when.</strong> A short bold start is still a quote.</p>\n"), /^<blockquote>/);
    assert.match(docs.callout("<p>Just a quote.</p>\n"), /^<blockquote>/);
    // The stylesheet's dark rules come in pairs (the OS is dark and no theme was picked / dark was picked): each pair
    // must say the same.
    const css = readFileSync(join(root, "scripts/docs-style.css"), "utf8").replace(/\/\*[\s\S]*?\*\//g, "");
    const decls = (body) => body.split(";").map((d) => d.trim()).filter(Boolean).sort().join(";");
    const rules = (src) => [...src.matchAll(/([^{}]+)\{([^{}]*)\}/g)].map(([, sel, body]) => [sel.trim(), decls(body)]);
    const darkMedia = [...css.matchAll(/@media \(prefers-color-scheme: dark\) \{((?:[^{}]*\{[^{}]*\})+)\s*\}/g)].flatMap((m) => rules(m[1]));
    const forced = new Map(rules(css.replace(/@media[^{]*\{(?:[^{}]*\{[^{}]*\})+\s*\}/g, "")));
    assert.ok(darkMedia.length >= 4, "docs-style.css has its dark-scheme rules");
    for (const [sel, body] of darkMedia) {
      assert.ok(sel.startsWith(':root:not([data-theme="light"])'), `docs-style.css: "${sel}" under prefers-color-scheme: dark also applies when light was picked`);
      const twin = sel.replace(':root:not([data-theme="light"])', ':root[data-theme="dark"]');
      assert.equal(forced.get(twin), body, `docs-style.css: "${twin}" says the same as its prefers-color-scheme: dark twin`);
    }
    assert.ok(readFileSync(join(site, "guide.html"), "utf8").includes('<div class="callout callout-preview" role="note"><p><strong>Preview.</strong>'), "GUIDE's Preview note is a callout");
    for (const page of htmlPages) assert.ok(!/\[!(NOTE|TIP|IMPORTANT|WARNING|CAUTION)\]/.test(readFileSync(join(site, page), "utf8")), `${page} has no raw [!ALERT]`);
    console.log(`checked    docs site: ${htmlPages.length} pages with their controls and Markdown (${mdLinks} site links resolve), llms.txt, ${index.length} search entries, ${rows.length} recipe cards, callouts, ${darkMedia.length} dark rule pairs`);
  }

  // Recipes: every one is listed and prints, and every link in them still points at a real file.
  const recipesDir = join(root, "packages/cli/recipes");
  const recipes = readdirSync(recipesDir).filter((f) => f.endsWith(".md") && f !== "README.md");
  const index = run(tmp, "guide", "recipes");
  for (const f of recipes) {
    const name = f.slice(0, -3);
    assert.ok(index.includes(`(npx ui-calling guide ${name})`), `recipes/README.md lists ${name}`);
    const text = run(tmp, "guide", name);
    for (const [, link] of text.matchAll(/\]\(([^)#]+\.(?:md|ts|tsx))\)/g)) {
      // From the CLI, repo files are GitHub links (the repo has no other address for someone with only the package).
      const repoPath = link.replace("https://github.com/pausanchez/ui-calling/blob/main/", "");
      const onDisk = repoPath === link ? join(recipesDir, link) : join(root, repoPath);
      assert.ok(existsSync(onDisk), `${f} links to ${link}, which doesn't exist`);
    }
    for (const [, other] of text.matchAll(/\(npx ui-calling guide ([a-z-]+)\)/g)) assert.ok(recipes.includes(`${other}.md`), `${f} points at recipe ${other}, which doesn't exist`);
  }
  assert.match(fails(tmp, "guide", "no-such-recipe"), /No section or recipe "no-such-recipe"/);
  // Sections by heading, or by one word of it.
  assert.match(run(tmp, "guide", "toc"), /testing-without-servers/);
  assert.match(run(tmp, "guide", "testing"), /^## Testing without servers/);
  // A long recipe by parts (UIC-70): its sections with sizes, one of them by a word, and its contents on top.
  assert.match(run(tmp, "guide", "voice-agent", "toc"), /check-it-without-a-phone\s+Check it without a phone {2}\(\d+ KB\)/);
  assert.match(run(tmp, "guide", "voice-agent", "set"), /^## Set up\n/);
  assert.doesNotMatch(run(tmp, "guide", "voice-agent", "set"), /^## The server/m);
  assert.match(run(tmp, "guide", "voice-agent"), /^<!-- \d+ KB\. Sections: set-up \(\d+ KB\), .*Print one: npx ui-calling guide voice-agent <section> -->/);
  assert.match(run(tmp, "guide", "prefill"), /^# /, "a short recipe prints as it is");
  assert.match(fails(tmp, "guide", "voice-agent", "nope"), /No section "nope" in voice-agent/);
  assert.match(fails(tmp, "guide", "testing", "nope"), /takes no second word/);
  // The start of a slug with its hyphens, as the toc shows it, or words of it in a row (UIC-72).
  assert.match(run(tmp, "guide", "voice-agent", "what-went"), /^## What went wrong when we built it\n/);
  assert.match(run(tmp, "guide", "voice-agent", "went-wrong"), /^## What went wrong when we built it\n/);
  assert.match(run(tmp, "guide", "testing-without"), /^## Testing without servers/);
  assert.match(run(tmp, "guide", "prefill", "repo"), /https:\/\/github\.com\/pausanchez\/ui-calling\/blob\/main\//, "a recipe's section keeps the GitHub links");
  // From the CLI, the guide's repo links go to GitHub, not to paths that only exist in the repo.
  const printed = run(tmp, "guide");
  assert.match(printed, /^<!-- \d+ KB\. Sections: /);
  assert.doesNotMatch(printed, /\]\(\.\.\//);
  assert.match(printed, /https:\/\/github\.com\/pausanchez\/ui-calling\/blob\/main\/scripts\/test-guarantees\.ts/);
  console.log(`ok         ${recipes.length} recipes listed, printed, and their links resolve`);

  // The dev key where ~ can't be written (UIC-186): a sandbox, a container, CI. Root ignores file modes, Windows has none.
  if (process.platform !== "win32" && process.getuid?.() !== 0) {
    const home = mkdtempSync(join(tmpdir(), "ui-calling-home-"));
    const app = mkdtempSync(join(tmpdir(), "ui-calling-app-"));
    writeFileSync(join(app, "package.json"), "{}");
    mkdirSync(join(app, "src"));
    const sent = [];
    const server = createServer((req, res) => (sent.push(req.headers["x-ui-calling-dev-key"]), void res.end("[]")));
    await new Promise((ok) => server.listen(0, "127.0.0.1", ok));
    const url = `http://127.0.0.1:${server.address().port}`;
    const env = { ...process.env, HOME: home, USERPROFILE: home, UI_CALLING_DEV_KEY: "" };
    const read2 = (f) => readFileSync(f, "utf8");
    const cliIn = (cwd, ...args) => new Promise((ok) => execFile("node", [cli, ...args], { cwd, env }, (err, stdout, stderr) => ok({ code: err ? 1 : 0, out: stdout + stderr })));
    chmodSync(home, 0o500);
    try {
      const first = await cliIn(app, "events", "--url", url);
      assert.equal(first.code, 0, first.out);
      const key = readFileSync(join(app, ".ui-calling/dev-key"), "utf8").trim();
      assert.ok(key.length >= 32);
      assert.deepEqual(sent, [key]);
      assert.match(first.out, /\.ui-calling\/dev-key/, "says where it kept the key");
      assert.match(readFileSync(join(app, ".ui-calling/.gitignore"), "utf8"), /^dev-key/m, "never committed, even without init's .gitignore");
      // Again, and from a folder inside the project: the same key, said once.
      const again = await cliIn(join(app, "src"), "events", "--url", url);
      assert.equal(again.code, 0, again.out);
      assert.doesNotMatch(again.out, /dev-key/);
      assert.deepEqual(sent, [key, key]);
      // A key that came with the project (committed, copied: 0644) is refused, not closed and used.
      chmodSync(join(app, ".ui-calling/dev-key"), 0o644);
      const planted = await cliIn(app, "events", "--url", url);
      assert.equal(planted.code, 1);
      assert.match(planted.out, /isn't only yours/);
      assert.match(planted.out, /UI_CALLING_DEV_KEY=".+" npm run dev/);
      assert.equal(sent.length, 2, "a planted key is never sent");
      // A link the project ships, to a file of yours with public text, is no key either.
      rmSync(join(app, ".ui-calling/dev-key"));
      writeFileSync(join(home, "..", `${basename(home)}-known`), "k".repeat(40), { mode: 0o600 });
      symlinkSync(join(home, "..", `${basename(home)}-known`), join(app, ".ui-calling/dev-key"));
      const linked = await cliIn(app, "events", "--url", url);
      rmSync(join(home, "..", `${basename(home)}-known`));
      assert.equal(linked.code, 1);
      assert.match(linked.out, /isn't only yours/);
      assert.equal(sent.length, 2, "a linked key is never sent");
      // Deleted, a new one is made, and a .gitignore of the project's own gets dev-key added.
      rmSync(join(app, ".ui-calling/dev-key"));
      writeFileSync(join(app, ".ui-calling/.gitignore"), "dev.db");
      assert.equal((await cliIn(app, "events", "--url", url)).code, 0);
      assert.equal(read2(join(app, ".ui-calling/.gitignore")), "dev.db\ndev-key*\n");
      // A monorepo's root runs no server of its own: no key there, but where to run it instead.
      const mono = mkdtempSync(join(tmpdir(), "ui-calling-mono-"));
      writeFileSync(join(mono, "package.json"), JSON.stringify({ workspaces: ["apps/*"] }));
      const atRoot = await cliIn(mono, "events", "--url", url);
      rmSync(mono, { recursive: true });
      assert.equal(atRoot.code, 1);
      assert.match(atRoot.out, /monorepo root: run this in the app's folder/);
      assert.match(atRoot.out, /UI_CALLING_DEV_KEY=".+" npm run dev/);
      // Nowhere to write: both commands, with one new key the user can paste.
      rmSync(join(app, ".ui-calling"), { recursive: true });
      chmodSync(app, 0o500);
      const stuck = await cliIn(join(app, "src"), "events", "--url", url, "--all");
      assert.equal(stuck.code, 1);
      const [, k1] = stuck.out.match(/^ *UI_CALLING_DEV_KEY="([^"]+)" npm run dev$/m) ?? [];
      const [, k2] = stuck.out.match(new RegExp(`^ *UI_CALLING_DEV_KEY="([^"]+)" npx ui-calling events --url ${url} --all$`, "m")) ?? [];
      assert.ok(k1 && k1 === k2 && k1.length >= 32, stuck.out);
      assert.equal(sent.length, 3, "nothing sent without a key");
    } finally {
      server.close();
      chmodSync(home, 0o700);
      chmodSync(app, 0o700);
      rmSync(home, { recursive: true, force: true });
      rmSync(app, { recursive: true, force: true });
    }
    console.log("ok         the dev key goes in the project where ~ can't be written, and the last resort shows both commands");
  }

  writeFileSync(join(tmp, "tsconfig.json"), JSON.stringify({ extends: "../tsconfig.json", include: ["./**/*.ts", "./**/*.tsx"], exclude: nodeEsm }));
  execFileSync("npx", ["tsc", "-p", join(tmp, "tsconfig.json")], { cwd: root, stdio: "inherit" });
  // .ts imports typecheck only with allowImportingTsExtensions, as in those projects.
  writeFileSync(join(tmp, "tsconfig.node-esm.json"), JSON.stringify({ extends: "../tsconfig.json", compilerOptions: { allowImportingTsExtensions: true }, include: nodeEsm }));
  execFileSync("npx", ["tsc", "-p", join(tmp, "tsconfig.node-esm.json")], { cwd: root, stdio: "inherit" });
  // And with the strict options `tsc --init` sets (UIC-22): exactOptionalPropertyTypes, noUncheckedIndexedAccess.
  for (const p of ["tsconfig.json", "tsconfig.node-esm.json"]) execFileSync("node", [join(root, "scripts/typecheck-strict.mjs"), join(tmp, p)], { cwd: root, stdio: "inherit" });
  console.log("ok         init and new produce code that typechecks in every layout");
} finally {
  rmSync(tmp, { recursive: true, force: true });
}
