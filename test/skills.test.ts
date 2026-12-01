import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync, readdirSync, existsSync } from "node:fs";
import { resolve } from "node:path";

const root = resolve(import.meta.dirname, "../claude-skills");
const skills = readdirSync(root).filter((d) => existsSync(resolve(root, d, "SKILL.md")));

function frontmatter(name: string): string {
  const text = readFileSync(resolve(root, name, "SKILL.md"), "utf8").replace(/\r\n/g, "\n");
  const m = /^---\n([\s\S]*?)\n---\n/.exec(text);
  assert.ok(m, `${name} has frontmatter`);
  return m[1];
}

test("there are skills to check", () => {
  assert.ok(skills.length >= 6, `found ${skills.join(", ")}`);
});

test("every skill is marked disable-model-invocation: true", () => {
  const missing = skills.filter((s) => !/^disable-model-invocation: true$/m.test(frontmatter(s)));
  assert.deepEqual(missing, []);
});

test("orchestrating skills tell the user how many agents will start", () => {
  for (const s of ["sprint-review", "sprint-task"]) {
    const text = readFileSync(resolve(root, s, "SKILL.md"), "utf8");
    assert.ok(text.includes("how many agents"), `${s} must say how many agents will start`);
  }
});

test("README documents the crosscheck --semgrep-config flag and the network caveat", () => {
  const readme = readFileSync(resolve(import.meta.dirname, "../README.md"), "utf8");
  assert.ok(readme.includes("--semgrep-config"));
  const para = readme.replace(/\r\n/g, "\n").split(/\n\s*\n|\n(?=\s*[-*] )/).find((p) => p.includes("--semgrep-config"));
  assert.ok(para, "a paragraph or bullet mentions --semgrep-config");
  assert.match(para, /network/i, "the --semgrep-config text must mention the network behaviour of auto");
  assert.match(para, /metrics/i, "the --semgrep-config text must mention usage metrics");
});

test("sprint-task states the agent count as a minimum with a number", () => {
  const text = readFileSync(resolve(root, "sprint-task", "SKILL.md"), "utf8");
  const sentence = text.split(/(?<=\.)\s+/).find((s) => s.includes("how many agents"));
  assert.ok(sentence, "sentence about how many agents exists");
  assert.match(sentence, /at least/i, "count must be a minimum, not an exact number");
  assert.match(sentence, /\d/, "count must include a number");
});
