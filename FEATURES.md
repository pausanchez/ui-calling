# Feature map

Every capability ui-calling has: what it promises, where its code lives, which options and exports it has, which tests check it, and which other capabilities it crosses. It's for whoever changes the code, coding agents first.

**Before a change:** find the capabilities your files belong to, read their **Crosses**, and run their tests. Bugs that get past review are often in a crossing: UIC-180 was an abandon, the cap on left/returned events, and what a woken turn tells the agent, all at once.

**In the same change:** if you add, rename or remove a capability, an export, a runtime method, an option or a source file, update its entry here. `scripts/test-cli.mjs` fails when:
- the **API** lines don't list exactly the exports and `ui.*` methods in `scripts/api.json` and the options of `createUiCalling`, each once;
- a source file under `packages/*/src` or a recipe isn't linked;
- a link points at nothing;
- a test word in backticks after `test-guarantees.ts` selects no check.

How far each promise holds when things fail, and what isn't covered yet, is in [docs/guarantees.md](docs/guarantees.md). This page says where things are; that one says how far you can trust them.

Each entry has, in this order:
- **Promise:** what it does, in a sentence or two.
- **Code:** the files, with the functions that matter in parentheses.
- **API:** exports, `ui.*` methods and `createUiCalling` options (`opts.…`), each listed under one capability only.
- **Tests:** files, and for `test-guarantees.ts` words in backticks: `GUARANTEES_CHECK="<word>"` runs the checks whose names contain it. Store names (`memory:`, `sqlite:`) are filled in at run time, so they can't be part of a word.
- **Crosses:** the capabilities a change here is most likely to break, and the recipe that shows it.

## Surfaces and contracts

