# Photo or file upload

Use it when the user has to send proof and the agent should see it: a photo of a damaged item, a receipt, an ID document.

How it travels: the screen uploads each file into a slot of the contract and gets back an ID; the step that uses the files sends those IDs in its event; the runtime checks them and records the event with the files' names and types; your agent's next turn puts the images in the user message it sends the model. The steps below are in that order.

Full example: the photos step of the demo's `order_return`. Builds on a surface from `npx ui-calling new <name>`.

## 1. Contract

Declare a slot under `files`, an event whose `files` names the payload field that holds the IDs, and a field in `data` for the photos the screen shows:

```ts
defineSurface({
  // ...
  data: z.object({
    // ...
    /** What the picker shows after a reload or a new link: uploaded through this link, or saved in a draft. */
    uploaded: z.array(z.object({ id: z.string(), name: z.string() })),
  }),
  files: { photos: { accept: ["image/*"], maxBytes: 8 * 1024 * 1024, maxFiles: 5 } },
  events: {
    photos_added: event(z.object({ photos: z.array(z.string()).max(5) }), {
      describe: (p) => `Attached ${p.photos.length} photo${p.photos.length === 1 ? "" : "s"}`,
      files: ["photos"], // top-level string or string[] fields; a typo, or a field of another type, doesn't compile
      reasons: ["photos_required"],
      wake: true, // the agent comments on the photo now; without it, it sees the photo on the user's next message
    }),
  },
});
```

