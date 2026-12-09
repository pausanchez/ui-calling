# @ui-calling/bedrock

ui-calling surfaces as tools for the Amazon Bedrock Converse API. No SDK dependency.

<!-- landing: the docs home page shows this block (scripts/build-docs.mjs) -->
```ts
import { bedrockToolResult, bedrockTools } from "@ui-calling/bedrock";

const { output } = await bedrock.send(new ConverseCommand({ modelId, messages, toolConfig: { tools: bedrockTools(ui) } }));
for (const block of output!.message!.content ?? []) {
  if (!block.toolUse) continue;
  const { result, run } = await bedrockToolResult(ui, block.toolUse, { conversationId, subject });
  if (run.ok && !run.silent) links.push(run.link);
  results.push(result); // send back in the next user message
}
```

Results go back as text, which every Bedrock model accepts. The whole loop and woken turns: `npx ui-calling guide agent`.
