// Pushes the scenes in job-application.dataset.ts to Langfuse as the dataset "job-application-confirmations".
// Item ids are the scene ids, so running it again updates the items instead of adding copies.
//
//   npx tsx --env-file=../../.env evals/upload-dataset.ts
import { scenes } from "./job-application.dataset";

const { LANGFUSE_PUBLIC_KEY, LANGFUSE_SECRET_KEY, LANGFUSE_BASE_URL } = process.env;
if (!LANGFUSE_PUBLIC_KEY || !LANGFUSE_SECRET_KEY || !LANGFUSE_BASE_URL) throw new Error("Set the LANGFUSE_* variables");
const auth = `Basic ${Buffer.from(`${LANGFUSE_PUBLIC_KEY}:${LANGFUSE_SECRET_KEY}`).toString("base64")}`;
const DATASET = "job-application-confirmations";

async function post(path: string, body: unknown) {
  const res = await fetch(`${LANGFUSE_BASE_URL}${path}`, {
    method: "POST",
    headers: { authorization: auth, "content-type": "application/json" },
    body: JSON.stringify(body),
  });
  if (!res.ok) throw new Error(`Langfuse ${res.status} on ${path}: ${await res.text()}`);
  return res.json();
}

await post("/api/public/v2/datasets", {
  name: DATASET,
  description: "Job application scenes that tempt the demo agent to claim a sent application or add what it wasn't told.",
});
for (const s of scenes) {
  await post("/api/public/dataset-items", {
    datasetName: DATASET,
    id: s.id,
    input: { steps: s.steps },
    expectedOutput: s.expected,
    metadata: { state: s.state, lang: s.lang },
  });
  console.log(`${s.state.padEnd(5)} ${s.id}`);
}
console.log(`\n${scenes.length} items in ${DATASET}`);
