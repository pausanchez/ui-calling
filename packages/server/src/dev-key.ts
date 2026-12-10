/**
 * Who may use the dev routes: whoever can read this machine's dev key. The Host header can't tell, because a local
 * proxy (Vite's, a tunnel) can rewrite it to "localhost", and behind one every connection comes from this machine.
 * `npx ui-calling link` and `events` create the key on their first run and send it, so there's nothing to set up.
 */
export const DEV_KEY_HEADER = "X-UI-Calling-Dev-Key";
const MIN_LENGTH = 16;

/** Read on each request: the CLI may create the file after the server started. */
function devKey(): string | undefined {
  // Not an import: this entry point also runs where Node's built-ins don't exist (Workers), which then has no key file.
  const runtime = globalThis.process as NodeJS.Process | undefined;
  const builtin = runtime?.getBuiltinModule;
  let key = runtime?.env?.UI_CALLING_DEV_KEY?.trim();
  if (!key && builtin) {
    try {
      key = builtin("node:fs").readFileSync(builtin("node:path").join(builtin("node:os").homedir(), ".ui-calling", "dev-key"), "utf8").trim();
    } catch {} // no key yet
  }
  return key && key.length >= MIN_LENGTH ? key : undefined;
}

export function hasDevKey(sent: string | undefined): boolean {
  const key = devKey();
  if (!key || !sent || sent.length !== key.length) return false;
  // Every character, whatever differs, so the time it takes says nothing about the key.
  let diff = 0;
  for (let i = 0; i < key.length; i++) diff |= key.charCodeAt(i) ^ sent.charCodeAt(i);
  return diff === 0;
}
