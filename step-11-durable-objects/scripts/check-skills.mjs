/**
 * Keeps the shared skill's two homes honest.
 *
 * `skills/monthly-sales-review/SKILL.md` is the versioned, human-readable
 * copy that sits next to the tools; `MONTHLY_SALES_REVIEW_FILES` in
 * src/skills.ts is what the Worker actually serves (Workers cannot read the
 * filesystem at runtime). If the two drift, the server would serve something
 * different from what the repository shows - so this check fails the build.
 *
 * Run with: npm run check:skills
 */
import { readFileSync } from "node:fs";
import { resolve } from "node:path";

const root = process.cwd();
const skillPath = resolve(root, "skills/monthly-sales-review/SKILL.md");
const sourcePath = resolve(root, "src/skills.ts");

const onDisk = readFileSync(skillPath, "utf8").replace(/^\uFEFF/, "").replace(/\r\n/g, "\n");
const source = readFileSync(sourcePath, "utf8");

const marker = "MONTHLY_SALES_REVIEW_FILES: Record<string, string> = {";
const markerIndex = source.indexOf(marker);
if (markerIndex === -1) {
  fail(`could not find ${marker} in src/skills.ts`);
}

const openIndex = source.indexOf('"SKILL.md": `', markerIndex);
if (openIndex === -1) {
  fail('could not find the "SKILL.md" template literal in src/skills.ts');
}
const start = source.indexOf("`", openIndex) + 1;

// Walk to the closing backtick, honouring \` \\ and \${ escapes.
let end = start;
let served = "";
for (;;) {
  const ch = source[end];
  if (ch === undefined) fail("unterminated template literal in src/skills.ts");
  if (ch === "\\") {
    const next = source[end + 1];
    served += next === "`" || next === "\\" || next === "$" ? next : `\\${next}`;
    end += 2;
    continue;
  }
  if (ch === "`") break;
  served += ch;
  end += 1;
}

served = served.replace(/^\n/, "");

if (served !== onDisk) {
  const servedLines = served.split("\n");
  const diskLines = onDisk.split("\n");
  const at = servedLines.findIndex((line, i) => line !== diskLines[i]);
  fail(
    "skills/monthly-sales-review/SKILL.md and MONTHLY_SALES_REVIEW_FILES in " +
      `src/skills.ts differ at line ${at + 1}:\n` +
      `  served: ${JSON.stringify(servedLines[at] ?? "<end>")}\n` +
      `  on disk: ${JSON.stringify(diskLines[at] ?? "<end>")}`
  );
}

for (const [label, text] of [
  ["served shared skill", served],
  ["on-disk shared skill", onDisk],
]) {
  if (!text.startsWith("---\n")) fail(`${label} must start with YAML frontmatter`);
  const frontmatter = text.slice(4, text.indexOf("\n---", 4));
  if (!/^name:\s*\S+/m.test(frontmatter)) fail(`${label} frontmatter needs a name`);
  if (!/^description:\s*\S+/m.test(frontmatter)) {
    fail(`${label} frontmatter needs a description`);
  }
}

console.log("skills check passed: shared skill on disk matches what the server serves.");

function fail(message) {
  console.error(`skills check failed: ${message}`);
  process.exit(1);
}
