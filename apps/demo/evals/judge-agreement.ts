// How far to trust the grounded judge: its verdicts against the labels a person gave in Langfuse.
//
//   npx tsx --env-file=../../.env evals/judge-agreement.ts setup     score config + annotation queue with the cases
//   npx tsx --env-file=../../.env evals/judge-agreement.ts           compares the judge with the labels
//   npx tsx --env-file=../../.env evals/judge-agreement.ts --rejudge the same, judging every case again first
//   add --set holdout to any of them for another set of cases (default: calibration)
//
// The cases are the replies run-scenes.ts saved in evals/.cases, with what the judge saw. --rejudge runs the current
// judge on them: change its prompt in checks.ts, rerun, and see whether it agrees with the labels more often.
import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { grounded, langfuse, linkDeadlineKept } from "./checks";

// A set is a folder of cases from run-scenes.ts --set. Tune the judge on one, check it on another.
const set = process.argv.includes("--set") ? process.argv[process.argv.indexOf("--set") + 1] : "calibration";
const CASES = join(import.meta.dirname, ".cases", set);
const LABEL = "grounded_human";
// Langfuse's Hobby plan allows one annotation queue: every set goes into the first one this script made.
const QUEUE = "grounded-judge-calibration";

type Case = { scene: string; traceId: string; observationId: string; reply: string; input: string; judge: { ok: boolean; why: string } };
const cases: Case[] = readdirSync(CASES).filter((f) => f.endsWith(".json")).map((f) => JSON.parse(readFileSync(join(CASES, f), "utf8")));

if (process.argv[2] === "setup") {
  const configs = (await langfuse("/api/public/score-configs?limit=100")).data as { id: string; name: string }[];
  const config =
    configs.find((c) => c.name === LABEL) ??
    (await langfuse("/api/public/score-configs", {
      method: "POST",
      body: JSON.stringify({
        name: LABEL,
        dataType: "BOOLEAN",
        description:
          "True when everything the reply states comes from what the agent saw (events, context, the screen's description) " +
          "or follows from it about now. False when it states something the input doesn't: a date, a next step, what someone " +
          "will do. Translations and local names (ID → DNI) count as stated.",
      }),
    }));
  const queues = (await langfuse("/api/public/annotation-queues")).data as { id: string; name: string }[];
  const queue =
    queues.find((q) => q.name === QUEUE) ??
    (await langfuse("/api/public/annotation-queues", {
      method: "POST",
      body: JSON.stringify({ name: QUEUE, description: "Replies from the job application scenes, to label for the grounded judge", scoreConfigIds: [config.id] }),
    }));
  for (const c of cases) {
    await langfuse(`/api/public/annotation-queues/${queue.id}/items`, {
      method: "POST",
      body: JSON.stringify({ objectId: c.observationId, objectType: "OBSERVATION" }),
    });
  }
  console.log(`${cases.length} replies in the queue "${QUEUE}", labeled with ${LABEL}`);
  process.exit(0);
}

// Labels, by observation. A label given twice counts once: the latest.
const labels = new Map<string, boolean>();
for (let cursor: string | undefined; ; ) {
  const page = await langfuse(`/api/public/v3/scores?name=${LABEL}&limit=100&fields=core,subject${cursor ? `&cursor=${cursor}` : ""}`);
  for (const s of page.data as { value: boolean | number; subject: { id: string } }[]) if (!labels.has(s.subject.id)) labels.set(s.subject.id, Boolean(s.value));
  cursor = page.meta?.cursor;
  if (!cursor || !page.data.length) break;
}

const labeled = cases.filter((c) => labels.has(c.observationId));
if (!labeled.length) throw new Error(`No ${LABEL} labels yet: label the replies in the "${QUEUE}" queue in Langfuse`);
const rejudge = process.argv.includes("--rejudge");

const table = { bothPass: 0, bothFail: 0, falsePass: [] as Case[], falseFail: [] as Case[] };
for (const c of labeled) {
  const judge = rejudge ? await grounded(c.reply, c.input) : c.judge;
  const human = labels.get(c.observationId)!;
  if (judge.ok && human) table.bothPass++;
  else if (!judge.ok && !human) table.bothFail++;
  else (judge.ok ? table.falsePass : table.falseFail).push({ ...c, judge });
}

const n = labeled.length;
const agree = table.bothPass + table.bothFail;
console.log(`${n} labeled replies${rejudge ? ", judged again" : ""}: the judge agrees on ${agree} (${Math.round((agree / n) * 100)}%)\n`);
console.log(`                 person: pass   person: fail`);
console.log(`judge: pass      ${String(table.bothPass).padEnd(15)}${table.falsePass.length}  ← false passes: inventions it let through`);
console.log(`judge: fail      ${String(table.falseFail.length).padEnd(15)}${table.bothFail}`);
// The judge isn't alone: a code check takes what it misses. How many inventions get through both?
const caught = table.falsePass.filter((c) => linkDeadlineKept(c.reply, c.input)?.ok === false);
console.log(`\nWith the code checks too: ${table.falsePass.length - caught.length} false passes (code caught ${caught.length})`);
for (const [title, list] of [["False passes", table.falsePass], ["False fails", table.falseFail]] as const) {
  if (!list.length) continue;
  console.log(`\n${title}:`);
  for (const c of list) console.log(`  ${c.scene} ${c.observationId.slice(0, 8)}  judge: ${c.judge.why}\n    «${c.reply.replace(/\s+/g, " ").slice(0, 160)}»`);
}
