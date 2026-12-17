import { isSniffable, sniffType } from "../sniff";
import { acceptsType, type FileSlot } from "../surface";
import { UiCallingError, type ErrorSource, type UiEvent, type UiFile, type UiFileRef, type UiSession } from "../types";
import type { ErrorInfo } from "../runtime";
import { eventFinder, type Claim, type HeldEvent, type OwnClaim, type RuntimeContext } from "./context";
import { EVENT_KEY, limit, randomId } from "./util";

/** How long an upload waits for others into its slot before the screen is told to retry. */
const UPLOAD_WAIT_MS = 10_000;

/** What the files module needs from the rest of the runtime, until those parts are modules of their own. */
export type FilesDeps = {
  hasClaims: boolean;
  claimKey(sessionId: string, key: string): Promise<Claim>;
  sessionFor(token: string): Promise<UiSession>;
  verifiedSession(token: string): Promise<UiSession>;
  usable(session: UiSession | undefined, unknown: string): UiSession;
  atSession(err: UiCallingError, session: UiSession): UiCallingError;
  recordError(session: UiSession, info: ErrorInfo, source: ErrorSource, action?: string, attempted?: string, held?: HeldEvent): Promise<unknown>;
};

/**
 * Files: what the screen uploads into its contract's slots, which links may use them, which events report them, and
 * when one is part of what the user sent and can't be deleted any more.
 */