- **Promise:** a surface is a typed contract (input, data, events, live fields, file slots, locales) shared by the agent's tool, the server and the screen; a mismatch fails at typecheck. The screen speaks `defaultLocale` unless the agent passes one.
- **Code:** [surface.ts](packages/core/src/surface.ts), [types.ts](packages/core/src/types.ts), [runtime.ts](packages/core/src/runtime.ts) (`implement`, `createUiCalling`), [util.ts](packages/core/src/runtime/util.ts) (`pickLocalized`)
- **API:** `defineSurface`, `event`, `implement`, `isZodObject`, `liveInput`, `pickLocalized`, `createUiCalling`, `opts.surfaces`, `opts.defaultLocale`
- **Tests:** [test-runtime.ts](scripts/test-runtime.ts), `npm run typecheck` (registry blocks and templates too)
- **Crosses:** [Tools for the agent](#tools-for-the-agent), [Live screens](#live-screens), [File uploads](#file-uploads), [CLI, registry and templates](#cli-registry-and-templates); recipe [show-and-act](packages/cli/recipes/show-and-act.md), [prefill](packages/cli/recipes/prefill.md), [pick-from-options](packages/cli/recipes/pick-from-options.md)

## Links: create, open, expire, who may see them

- **Promise:** `ui.call` mints a link with an opaque token for one conversation and subject; `ui.open` loads it until it expires (`ttlSeconds`, per surface or for all) or completes. A `bindToDevice` link stays on the first device that opened it (`deviceClaimGraceMs` covers a page loading twice). How the agent hands the link over is `deliverLinks`.
- **Code:** [links.ts](packages/core/src/runtime/links.ts), [verify.ts](packages/core/src/runtime/verify.ts) (`device`), [util.ts](packages/core/src/runtime/util.ts), [summary.ts](packages/core/src/runtime/summary.ts) (what the agent reads about a link, secrets kept out), [runtime.ts](packages/core/src/runtime.ts)
- **API:** `ui.call`, `ui.open`, `ui.device`, `opts.baseUrl`, `opts.pathPrefix`, `opts.ttlSeconds`, `opts.deviceClaimGraceMs`, `opts.deliverLinks`
- **Tests:** [test-runtime.ts](scripts/test-runtime.ts), [test-guarantees.ts](scripts/test-guarantees.ts) (`expired`, `bound link`), [test-store.ts](scripts/test-store.ts) (`restart`), [e2e/link-preview.spec.ts](e2e/link-preview.spec.ts)
- **Crosses:** [Verify before showing](#verify-before-showing), [Events from the screen](#events-from-the-screen), [Stores](#stores), [Development links](#development-links), [WhatsApp](#whatsapp) and [Voice on Twilio](#voice-on-twilio) (`deliverLinks`); recipe [trust-the-link](packages/cli/recipes/trust-the-link.md), [link-account](packages/cli/recipes/link-account.md)

## Events from the screen

- **Promise:** each event is stored once, with its handler run once: retries and duplicate requests get the first answer (`repeat`), and a `once` action runs once per link even across instances. A link takes at most `maxEventsPerSession`; lifecycle events (opened, left, returned, completed) and the screen's own errors are recorded with the domain events, and `describeError` says what a handler's error means for the agent.
- **Code:** [emit.ts](packages/core/src/runtime/emit.ts), [events.ts](packages/core/src/runtime/events.ts), [context.ts](packages/core/src/runtime/context.ts), [store.ts](packages/core/src/store.ts) (event queries), [runtime.ts](packages/core/src/runtime.ts) (`failureOf`)
- **API:** `ui.emit`, `ui.events`, `ui.onEvent`, `opts.onEvent`, `opts.maxEventsPerSession`, `opts.describeError`, `LIFECYCLE_EVENTS`, `UnknownEventError`, `SurfaceError`, `UiCallingError`, `failureOf`, `findEventIn`, `matchesEvent`, `matchesCount`, `payloadValues`
- **Tests:** [test-guarantees.ts](scripts/test-guarantees.ts) (`retried`, `restart mid-action`, `after the handler`, `no events left`, `once:`), [test-runtime.ts](scripts/test-runtime.ts), [latency.ts](scripts/latency.ts) for races
- **Crosses:** [Abandon and lifecycle](#abandon-and-lifecycle), [Waking the agent and what it reads](#waking-the-agent-and-what-it-reads), [Several instances and claims](#several-instances-and-claims), [Stores](#stores), [Observability](#observability); recipe [plan-for-failure](packages/cli/recipes/plan-for-failure.md), [third-party-failures](packages/cli/recipes/third-party-failures.md)

## Abandon and lifecycle

- **Promise:** a screen opened and left idle for `abandonAfterMs` gets one `abandoned` event, whether a timer, a restart or `ui.sweep()` finds it; after a restart, timers are restored once `ui.ready` resolves. An action in progress or a return keeps a screen from being called abandoned, and a return after it is recorded.
- **Code:** [abandon.ts](packages/core/src/runtime/abandon.ts), the left/returned events in [emit.ts](packages/core/src/runtime/emit.ts) (`comingAndGoing`)
- **API:** `ui.sweep`, `ui.ready`, `opts.abandonAfterMs`, `opts.abandonWakeWithinMs`, `opts.abandonTimers`
- **Tests:** [test-guarantees.ts](scripts/test-guarantees.ts) (`abandon`, `UIC-180`, `tab switches`), [test-store.ts](scripts/test-store.ts) (`restart`)
- **Crosses:** [Events from the screen](#events-from-the-screen) (the caps on events and on left/returned events), [Waking the agent and what it reads](#waking-the-agent-and-what-it-reads), [Several instances and claims](#several-instances-and-claims) (the gate), [Stores](#stores); recipe [follow-up-abandoned](packages/cli/recipes/follow-up-abandoned.md), [know-the-screen-is-open](packages/cli/recipes/know-the-screen-is-open.md)

## Waking the agent and what it reads

- **Promise:** an event that matters starts an agent turn (one at a time per conversation) with the events written for the model (`<ui_events>`, user data marked as data, times in `timeZone`) and guidance on when to reply or stay silent: after an `error` or an `abandoned` it says to reply, unless that abandon is late or the same batch shows them back on that link and finishing (UIC-181). Wakes per link are capped by `maxWakesPerMinute`; past it, events are recorded quietly. `wakeOnOpen` and `wakeOnError` choose whether an open or a screen error wakes it.
- **Code:** [runtime.ts](packages/core/src/runtime.ts) (`formatEventsForAgent`, `wokenGuidance`, `agentContent`, `cleanReply`), [turns.ts](packages/core/src/runtime/turns.ts), [events.ts](packages/core/src/runtime/events.ts) (`recordWaking`, the wake cap), [abandon.ts](packages/core/src/runtime/abandon.ts) (whether an abandon wakes)
- **API:** `ui.turn`, `ui.agentContent`, `ui.removedImages`, `ui.onSilentWake`, `ui.traceReply`, `ui.timeZone`, `opts.onSilentWake`, `opts.wakeOnOpen`, `opts.wakeOnError`, `opts.maxWakesPerMinute`, `opts.timeZone`, `formatEventsForAgent`, `STAY_SILENT`, `cleanReply`, `userText`, `TurnAbortedError`, `TurnBusyError`
- **Tests:** [test-runtime.ts](scripts/test-runtime.ts), [test-guarantees.ts](scripts/test-guarantees.ts) (`wake`), [test-adapters.ts](scripts/test-adapters.ts), the demo's [smoke.ts](apps/demo/server/smoke.ts)
- **Crosses:** [Abandon and lifecycle](#abandon-and-lifecycle), [Tools for the agent](#tools-for-the-agent) (`stay_silent`), [Several instances and claims](#several-instances-and-claims) (one turn per conversation), [Agent SDK adapters](#agent-sdk-adapters), [Voice on Twilio](#voice-on-twilio), [WhatsApp](#whatsapp)

## Tools for the agent

- **Promise:** each surface becomes a tool the model can call (named with `toolPrefix`), with a `locale` field added; a woken turn can call `stay_silent`, and the list stays the same on every turn so the model's earlier reasoning stays valid (preserved thinking). `ui.runTool` runs a call and returns the tool result, and refuses `stay_silent` on a turn that wasn't woken.
- **Code:** [tools.ts](packages/core/src/runtime/tools.ts), [links.ts](packages/core/src/runtime/links.ts)
- **API:** `ui.tools`, `ui.runTool`, `ui.isUiTool`, `opts.toolPrefix`
- **Tests:** [test-adapters.ts](scripts/test-adapters.ts), [test-guide.ts](scripts/test-guide.ts), [test-runtime.ts](scripts/test-runtime.ts)
- **Crosses:** [Agent SDK adapters](#agent-sdk-adapters), [Surfaces and contracts](#surfaces-and-contracts), [Waking the agent and what it reads](#waking-the-agent-and-what-it-reads)

## Live screens

- **Promise:** the agent changes what an open screen shows with `ui.update`; the screen polls for it, across instances, and the poll fits within serverless request time limits. Stale and finished links refuse updates.
- **Code:** [live.ts](packages/core/src/runtime/live.ts), [store.ts](packages/core/src/store.ts) (`mergeLive`, `addWithin`), the poll in [react](packages/react/src/index.tsx)
- **API:** `ui.update`, `mergeLive`, `addWithin`
- **Tests:** [test-guarantees.ts](scripts/test-guarantees.ts) (`concurrent updates`, `finished links`), [test-runtime.ts](scripts/test-runtime.ts), [test-react.tsx](scripts/test-react.tsx)
- **Crosses:** [React screens](#react-screens), [Links: create, open, expire, who may see them](#links-create-open-expire-who-may-see-them), [Several instances and claims](#several-instances-and-claims); recipe [live-screen](packages/cli/recipes/live-screen.md)

## File uploads

- **Promise:** a screen uploads files into a surface's slots (type checked from the bytes, size and count capped); the agent sees them, images included; bytes live in the store or in a bucket.
- **Code:** [files.ts](packages/core/src/runtime/files.ts), [sniff.ts](packages/core/src/sniff.ts), [object-storage.ts](packages/core/src/object-storage.ts), [s3](packages/s3/src/index.ts)
- **API:** `ui.upload`, `ui.file`, `ui.deleteFile`, `ui.maxUploadBytes`, `acceptsType`, `objectStorageFiles`, `s3Bucket`
- **Tests:** [test-guarantees.ts](scripts/test-guarantees.ts) (`upload`), [test-store.ts](scripts/test-store.ts), [e2e/photo-picker.spec.ts](e2e/photo-picker.spec.ts), [fake-s3.ts](scripts/fake-s3.ts)
- **Crosses:** [Events from the screen](#events-from-the-screen), [Forgetting a user](#forgetting-a-user), [Stores](#stores), [Several instances and claims](#several-instances-and-claims) (upload keys), [Waking the agent and what it reads](#waking-the-agent-and-what-it-reads) (images); recipe [file-upload](packages/cli/recipes/file-upload.md), [files-in-a-bucket](packages/cli/recipes/files-in-a-bucket.md)

## Verify before showing

- **Promise:** a `verify` surface shows nothing until the user proves who they are with a code from the `verifier`; codes sent and attempts (`maxVerifyAttempts`) are capped per link, and a verifier that hangs past `verifyTimeoutMs` uses up nothing.
- **Code:** [verify.ts](packages/core/src/runtime/verify.ts), [sqlite identity](packages/sqlite/src/identity.ts)
- **API:** `ui.verify`, `ui.sendCode`, `opts.verifier`, `opts.maxVerifyAttempts`, `opts.verifyTimeoutMs`, `sqliteIdentity`
- **Tests:** [test-runtime.ts](scripts/test-runtime.ts), [test-guarantees.ts](scripts/test-guarantees.ts) (`PIN`, `verifier`), [e2e/verify.spec.ts](e2e/verify.spec.ts)
- **Crosses:** [Links: create, open, expire, who may see them](#links-create-open-expire-who-may-see-them), [React screens](#react-screens), [Several instances and claims](#several-instances-and-claims); recipe [verify-before-showing](packages/cli/recipes/verify-before-showing.md)

## Forgetting a user

- **Promise:** `ui.forget` deletes a subject's or conversation's sessions, events and files, or everything that expired before a date (`expiredBefore`, for retention), and says what it couldn't.
- **Code:** [runtime.ts](packages/core/src/runtime.ts) (`forget`), [store.ts](packages/core/src/store.ts) (`matchesForget`, `MemoryStore.forget`), [sqlite](packages/sqlite/src/index.ts), [postgres](packages/postgres/src/index.ts), [object-storage.ts](packages/core/src/object-storage.ts)
- **API:** `ui.forget`, `matchesForget`
- **Tests:** [test-guarantees.ts](scripts/test-guarantees.ts) (`forget`), [test-store.ts](scripts/test-store.ts)
- **Crosses:** [Stores](#stores), [File uploads](#file-uploads)

## Stores

- **Promise:** the `UiStore` interface keeps sessions, events, files and claims; memory for tests, SQLite for one instance, Postgres for several. On Node 22, 23, 24 before 24.15 and 25 before 25.7, `node:sqlite` prints Node's `ExperimentalWarning`: expected, and said so by `init` and the docs, not silenced.
- **Code:** [store.ts](packages/core/src/store.ts), [sqlite](packages/sqlite/src/index.ts), [postgres](packages/postgres/src/index.ts)
- **API:** `ui.store`, `opts.store`, `MemoryStore`, `sqliteStore`, `postgresStore`, `POSTGRES_SCHEMA`
- **Tests:** [test-store.ts](scripts/test-store.ts) (the contract, on every store), [test-guarantees.ts](scripts/test-guarantees.ts) (every scenario on every store: `restart`), [pg-server.ts](scripts/pg-server.ts)
- **Crosses:** every capability that stores something; [Several instances and claims](#several-instances-and-claims), [Forgetting a user](#forgetting-a-user), [CLI, registry and templates](#cli-registry-and-templates) (what `init` says about the SQLite store)

## Several instances and claims

- **Promise:** with a store that keeps claims (Postgres), several instances run the same links without running an action twice or recording an abandon twice; an attempt whose instance died is taken over after `eventKeyStaleMs`. Without claims in the store, they live in the process.
- **Code:** [runtime.ts](packages/core/src/runtime.ts) (`claimKey`), [context.ts](packages/core/src/runtime/context.ts), [abandon.ts](packages/core/src/runtime/abandon.ts) (the gate)
- **API:** `opts.eventKeyStaleMs`
- **Tests:** [test-guarantees.ts](scripts/test-guarantees.ts) (`two instances`, `eventKeyStaleMs`), [latency.ts](scripts/latency.ts)
- **Crosses:** [Events from the screen](#events-from-the-screen), [Abandon and lifecycle](#abandon-and-lifecycle), [File uploads](#file-uploads), [Stores](#stores)

## HTTP routes for the screen

- **Promise:** `GET /sessions/:token` and `POST /sessions/:token/events` (plus files, verify and the live poll) as a Hono app, a fetch handler or a Node handler.
- **Code:** [server](packages/server/src/index.ts), [node.ts](packages/server/src/node.ts), [dev-key.ts](packages/server/src/dev-key.ts)
- **API:** `uiCallingRoutes`, `uiCallingHandler`, `uiCallingNodeHandler`
- **Tests:** [test-guarantees.ts](scripts/test-guarantees.ts) (`retried`), [test-runtime.ts](scripts/test-runtime.ts), the demo's [smoke.ts](apps/demo/server/smoke.ts)
- **Crosses:** [Events from the screen](#events-from-the-screen), [File uploads](#file-uploads), [React screens](#react-screens), [Development links](#development-links) (the dev key)

## React screens

- **Promise:** `SurfaceProvider` and `useSurface` load the link, send events with idempotency keys, poll live updates and report lifecycle and errors; steps, verify and errors have their own pieces. The demo's screens are checked at 375 px, by touch, on WebKit and Chromium.
- **Code:** [react](packages/react/src/index.tsx)
- **API:** `SurfaceProvider`, `useSurface`, `useSurfaceName`, `useSurfaceSession`, `useSurfaceSteps`, `SurfaceActionError`, `VerifyStep`
- **Tests:** [test-react.tsx](scripts/test-react.tsx), [e2e](e2e/demo.ts)
- **Crosses:** [HTTP routes for the screen](#http-routes-for-the-screen), [Live screens](#live-screens), [CLI, registry and templates](#cli-registry-and-templates); recipe [multistep-form](packages/cli/recipes/multistep-form.md)

## Agent SDK adapters

- **Promise:** surfaces as tools, and events as content, for each SDK; all thin wrappers over `ui.runTool` and `ui.agentContent`.
- **Code:** [anthropic](packages/anthropic/src/index.ts), [ai-sdk](packages/ai-sdk/src/index.ts), [openai](packages/openai/src/index.ts), [bedrock](packages/bedrock/src/index.ts), [adk](packages/adk/src/index.ts), [mcp](packages/mcp/src/index.ts)
- **API:** `anthropicTools`, `anthropicRunnableTools`, `anthropicToolResult`, `anthropicContent`, `anthropicDropOldImages`, `aiSdkTools`, `aiSdkContent`, `aiSdkDropOldImages`, `openaiChatTools`, `openaiChatContent`, `openaiChatDropOldImages`, `runChatToolCall`, `openaiResponsesTools`, `openaiResponsesContent`, `openaiResponsesDropOldImages`, `runResponsesFunctionCall`, `bedrockTools`, `bedrockToolResult`, `bedrockContent`, `bedrockDropOldImages`, `adkToolset`, `adkContent`, `adkDropOldImages`, `WOKEN_TURN`, `createUiCallingMcpServer`
- **Tests:** [test-adapters.ts](scripts/test-adapters.ts), [test-guide.ts](scripts/test-guide.ts), [test-live.ts](scripts/test-live.ts) (nightly, real providers), [sdk-versions.ts](scripts/sdk-versions.ts), [latest-sdks.mjs](scripts/latest-sdks.mjs)
- **Crosses:** [Tools for the agent](#tools-for-the-agent), [Waking the agent and what it reads](#waking-the-agent-and-what-it-reads)

## Voice on Twilio

- **Promise:** a voice agent on ConversationRelay opens screens like a chat: turn-taking, what the caller heard, the link by SMS, screen events spoken on the call.
- **Code:** [twilio](packages/twilio/src/index.ts), [voice.ts](packages/twilio/src/voice.ts), [sms.ts](packages/twilio/src/sms.ts), [testing.ts](packages/twilio/src/testing.ts)
- **API:** `TwilioError`, `phoneSubject`, `twilioPost`, `validateTwilioSignature`, `answeredBy`, `callSubject`, `conversationRelay`, `conversationRelayTwiml`, `heardText`, `machineTwiml`, `speakScreenEvents`, `startCall`, `sendSms`, `fakeTwilioApi`, `simulateCall`, `twilioSignature`
- **Tests:** [test-twilio.ts](scripts/test-twilio.ts), the `voice-agent` recipe's server in [test-cli.mjs](scripts/test-cli.mjs). What Twilio really does is checked on real calls with [probe-relay.ts](scripts/probe-relay.ts) (UIC-159: text the caller talks over is dropped with an `interrupt` of `""`; a cough isn't speech), then pinned in test-twilio.ts
- **Crosses:** [Waking the agent and what it reads](#waking-the-agent-and-what-it-reads) (the voice guidance), [Links: create, open, expire, who may see them](#links-create-open-expire-who-may-see-them); recipe [voice-agent](packages/cli/recipes/voice-agent.md)

## WhatsApp

- **Promise:** helpers for the WhatsApp Cloud API: webhooks and their signature, the link as a CTA or template message, the 24-hour service window.
- **Code:** [whatsapp.ts](packages/core/src/channels/whatsapp.ts), [cli whatsapp](packages/cli/bin/whatsapp.mjs), the demo's [whatsapp-sim.ts](apps/demo/server/whatsapp-sim.ts)
- **API:** `insideServiceWindow`, `parseWhatsAppStatuses`, `parseWhatsAppWebhook`, `verifyWhatsAppSignature`, `whatsappCtaMessage`, `whatsappSubject`, `whatsappTemplateMessage`
- **Tests:** [test-runtime.ts](scripts/test-runtime.ts), the demo's [smoke.ts](apps/demo/server/smoke.ts)
- **Crosses:** [Waking the agent and what it reads](#waking-the-agent-and-what-it-reads) (woken turns outside the window), [Links: create, open, expire, who may see them](#links-create-open-expire-who-may-see-them)

## Observability

- **Promise:** `onTrace` reports every step of every interaction; `@ui-calling/otel` turns them into OpenTelemetry spans in the agent turn's trace.
- **Code:** [runtime.ts](packages/core/src/runtime.ts) (`onTrace`), [otel](packages/otel/src/index.ts) (`otelTrace`, `traceContext`)
- **API:** `opts.onTrace`, `opts.traceContext`, `otelTrace`, `wokenContext`
- **Tests:** [test-otel.ts](scripts/test-otel.ts), [test-runtime.ts](scripts/test-runtime.ts)
- **Crosses:** [Events from the screen](#events-from-the-screen), [Waking the agent and what it reads](#waking-the-agent-and-what-it-reads); recipe [trace-an-interaction](packages/cli/recipes/trace-an-interaction.md)

## Development links

- **Promise:** `ui-calling link` opens a screen without an agent, also in a forced state (`--fail`, `--state`) on development links only. The dev routes answer only to the dev key, which the CLI makes on its first run: in `~/.ui-calling/dev-key`, or in the project's `.ui-calling/dev-key` where `~` can't be written (never at a monorepo root); the server reads `UI_CALLING_DEV_KEY`, then `.ui-calling/dev-key` in the folder it runs in (one that isn't this user's alone, or is a link, opens nothing), then `~`'s. When no file can hold it, or the server reads another key, the CLI prints the two commands with one `UI_CALLING_DEV_KEY`.
- **Code:** [dev.ts](packages/core/src/runtime/dev.ts), [dev-key.ts](packages/server/src/dev-key.ts), [cli](packages/cli/bin/ui-calling.mjs)
- **API:** the `link` command
- **Tests:** [test-cli.mjs](scripts/test-cli.mjs), [test-runtime.ts](scripts/test-runtime.ts)
- **Crosses:** [Links: create, open, expire, who may see them](#links-create-open-expire-who-may-see-them), [HTTP routes for the screen](#http-routes-for-the-screen) (`dev-key.ts` reads the key the CLI saves, in the same order), [CLI, registry and templates](#cli-registry-and-templates)

## CLI, registry and templates

- **Promise:** `init` sets up a project (Next.js, Vite, React Router) and installs what it needs with the project's package manager, in the app's own package (`--no-install` only prints the command); on Vite one `npm run dev` runs the API too, and stopping it stops the API, quietly. `new` scaffolds a surface (the `steps` template keeps drafts), `add` copies blocks and parts and installs only the dependencies they need that the app lacks, the way `init` does (nothing, and nothing said, when they're all there), `guide` prints the guide and recipes. Each block works as added, on example data: `appointment` books end to end (a `once` booking, checked on the server, kept in the project's `store.ts` with each time taken once by `drafts.claim`, so it survives restarts and two instances never book one time; `add` puts `claim` into a `store.ts` from an older init) and `events` shows its reference; the block's example server marks the data `sample: true`, so the screen (en/es) and what the agent reads say the booking is made up, and a real calendar that leaves the field out shows no note.
- **Code:** [cli](packages/cli/bin/ui-calling.mjs), [registry](packages/cli/registry/registry.json), [parts](packages/cli/registry/parts/screen-kit.tsx), [appointment block](packages/cli/registry/blocks/appointment/appointment.server.ts), [templates](packages/cli/templates), [GUIDE.md](packages/cli/GUIDE.md), [recipes](packages/cli/recipes/README.md)
- **API:** the `ui-calling` commands
- **Tests:** [test-cli.mjs](scripts/test-cli.mjs) (the appointment block in a new app: `add` on an older `store.ts`, `link`, booking, `events`, the sample note in what the agent reads, a restart after booking, two instances racing for one time, `link --state`/`--fail`; what `init` and `add` install, on a fake package manager), [test-react.tsx](scripts/test-react.tsx) (the appointment screen's sample note, en/es, and none without the field; its expired, done, refused, calendar-down and taken-time states), [test-parts.ts](scripts/test-parts.ts), [test-guide.ts](scripts/test-guide.ts), [typecheck-strict.mjs](scripts/typecheck-strict.mjs), [test-guarantees.ts](scripts/test-guarantees.ts) (`a stale draft`, `drafts.claim` in both store templates, `appointment:` links racing for one time with drafts a few ms away, one link tapping several times at once, a booking that stopped halfway); a real app by hand (AGENTS.md, "Packages and builds")
- **Crosses:** [Surfaces and contracts](#surfaces-and-contracts), [React screens](#react-screens), [Stores](#stores) (which store's package init installs, and its note on Node's SQLite warning; `drafts` and `drafts.claim` in the `store.ts` init writes), [Demo and public try page](#demo-and-public-try-page), [Events from the screen](#events-from-the-screen) (`once` in the appointment block), [Waking the agent and what it reads](#waking-the-agent-and-what-it-reads) (the block's `summarize` says when the data is a sample), [Development links](#development-links) (`link`, `--state`, `--fail` and `events` in its check), [Several instances and claims](#several-instances-and-claims) (two instances booking one time); [docs/guarantees.md](docs/guarantees.md) ("A real case: the appointment block"); recipes [pick-from-options](packages/cli/recipes/pick-from-options.md), [plan-for-failure](packages/cli/recipes/plan-for-failure.md)

## The frozen API

- **Promise:** each package's exports and the runtime's methods are pinned; removing or renaming one fails the test.
- **Code:** [api.json](scripts/api.json), [core's index.ts](packages/core/src/index.ts)
- **API:** everything above
- **Tests:** [test-api.ts](scripts/test-api.ts)
- **Crosses:** every capability with an export; this page (a new export needs an entry)

## Demo and public try page

- **Promise:** the demo runs every pattern end to end (simulated WhatsApp, scripted or real agent); the try page is the public demo on the published packages.
- **Code:** [demo server](apps/demo/server/app.ts), [agent.ts](apps/demo/server/agent.ts), [examples/try](examples/try/package.json)
- **API:** none
- **Tests:** the demo's [smoke.ts](apps/demo/server/smoke.ts) (`appointment:` too, on its own diary in [appointments.ts](apps/demo/server/appointments.ts), checked to carry no `sample` note), [plan-check.ts](apps/demo/server/plan-check.ts) and [claude-check.ts](apps/demo/server/claude-check.ts) (the Claude loop on a simulated model: every link it opened reaches the chat, UIC-111), [e2e](e2e/demo.ts), CI's `try-demo` job
- **Crosses:** [CLI, registry and templates](#cli-registry-and-templates) (blocks copied into the demo), [Waking the agent and what it reads](#waking-the-agent-and-what-it-reads), [Agent SDK adapters](#agent-sdk-adapters) (the Claude loop reads `run.link` and `run.silent` from `anthropicToolResult`), [WhatsApp](#whatsapp) (one button per message: a turn that opened two screens sends two, in order)