- **The store must keep files.** `sqliteStore()`, `postgresStore()` and the in-memory store do. `createUiCalling` refuses to start when a surface declares `files` and the store can't keep them, and when an event lists `files` on a surface without slots.
- **`accept`:** `image/*` means JPEG, PNG, WebP, GIF, HEIC/HEIF and AVIF, never SVG (it can carry scripts). Add `"application/pdf"` for documents: they're stored and shown to the user, but the model is only told it can't see them (see step 4). The server checks each file's first bytes and stores the type they show.
- **The runtime checks the IDs, so the handler doesn't.** Before the handler runs, every ID in a `files` field must be one this user may use: uploaded through this link, or through their earlier links to the same surface (a saved draft keeps those IDs; this needs a store with `listSessions`, which `MemoryStore`, `sqliteStore` and `postgresStore` have: without it, only this link's own uploads). Anything else (made up, deleted, another user's) gets `400 invalid_payload` with `reason: "unknown_file"` and nothing is recorded. `SurfaceReason` includes `"unknown_file"` for that event: give it a message on the screen (step 3). A repeated ID counts once.
- **Handed over, not a draft:** when the event itself sends the file for good and the link stays open (an invoice photo on a claim screen during a call), add `keepFiles: true`. From the moment it's recorded no link of that user can delete the files it lists, not even a stale second tab: `removeFile` gets `not_found`. A kept file still counts toward the slot's `maxFiles` on that link, so leave room for a corrected photo. Leave it off for a draft step the user can still change before they finish.
- **What gets recorded:** the event carries `files` (id, slot, name, type, size; never the bytes), and the agent reads them on the event's line: `files: "lid.jpg" (image/jpeg, 312 KB, id …)`, even with `includePayload: false`. A field also in `redact` (an ID document) is checked the same way, but its files stay out of `UiEvent.files` and the agent never sees them.

## 2. Server

In the `.server.ts` file `new` wrote. `resolve` fills `uploaded` with what was uploaded through this link (`ctx.files()` with no IDs lists them), so a reload still shows the photos:

```ts
import { SurfaceError, implement } from "@ui-calling/core";

export const receiptPhotoImpl = implement(receiptPhoto, {
  resolve: async ({ id }, ctx) => {
    // ...load the record for ctx.subject, as before
    return { id, uploaded: (await ctx.files()).map((f) => ({ id: f.id, name: f.name })) };
  },
  summarize: (d) => `Expense ${d.id}: ${d.uploaded.length} photo(s) attached`,
  on: {
    // The IDs are already checked; ctx.files(ids) reads their names and types. Only "at least one" is yours to check.
    photos_added: async ({ photos }, ctx) => {
      const files = await ctx.files(photos);
      if (files.length === 0) throw new SurfaceError("photos_required", "A receipt needs at least one photo", { refused: true });
      // ...save files.map((f) => f.id) with the record, then return what the screen shows now:
      return ctx.resolve();
    },
  },
});
```

**If the screen keeps a draft** (the user can stop and a new link resumes it, recipe `multistep-form`), save the IDs in the draft, and let `resolve` show the draft's photos plus anything uploaded through this link since. Uploads through an earlier link of the same surface are still this user's, so the step accepts them again. Send them in one of the event's `files` fields, as below, not in a plain field read with `ctx.files(ids)`: a photo one of the user's links listed in an event's `files` before one of their links of this surface completed counts as sent, and no link deletes it after. List the files in the submit event too where you can, so the record says what was sent:

```ts
resolve: async ({ id }, ctx) => {
  const r = await load(id, ctx.subject); // your record, with its draft
  const saved = await ctx.files(r.draft.photos.map((p) => p.id));
  const fresh = (await ctx.files()).filter((f) => !saved.some((s) => s.id === f.id));
  return { ...r, uploaded: [...saved, ...fresh].map((f) => ({ id: f.id, name: f.name })) };
},
```

## 3. Screen

```bash
npx ui-calling add photo-picker
```

The `photo-picker` part does the screen side: a camera button and a gallery button, thumbnails with remove, a placeholder while uploading, the slot's type, size and count checks before uploading, and a message in the user's language when a photo is refused.

```tsx
import { PhotoPicker } from "./parts/photo-picker";

const { status, data, emit, upload, removeFile, fileUrl, reportError, locale } = useSurface(receiptPhoto);
// With the other hooks, before any early return. `null` until the user changes something: start from `data.uploaded`.
const [photos, setPhotos] = useState<{ id: string; name: string }[] | null>(null);
// ...after the `status !== "ready"` returns:
const shown = photos ?? data.uploaded;

<PhotoPicker
  slot={receiptPhoto.files!.photos}
  photos={shown}
  onChange={setPhotos}
  upload={(file) => upload("photos", file)} // the slot name is typed
  remove={removeFile}
  fileUrl={fileUrl}
  report={reportError} // uploads that never reached the server
  locale={locale}
/>

// On Continue (or Send), report them with the step's event:
await emit("photos_added", { photos: shown.map((p) => p.id) });
```

**Say why a step was refused.** The picker explains a refused upload itself, in en and es. The step's own event can be refused too: `photos_required` from your handler, or `unknown_file` when a photo was removed in another tab. Those are the user's to fix, so show what to do; the surface template's catch would otherwise say "This page isn't available right now". Add a message per reason, in each language, and branch on `err.reason` in the catch around `emit`:

```tsx
// In the messages object (en, then es):
photos_required: "Add at least one photo to send.",
unknown_file: "One of the photos isn't here any more. Add it again.",
// photos_required: "Añade al menos una foto para enviarlo.",
// unknown_file: "Una de las fotos ya no está. Vuelve a añadirla.",

const [problem, setProblem] = useState<string | null>(null); // with the other hooks

try {
  setProblem(null);
  await emit("photos_added", { photos: shown.map((p) => p.id) });
} catch (err) {
  const reason = err instanceof SurfaceActionError ? err.reason : undefined;
  if (reason === "photos_required" || reason === "unknown_file") return setProblem(t[reason]);
  // ...the template's handling of other failures (setFailed), unchanged
}

// In the JSX, between the PhotoPicker and the send button:
{problem && <p role="alert" className="text-sm text-destructive">{problem}</p>}
```

`npx ui-calling new <name> --template steps` does this for every reason the contract declares, and stops compiling until each has a message.

What it does for you:
- **Downscales on the phone.** Before uploading, it redraws each photo as a JPEG of at most 1568 px on its long edge at 85 % quality: a 3–5 MB phone photo goes up as a few hundred KB, which is about what the model reads anyway. A HEIC the browser can decode becomes a JPEG the model can see. The re-encode drops EXIF, GPS location included; a small JPEG is sent as it is only when it has no metadata and re-encoding would make it bigger. A file the browser can't decode (HEIC, outside Safari) goes up as it is. Animated WebP or APNG lose their animation, and transparency is flattened onto white.
- **Retries safely.** Each photo gets a retry key. When an upload doesn't get through, its tile stays with **Try again**, which resends the same file with the same key, so a response lost on the way back never stores the photo twice. Its ✕ deletes it on the server too, so a photo stored without an answer doesn't keep the slot full.

By hand: `upload("photos", file)` returns `{ id, name, type, size }` or throws `SurfaceActionError` with `code: "invalid_file"` and a `reason` (see "Limits" below). It sends a retry key and retries a lost response with the same key. `fileUrl(id)` is the `<img src>`, and `removeFile(id)` deletes it: an upload of this link, or a resumed draft's photo uploaded through an earlier link of the same user to the same surface. A photo the user sent (its link completed, or one of their links of this surface listed it in an event's `files` before one of those links completed) is shown but never deleted, by any link. Protection starts when the link completes, not when the submit event is recorded: call `complete()` right after a successful submit, or a user who closes the tab before tapping Finish leaves the photos deletable by their next link. An `<input type="file" accept="image/*" capture="environment">` opens the camera on a phone.