export function createFiles({ store, impls }: RuntimeContext, { hasClaims, claimKey, sessionFor, verifiedSession, usable, atSession, recordError }: FilesDeps) {
  /**
   * A file this link may use: uploaded through it, or through an earlier link of the same user (subject) to
   * the same surface. Anything else is invisible, so a file ID alone never opens another user's upload.
   */
  async function usableFile(session: UiSession, id: string): Promise<UiFile | undefined> {
    const found = await fileInfo(id);
    return found && ((await mayUse(session, found)) ? found : undefined);
  }

  async function mayUse(session: UiSession, found: UiFile) {
    if (found.sessionId === session.id) return true;
    // Without listSessions, deleteFile can't tell a draft's photo from one the user sent: no reuse across links.
    if (!store.listSessions) return false;
    const owner = await store.getSession(found.sessionId);
    return !!owner && owner.subject === session.subject && owner.surface === session.surface;
  }

  /** A file's details, without its bytes where the store can (bytes in a bucket): checks never download a file. */
  async function fileInfo(id: string) {
    return store.getFileInfo ? store.getFileInfo(id) : (await store.getFile?.(id))?.file;
  }

  async function sessionFile(session: UiSession, id: string) {
    const found = await usableFile(session, id);
    if (!found) throw atSession(new UiCallingError("not_found", "Unknown file"), session);
    return found;
  }

  /**
   * An event's payload with every `files` field checked to hold file IDs (a string, or an array of them; absent is
   * fine), each array without repeats, so the handler, `describe` and the agent all count the same files. A field
   * holding anything else is the contract's mistake, but the screen still gets a reason it has a message for.
   */
  function withFileIds(session: UiSession, fields: readonly string[], payload: unknown) {
    const out = { ...(payload as Record<string, unknown>) };
    for (const field of fields) {
      const value = out[field];
      if (value === undefined || value === null) continue;
      const list = Array.isArray(value) ? value : [value];
      if (!list.every((id) => typeof id === "string")) {
        throw atSession(new UiCallingError("invalid_payload", `${field} must hold file IDs`, 400, false, "unknown_file"), session);
      }
      if (Array.isArray(value)) out[field] = [...new Set(value)];
    }
    return out;
  }

  /**
   * The files an event's `files` fields point at, in payload order (each ID once), leaving out `redact`ed fields: like
   * their values, those files never reach storage or the agent. Every ID is checked, redacted or not: one this link may
   * not use (unknown, deleted, or another user's) refuses the event, `invalid_payload` with `reason: "unknown_file"`.
   */
  async function eventFiles(session: UiSession, fields: readonly string[], payload: Record<string, unknown>, redact: readonly string[] = []) {
    const ids = (only: (field: string) => boolean) => [
      ...new Set(fields.filter(only).flatMap((f) => (payload[f] === undefined || payload[f] === null ? [] : ([] as string[]).concat(payload[f] as string)))),
    ];
    const found = await Promise.all(ids(() => true).map(async (id) => [id, await usableFile(session, id)] as const));
    if (found.some(([, f]) => !f)) {
      throw atSession(new UiCallingError("invalid_payload", "A file isn't one this user uploaded to this screen", 400, false, "unknown_file"), session);
    }
    const byId = new Map(found.map(([id, f]) => [id, fileRef(f!)]));
    return ids((f) => !redact.includes(f)).map((id) => byId.get(id)!);
  }

  /**
   * Whether a file is part of what the user sent, so it can't be deleted any more:
   * - an event of the same user and surface whose contract sets `keepFiles` listed it (any link, open or not);
   * - its link completed, or a link of the same user and surface listed it in an event (any link: the step, not only
   *   the submit, as a resumed draft keeps photos from earlier steps) before one of their links completed.
   * Worked out from the recorded events, which are only ever appended, so two links using the file at once can't lose
   * a use. An event that holds files in a `redact`ed field doesn't list them: one recorded after the upload (and, for a
   * draft event, before a completion) protects every file of that user and surface. Without `listSessions`,
   * `usableFile` lets no link use another's files, so a link only ever deletes its own, and only its own events count.
   */
  async function sentFile(file: UiFile, deleting: UiSession) {
    const owner = file.sessionId === deleting.id ? deleting : await store.getSession(file.sessionId);
    if (!owner) return false;
    if (owner.id !== deleting.id && owner.status === "completed") return true;
    type FileOpts = { files?: readonly string[]; redact?: readonly string[]; keepFiles?: boolean };
    const defs = (impls.get(deleting.surface)?.surface.events ?? {}) as Record<string, FileOpts>;
    const defOf = (type: string) => (Object.hasOwn(defs, type) ? defs[type] : undefined);
    const hidesFiles = (type: string) => {
      const def = defOf(type);
      return Boolean(def?.files?.some((f) => def.redact?.includes(f)));
    };
    const keeps = (type: string) => defOf(type)?.keepFiles === true;
    const lists = (e: UiEvent) => Boolean(e.files?.some((f) => f.id === file.id));
    // A domain event only: an error event (a refused or failed action) never keeps or sends anything.
    const protects = (e: UiEvent) => e.kind === "domain" && (lists(e) || (e.at >= file.at && hidesFiles(e.type)));
    if (!store.listSessions) {
      // No reuse across links here (see usableFile), so the file is this link's own: only its events can keep it.
      if (!Object.values(defs).some((d) => d.keepFiles)) return false;
      return (await store.listEvents({ sessionId: owner.id })).some((e) => keeps(e.type) && protects(e));
    }
    const links = (await store.listSessions({ subject: deleting.subject })).filter((s) => s.subject === deleting.subject && s.surface === deleting.surface);
    const events = new Map<string, UiEvent[]>();
    for (const s of links) events.set(s.id, await store.listEvents({ sessionId: s.id }));
    // Kept for good, whether or not anything completed. No `file.at` check on an explicit listing: another instance's
    // clock may be behind.
    for (const own of events.values()) if (own.some((e) => keeps(e.type) && protects(e))) return true;
    // When the last of the user's links of this surface completed: its `completed` event. A completed link without one
    // (the status was set, then recording the event failed) could have completed any time: every listing counts.
    let submitted: string | undefined;
    for (const s of links) {
      if (s.status !== "completed") continue;
      const at = (events.get(s.id) ?? []).findLast((e) => e.type === "completed" && e.kind === "lifecycle")?.at ?? "\uffff";
      if (!submitted || at > submitted) submitted = at;
    }
    if (!submitted) return false;
    for (const own of events.values()) {
      for (const e of own) {
        // Same millisecond counts as before: protecting is the safe side.
        if (e.at > submitted) continue;
        if (lists(e)) return true;
        if (e.kind === "domain" && e.at >= file.at && hidesFiles(e.type)) return true;
      }
    }
    return false;
  }

  /**
   * An upload `ui.upload` refused (too large, wrong type, slot full) becomes an error event the agent reads on its
   * next turn. Refused, so it never wakes the agent: the screen explains it to the user, who is still there.
   * The browser picks the slot, name and type: only values the runtime checked go into its own words, the name quoted.
   * Bounded: the same rejection (slot and reason) again before the user's next step isn't recorded twice, and none is
   * recorded once the link has `maxEventsPerSession` events, so a looping screen can't crowd out the real ones.
   */
  async function recordUploadRejection(token: string, slotName: string, input: { name: string; type: string; bytes: Uint8Array }, err: unknown) {
    if (!(err instanceof UiCallingError) || err.code !== "invalid_file") return;
    try {
      const session = await sessionFor(token);
      const declared = impls.get(session.surface)!.surface.files ?? {};
      const known = Object.hasOwn(declared, slotName);
      const action = known ? `upload:${slotName}` : "upload";
      const code = err.reason ?? "invalid_file";
      const find = eventFinder(store, session.id);
      const step = await find({ kind: "domain", last: true });
      if (await find({ kind: "error", payload: { action, code }, ...(step ? { after: step.id } : {}) })) return;
      // The browser declares the type: quoted like any value it sends, and only when it's shaped like one.
      const type = MIME.test(input.type) && input.type.length <= 100 ? JSON.stringify(input.type.toLowerCase()) : input.type ? "a type that isn't valid" : "no type";
      const info: ErrorInfo = {
        code,
        // An unknown slot's message repeats the name the browser sent: say it in the runtime's own words instead.
        message: known ? err.message : "This screen has no such file slot",
        retryable: err.retryable,
        refused: true,
      };
      const attempted = `upload ${JSON.stringify(cleanFileName(input.name))} (${type}, ${formatBytes(input.bytes.byteLength)}) into ${known ? `"${slotName}"` : "a slot this screen doesn't have"}`;
      await recordError(session, info, "action", action, attempted);
    } catch (recordErr) {
      // The user still gets the rejection: a store failure here must not turn it into a 500.
      console.error("[ui-calling] recording an upload rejection failed", recordErr);
    }
  }

  /**
   * Store a file if its slot has room, whatever else is being uploaded into it on any instance. Each file takes one of
   * the slot's `max` places: claimed while it's being stored, then held by the file itself (`UiFile.place`) until it's
   * deleted. When the places left are all claimed by uploads that haven't ended, it waits for one; past
   * `UPLOAD_WAIT_MS`, `in_progress` (the screen retries).
   */
  async function putInSlot(session: UiSession, max: number, full: () => Error, file: UiFile, bytes: Uint8Array): Promise<UiFile> {
    const until = Date.now() + UPLOAD_WAIT_MS;
    const read = async () => {
      const files = (await store.listFiles!(session.id)).filter((f) => f.slot === file.slot);
      if (files.length >= max) throw full();
      return files;
    };
    for (let wait = 0; ; ) {
      // The link may have ended, or been forgotten, while waiting: a forgotten session's places are never free.
      if (wait) usable(await store.getSession(session.id), "Unknown link");
      let files = await read();
      // Files without a place (stored by an older version) or on one past the last (a `maxFiles` lowered since) each
      // take one of the last places, which can leave another past the last.
      const last = () => {
        for (let end = max; ; ) {
          const next = max - files.filter((f) => f.place === undefined || f.place >= end).length;
          if (next >= end) return end;
          end = next;
        }
      };
      // From any of them, so uploads sent together don't all try the same ones first.
      const places = last();
      const start = Math.floor(Math.random() * Math.min(places, 100));
      for (let i = 0; i < places; i++) {
        const place = (start + i) % places;
        const taken = () => files.some((f) => f.place === place);
        if (taken()) continue;
        const own = await claimKey(session.id, `ui-calling:place:${file.slot}:${place}`);
        if (own.status !== "claimed") continue;
        try {
          // Whoever held it may have stored its file since the list was read.
          files = await read();
          if (taken() || place >= last()) continue;
          // The link may have ended while waiting.
          if (wait) usable(await store.getSession(session.id), "Unknown link");
          const placed = { ...file, place };
          await store.putFile!(placed, bytes);
          return placed;
        } finally {
          await own.release();
        }
      }
      if (Date.now() >= until) throw atSession(new UiCallingError("in_progress", "Other files are still being stored", 409, true), session);
      wait = Math.min(wait ? wait * 2 : 50, 1_000);
      await new Promise((r) => setTimeout(r, wait));
    }
  }

  /** `ui.upload`. */
  async function uploadFile(token: string, slotName: string, input: { name: string; type: string; bytes: Uint8Array; key?: string }) {
    if (input.key !== undefined && !EVENT_KEY.test(input.key)) throw new UiCallingError("invalid_payload", "The upload key must be 8–64 letters, digits, - or _");
    const session = await verifiedSession(token);
    const declared = impls.get(session.surface)!.surface.files ?? {};
    const slot = Object.hasOwn(declared, slotName) ? declared[slotName] : undefined;
    const reject = (reason: string, message: string) =>
      atSession(new UiCallingError("invalid_file", message, 400, false, reason), session);
    if (!slot) throw reject("unknown_slot", `This screen has no file slot "${slotName}"`);
    if (!input.bytes.byteLength) throw reject("empty_file", "The file is empty");
    if (input.bytes.byteLength > slot.maxBytes) throw reject("file_too_large", `Files here can be up to ${slot.maxBytes} bytes`);
    if (!acceptsType(slot, input.type)) throw reject("file_type_not_allowed", `Files here must be ${slot.accept.join(", ")}`);
    const type = contentType(slot, input.type.toLowerCase(), input.bytes);
    if (!type) throw reject("file_type_mismatch", "The file's content doesn't match its type");

    // Claim the key before counting: a retry of a stored upload must get its file, not `too_many_files`. The key
    // is per slot, and a keyed upload's file ID comes from it, so a retry finds the file even when the first try
    // stored it and then died before recording the key as done.
    const keyed = input.key !== undefined && hasClaims ? `file:${slotName}:${input.key}` : undefined;
    const id = keyed ? await keyedFileId(session.id, keyed) : randomId(12);
    let own: OwnClaim | undefined;
    try {
      if (keyed) {
        const claim = await claimKey(session.id, keyed);
        if (claim.status === "running") throw atSession(new UiCallingError("in_progress", "This upload is still being stored", 409, true), session);
        if (claim.status === "claimed") own = claim;
        const found = await fileInfo(id);
        const stored = found && found.sessionId === session.id && found.slot === slotName ? found : undefined;
        if (claim.status === "done") {
          // The user removed it since: this upload is over, and the screen already knows.
          if (!stored) throw atSession(new UiCallingError("not_found", "This upload was removed"), session);
          return fileRef(stored);
        }
        if (stored) {
          await own?.finish(stored.id).catch((err) => console.error("[ui-calling] finishEventKey failed", err));
          return fileRef(stored);
        }
      }
      const file: UiFile = {
        id,
        sessionId: session.id,
        slot: slotName,
        name: cleanFileName(input.name),
        type,
        size: input.bytes.byteLength,
        at: new Date().toISOString(),
      };
      const max = limit(slot.maxFiles, 1);
      await putInSlot(session, max, () => reject("too_many_files", `This slot holds up to ${max} files`), file, input.bytes);
      // The file is stored and the user gets it: a failure here only means a retry finds it by its ID.
      await own?.finish(file.id).catch((err) => console.error("[ui-calling] finishEventKey failed", err));
      return fileRef(file);
    } catch (err) {
      // Nothing was stored, so a retry may store it.
      await own?.release();
      throw err;
    }
  }

  /** `ui.file`. */
  async function readFile(token: string, id: string) {
    const session = await verifiedSession(token);
    // One read: the check needs the details, and the answer the bytes.
    const got = await store.getFile!(id);
    if (!got || !(await mayUse(session, got.file))) throw atSession(new UiCallingError("not_found", "Unknown file"), session);
    return got;
  }

  /** `ui.deleteFile`. */
  async function deleteUpload(token: string, id: string) {
    const session = await verifiedSession(token);
    const file = await sessionFile(session, id);
    // Accepted race: a link completing between this check and the delete. Only the same user, with two links of
    // the same screen open at once, could hit it, and only for a photo they're taking back on the other one. Clock
    // skew between instances is the same family: event times from different clocks only order roughly. So is a
    // `keepFiles` event whose handler is running while another tab deletes one of its files: the event's own check
    // ran before, so it's recorded listing a file that's gone.
    if (await sentFile(file, session)) throw atSession(new UiCallingError("not_found", "Unknown file"), session);
    await store.deleteFile!(file.id);
  }

  return { usableFile, withFileIds, eventFiles, recordUploadRejection, uploadFile, readFile, deleteUpload };
}

