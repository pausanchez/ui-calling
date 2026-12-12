import type { SummaryMoment, SurfaceImpl } from "../runtime";

// The handler's side effect already happened by the time these run: a bug in them must not lose the event.
export function safeSummary(impl: SurfaceImpl<any>, data: unknown, moment: SummaryMoment): string | undefined {
  try {
    checkSecretPaths(impl.surface.name, impl.surface.secret, data);
    const summary = impl.summarize?.(data as never, moment as never);
    return summary === undefined ? undefined : scrubSecrets(summary, impl.surface.secret, data);
  } catch (err) {
    console.error(`[ui-calling] ${impl.surface.name} summarize failed`, err);
    return undefined;
  }
}
/** Every string or number inside the contract's `secret` fields (or paths, "access.secret") of `data`, longest first. */
function secretValues(paths: string[] | undefined, data: unknown): string[] {
  if (!paths?.length || !data || typeof data !== "object") return [];
  const found: string[] = [];
  const walk = (v: unknown) => {
    if (typeof v === "string" || typeof v === "number") {
      // A single character would blank out ordinary text; a two-digit PIN still counts.
      if (String(v).trim().length >= 2) found.push(String(v).trim());
    } else if (v && typeof v === "object") Object.values(v).forEach(walk);
  };
  for (const path of paths) walk(path.split(".").reduce<unknown>((v, k) => (v && typeof v === "object" ? (v as Record<string, unknown>)[k] : undefined), data));
  return [...new Set(found)].sort((a, b) => b.length - a.length);
}

/**
 * A `secret` path that names a field the data doesn't have protects nothing: say so, once per path. A null or
 * missing parent is fine (the code isn't revealed yet); an object without the named key is a typo.
 */
const warnedPaths = new Set<string>();
function checkSecretPaths(surface: string, paths: string[] | undefined, data: unknown) {
  for (const path of paths ?? []) {
    let v: unknown = data;
    for (const key of path.split(".")) {
      if (!v || typeof v !== "object") break;
      if (!(key in v)) {
        if (!warnedPaths.has(`${surface}:${path}`)) {
          warnedPaths.add(`${surface}:${path}`);
          console.warn(`[ui-calling] ${surface}: secret path "${path}" matches no field in its data, so it protects nothing. Check the spelling.`);
        }
        break;
      }
      v = (v as Record<string, unknown>)[key];
    }
  }
}

/** Replace each secret value where it stands as a whole word, so "200" doesn't blank "1200" or "200m". */
function scrubSecrets(text: string, paths: string[] | undefined, data: unknown): string {
  return secretValues(paths, data).reduce((t, v) => {
    const escaped = v.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    return t.replace(new RegExp(`(?<![\\p{L}\\p{N}])${escaped}(?![\\p{L}\\p{N}])`, "gu"), "[secret]");
  }, text);
}

export function safeDescribe(def: { describe: (p: any) => string }, payload: unknown, type: string): string {
  try {
    return def.describe(payload);
  } catch (err) {
    console.error(`[ui-calling] describe for ${type} failed`, err);
    return `User sent ${type}`;
  }
}
