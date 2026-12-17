import { matchesForget, type ForgetFilter, type UiStore } from "./store";
import type { UiFile } from "./types";

/**
 * Where `objectStorageFiles` keeps the bytes: four calls any object storage has. `@ui-calling/s3` makes one from an S3
 * client (S3, R2, MinIO, Supabase Storage); for another service, write these four.
 */
export interface ObjectBucket {
  put(key: string, bytes: Uint8Array, contentType: string): Promise<void>;
  /** The object's bytes, or `undefined` when there's none under `key`. */
  get(key: string): Promise<Uint8Array | undefined>;
  /** Delete these objects. A key with no object is not an error. */
  delete(keys: string[]): Promise<void>;
  /** Every key that starts with `prefix`, past any page limit. */
  list(prefix: string): Promise<string[]>;
}

/**
 * A store whose uploaded files keep their bytes in a bucket and the rest in `store`: listing, the limits and which
 * link may use a file stay in the store, and the bytes never touch its database. Objects are `<sessionId>/<fileId>`.
 * The screen still gets files only through `GET /sessions/:token/files/:id`, which checks the link: keep the bucket
 * private. Files the store held before it was wrapped have no object, so they read as gone: copy their bytes to
 * `<sessionId>/<fileId>` first.
 */
export function objectStorageFiles(store: UiStore, bucket: ObjectBucket): UiStore {
  const missing = (["putFile", "getFile", "listFiles", "deleteFile"] as const).filter((m) => typeof store[m] !== "function");
  if (missing.length) throw new Error(`objectStorageFiles keeps each file's details in the store: this one has no ${missing.join(", ")}. Use MemoryStore, sqliteStore() or postgresStore()`);
  const { putFile, getFile, listFiles, deleteFile } = store as Required<Pick<UiStore, "putFile" | "getFile" | "listFiles" | "deleteFile">>;
  const key = (file: Pick<UiFile, "id" | "sessionId">) => `${file.sessionId}/${file.id}`;
  // The store's rows hold no bytes here, so its getFile is already a details-only read.
  const info = (id: string) => (store.getFileInfo ? store.getFileInfo(id) : getFile.call(store, id).then((got) => got?.file));
  const empty = new Uint8Array();
  const deleteAll = async (keys: string[]) => {
    if (keys.length) await bucket.delete(keys);
  };

  const wrapped: Partial<UiStore> = {
    async putFile(file, bytes) {
      // The object first: a file listed in the store always has its bytes.
      await bucket.put(key(file), bytes, file.type);
      await putFile.call(store, file, empty);
      // The store stores nothing for a session forget deleted (an upload that ended after it): nor does the bucket.
      // A crash right here leaves that object behind; nothing lists it again.
      if (!(await info(file.id))) await bucket.delete([key(file)]);
    },
    async getFile(id) {
      const file = await info(id);
      if (!file) return undefined;
      const bytes = await bucket.get(key(file));
      // Details without bytes (an object deleted by hand, a lifecycle rule) is no file: an empty one would reach the model.
      return bytes && { file, bytes };
    },
    getFileInfo: info,
    listFiles: (sessionId) => listFiles.call(store, sessionId),
    // From the details, without a request to the bucket: `ui.removedImages` asks before every model call.
    fileExists: (id) => info(id).then(Boolean),
    async deleteFile(id) {
      const file = await info(id);
      // The object first: if the bucket refuses, the file stays listed and deleting it again works.
      if (file) await bucket.delete([key(file)]);
      await deleteFile.call(store, id);
    },
    async forget(filter: ForgetFilter) {
      if (!store.forget) throw new Error("This store can't delete data: use sqliteStore(), postgresStore(), MemoryStore, or add forget() to yours");
      if (!store.listSessions) throw new Error("objectStorageFiles needs a store with listSessions to know whose objects forget deletes");
      const query = "conversationId" in filter ? { conversationId: filter.conversationId } : "subject" in filter ? { subject: filter.subject } : {};
      const sessions = (await store.listSessions(query)).filter((s) => matchesForget(s, filter));
      // The objects the store lists, before the store forgets anything: if the bucket refuses, nothing is gone yet
      // and the same forget again finds every session.
      // (If the store's forget then fails, these files read as gone: they were being deleted anyway.)
      const listed: string[] = [];
      for (const part of chunks(sessions, 8)) {
        for (const files of await Promise.all(part.map((s) => listFiles.call(store, s.id)))) listed.push(...files.map(key));
      }
      await deleteAll(listed);
      const result = await store.forget(filter);
      // Then by prefix: an upload that landed meanwhile, or an object an upload left behind when it failed. One
      // user's or conversation's sessions are few, so always; a retention job skips links expired over 5 min ago,
      // which take no uploads, to make no list request per session. A session created between listSessions and
      // forget isn't seen: one query's window.
      const recent = new Date(Date.now() - 5 * 60_000).toISOString();
      const swept = "expiredBefore" in filter ? sessions.filter((s) => s.expiresAt > recent) : sessions;
      try {
        for (const part of chunks(swept, 8)) await deleteAll((await Promise.all(part.map((s) => bucket.list(`${s.id}/`)))).flat());
      } catch (err) {
        // The store forgot, and the listed objects are gone: asking again wouldn't find these sessions. Say so,
        // and still answer what was deleted.
        console.error(`[ui-calling] forget: the store and its listed files are deleted, but sweeping the bucket for objects it didn't list failed (prefixes ${swept.map((s) => `${s.id}/`).join(", ")})`, err);
      }
      return result;
    },
  };
  return withMethods(store, wrapped);
}

function chunks<T>(items: T[], size: number): T[][] {
  const out: T[][] = [];
  for (let i = 0; i < items.length; i += size) out.push(items.slice(i, i + size));
  return out;
}

/**
 * `wrapped` over the store's other methods, own and inherited (a spread misses a class's), bound to it. Accessors
 * stay accessors, read only when used: sqliteStore's `db` opens the file and postgresStore's `ready` queries.
 */
function withMethods(store: UiStore, wrapped: Partial<UiStore>): UiStore {
  const out: Record<string, unknown> = { ...wrapped };
  for (let o: object | null = store; o && o !== Object.prototype; o = Object.getPrototypeOf(o)) {
    for (const [name, d] of Object.entries(Object.getOwnPropertyDescriptors(o))) {
      if (name === "constructor" || name in out) continue;
      if (d.get || d.set) Object.defineProperty(out, name, { get: () => (store as unknown as Record<string, unknown>)[name], enumerable: true, configurable: true });
      // Methods only: a store's own fields (MemoryStore's maps) stay private to it.
      else if (typeof d.value === "function") out[name] = d.value.bind(store);
    }
  }
  return out as unknown as UiStore;
}