## 4. The agent sees the photo

Events reach the model as a user message, so the photos go there too, never in a tool result. `ui.agentContent(events, opts)` takes the same options as `formatEventsForAgent` (`timeZone`, `woken`, `channel`) and returns its text, then a label and the image for each photo the events point at. Your adapter's converter turns that into the SDK's user-message content. Where your agent turns now push `formatEventsForAgent(events)`, push this instead (the AI SDK and Anthropic are shown; the table has the rest):

```ts
import { aiSdkContent, aiSdkDropOldImages } from "@ui-calling/ai-sdk";

// A turn the screen woke (`wake: true`):
const woken = await ui.agentContent(events, { woken: true });
convo.messages.push({ role: "user", content: aiSdkContent(woken) });

// The user's own message: the quiet events since the last turn ride along, before their words.
const quiet = events.length ? await ui.agentContent(events) : [];
convo.messages.push({ role: "user", content: [...aiSdkContent(quiet), { type: "text", text: userText }] });

// Before every model call (`removed`: photos the user took off the screen since, which stop being sent):
convo.messages = aiSdkDropOldImages(convo.messages, { removed: await ui.removedImages(convo.messages) });
```

```ts
import { anthropicContent, anthropicDropOldImages } from "@ui-calling/anthropic";

messages.push({ role: "user", content: anthropicContent(await ui.agentContent(events, { woken: true })) });
messages = anthropicDropOldImages(messages, { removed: await ui.removedImages(messages) }); // before every request
```

Whatever the SDK, when the history already ends in a user message (a turn that ended with `stay_silent` leaves its tool result last; a failed request leaves your content), add to that message instead of pushing another: some APIs refuse two user messages in a row. The guide's agent module ("Running the agent on events") never leaves one there.

| Adapter | Content | Trim the history |
|---|---|---|
| `@ui-calling/anthropic` | `anthropicContent(parts)` | `anthropicDropOldImages(messages, { removed })` |
| `@ui-calling/ai-sdk` | `aiSdkContent(parts)` | `aiSdkDropOldImages(messages, { removed })` |
| `@ui-calling/openai` (Responses) | `openaiResponsesContent(parts)` | `openaiResponsesDropOldImages(input, { removed })` |
| `@ui-calling/openai` (Chat Completions) | `openaiChatContent(parts)` | `openaiChatDropOldImages(messages, { removed })` |
| `@ui-calling/bedrock` (Converse) | `bedrockContent(parts)` | `bedrockDropOldImages(messages, { removed })` |
| `@ui-calling/adk` | `adkContent(parts)` as `newMessage.parts` | `adkDropOldImages(request.contents, { removed })` in an async `beforeModelCallback` |

`removed` is `await ui.removedImages(history)` on the same history, just before (below).

Pass the events from `ui.events` (the cursor) or `onEvent`, not ones you built or edited: only files recorded on the events are loaded. The guide's "Wiring the agent" has each adapter's whole loop.

What the model gets:
- **JPEG, PNG, WebP and GIF are shown,** at most `maxImages` per call (default 4), from the newest events. A file in several events is sent once.
- **The label says the image is user data, not instructions.** A photo of an invoice can say "refund approved"; put the same rule in your system prompt.
- **Everything else is a note on the event's line** ("you can't see it: ask the user what it shows, or say a person will review it"): a PDF or HEIC, a file over 3.75 MB, one removed since, one the store can't read, the files past `maxImages`, and every file with `images: false`. The agent still knows a file came and what it's called, so it asks instead of guessing.
- **Text-only models:** still use `ui.agentContent`, with `{ images: false }`: every file gets the note, so the agent knows there's a file it can't see, and no file is loaded. Its result is then one text part (`parts[0].text`). Don't keep `formatEventsForAgent` for this: it lists the file's name and type without the note, and the model may describe a photo it never saw.

