# ui-calling

**Tool calling lets an agent call your functions. ui-calling lets it call a screen, and hear what happens on it.**

Your agent is talking to someone on WhatsApp, SMS, a web chat or a phone call, and the task needs a real screen: a return with photos, a shift to pick, a form. The agent calls `show_order_return({ order_id })` like any other tool, the person gets a link, and everything they do there (opened, each step, an error, left halfway, finished) comes back into the agent's context, written for the model to read. Events you mark to wake it, like a finished task or an abandon (opt-in, with `abandonAfterMs`), start a turn on their own so the agent writes first.

<p align="center"><img src="https://raw.githubusercontent.com/pausanchez/ui-calling/main/docs/demo.gif" width="100%" alt="The whole loop in the demo: a customer asks to return a cracked blender, the agent sends a link, they get two steps into the return screen and leave; the abandon wakes the agent, which writes first in the chat"></p>

**Try it on your phone, nothing to install:** [ui-calling-try.vercel.app](https://ui-calling-try.vercel.app)

**Five minutes from an empty Next.js app to your first screen** (Node 22.13+ and an Anthropic API key): [quickstart](https://github.com/pausanchez/ui-calling/blob/main/docs/quickstart.md) · Everything else: [the repo](https://github.com/pausanchez/ui-calling)

This package is the CLI. It sets ui-calling up in your app, scaffolds screens and prints the guide:

```bash
npx ui-calling init                     # Next.js, Vite or React Router: runtime, store, API routes, screen route
npx ui-calling new shift-picker         # contract, screen and server half, registered
npx ui-calling add link-account         # a ready-made block (npx ui-calling list)
npx ui-calling link shift-picker id=1   # open it for a test user on your dev server
npx ui-calling guide                    # the guide; guide toc for its sections and the recipes
```

The code it writes is yours to change, like shadcn/ui. Works with Anthropic, OpenAI, the AI SDK, Bedrock, Google's ADK and MCP (some adapters are still experimental); self-hosted, MIT licensed.

**Preview** (`0.1.0-preview`): the contract is [frozen](https://github.com/pausanchez/ui-calling#whats-stable), the rest may still change, and the experimental packages may change without notice.
