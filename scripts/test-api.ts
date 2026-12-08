// The public contract, pinned: every package entry's exports and the runtime's methods. A change here fails the
// test until api.json is updated on purpose (`npx tsx -C ui-calling-source scripts/test-api.ts --update`), so the
// contract GUIDE.md freezes ("What's stable") never moves by accident. Adding is fine; removing or renaming needs
// a deprecation first.
// Run: npx tsx -C ui-calling-source scripts/test-api.ts
import assert from "node:assert/strict";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { createUiCalling } from "@ui-calling/core";

const ENTRIES = [
  "@ui-calling/core",
  "@ui-calling/core/whatsapp",
  "@ui-calling/server",
  "@ui-calling/server/node",
  "@ui-calling/react",
  "@ui-calling/sqlite",
  "@ui-calling/postgres",
  "@ui-calling/anthropic",
  "@ui-calling/ai-sdk",
  "@ui-calling/openai",
  "@ui-calling/mcp",
  "@ui-calling/adk",
  "@ui-calling/otel",
  "@ui-calling/bedrock",
  "@ui-calling/twilio",
  "@ui-calling/twilio/voice",
  "@ui-calling/twilio/sms",
  "@ui-calling/twilio/testing",
];

const actual: Record<string, string[]> = {};
for (const entry of ENTRIES) actual[entry] = Object.keys(await import(entry)).sort();
actual["createUiCalling()"] = Object.keys(createUiCalling({ baseUrl: "https://example.com", surfaces: [] })).sort();

const file = join(import.meta.dirname, "api.json");
if (process.argv.includes("--update")) {
  writeFileSync(file, JSON.stringify(actual, null, 2) + "\n");
  console.log(`wrote ${file}`);
} else {
  const pinned = JSON.parse(readFileSync(file, "utf8")) as Record<string, string[]>;
  for (const entry of Object.keys({ ...pinned, ...actual })) {
    const gone = (pinned[entry] ?? []).filter((k) => !actual[entry]?.includes(k));
    const added = (actual[entry] ?? []).filter((k) => !pinned[entry]?.includes(k));
    assert.deepEqual(
      { gone, added },
      { gone: [], added: [] },
      `${entry} changed its exports. Removing or renaming breaks the frozen contract (deprecate first); if this is on purpose, run with --update.`,
    );
  }
  console.log(`ok  ${ENTRIES.length} entry points and the runtime's methods match api.json`);
}
