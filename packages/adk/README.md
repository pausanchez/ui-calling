# @ui-calling/adk

ui-calling surfaces as a toolset for Google's Agent Development Kit for TypeScript (`@google/adk` 2.5 or later).

<!-- landing: the docs home page shows this block (scripts/build-docs.mjs) -->
```ts
import { LlmAgent } from "@google/adk";
import { WOKEN_TURN, adkToolset } from "@ui-calling/adk";

const agent = new LlmAgent({
  name: "shop", model: "gemini-3.5-flash-lite", instruction,
  tools: [adkToolset(ui, { onLink: (link, ctx) => links.get(ctx.sessionId)?.push(link) })],
});

// A turn a screen event started: also offers stay_silent, for this turn only.
runner.runAsync({ userId: e.subject, sessionId: e.conversationId, newMessage, stateDelta: WOKEN_TURN });
```

One agent serves every user: each tool runs for the ADK session it's called in (`conversationId` = `sessionId`, `subject` = `userId`), so a screen event names the session to wake. The guide: `npx ui-calling guide agent`.