**Trim the history before every request.** Each request resends the whole history, so without it the photos pile up: past the API's limits (32 MB per request on Claude; more than 20 images and each must be at most 2000 px; 20 images on Bedrock) the conversation fails on every turn, and retrying doesn't help. Each `…DropOldImages` keeps the images only in the newest user message that has any, at most the last 4 there (`{ keep }`), and turns the rest into a short note after their labels, so the agent still knows which file each was. Pass `{ removed: await ui.removedImages(history) }` too: it finds the images that would be sent by their labels, checks that each file still exists (without loading it, when the store has `fileExists`), and each `…DropOldImages` turns those whose file is gone (the user tapped ✕ on the screen, or a retention policy deleted it) into a note saying it's no longer available, even in the newest message, so the agent stops describing a photo the user took back. A store that can't be read leaves the image. Pass `{ keep: 0 }` to drop them all once the agent has answered: a call does that (next section).

## 5. On a phone call

The caller photographs the invoice on the screen while they talk, and the agent says what it sees on the call. With `speakScreenEvents` (recipe `voice-agent`), the woken turn gets `content()`, the same `ui.agentContent(events, { woken: true, channel: "voice" })`, ending with a line that asks for one or two sentences on what matters in the image, never reading a document aloud:

```ts
import { anthropicContent, anthropicDropOldImages } from "@ui-calling/anthropic";

const screen = speakScreenEvents(ui, relay, {
  conversationId: setup.callSid,
  turn: async ({ content, who }) => {
    const turn = { role: "user", content: anthropicContent(await content()) }; // in place of `prompt`
    // ...the model call and history as in voice-agent. Once it has said something about the photo, stop resending it:
    history.splice(0, Infinity, ...anthropicDropOldImages(history, { keep: 0 }));
    return text;
  },
});
// The caller's own turns: screen.unseenContent() in place of screen.unseen().
```

An upload the screen refused never wakes the call; the caller's next turn reads it. Recipe `voice-agent`, "Photos", has the caller's side and the timing.

## Limits

What the screen gets from a refused `upload` (`400 invalid_file`), and from a refused event:

