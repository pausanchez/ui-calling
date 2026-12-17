// The table of SDK versions each adapter is tested with, in GUIDE.md ("Tested SDK versions"), made from what's
// installed and from each adapter's peerDependencies. `npm test` checks it; after updating an SDK, run with --update.
// Run: npx tsx scripts/sdk-versions.ts [--update]
import { readFileSync, writeFileSync } from "node:fs";

const root = new URL("../", import.meta.url);
const read = (path: string) => JSON.parse(readFileSync(new URL(path, root), "utf8")) as { version: string; peerDependencies?: Record<string, string> };
const installed = (pkg: string) => read(`node_modules/${pkg}/package.json`).version;

const ROWS: { adapter: string; sdk: string; how: string }[] = [
  { adapter: "anthropic", sdk: "@anthropic-ai/sdk", how: "A real turn on the Anthropic API, nightly" },
  { adapter: "ai-sdk", sdk: "ai", how: "A real turn on the Anthropic API (`@ai-sdk/anthropic`), nightly" },
  { adapter: "openai", sdk: "openai", how: "A real turn on the Responses API, nightly; the SDK's types at typecheck" },
  { adapter: "bedrock", sdk: "@aws-sdk/client-bedrock-runtime", how: "The real SDK builds and serializes the Converse request (no AWS call); its types at typecheck" },
  { adapter: "adk", sdk: "@google/adk", how: "The real runner, with a fake model" },
  { adapter: "mcp", sdk: "@modelcontextprotocol/sdk", how: "A real client over stdio, in another process" },
];

export function table() {
  const lines = ROWS.map(({ adapter, sdk, how }) => {
    const peer = read(`packages/${adapter}/package.json`).peerDependencies?.[sdk];
    return `| \`@ui-calling/${adapter}\` | \`${sdk}\` | ${peer ? `\`${peer}\`` : "Any: no SDK dependency"} | \`${installed(sdk)}\` | ${how} |`;
  });
  return ["| Adapter | SDK | Accepts | Tested with | How |", "|---|---|---|---|---|", ...lines].join("\n");
}

const START = "<!-- sdk-versions: made by scripts/sdk-versions.ts --update -->";
const END = "<!-- /sdk-versions -->";
const guidePath = new URL("packages/cli/GUIDE.md", root);
const guide = readFileSync(guidePath, "utf8");
const at = guide.indexOf(START), end = guide.indexOf(END);
if (at < 0 || end < at) throw new Error(`GUIDE.md has no ${START} … ${END} block`);
const next = `${guide.slice(0, at + START.length)}\n${table()}\n${guide.slice(end)}`;
if (process.argv.includes("--update")) {
  writeFileSync(guidePath, next);
  console.log("GUIDE.md: SDK versions updated");
} else if (next !== guide) {
  console.error(`GUIDE.md's "Tested SDK versions" table doesn't match the installed SDKs. Run: npx tsx scripts/sdk-versions.ts --update`);
  process.exit(1);
} else {
  console.log("ok  GUIDE.md lists the installed SDK versions");
}
