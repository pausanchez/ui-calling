# @ui-calling/mcp

> **Experimental.** This package is tested in CI but may change in any preview or minor release, without the deprecation path the core packages get. Pin its version. [What that means](https://github.com/pausanchez/ui-calling/blob/main/packages/cli/GUIDE.md#whats-stable).

ui-calling surfaces as tools on an MCP server, so any MCP client can open screens.

<!-- landing: the docs home page shows this block (scripts/build-docs.mjs) -->
```ts
import { createUiCallingMcpServer } from "@ui-calling/mcp";

const server = createUiCallingMcpServer(ui, { who: (extra) => ({ conversationId: extra.sessionId!, subject: userFrom(extra.authInfo) }) });
await server.connect(transport);
```

MCP knows nothing of your end user, so `who` derives them from the request. Use `deliverLinks: "message"` so the model puts the link in its reply. The guide: `npx ui-calling guide agent`.
