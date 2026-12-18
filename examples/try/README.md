# Try ui-calling: the public demo

**Live at [ui-calling-try.vercel.app](https://ui-calling-try.vercel.app).**

The smallest app that shows the whole loop, for anyone to try from a URL: you ask a chat where your order is, a scripted agent sends a screen, you move the delivery there, and the agent answers knowing what you did. Under each reply, **What the agent read** shows the `<ui_events>` text a model would get.

- **No model, no cost.** The agent is a script (`src/server/agent.ts`): it makes the same `show_order_status` tool call a model would, and answers from the screen's events. Swap `reply()` for a model call and the rest stays.
- **Each visitor alone.** A random ID in an HttpOnly cookie, no login. Your chat, your copy of the order and your "Carrier down" switch are yours; **Start over** deletes only your screens and events.
- **Serverless.** Next.js on Vercel with Postgres (`postgresStore`), so every function instance sees the same links and turns. Screen events wake the agent in `waitUntil`.
- **No dev routes.** The screens' API never mounts them (`dev: false`), on any host.
- **Cleans up after itself.** A daily cron (`vercel.json`) deletes every link that expired over an hour ago, with its events, then visitors idle for a day.

It uses the published packages (`0.1.0-preview.17`), not the repo's source: it's what a developer installing ui-calling gets.

## Files

| Path | What |
|---|---|
| `src/server/demo.ts` | The whole demo as `(Request) => Response` handlers: the screens' API, the chat, the cleanup. Reads no environment |
| `src/server/agent.ts` | The scripted agent: one turn per visitor at a time (`ui.turn`), events since its cursor, a reply in English or Spanish |
| `src/server/visitors.ts` | One row per visitor: chat, order changes, the outage switch |
| `src/server/index.ts` | The demo for the Next.js routes: Postgres from `DATABASE_URL`, `waitUntil`, the public address |
| `src/ui-calling/order-status.*` | The `order-status` block (`npx ui-calling add order-status`), with this demo's data in the `.server.ts` |
| `src/app/chat.tsx` | The web chat |
| `scripts/test.mts` | The whole loop end to end on PGlite: no server, no Vercel |

## Run it

```bash
npm install
npm test          # on PGlite, in-process
```

Locally, against any Postgres:

```bash
echo 'DATABASE_URL=postgres://postgres@localhost:5432/try' > .env.local
npm run dev
```

## Deploy

1. A Vercel project with **Root Directory** `examples/try` (framework: Next.js, the defaults for install and build).
2. A Postgres database (Neon from the Vercel Marketplace sets `DATABASE_URL` for you; use its pooled address). Tables are created on first use.
3. Environment variables: `DATABASE_URL`, and `CRON_SECRET` (any long random string) for the daily cleanup. Links use the production domain by itself; set `PUBLIC_URL` to use another.
4. **A rate limit per IP** in the Vercel Firewall, before you share the URL: a rule on paths starting with `/api/`, 60 requests per 60 s, keyed by IP, deny. The demo's own limits are per cookie, and a script that drops cookies gets a new visitor with every message: this rule bounds how fast the database can grow between cleanups. It's on the Hobby plan.
5. After deploying, on a phone: ask for the order, move the delivery, come back to the chat and see the agent's reply. In a private window, check the chat starts empty. `POST /api/ui/dev/links` must answer 404.
