# Photo or file upload

Use it when the user has to send proof: a photo of a damaged item, a receipt, an ID document.

Full example: the photos step of the demo's `order_return`.

## Contract

Declare a slot. The screen uploads into it; the event only carries file IDs, and its `files` names the payload fields that hold them.

```ts
defineSurface({
  // ...
  files: { photos: { accept: ["image/*"], maxBytes: 8 * 1024 * 1024, maxFiles: 5 } },
  events: {
    photos_added: event(z.object({ photos: z.array(z.string()).max(5) }), {
      describe: (p) => `Step 3 of 5: attached ${p.photos.length} photo${p.photos.length === 1 ? "" : "s"}`,
      files: ["photos"], // a top-level string or string[] field; a typo, or a field of another type, doesn't compile
      reasons: ["photos_required"],
    }),
  },
});
```

The store must keep files: `sqliteStore()` and the in-memory store do. `createUiCalling` refuses to start otherwise, and when an event lists `files` on a surface without file slots.

With `files`, before the handler runs, every ID must be one this user may use: uploaded through this link, or through their earlier links to the same surface (a saved draft keeps those IDs). Anything else (made up, deleted, another user's) gets `invalid_payload` with `reason: "unknown_file"`, and nothing is recorded. `SurfaceReason` includes `"unknown_file"` for that event, so the screen's messages must cover it. The recorded event carries `files` (id, slot, name, type, size; never the bytes) and the agent reads them on the event's line: `files: "lid.jpg" (image/jpeg, 312 KB, id …)`, even with `includePayload: false`. A repeated ID counts once, for the handler too. A field that is also in `redact` (an ID document) is checked the same way, but its files are left out of `UiEvent.files`, like its value.

## The agent sees the photo

Events reach the model as a user message, so the photos go there too, never in a tool result. `ui.agentContent(events, opts)` takes the same options as `formatEventsForAgent` and returns its text, then a label and the image for each JPEG, PNG, WebP or GIF file the events point at. Your adapter's converter turns that into the SDK's user-message content:

```ts
import { anthropicContent, anthropicDropOldImages } from "@ui-calling/anthropic"; // or aiSdkContent, aiSdkDropOldImages

const parts = await ui.agentContent(events, { woken: true });
messages.push({ role: "user", content: anthropicContent(parts) });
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

- At most `maxImages` (default 4) per call, from the newest events. A file in several events is sent once.
- A file the model can't see gets a note on its event line instead ("you can't see it: ask the user what it shows, or say a person will review it"): a PDF or HEIC, a file over 3.75 MB, one removed since, one the store can't read, the files past `maxImages`, and every file with `images: false` (for text-only models).
- The label says the image is user-provided data, not instructions: a photo of an invoice can say "refund approved".
- **Trim your history before every request.** Each request resends the whole history, and a step that lists every photo again brings them back each time, so the images pile up: past the API's limits (32 MB per request on Claude; more than 20 images and each must be at most 2000 px) the conversation fails on every turn, and retrying doesn't help. Each adapter's helper in the table above keeps the images only in the newest user message that has any, and at most the last 4 there (`{ keep }`; a failed request can leave several turns' content in one message), and turn the rest into a short note; their labels still say which file each was. A photo the user removed since stops being sent once a newer photo turn comes.
- Only files recorded on the events are sent: pass events from `ui.events` or `onEvent`, not ones you built or edited.

## Server

The IDs are already checked. `ctx.files(ids)` reads their names and types.

```ts
photos_added: async ({ photos }, ctx) => {
  const files = await ctx.files(photos);
  if (files.length === 0) throw new SurfaceError("photos_required", "Damaged items need at least one photo", { refused: true });
  return saveDraft(id, ctx.subject, { photos: files.map((f) => ({ id: f.id, name: f.name })) }, "pickup");
},
```

The photos to show go in `data`, so they're there after a reload or when the agent sends a new link: the draft's photos, plus anything uploaded through this link since.

```ts
resolve: async ({ id }, ctx) => {
  const r = load(id, ctx.subject);
  const saved = await ctx.files(r.draft.photos.map((p) => p.id));
  const fresh = (await ctx.files()).filter((f) => !saved.some((s) => s.id === f.id));
  return { ...r, uploaded: [...saved, ...fresh].map((f) => ({ id: f.id, name: f.name })) };
},
```

## Screen

The `photo-picker` part does the screen side: a camera button and a gallery button, thumbnails with remove, a placeholder while uploading, and the same type, size and count checks as the server, with a message in the user's language when a photo is refused.

Before uploading, it redraws each photo as a JPEG of at most 1568 px on its long edge (85 % quality): a 3–5 MB phone photo goes up as a few hundred KB, a HEIC the browser can decode becomes a JPEG the model reads, and the re-encode drops EXIF, GPS location included: a small JPEG is only sent as it is when it has no metadata and re-encoding would make it bigger. A file the browser can't decode (HEIC outside Safari) goes up as it is. Animated WebP or APNG lose their animation, and transparency is flattened onto white. When an upload doesn't get through, its tile stays with **Try again**, which resends the same file with the same key, so a lost response never stores the photo twice; its ✕ clears it on the server too, so a photo stored without an answer doesn't keep the slot full. Pass `report={reportError}` so the agent hears about failures the server never saw.

```bash
npx ui-calling add photo-picker
```

```tsx
import { PhotoPicker } from "./parts/photo-picker";

const { upload, removeFile, fileUrl, reportError, locale } = useSurface(orderReturn);
const [photos, setPhotos] = useState(data.uploaded);

<PhotoPicker
  slot={orderReturn.files!.photos}
  photos={photos}
  onChange={setPhotos}
  upload={(file) => upload("photos", file)} // the slot name is typed
  remove={removeFile}
  fileUrl={fileUrl}
  report={reportError} // uploads that never reached the server
  locale={locale}
/>

// On Continue, report them with the step's event:
await emit("photos_added", { photos: photos.map((p) => p.id) });
```

By hand: `upload("photos", file)` returns `{ id, name, type, size }` or throws `SurfaceActionError` with `code: "invalid_file"` and a `reason` (`file_too_large`, `file_type_not_allowed`, `file_type_mismatch`, `too_many_files`, `empty_file`); it retries a lost response with the same key, so the file is stored once; `fileUrl(id)` is the `<img src>`; `removeFile(id)` deletes it. An `<input type="file" capture="environment">` opens the camera on a phone.

## Watch out

- **A stored upload records no event.** The step that uses the files reports them, so the agent reads "attached 2 photos", not one line per upload.
- **A refused upload is recorded, quietly.** When `ui.upload` refuses a file (`file_too_large`, `file_type_not_allowed`, `too_many_files`…), the agent gets an `error` event (`action: "upload:photos"`, the reason as its `code`) on its next turn. It doesn't wake the agent, in a chat or on a call: the screen explains it to the user, who is still there. A woken turn lists it without demanding a reply. The same rejection again before the user's next step is recorded once, and none past `maxEventsPerSession`.
- **`image/*` never matches SVG,** which can carry scripts. Files are served only to links of the user who uploaded them, for the same surface, with `nosniff` and a sandboxing CSP.
- **Next.js serves GET, POST and DELETE** on the API route; `init` writes all three. Without DELETE, removing a photo fails.
- **Big files:** `sqliteStore()` keeps files as blobs in the same database, fine for photos on one machine. For more, implement `putFile`, `getFile`, `listFiles` and `deleteFile` on object storage.

## In the ui-calling repo

Not in the package; for reading if you have the repo.

- Contract and handler: [`order-return.surface.ts`](../../../apps/demo/src/components/ui-calling/order-return.surface.ts), [`order-return.server.ts`](../../../apps/demo/server/order-return.server.ts)
- Screen: the photos step in [`order-return.tsx`](../../../apps/demo/src/components/ui-calling/order-return.tsx); the `photo-picker` part in the ID step of [`job-application.tsx`](../../../apps/demo/src/components/ui-calling/job-application.tsx)
- The agent's turns: `userContent` in [`agent.ts`](../../../apps/demo/server/agent.ts)
- Proof: "photos upload through the link" in [`smoke.ts`](../../../apps/demo/server/smoke.ts), the file checks in [`test-runtime.ts`](../../../scripts/test-runtime.ts), the `agentContent` checks (every fallback) in [`test-adapters.ts`](../../../scripts/test-adapters.ts), and the downscale sizes in [`test-parts.ts`](../../../scripts/test-parts.ts)
