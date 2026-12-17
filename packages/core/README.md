# @ui-calling/core

**Tool calling lets an agent call your functions. ui-calling lets it call a screen, and hear what happens on it.**

The agent opens a screen mid-conversation the way it calls a tool. The person gets a link in WhatsApp, SMS, a web chat or a phone call, and everything they do there (opened, each step, an error, left halfway, finished) comes back into the agent's context, written for the model to read. Events you mark to wake it, like a finished task or an abandon (opt-in, with `abandonAfterMs`), start a turn on their own so the agent writes first.

<p align="center"><img src="https://raw.githubusercontent.com/pausanchez/ui-calling/main/docs/demo.gif" width="100%" alt="The whole loop in the demo: a customer asks to return a cracked blender, the agent sends a link, they get two steps into the return screen and leave; the abandon wakes the agent, which writes first in the chat"></p>

**Try it on your phone, nothing to install:** [ui-calling-try.vercel.app](https://ui-calling-try.vercel.app)

```ts
import { createUiCalling, defineSurface, event, implement } from "@ui-calling/core";

const ui = createUiCalling({ baseUrl: "https://app.example.com", surfaces: [shiftPickerImpl], timeZone: "Europe/Madrid" });
const run = await ui.runTool("show_shift_picker", { worker_id: "W-207" }, { conversationId, subject });
// run.content goes back to the model; run.link.url goes to the user
```

This package has the contract (`defineSurface`), the server half (`implement`: `resolve`, `summarize`, event handlers), the runtime (`createUiCalling`: tools, links, events, errors) and the WhatsApp helpers (`@ui-calling/core/whatsapp`).

**Start with the CLI**, which sets this up and prints the guide: `npx ui-calling init`, then `npx ui-calling guide`. Or follow the [five-minute quickstart, from an empty Next.js app](https://github.com/pausanchez/ui-calling/blob/main/docs/quickstart.md). Everything else is in [the repo](https://github.com/pausanchez/ui-calling).

## Before production

What you can count on, the test that checks each promise and what isn't covered yet: [What ui-calling guarantees](https://github.com/pausanchez/ui-calling/blob/main/docs/guarantees.md).

- **Handlers run at least once.** A retry gets the first try's result back (on the built-in stores), but after a throw, a crash or a reload the same action can run again. For a charge or a booking, make the event `once: true`: on that link, a reload or another tab sending it again gets `repeat: true` and runs nothing, and the handler gets `ctx.operationKey` to send as the API's idempotency key. [Retries and failures](https://github.com/pausanchez/ui-calling/blob/main/packages/cli/GUIDE.md#retries-and-failures)
- **Use a real store.** The default memory store forgets every link on restart and isn't shared between instances. Use `sqliteStore()` on one machine with a disk, or `postgresStore()` on several or serverless.
- **The link opens the screen; it isn't the identity.** Whoever holds it can use it until it expires or the user finishes, like a password-reset link. `subject` says whose data the screen may show: ui-calling scopes files and drafts to it, and your `resolve` and handlers must check `ctx.subject` for your own data. For personal data, ask for a PIN or code (`verify: true`); `bindToDevice: true` also keeps the link on the first browser that opens it, against forwarding. [Security model](https://github.com/pausanchez/ui-calling/blob/main/packages/cli/GUIDE.md#security-model)
- **Traces without payloads.** `@ui-calling/otel` (experimental) turns each open, tap, handler and failure into OpenTelemetry spans under the agent turn that sent the link. Spans carry IDs, never what the user typed or picked. [Recipe](https://github.com/pausanchez/ui-calling/blob/main/packages/cli/recipes/trace-an-interaction.md)
- **Uploads are checked, not scanned.** Size, count and type, with images and PDFs checked by their first bytes. There's no virus scanning. [Recipe](https://github.com/pausanchez/ui-calling/blob/main/packages/cli/recipes/file-upload.md)
- **Files in a bucket.** Uploads live in the store by default. To keep their bytes in S3, R2 or MinIO, wrap it: `objectStorageFiles(store, s3Bucket(client, "uploads"))` with `@ui-calling/s3` (experimental); `forget` deletes the objects too. [Recipe](https://github.com/pausanchez/ui-calling/blob/main/packages/cli/recipes/files-in-a-bucket.md)
- **Deleting a user's data.** `ui.forget({ subject })` deletes their sessions, events, files and event keys. Your own tables, and `sqliteIdentity`'s, are yours to delete.

**Preview** (`0.1.0-preview` on npm). The contract is frozen: until `1.0` it only changes by adding, and a rename or removal comes with a deprecation first ([what's stable](https://github.com/pausanchez/ui-calling#whats-stable)). [What's guaranteed](https://github.com/pausanchez/ui-calling/blob/main/docs/guarantees.md) (restarts, retries, crashes, link security, several instances) names the test behind each promise and what isn't covered yet. The rest (blocks, parts, templates, the files `init` writes, the CLI's messages, the experimental packages) may still change. No product runs it with real users yet, and stable waits for that: [what's left](https://github.com/pausanchez/ui-calling/blob/main/ROADMAP.md#toward-010-stable) · [release notes](https://github.com/pausanchez/ui-calling/releases).
