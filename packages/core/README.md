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

**Preview** (`0.1.0-preview`): the contract is [frozen](https://github.com/pausanchez/ui-calling#whats-stable), the rest may still change, and the experimental packages may change without notice.