/**
 * The type to store for an upload, or undefined when its bytes don't match. Bytes we recognise win over the declared
 * type, as long as the slot takes what they are and they're the same kind (an image named .jpg that is a WebP is
 * fine; a PDF named .png isn't). Unrecognised bytes pass only under a type the slot lists by name (e.g. "text/csv"):
 * a recognisable type, or an image allowed through "image/*", must really be one.
 */
function contentType(slot: FileSlot, declared: string, bytes: Uint8Array): string | undefined {
  const sniffed = sniffType(bytes);
  if (sniffed) return acceptsType(slot, sniffed) && sniffed.split("/")[0] === declared.split("/")[0] ? sniffed : undefined;
  if (isSniffable(declared)) return undefined;
  if (declared.startsWith("image/") && !slot.accept.some((a) => a.toLowerCase() === declared)) return undefined;
  return declared;
}

export function fileRef({ id, slot, name, type, size }: UiFile): UiFileRef {
  return { id, slot, name, type, size };
}

/** A MIME type's shape, e.g. "image/jpeg". */
const MIME = /^[a-z0-9.+-]+\/[a-z0-9.+-]+$/i;

/** "312 KB", "4.2 MB": a size as the agent reads it. */
export function formatBytes(n: number) {
  if (n < 1000) return `${n} B`;
  if (n < 1_000_000) return `${Math.round(n / 1000)} KB`;
  return `${(n / 1_000_000).toFixed(1).replace(/\.0$/, "")} MB`;
}

/** The base name only, without control characters, so it's safe in headers and on screen. */
function cleanFileName(name: string) {
  const base = name.split(/[\\/]/).pop() ?? "";
  return base.replace(/[\u0000-\u001f\u007f"]/g, "").trim().slice(0, 120) || "file";
}

/**
 * A keyed upload's file ID: the same for every try of one upload, so a retry can find what an earlier try stored.
 * It hashes the session's ID with the screen's random key, so it's no easier to guess than a random ID.
 */
async function keyedFileId(sessionId: string, key: string) {
  const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(`${sessionId}\n${key}`)));
  return btoa(String.fromCharCode(...digest.subarray(0, 12))).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}
