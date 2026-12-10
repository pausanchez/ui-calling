# @ui-calling/ai-sdk

ui-calling surfaces as tools for the Vercel AI SDK (6 or 7).

<!-- landing: the docs home page shows this block (scripts/build-docs.mjs) -->
```ts
import { aiSdkTools } from "@ui-calling/ai-sdk";

const result = await generateText({
  model, instructions, messages, stopWhen: stepCountIs(5),
  tools: aiSdkTools(ui, { conversationId, subject }, { onLink: (link) => links.push(link) }),
});
messages.push(...result.responseMessages);
```

With AI SDK 6, `instructions` is `system` and `result.responseMessages` is `result.response.messages`.

A whole agent, including turns started by the screens: `npx ui-calling guide running`.
