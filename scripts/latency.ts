// Makes races in the runtime show up. The stores in the tests answer almost at once, so requests sent "at the same
// time" run one after another and a read-then-write looks safe; a database a few ms away interleaves them. `slow`
// adds that distance to any store, and `burst` sends the requests and counts how they ended. Every wait is fixed, so
// a failure repeats.
import { setTimeout as wait } from "node:timers/promises";
import type { UiStore } from "@ui-calling/core";

/** The same store, `ms` away: each operation waits before it reaches the store and again before its answer is back. */
export function slow<S extends UiStore>(inner: S, ms = 3): S {
  return new Proxy(inner, {
    get(target, prop) {
      const v = Reflect.get(target, prop, target);
      if (typeof v !== "function") return v;
      return async (...args: unknown[]) => {
        await wait(ms);
        try {
          return await v.apply(target, args);
        } finally {
          await wait(ms);
        }
      };
    },
  });
}

/**
 * The same store, with a different wait each time: 1 to `ms` before and after each operation, in an order that repeats
 * for the same `seed`. With `slow`, requests sent at once stay in step, and whoever is first is first every time.
 */
export function uneven<S extends UiStore>(inner: S, seed: number, ms = 6): S {
  let n = seed * 7919 + 1;
  const next = () => wait(1 + ((n = (n * 48271) % 2147483647) % ms));
  return new Proxy(inner, {
    get(target, prop) {
      const v = Reflect.get(target, prop, target);
      if (typeof v !== "function") return v;
      return async (...args: unknown[]) => {
        await next();
        try {
          return await v.apply(target, args);
        } finally {
          await next();
        }
      };
    },
  });
}

/** The same store until `die()`: from then on nothing it's asked is done or answered, as when an instance dies with requests in flight. */
export function mortal<S extends UiStore>(inner: S): { store: S; die(): void } {
  let dead = false;
  const store = new Proxy(inner, {
    get(target, prop) {
      const v = Reflect.get(target, prop, target);
      if (typeof v !== "function") return v;
      return (...args: unknown[]) => (dead ? new Promise(() => {}) : v.apply(target, args));
    },
  });
  return { store, die: () => void (dead = true) };
}

/** A custom store written before claims had a holder: it takes the arguments it knew, and ignores the rest. */
export function withoutHolders<S extends UiStore>(inner: S): S {
  return new Proxy(inner, {
    get(target, prop) {
      const v = Reflect.get(target, prop, target);
      if (typeof v !== "function") return v;
      const known = prop === "claimEventKey" ? 3 : prop === "releaseEventKey" ? 2 : undefined;
      return (...args: unknown[]) => v.apply(target, args.slice(0, known));
    },
  });
}

/** The same store without some of its optional operations: what the runtime does with a custom store that lacks them. */
export function without<S extends UiStore>(inner: S, ...ops: (keyof UiStore)[]): S {
  return new Proxy(inner, {
    get(target, prop) {
      if ((ops as PropertyKey[]).includes(prop)) return undefined;
      const v = Reflect.get(target, prop, target);
      return typeof v === "function" ? v.bind(target) : v;
    },
  });
}

/** A store whose `updateSession` reads the session and writes it back whole, as one on a key-value store would: two at once lose one's changes. */
export function readThenWrite<S extends UiStore>(inner: S, ms = 3): S {
  return new Proxy(inner, {
    get(target, prop) {
      const v = Reflect.get(target, prop, target);
      if (prop !== "updateSession") return typeof v === "function" ? v.bind(target) : v;
      return async (id: string, patch: object) => {
        const current = await target.getSession(id);
        await wait(ms);
        if (current) await target.updateSession(id, { ...current, ...patch });
      };
    },
  });
}

/**
 * Send `n` requests and count how they ended, by whatever `outcome` calls each: `{ ok: 1, locked: 49 }`. All at once,
 * or one every `everyMs`: requests in lockstep also do their reads together and their writes together, which hides
 * some races.
 */
export async function burst(n: number, outcome: (i: number) => Promise<string>, everyMs = 0): Promise<Record<string, number>> {
  const counts: Record<string, number> = {};
  const one = async (i: number) => {
    if (everyMs) await wait(i * everyMs);
    return outcome(i);
  };
  for (const o of await Promise.all(Array.from({ length: n }, (_, i) => one(i)))) counts[o] = (counts[o] ?? 0) + 1;
  return counts;
}
