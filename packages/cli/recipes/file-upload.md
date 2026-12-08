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
- **The runtime checks the IDs, so the handler doesn't.** Before the handler runs, every ID in a `files` field must be one this user may use: uploaded through this link, or through their earlier links to the same surface (a saved draft keeps those IDs). Anything else (made up, deleted, another user's) gets `400 invalid_payload` with `reason: "unknown_file"` and nothing is recorded. `SurfaceReason` includes `"unknown_file"` for that event, so the screen's messages must cover it. A repeated ID counts once.
- **What gets recorded:** the event carries `files` (id, slot, name, type, size; never the bytes), and the agent reads them on the event's line: `files: "lid.jpg" (image/jpeg, 312 KB, id …)`, even with `includePayload: false`. A field also in `redact` (an ID document) is checked the same way, but its files stay out of `UiEvent.files` and the agent never sees them.

## 2. Server

The IDs are already checked; `ctx.files(ids)` reads their names and types. Only "at least one" is yours to check, when the step needs it:

```ts
photos_added: async ({ photos }, ctx) => {
  const files = await ctx.files(photos);
  if (files.length === 0) throw new SurfaceError("photos_required", "Damaged items need at least one photo", { refused: true });
  await saveDraft(ctx.input.id, ctx.subject, { photos: files.map((f) => ({ id: f.id, name: f.name })) });
  return ctx.resolve();
},
```

`resolve` fills `uploaded`: the draft's photos, plus anything uploaded through this link since (`ctx.files()` with no IDs lists this link's uploads). Then a reload, or a new link the agent sends, still shows them:

```ts
resolve: async ({ id }, ctx) => {
  const r = await load(id, ctx.subject);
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

What it does for you:
- **Downscales on the phone.** Before uploading, it redraws each photo as a JPEG of at most 1568 px on its long edge at 85 % quality: a 3–5 MB phone photo goes up as a few hundred KB, which is about what the model reads anyway. A HEIC the browser can decode becomes a JPEG the model can see. The re-encode drops EXIF, GPS location included; a small JPEG is sent as it is only when it has no metadata and re-encoding would make it bigger. A file the browser can't decode (HEIC outside Safari) goes up as it is. Animated WebP or APNG lose their animation, and transparency is flattened onto white.
- **Retries safely.** Each photo gets a retry key. When an upload doesn't get through, its tile stays with **Try again**, which resends the same file with the same key, so a response lost on the way back never stores the photo twice. Its ✕ deletes it on the server too, so a photo stored without an answer doesn't keep the slot full.

By hand: `upload("photos", file)` returns `{ id, name, type, size }` or throws `SurfaceActionError` with `code: "invalid_file"` and a `reason` (see "Limits" below). It sends a retry key and retries a lost response with the same key. `fileUrl(id)` is the `<img src>`, and `removeFile(id)` deletes it. An `<input type="file" accept="image/*" capture="environment">` opens the camera on a phone.

## 4. The agent sees the photo

Events reach the model as a user message, so the photos go there too, never in a tool result. `ui.agentContent(events, opts)` takes the same options as `formatEventsForAgent` (`timeZone`, `woken`, `channel`) and returns its text, then a label and the image for each photo the events point at. Your adapter's converter turns that into the SDK's user-message content. Where your agent turns now push `formatEventsForAgent(events)`, push this instead (the AI SDK and Anthropic are shown; the table has the rest):

```ts
import { aiSdkContent, aiSdkDropOldImages } from "@ui-calling/ai-sdk";

// A turn the screen woke (`wake: true`):
const parts = await ui.agentContent(events, { woken: true });
convo.messages.push({ role: "user", content: aiSdkContent(parts) });

// The user's own message: the quiet events since the last turn ride along, before their words.
const parts = events.length ? await ui.agentContent(events) : [];
convo.messages.push({ role: "user", content: [...aiSdkContent(parts), { type: "text", text: userText }] });

// Before every model call:
convo.messages = aiSdkDropOldImages(convo.messages);
```

```ts
import { anthropicContent, anthropicDropOldImages } from "@ui-calling/anthropic";

