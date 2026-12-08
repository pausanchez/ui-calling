// Typechecks a tsconfig's own files with the strict options `tsc --init` turns on (exactOptionalPropertyTypes,
// noUncheckedIndexedAccess), so the code `init`, `new` and `add` write compiles in such a project (UIC-22).
// Only the tsconfig's files count: the @ui-calling/* sources they import resolve to src/ in the repo, while a project
// gets their .d.ts and skips checking them (skipLibCheck).
// Usage: node scripts/typecheck-strict.mjs <tsconfig.json>
import { resolve } from "node:path";
import ts from "typescript";

const project = resolve(process.argv[2] ?? "tsconfig.json");
const options = { exactOptionalPropertyTypes: true, noUncheckedIndexedAccess: true };
const host = { ...ts.sys, onUnRecoverableConfigFileDiagnostic: (d) => fail([d]) };
const config = ts.getParsedCommandLineOfConfigFile(project, options, host);
if (config.errors.length) fail(config.errors);
const program = ts.createProgram({ rootNames: config.fileNames, options: config.options, projectReferences: config.projectReferences });
const own = new Set(config.fileNames.map((f) => resolve(f)));
const diagnostics = [
  ...program.getOptionsDiagnostics(),
  ...program.getGlobalDiagnostics(),
  ...program.getSourceFiles().filter((f) => own.has(resolve(f.fileName))).flatMap((f) => [...program.getSyntacticDiagnostics(f), ...program.getSemanticDiagnostics(f)]),
];
if (diagnostics.length) fail(diagnostics);
console.log(`ok         ${own.size} files typecheck with exactOptionalPropertyTypes and noUncheckedIndexedAccess (${project.slice(process.cwd().length + 1) || project})`);

function fail(list) {
  const format = { getCanonicalFileName: (f) => f, getCurrentDirectory: () => process.cwd(), getNewLine: () => "\n" };
  console.error(ts.formatDiagnosticsWithColorAndContext(list, format));
  process.exit(1);
}
