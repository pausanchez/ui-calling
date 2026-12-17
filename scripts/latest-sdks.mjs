// For the nightly @latest run (.github/workflows/live-adapters.yml): point every workspace's range for the adapters'
// SDKs at each SDK's latest version, so `npm install` puts that one copy everywhere. `npm install pkg@latest` at the
// root alone would nest the old version wherever a range rejects a new major, and the adapter would be tested on it.
// Run in CI only: it rewrites package.json files. Then `npm install`.
import { execFileSync } from "node:child_process";
import { readFileSync, readdirSync, writeFileSync, existsSync } from "node:fs";

const SDKS = ["@anthropic-ai/sdk", "ai", "@ai-sdk/anthropic", "openai", "@aws-sdk/client-bedrock-runtime", "@google/adk", "@modelcontextprotocol/sdk"];
const latest = Object.fromEntries(SDKS.map((p) => [p, execFileSync("npm", ["view", p, "version"], { encoding: "utf8" }).trim()]));
const files = ["package.json", ...["packages", "apps"].flatMap((d) => readdirSync(d).map((w) => `${d}/${w}/package.json`).filter(existsSync))];
for (const file of files) {
  const pkg = JSON.parse(readFileSync(file, "utf8"));
  let changed = false;
  for (const field of ["dependencies", "devDependencies"]) {
    for (const name of SDKS) {
      if (pkg[field]?.[name]) {
        pkg[field][name] = `^${latest[name]}`;
        changed = true;
      }
    }
  }
  if (changed) writeFileSync(file, `${JSON.stringify(pkg, null, 2)}\n`);
}
for (const [p, v] of Object.entries(latest)) console.log(`${p} -> ${v}`);
