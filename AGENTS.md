# AGENTS.md

Guidance for coding agents working in this repository. To build surfaces *with* ui-calling, read [packages/cli/GUIDE.md](packages/cli/GUIDE.md) (also `npx ui-calling guide`).

## What this is

ui-calling lets an AI agent open a screen for a user the way it calls a function, and keeps the conversation's context in sync with what happens on that screen. Read [README.md](README.md) for the concepts.

**Priority:** adoption by developers and coding agents. Prefer zero-config defaults, one-command setup, typed contracts that fail at typecheck, and docs an agent can follow without guessing.

## Before you change anything

Read [FEATURES.md](FEATURES.md): every capability, its files, its tests, and the capabilities it crosses. Find the ones your change touches, read their **Crosses**, and run their tests. In the same change, update the entries you changed: a new export, runtime method, `createUiCalling` option, source file or recipe needs one, and `scripts/test-cli.mjs` fails without it.

## Layout

| Path | What |
|---|---|
| `packages/core` | Contracts (`defineSurface`, `event`), runtime (`createUiCalling`, sessions, events, errors), store interface, WhatsApp helper |
| `packages/server` | Routes for the screen (`GET /sessions/:token`, `POST /sessions/:token/events`): Hono app, fetch handler, and a Node `(req, res)` handler in `src/node.ts` (`@ui-calling/server/node`) |
| `packages/react` | `SurfaceProvider`, `useSurface`, error boundary, lifecycle tracking. The live poll (revisions, backoff, host cuts, visibility, final answers) is tested in `scripts/test-react.tsx` on happy-dom with a mocked `fetch` and a fake clock |
| `packages/anthropic`, `ai-sdk`, `openai`, `bedrock`, `adk`, `mcp` | Adapters: surfaces as tools for each SDK, all thin wrappers over `ui.runTool()`; tested in `scripts/test-adapters.ts`. `scripts/test-guide.ts` cuts the agent loops out of GUIDE.md, typechecks them and runs them on a fake model: after editing one, run it. Against the real providers and SDKs: `scripts/test-live.ts` (outside `npm test`; a real turn with `ANTHROPIC_API_KEY` or `OPENAI_API_KEY`, a smoke test for the rest), run nightly by `.github/workflows/live-adapters.yml` with the lockfile's SDKs and each SDK's `@latest`. After updating an SDK, `npx tsx scripts/sdk-versions.ts --update` rewrites GUIDE.md's version table, which `npm test` checks |
| `packages/otel` | `otelTrace()`: `onTrace` and `traceContext` as OpenTelemetry spans in the agent turn's trace, on `@opentelemetry/api` only; tested in `scripts/test-otel.ts` on an in-memory exporter |
| `packages/twilio` | `@ui-calling/twilio`: a voice agent on Twilio ConversationRelay opens screens like a chat does. `/voice` (turn-taking, what the caller heard, TwiML, `startCall`), `/sms` (the link), root (webhook signatures, `phoneSubject`), `/testing` (`simulateCall`, `fakeTwilioApi`: Twilio's side, for checks outside the repo); `speakScreenEvents` says screen events on the call. No dependency but `@ui-calling/core`; tested in `scripts/test-twilio.ts` on a simulated relay, and the `voice-agent` recipe's server in `scripts/test-cli.mjs` |
| `packages/sqlite` | `sqliteStore()`: the persistent `UiStore` on `node:sqlite`; contract and restart tests in `scripts/test-store.ts` |
| `packages/postgres` | `postgresStore(client)`: the `UiStore` on Postgres, for several instances; no dependencies. Tested in `scripts/test-store.ts` on PGlite (Postgres in WebAssembly, a dev dependency), so `npm test` needs no server |
| `packages/s3` | `s3Bucket(client, name)`: an `ObjectBucket` on an S3-compatible bucket, through the user's `@aws-sdk/client-s3` (a peer). With core's `objectStorageFiles(store, bucket)`, uploads keep their bytes there and the rest in the store. Tested in `scripts/test-store.ts` and `scripts/test-guarantees.ts` on an S3 simulated in process behind the real SDK (`scripts/fake-s3.ts`) |
| `scripts/test-guarantees.ts` | What the runtime promises when things fail (retried events, crashes mid-action, storage failing after a handler, stale links and drafts), on every store. A change to `emit`, the store interface or the event route keeps these passing. For limits and races, use `scripts/latency.ts`: `slow(store)` puts any store a few ms away, `burst(n, …)` sends requests at once and counts how they ended |
| `scripts/test-api.ts` | The frozen contract (GUIDE.md, "What's stable"): each package's exports and the runtime's methods, pinned in `scripts/api.json`. Removing or renaming fails it; to add on purpose, run it with `--update`. It pins the experimental packages (`openai`, `bedrock`, `adk`, `mcp`, `otel`, `s3`) too: they may change without a deprecation, but only on purpose, with `--update` |
| `packages/cli` | `ui-calling` CLI, `registry/` (blocks, parts and tokens), `templates/` (`ui-calling new`, `--template steps`), `GUIDE.md`, `recipes/` (`ui-calling guide <recipe>`) |
| `e2e`, `playwright.config.ts` | End-to-end tests: Playwright drives the demo's screens on WebKit (iPhone) and Chromium (`npm run test:e2e`) |
| `apps/demo` | Simulated WhatsApp chat + order status, returns, shift picker (PIN) and job application surfaces + Claude or scripted agent |
| `examples/try` | The public demo (UIC-119): Next.js on Vercel + Postgres, a web chat with a scripted agent and the `order-status` block, one conversation per visitor cookie. Not a workspace: it installs the published packages, so a contract change on `main` reaches it only when its versions are bumped. `npm test` there runs it end to end on PGlite; CI's `try-demo` job runs that and `next build` |

## Commands

```bash
npm install
npm test                   # typecheck + generator test + in-process demo smoke test (no ports, no API key)
npm run typecheck          # the whole monorepo, including registry blocks and templates (also with tsc --init's strict options)
npm run test:e2e           # Playwright on WebKit (iPhone) and Chromium drives the demo's screens ("Verifying changes")
npm run dev                # demo at http://localhost:5173 (API on 8787); reads ANTHROPIC_API_KEY from .env
npm run dev:whatsapp       # the same, reachable from a real WhatsApp number: tunnel + Meta webhook (docs/getting-started.md, "On your own WhatsApp")
```

Without an API key the demo runs a scripted agent, which is enough to test the screen-to-agent loop.

`npm install` may warn that install scripts for esbuild and fsevents weren't approved. That's npm's script policy, and everything still works.

## Packages and builds

- Each package's `exports` lists `ui-calling-source` (→ `src/`) before `types`/`default` (→ `dist/`). The repo turns that condition on in `tsconfig.json` (`customConditions`), in every `tsx` call (`-C ui-calling-source`) and in the demo's Vite config. Never import from `dist/` inside the repo.
- `npm run build` runs tsup in every package. tsup settings live in each `package.json` (`"tsup"`), including `removeNodeProtocol: false`: without it, `node:sqlite` is emitted as `sqlite` and breaks for users.
- To try a change in a real app, create the app first (`create-next-app` refuses a non-empty folder), then pack the packages and install the tarballs into it:

  ```bash
  npm pack -w packages/core -w packages/server -w packages/react -w packages/sqlite -w packages/postgres -w packages/s3 -w packages/cli -w packages/anthropic -w packages/ai-sdk -w packages/openai -w packages/mcp -w packages/adk -w packages/bedrock -w packages/otel -w packages/twilio --pack-destination /tmp/ui-calling
  cd my-app && npm install /tmp/ui-calling/*.tgz
  ```
- After changing the `init` templates, verify them in a real app, not only with the typecheck. Vite too: `npm create vite@latest -- --template react-ts`, without adding Tailwind (`init` installs it), then `init` patches its `vite.config` (the Tailwind plugin and `uiCallingApi()`), `src/main.tsx` and `tsconfig.json`, which only works while they keep create-vite's shape; check that one `npm run dev` serves a screen and that Ctrl+C stops the API too. React Router too: `npx create-react-router@latest`, then `init` writes two routes and patches `app/routes.ts`; check `react-router build`, which refuses server modules that reach the browser bundle. TypeScript accepted a page that Next.js 16 refused to prerender. Use `create-next-app`, install the packed tarballs, run `init`, `new` (both templates) and `next build`, then open a screen in `next dev` with `npx ui-calling link`: a build can pass while the dev server never renders the page.

## Conventions

- **Blocks vs. demo surfaces:**
  - A surface goes in `packages/cli/registry` only when it's generic enough that products would use it unchanged apart from their data and tokens.
  - Everything else is demo-only: create it with `ui-calling new` inside `apps/demo`.
  - The registry is the source of truth for its blocks. After editing one, copy it into the demo with `cd apps/demo && npx ui-calling add <block> --force --server-dir server`; never edit the demo copy alone. That keeps the demo's own `server/<block>.server.ts` (mock data, outage switches): `add` never overwrites a server file.
- **Recipes** (`packages/cli/recipes/`): one task per file, each pointing to demo code that runs and a check that proves it. When you change a pattern the demo shows (a contract, a handler, a screen flow), update its recipe in the same change. A new recipe needs a row in `recipes/README.md`. `scripts/test-cli.mjs` checks that every recipe is listed and that its links point at real files.
- **Parts** (`registry/parts/`): pieces screens are built from, copied by `ui-calling add <part>` into `<surfaces dir>/parts/`. They take a `locale` and carry their own en/es strings. The `steps` template imports them from `../../registry/parts/` so the repo typechecks it; `new` copies them and rewrites the imports.
- **Templates:** `packages/cli/templates/surface` and `templates/steps` must stay valid TypeScript. The steps template keeps drafts in `templates/init/store` (`new` points the import at the project's `store.ts`). Both import `Shell`, `Card`, `btn` and `Skeleton` from `registry/parts/screen-kit.tsx`, which `new` copies and rewrites the import for: change shared screen styles there. Placeholders (`__name__`, `__surface__`, `__const__`, `__Component__`, `__MESSAGES__`) are real identifiers, so the typecheck covers generated code.
- **Strings:**
  - Text the user sees goes in en/es message objects.
  - Text the agent reads (`describe`, error descriptions, `summarize`) is English.
- **No real company names** anywhere in the repo. Use generic examples, like "Acme Store" or "Rapido Express".
- **Code style:** match the code around you: short comments that explain why, no new dependencies without a reason.

## How the demo identifies people

Each chat message becomes the webhook Meta would send (`server/whatsapp-sim.ts`), handled by `receiveWebhook` in `server/agent.ts` exactly like `POST /api/whatsapp/webhook`. The flow from there:
- The session subject is `wa:<portfolio>:<bsuid>`.
- `server/identity.ts` links it to a customer: by phone when Meta shares it, otherwise through the `link_account` surface.
- Until it's linked, the agent only gets the `show_link_account` tool.

## Demo state

The demo keeps ui-calling's sessions and events, and its own state, in `apps/demo/.ui-calling/demo.db`. Its own state is:
- chat;
- links;
- mock orders, returns, shifts, job applications and appointments;
- the simulated user.

Restarting the dev server keeps all of it. **Reset all** in the UI (or `POST /api/chat/reset`) clears it, real WhatsApp chats included, so ask before using it on a demo someone is testing from their phone. **Reset data** (`POST /api/demo/reset-data`) only puts the mock data back to the start. Module state that should survive exposes a `{ save, load }` object, registered in `STATE` in `server/app.ts`. The smoke test runs on `:memory:`.

## Adding a surface to the demo

1. `cd apps/demo && npx ui-calling new <name> --server-dir server`, then follow [GUIDE.md](packages/cli/GUIDE.md).
2. Put mock data in `server/<topic>.ts` with a `seed…()` function, and add an outage switch to `server/failures.ts` if the surface calls a "third party". Owners are customer IDs: check access with `requireCustomer(subject)` from `server/identity.ts`, never by comparing phone numbers.
3. In `server/ui.ts`, register the implementation in `createUiCalling({ surfaces })`.
4. In `server/app.ts`, call your `seed…()` and reset your outage switch in `seedData()`; accept the switch in `POST /api/demo/failures`.
5. In `server/agent.ts`:
   - Put the IDs the agent needs in the system prompt.
   - Teach the scripted agent: the topic regex, an `SCRIPT` entry in en/es, and the follow-up in `scriptedFollowUp`.
6. In `src/surface-page.tsx`, add the surface to `SURFACES`.
7. In `src/chat.tsx`, add a suggestion chip and, if you added one, the outage switch.
8. In `server/smoke.ts`, add checks: the outcome reaches the agent, failures carry a `reason`, and the locale is right.
9. If the surface shows a pattern no recipe covers yet, write one in `packages/cli/recipes/`.

## Verifying changes

1. `npm test`. It runs in-process, so it works while someone else has the dev server running. The **CI** check (`.github/workflows/ci.yml`) runs `npm ci`, `npm test` and `npm run build` for every PR and every push to `main`, on the oldest Node that `engines` accepts (22.13.0), on 24 and on 26, one result each; read it with `gh pr checks <pr>` and, when it's red, `gh run view <run-id> --log-failed`. A PR isn't ready for review until it's green. A failure only on 22.13.0 usually means the code uses something newer than `engines` says; when `engines` changes, change the matrix too. If a test fails in CI and passes on a rerun, don't just rerun it: open a Linear issue (label Bug) naming the test. To chase one in `scripts/test-guarantees.ts`, `GUARANTEES_CHECK="<part of its name>" GUARANTEES_REPEAT=50 npx tsx -C ui-calling-source scripts/test-guarantees.ts` runs only that check, again and again; a CI runner's stalls rarely happen on a laptop, so also block the event loop at random moments (a script preloaded with `NODE_OPTIONS="--import …"` that busy-waits 100-200 ms on a random timer).
2. If you need to poke a running demo, drive the loop with the API:

   ```bash
   B=localhost:5173/api
   curl -s -XPOST $B/chat/reset
   curl -s -XPOST $B/chat -H 'content-type: application/json' -d '{"text":"Where is my order?"}'
   curl -s $B/chat                                        # the agent's reply carries cta.url
   curl -s -XPOST $B/ui/sessions/<token>/events -H 'content-type: application/json' -d '{"type":"opened"}'
   curl -s $B/chat                                        # timeline shows the events and their state
   ```

3. For UI changes, open the link at a 375px width and check both locales.

4. If a real WhatsApp number gets no reply, read the `WhatsApp` line the API prints at startup first: it names an expired token or a webhook pointing at an old tunnel. A webhook with a bad signature logs `webhook rejected`.

`UI_CALLING_TRACE=1 npm run dev` prints every step of every interaction (`onTrace`): which tap became which event, how long the handler took, and how a request failed. `OTEL_EXPORTER_OTLP_ENDPOINT=http://localhost:4318 npm run dev` sends them instead as OpenTelemetry spans, with each agent turn, to a local collector or Jaeger (`server/otel.ts`).

`POST /api/demo/failures` with `{"ordersApi":true}`, `{"carrierApi":true}` or `{"schedulingApi":true}` simulates outages. `{"serviceWindowClosed":true}` makes the simulated chat look a day old, so woken turns go through the template path. `{"uploadAnswerLost":true}` stores uploads but answers 500, as if the answer were lost on the way back. `{"returnsOff":true}` is a feature flag switched off: the agent is refused `show_order_return`, while return links already sent keep working (`plan-for-failure` recipe, checked by `server/plan-check.ts`).

### End to end, in a browser

`npm run test:e2e` drives the demo's screens the way a phone would, with no approval and no API key: Playwright on WebKit (Safari's engine, iPhone at 375 px, touch) and Chromium (mobile). The first run needs the browsers: `npx playwright install webkit chromium` (no sudo on macOS).

- It starts its own demo on ports 5179 (screens) and 8797 (API), with the scripted agent and an in-memory database, so it runs beside `npm run dev`. Set `E2E_WEB_PORT` and `E2E_API_PORT` if those are taken.
- Tests live in `e2e/`. Each gets a link from the chat API like the curl flow above (`askForScreen` in `e2e/demo.ts`), opens it, then checks what the server stored and what the agent's timeline shows. `e2e/jpeg.ts` builds photo fixtures in code: no real photos in the repo.
- One project only: `npx playwright test --project webkit-iphone`; one test: add `-g "lost upload"`.
- Tap with `.tap()`, not `.click()`: WebKit's touch emulation refuses mouse clicks on the sticky action bar.
- WebKit doesn't let `page.route` read a file upload's body, so `route.fetch()` sends it empty. To lose an upload's answer after the server stored it, Chromium can `route.fetch()` then `abort()`; on WebKit, turn on the demo's `uploadAnswerLost` switch.
- When a test fails, the output names the assertion (expected vs received) and a screenshot under `test-results/<test>-<project>/`, with `error-context.md` (the page's accessibility tree at the failure) and a `trace.zip`: `npx playwright show-trace <path>` replays every step with the network. In CI the same files are the `playwright-report` artifact of the E2E workflow.
- It's kept out of `npm test`: it needs browsers installed, which `npm test` doesn't, and it takes about 20 s more.