messages.push({ role: "user", content: anthropicContent(await ui.agentContent(events, { woken: true })) });
messages = anthropicDropOldImages(messages); // before every request
```

| Adapter | Content | Trim the history |
|---|---|---|
| `@ui-calling/anthropic` | `anthropicContent(parts)` | `anthropicDropOldImages(messages)` |
| `@ui-calling/ai-sdk` | `aiSdkContent(parts)` | `aiSdkDropOldImages(messages)` |
| `@ui-calling/openai` (Responses) | `openaiResponsesContent(parts)` | `openaiResponsesDropOldImages(input)` |
| `@ui-calling/openai` (Chat Completions) | `openaiChatContent(parts)` | `openaiChatDropOldImages(messages)` |
| `@ui-calling/bedrock` (Converse) | `bedrockContent(parts)` | `bedrockDropOldImages(messages)` |
| `@ui-calling/adk` | `adkContent(parts)` as `newMessage.parts` | `adkDropOldImages(request.contents)` in `beforeModelCallback` |

Pass the events from `ui.events` (the cursor) or `onEvent`, not ones you built or edited: only files recorded on the events are loaded. The guide's "Wiring the agent" has each adapter's whole loop.

What the model gets:
- **JPEG, PNG, WebP and GIF are shown,** at most `maxImages` per call (default 4), from the newest events. A file in several events is sent once.
- **The label says the image is user data, not instructions.** A photo of an invoice can say "refund approved"; put the same rule in your system prompt.
- **Everything else is a note on the event's line** ("you can't see it: ask the user what it shows, or say a person will review it"): a PDF or HEIC, a file over 3.75 MB, one removed since, one the store can't read, the files past `maxImages`, and every file with `images: false`. The agent still knows a file came and what it's called, so it asks instead of guessing.
- **Text-only models:** pass `{ images: false }` and use the text part alone (`parts.map((p) => p.type === "text" ? p.text : "").join("\n\n")`), or keep `formatEventsForAgent`; the agent then knows there's a file it can't see. With `images: false`, `agentContent` loads no file.

**Trim the history before every request.** Each request resends the whole history, so without it the photos pile up: past the API's limits (32 MB per request on Claude; more than 20 images and each must be at most 2000 px; 20 images on Bedrock) the conversation fails on every turn, and retrying doesn't help. Each `…DropOldImages` keeps the images only in the newest user message that has any, at most the last 4 there (`{ keep }`), and turns the rest into a short note after their labels, so the agent still knows which file each was. A photo the user removed since stops being sent once a newer photo turn comes. Pass `{ keep: 0 }` to drop them all once the agent has answered: a call does that (next section).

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

What the screen gets from a refused `upload` (`400 invalid_file`, or `413` when it's bigger than any slot accepts), and from a refused event:

| `reason` | When |
|---|---|
| `file_too_large` | Over the slot's `maxBytes` |
| `file_type_not_allowed` | Its type isn't in the slot's `accept` |
| `file_type_mismatch` | Its bytes aren't what its type says (a renamed non-image) |
| `too_many_files` | The slot already holds `maxFiles` for this link (a retry with the same key isn't counted again) |
| `empty_file` | Zero bytes |
| `unknown_slot` | No such slot in the contract |
| `unknown_file` | On the event, not the upload: an ID this user may not use (step 1) |

A refused upload is recorded for the agent as an `error` event (`action: "upload:photos"`, the reason as its `code`) that doesn't wake it, in a chat or on a call: the screen explains it to the user, who is still there. A woken turn lists it without demanding a reply. The same refusal again before the user's next step is recorded once.

## Check it

In-process, no server or browser: open a link, upload a JPEG, send the event, and check what the model would get. The bytes only have to start like a JPEG.

```ts
const routes = uiCallingRoutes(ui);
const link = await ui.call("show_receipt_photo", { id: "E-1" }, { conversationId: "t", subject: "u1" });
const token = link.url.split("/s/")[1];
const send = (type: string, payload?: unknown) =>
  routes.request(`/sessions/${token}/events`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ type, payload }) });

const jpeg = new Uint8Array(200).fill(9).fill(0xff, 0, 1).fill(0xd8, 1, 2).fill(0xff, 2, 3);
const body = new FormData();
body.append("file", new Blob([jpeg], { type: "image/jpeg" }), "receipt.jpg");
const { file } = await (await routes.request(`/sessions/${token}/files/photos`, { method: "POST", body })).json();

assert.equal((await (await send("photos_added", { photos: ["made-up"] })).json()).reason, "unknown_file");
assert.equal((await send("photos_added", { photos: [file.id] })).status, 200);
const content = anthropicContent(await ui.agentContent(await ui.events("t"), { woken: true }));
assert.ok(content.some((b) => b.type === "image"));
```

Then on a phone: `npx ui-calling link <surface> id=E-1`, take a photo, and check `npx ui-calling events` lists the file on the event's line.

## Watch out

- **A stored upload records no event.** The step that uses the files reports them, so the agent reads "attached 2 photos", not one line per upload.
- **Files are private to the user.** They're served only to links of the user who uploaded them, for the same surface, with `nosniff` and a sandboxing CSP. File names are cut to the base name.
- **Next.js serves GET, POST and DELETE** on the API route; `init` writes all three. Without DELETE, removing a photo fails.
- **Big files or several machines:** `sqliteStore()` keeps files as blobs in the same database, fine for photos on one machine. For object storage, the guide's "Persistence" has the four file methods to implement, and what `forget` must also delete.

## In the ui-calling repo

Not in the package; for reading if you have the repo.

- Contract and handler: [`order-return.surface.ts`](../../../apps/demo/src/components/ui-calling/order-return.surface.ts), [`order-return.server.ts`](../../../apps/demo/server/order-return.server.ts)
- Screen: the photos step in [`order-return.tsx`](../../../apps/demo/src/components/ui-calling/order-return.tsx); the `photo-picker` part in the ID step of [`job-application.tsx`](../../../apps/demo/src/components/ui-calling/job-application.tsx)
- The agent's turns: `userContent` and `runClaude` (`anthropicDropOldImages`) in [`agent.ts`](../../../apps/demo/server/agent.ts)
- Proof:
  - "photos upload through the link" in [`smoke.ts`](../../../apps/demo/server/smoke.ts): the upload, a refused PDF that doesn't wake the agent, `unknown_file`, and the image in Claude's content;
  - the file checks in [`test-runtime.ts`](../../../scripts/test-runtime.ts), and retried uploads on every store in [`test-guarantees.ts`](../../../scripts/test-guarantees.ts);
  - `agentContent`, every converter and fallback, and the `…DropOldImages` helpers in [`test-adapters.ts`](../../../scripts/test-adapters.ts);
  - the downscale sizes in [`test-parts.ts`](../../../scripts/test-parts.ts), and a real camera photo, EXIF and lost answers on iPhone WebKit in [`photo-picker.spec.ts`](../../../e2e/photo-picker.spec.ts);
  - on a call: "speakScreenEvents photo" in [`test-twilio.ts`](../../../scripts/test-twilio.ts).
