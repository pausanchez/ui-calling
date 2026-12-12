import { TurnAbortedError, TurnBusyError } from "../store";
import type { TurnContext, TurnOptions } from "../runtime";
import type { RuntimeContext } from "./context";
import { randomId } from "./util";

/** setTimeout fires at once past this delay (2^31 - 1 ms, about 24.8 days). */
const MAX_TIMER_MS = 2 ** 31 - 1;

type TurnScope = { conversationId: string; active: boolean; nested?: boolean; parent?: TurnScope };
type Scopes = { getStore(): TurnScope | undefined; run<R>(scope: TurnScope, fn: () => R): R };

/** AsyncLocalStorage without importing node:async_hooks, which would break bundles for the browser or the edge. */
function turnScopes(): Scopes | undefined {
  const proc = (globalThis as { process?: { getBuiltinModule?: (id: string) => unknown } }).process;
  const hooks = proc?.getBuiltinModule?.("node:async_hooks") as { AsyncLocalStorage?: new () => Scopes } | undefined;
  return hooks?.AsyncLocalStorage ? new hooks.AsyncLocalStorage() : undefined;
}

/**
 * `ui.turn`: one agent turn per conversation at a time, queued on this instance and leased in the store across
 * instances, stopped when it runs past `timeoutMs` or loses its lease.
 */
export function createTurns({ store }: RuntimeContext) {
  // ui.turn: one queue per conversation in this process, and the store's lease across processes.
  const localTurns = new Map<string, Promise<unknown>>();
  let warnedNoLease = false;
  // Which turns the running code is inside, to say so when a turn stopped while a ui.turn started inside it waited
  // for it. Where the platform has no AsyncLocalStorage, the error just doesn't say it.
  const scopes = turnScopes();
  async function leased<T>(conversationId: string, fn: (turn: TurnContext) => T | Promise<T>, o: TurnOptions): Promise<T> {
    const lease = store.acquireTurn && store.releaseTurn ? { acquire: store.acquireTurn.bind(store), release: store.releaseTurn.bind(store) } : undefined;
    if (!lease && !warnedNoLease) {
      warnedNoLease = true;
      console.warn("[ui-calling] The store has no acquireTurn/releaseTurn, so ui.turn() serializes turns only within this process");
    }
    const ttlMs = o.ttlMs ?? 60_000;
    if (!(ttlMs > 0)) throw new RangeError(`ui.turn: ttlMs must be above 0, got ${ttlMs}`);
    const timeoutMs = o.timeoutMs ?? 3 * 60_000;
    const holder = randomId(12);
    const giveUp = Date.now() + (o.waitMs ?? 5 * 60_000);
    let renewedAt = Date.now();
    if (lease) {
      for (let delay = 50; ; delay = Math.min(delay * 2, 1000)) {
        const sent = Date.now();
        if (await lease.acquire(conversationId, holder, ttlMs)) {
          renewedAt = sent; // the store's lease started no earlier than this
          break;
        }
        if (Date.now() >= giveUp) throw new TurnBusyError(conversationId);
        await new Promise((r) => setTimeout(r, delay));
      }
    }
    // Only the turns still running: a chain of turns each started inside the last mustn't keep every one alive.
    let parent = scopes?.getStore();
    while (parent && !parent.active) parent = parent.parent;
    const scope: TurnScope = { conversationId, active: true, ...(parent && { parent }) };
    const control = new AbortController();
    let stop!: (reason: TurnAbortedError["reason"]) => void;
    const stopped = new Promise<never>((_, reject) => {
      stop = (reason) => {
        if (control.signal.aborted || !scope.active) return;
        const hint = reason === "timeout" && scope.nested
          ? `. A ui.turn() for the same conversation was started inside it: if the turn awaited it, it waited for itself. Run that code directly, it's already in the turn.`
          : "";
        const err = new TurnAbortedError(conversationId, reason, hint);
        control.abort(err);
        reject(err);
      };
    });
    // Past setTimeout's limit (about 24 days) a delay fires at once: treat it as no limit.
    const timer = timeoutMs > 0 && timeoutMs <= MAX_TIMER_MS ? setTimeout(() => stop("timeout"), timeoutMs) : undefined;
    // A slow model keeps the lease while it works; a process that dies loses it after ttlMs. Once it may be lost,
    // another instance may start a turn, so this one stops: two turns must never write to one conversation at once.
    // Renewed every ttlMs/3. One renewal that fails or is slow is forgiven; with none landing for 5/6 of ttlMs, counted
    // from when the last one that did was sent, the turn stops before the store's lease runs out. A refused renewal
    // stops it at once.
    let released = false;
    let deadline: ReturnType<typeof setTimeout> | undefined;
    const expireAt = () => {
      clearTimeout(deadline);
      const wait = renewedAt + (ttlMs * 5) / 6 - Date.now();
      // Past setTimeout's limit a delay fires at once: a lease that long can't run out during the turn.
      if (wait <= MAX_TIMER_MS) deadline = setTimeout(() => stop("lease_lost"), Math.max(0, wait));
    };
    if (lease) expireAt();
    const renew = lease
      ? setInterval(() => {
          const sent = Date.now();
          lease.acquire(conversationId, holder, ttlMs).then(
            (ok) => {
              // It landed after the turn let go: it took the lease again for nobody. Give it back.
              if (released) {
                if (ok) void lease.release(conversationId, holder).catch(() => {});
                return;
              }
              if (!ok) return stop("lease_lost");
              if (sent > renewedAt) {
                renewedAt = sent;
                expireAt();
              }
            },
            (err) => console.error("[ui-calling] couldn't renew the turn lease", err),
          );
        }, Math.min(ttlMs / 3, MAX_TIMER_MS))
      : undefined;
    // The renewals don't keep the process alive; the timeout and the lease's deadline do, while the turn runs.
    (renew as { unref?: () => void } | undefined)?.unref?.();
    const turn: TurnContext = { conversationId, signal: control.signal };
    const run = Promise.resolve().then(() => (scopes ? scopes.run(scope, () => fn(turn)) : fn(turn)));
    try {
      // A turn that ignores its signal can't hold the conversation: the next one starts while it winds down.
      return await Promise.race([run, stopped]);
    } finally {
      scope.active = false;
      clearTimeout(timer);
      clearInterval(renew);
      clearTimeout(deadline);
      released = true;
      if (lease) await lease.release(conversationId, holder).catch((err) => console.error("[ui-calling] couldn't release the turn lease", err));
    }
  }

  /** `ui.turn`. */
  function turn<T>(conversationId: string, fn: (turn: TurnContext) => T | Promise<T>, options: TurnOptions = {}): Promise<T> {
    // Inside a turn of the same conversation it queues like any other: started from a timer or `onEvent`, it runs
    // after this one. Awaited, it would wait for itself until `timeoutMs`, whose error then says why.
    for (let s = scopes?.getStore(); s; s = s.parent) if (s.active && s.conversationId === conversationId) s.nested = true;
    // Each turn ahead on this instance ends within its timeoutMs, so this waits for them without a limit: a user's
    // message queued behind a few slow turns is answered, not dropped.
    const next = (localTurns.get(conversationId) ?? Promise.resolve()).then(() => leased(conversationId, fn, options));
    const tail = next.catch(() => {});
    localTurns.set(conversationId, tail);
    void tail.then(() => localTurns.get(conversationId) === tail && localTurns.delete(conversationId));
    return next;
  }

  return { turn };
}
