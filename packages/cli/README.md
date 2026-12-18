# ui-calling

**Tool calling lets an agent call your functions. ui-calling lets it call a screen, and hear what happens on it.**

Your agent is talking to someone on WhatsApp, SMS, a web chat or a phone call, and the task needs a real screen: a return with photos, a shift to pick, a form. The agent calls `show_order_return({ order_id })` like any other tool, the person gets a link, and everything they do there (opened, each step, an error, left halfway, finished) comes back into the agent's context, written for the model to read. Events you mark to wake it, like a finished task or an abandon (opt-in, with `abandonAfterMs`), start a turn on their own so the agent writes first.

<p align="center"><img src="https://raw.githubusercontent.com/pausanchez/ui-calling/main/docs/demo.gif" width="100%" alt="The whole loop in the demo: a customer asks to return a cracked blender, the agent sends a link, they get two steps into the return screen and leave; the abandon wakes the agent, which writes first in the chat"></p>

**Try it on your phone, nothing to install:** [ui-calling-try.vercel.app](https://ui-calling-try.vercel.app)

**Five minutes from an empty Next.js app to your first screen** (Node 22.13+ and an Anthropic API key): [quickstart](https://github.com/pausanchez/ui-calling/blob/main/docs/quickstart.md) · Everything else: [the repo](https://github.com/pausanchez/ui-calling)

This package is the CLI. It sets ui-calling up in your app, scaffolds screens and prints the guide:

```bash
npx ui-calling init                     # Next.js, Vite or React Router: runtime, store, API routes, screen route,
                                        # and installs what's missing (--no-install only prints it)
npx ui-calling new shift-picker         # contract, screen and server half, registered
npx ui-calling add link-account         # a ready-made block (npx ui-calling list), and what it needs that's missing
npx ui-calling link shift-picker id=1   # open it for a test user on your dev server
npx ui-calling guide                    # the guide; guide toc for its sections and the recipes
```

The code it writes is yours to change, like shadcn/ui. Works with Anthropic, OpenAI, the AI SDK, Bedrock, Google's ADK and MCP (some adapters are still experimental); self-hosted, MIT licensed.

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
