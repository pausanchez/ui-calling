/**
 * Who may use the dev routes: whoever can read this machine's dev key. The Host header can't tell, because a local
 * proxy (Vite's, a tunnel) can rewrite it to "localhost", and behind one every connection comes from this machine.
 * `npx ui-calling link` and `events` create the key on their first run and send it, so there's nothing to set up:
 * in `~/.ui-calling/dev-key`, or in the project's `.ui-calling/dev-key` where `~` can't be written.
 */
export const DEV_KEY_HEADER = "X-UI-Calling-Dev-Key";
const MIN_LENGTH = 16;

/** It travels in a header: printable characters, no spaces. The CLI makes and accepts only these. */
const valid = (key: string | undefined): key is string => !!key && new RegExp(`^[\\x21-\\x7e]{${MIN_LENGTH},}$`).test(key);

/**
 * Read on each request: the CLI may create the file after the server started. In the CLI's order: UI_CALLING_DEV_KEY,
 * then the project's file (in the folder the server runs in), then `~`'s. The first file that's there decides, even
 * empty, unreadable or not only this user's.
 */
function devKey(): string | undefined {
  // Not an import: this entry point also runs where Node's built-ins don't exist (Workers), which then has no key file.
  const runtime = globalThis.process as NodeJS.Process | undefined;
  const fromEnv = runtime?.env?.UI_CALLING_DEV_KEY?.trim();
  if (fromEnv) return valid(fromEnv) ? fromEnv : undefined;
  try {
    const builtin = runtime?.getBuiltinModule;
    if (!builtin) return undefined;
    const fs = builtin("node:fs");
    const { join } = builtin("node:path");
    const home = builtin("node:os").homedir();
    const inHome = join(home, ".ui-calling", "dev-key");
    let files = [inHome];
    let inProject: string | undefined;
    try {
      // Run in ~ itself, the project's file is ~'s: read once, as ~'s. By real path: ~ can be a link (/var on macOS).
      const cwd = runtime.cwd();
      if (fs.realpathSync(cwd) !== fs.realpathSync(home)) files = [(inProject = join(cwd, ".ui-calling", "dev-key")), inHome];
    } catch {} // the folder it runs in is gone (deleted under it), or there's no home: ~'s only
    for (const file of files) {
      let found: string;
      try {
        found = fs.readFileSync(file, "utf8").trim();
      } catch (err) {
        // Only a file that isn't there passes to the next: one this server can't read opens nothing, like the CLI.
        const code = (err as NodeJS.ErrnoException).code;
        if (code === "ENOENT" || code === "ENOTDIR") continue;
        return undefined;
      }
      if (file === inProject && runtime.platform !== "win32") {
        // A project's folder takes files from elsewhere (a commit, a copy, another user): only a file of its own (not
        // a link to one, whose text may be public) that this user owns and alone can read is a key, as the CLI checks.
        // Where getuid doesn't exist, none is.
        const st = fs.lstatSync(file);
        if (st.isSymbolicLink() || st.uid !== runtime.getuid?.() || st.mode & 0o077) return undefined;
      }
      return valid(found) ? found : undefined;
    }
  } catch {} // a runtime with only part of Node's built-ins: no key
  return undefined;
}

export function hasDevKey(sent: string | undefined): boolean {
  const key = devKey();
  if (!key || !sent || sent.length !== key.length) return false;
  // Every character, whatever differs, so the time it takes says nothing about the key.
  let diff = 0;
  for (let i = 0; i < key.length; i++) diff |= key.charCodeAt(i) ^ sent.charCodeAt(i);
  return diff === 0;
}
