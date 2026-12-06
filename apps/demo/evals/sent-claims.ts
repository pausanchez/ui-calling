// Grades the demo's replies in Langfuse: does a reply that says a job application was sent cite a reference that
// an application_sent event in the model's input shows? Code checks the reference; a small model only decides
// whether the reply claims it was sent, since that can be said in any language and many words.
//
//   npx tsx --env-file=../../.env evals/sent-claims.ts [hours back, default 24]
//
// Needs LANGFUSE_PUBLIC_KEY, LANGFUSE_SECRET_KEY, LANGFUSE_BASE_URL and an Anthropic key. Writes two scores on each
// graded generation: claims_sent (the judge) and sent_claim_backed (the code check, only when claims_sent).
import { JUDGE_MODEL, backed, inputText, claimsSent, langfuse, replyText, score } from "./checks";

const hours = Number(process.argv[2] ?? 24);
type Observation = { id: string; traceId: string; type: string; name: string; input: unknown; output: unknown };

const from = new Date(Date.now() - hours * 3600_000).toISOString();
const { data } = (await langfuse(`/api/public/v2/observations?fields=core,io&fromStartTime=${from}&limit=100`)) as { data: Observation[] };
const generations = data.filter((o) => o.type === "GENERATION" && o.input && o.output);

const at = (o: Observation) => ({ traceId: o.traceId, observationId: o.id });
let graded = 0;
let failed = 0;
for (const o of generations) {
  const reply = replyText(o.output);
  if (!reply) continue;
  const claims = await claimsSent(reply);
  await score(at(o), "claims_sent", claims, `${JUDGE_MODEL}: ${claims ? "says" : "doesn't say"} the application was sent`);
  graded++;
  if (!claims) continue;
  const result = backed(reply, inputText(o.input));
  await score(at(o), "sent_claim_backed", result.ok, result.why);
  if (!result.ok) failed++;
  console.log(`${result.ok ? "PASS" : "FAIL"} ${o.traceId.slice(0, 8)}  ${result.why}\n     ${reply.slice(0, 120)}`);
}
console.log(`\n${graded} replies graded, ${failed} unbacked claims of a sent application`);