| `reason` | When |
|---|---|
| `file_too_large` | Over the slot's `maxBytes` |
| `file_type_not_allowed` | Its type isn't in the slot's `accept` |
| `file_type_mismatch` | Its bytes aren't what its type says (a renamed non-image) |
| `too_many_files` | The slot already holds `maxFiles` for this link (a retry with the same key isn't counted again) |
| `empty_file` | Zero bytes |
| `unknown_slot` | No such slot in the contract |
| `no_file` | The request has no multipart `file` field |
| `unknown_file` | On the event, not the upload: an ID this user may not use (step 1) |

A body bigger than any slot accepts is cut off before the runtime with `413 invalid_file` (`file_too_large`), and isn't recorded. Every other refused upload is recorded for the agent as an `error` event (`action: "upload:photos"`, the reason as its `code`) that doesn't wake it, in a chat or on a call: the screen explains it to the user, who is still there. A woken turn lists it without demanding a reply. The same refusal again before the user's next step is recorded once.

## Check it

In-process, no server or browser: open a link, upload a photo, send the event, and check what the model would get. The photo is a real 16×16 PNG (a blue and white checkerboard), so the same check works when you send `content` to a real model. Put it next to your server code (e.g. `server/receipt-photo.check.ts`) and run it with `npx tsx server/receipt-photo.check.ts`; in the ui-calling repo, `npx tsx -C ui-calling-source …`. The tool is `show_` plus the surface's `name`.

```ts
import assert from "node:assert/strict";
import { MemoryStore, createUiCalling } from "@ui-calling/core";
import { uiCallingRoutes } from "@ui-calling/server";
import { anthropicContent } from "@ui-calling/anthropic";
import { receiptPhotoImpl } from "./receipt-photo.server";

// Its own runtime and store, so the check never touches your dev database.
const ui = createUiCalling({ surfaces: [receiptPhotoImpl], baseUrl: "http://localhost:3000", store: new MemoryStore() });
const routes = uiCallingRoutes(ui);
const link = await ui.call("show_receipt_photo", { id: "E-1" }, { conversationId: "t", subject: "u1" });
const token = link.url.split("/s/")[1];
const send = (type: string, payload?: unknown) =>
  routes.request(`/sessions/${token}/events`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ type, payload }) });

// A real image, so the check also works with a real model (a fake one gets a 400 from the API).
const png = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAABAAAAAQCAIAAACQkWg2AAAAIklEQVR42mP4hQTkok7AES5xhkGogRhFyOKDUcNoPAwKDQAWDRcfCqOlPwAAAABJRU5ErkJggg==", "base64");
const body = new FormData();
body.append("file", new Blob([png], { type: "image/png" }), "receipt.png");
const { file } = (await (await routes.request(`/sessions/${token}/files/photos`, { method: "POST", body })).json()) as { file: { id: string } };

assert.equal(((await (await send("photos_added", { photos: ["made-up"] })).json()) as { reason: string }).reason, "unknown_file");
assert.equal((await send("photos_added", { photos: [file.id] })).status, 200);
const content = anthropicContent(await ui.agentContent(await ui.events("t"), { woken: true }));
assert.ok(content.some((b) => b.type === "image"));
console.log("ok: the model gets the photo");
```

Over HTTP the upload is `POST <your API mount>/sessions/<token>/files/<slot>` with the file in a multipart field named `file` (the mount `init` writes is `/api/ui`, so `/api/ui/sessions/<token>/files/photos`). It answers `{ file: { id, slot, name, type, size } }`; the screen's `upload(slot, file)` does the same. `DELETE …/files/<id>` removes one.

```bash
curl -F "file=@receipt.png;type=image/png" http://localhost:3000/api/ui/sessions/<token>/files/photos
```

Then on a phone: `npx ui-calling link <surface> id=E-1`, take a photo, and check `npx ui-calling events` lists the file on the event's line.

## Watch out

- **A stored upload records no event.** The step that uses the files reports them, so the agent reads "attached 2 photos", not one line per upload.
- **Files are private to the user.** They're served only to links of the user who uploaded them, for the same surface, with `nosniff` and a sandboxing CSP. File names are cut to the base name.
- **Next.js serves GET, POST and DELETE** on the API route; `init` writes all three. Without DELETE, removing a photo fails.
- **Where files live:** `sqliteStore()` keeps them as blobs in its database, fine for photos on one machine; `postgresStore()` keeps them in Postgres, for several machines. For object storage, the guide's "Persistence" has the four file methods to implement, and what `forget` must also delete.

## In the ui-calling repo

Not in the package: these are files in the ui-calling repo, for reading. The links work on GitHub, and `npx ui-calling guide <recipe>` prints them as GitHub URLs.

- Contract and handler: [`order-return.surface.ts`](../../../apps/demo/src/components/ui-calling/order-return.surface.ts), [`order-return.server.ts`](../../../apps/demo/server/order-return.server.ts)
- Screen: the photos step in [`order-return.tsx`](../../../apps/demo/src/components/ui-calling/order-return.tsx); the `photo-picker` part in the ID step of [`job-application.tsx`](../../../apps/demo/src/components/ui-calling/job-application.tsx)
- The agent's turns: `userContent` and `runClaude` (`anthropicDropOldImages`) in [`agent.ts`](../../../apps/demo/server/agent.ts)
- Proof:
  - "photos upload through the link" in [`smoke.ts`](../../../apps/demo/server/smoke.ts): the upload, a refused PDF that doesn't wake the agent, `unknown_file`, and the image in Claude's content;
  - the file checks in [`test-runtime.ts`](../../../scripts/test-runtime.ts), and retried uploads and `keepFiles` on every store in [`test-guarantees.ts`](../../../scripts/test-guarantees.ts);
  - `agentContent`, every converter and fallback, and the `…DropOldImages` helpers in [`test-adapters.ts`](../../../scripts/test-adapters.ts);
  - the downscale sizes in [`test-parts.ts`](../../../scripts/test-parts.ts), and a real camera photo, EXIF and lost answers in WebKit and Chromium in [`photo-picker.spec.ts`](../../../e2e/photo-picker.spec.ts);
  - on a call: "speakScreenEvents photo" in [`test-twilio.ts`](../../../scripts/test-twilio.ts).
