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

/** Send `n` requests at once and count how they ended, by whatever `outcome` calls each: `{ ok: 1, locked: 49 }`. */
export async function burst(n: number, outcome: (i: number) => Promise<string>): Promise<Record<string, number>> {
  const counts: Record<string, number> = {};
  for (const o of await Promise.all(Array.from({ length: n }, (_, i) => outcome(i)))) counts[o] = (counts[o] ?? 0) + 1;
  return counts;
}
