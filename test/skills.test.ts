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
  const para = readme.replace(/\r\n/g, "\n").split(/\n\s*\n|\n(?=\s*[-*] )/).find((p) => /^\s*[-*]\s+\*\*Cross-check/.test(p));
  assert.ok(para, "the Cross-check bullet exists");
  assert.ok(para.includes("--semgrep-config"), "the Cross-check bullet documents --semgrep-config");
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

const resolvers = ["sprint-review", "sprint-task", "go-security", "js-security", "python-security"];

test("the <riker> resolution one-liner prints a forward-slash path and has no backslash in it", () => {
  for (const s of resolvers) {
    const lines = readFileSync(resolve(root, s, "SKILL.md"), "utf8").split(/\r?\n/).filter((l) => l.includes("realpathSync"));
    assert.equal(lines.length, 1, `${s} has one resolution step`);
    assert.ok(lines[0].includes(".split(require('path').sep).join('/')"), `${s} converts separators without typing a backslash`);
    assert.ok(!lines[0].includes("\\"), `${s} resolution line contains a backslash, which the shell tool drops`);
    assert.match(lines[0], /forward-slash/i, `${s} says to use the forward-slash form`);
  }
});

test("the substitution rule covers _common.md as well as the persona files", () => {
  for (const s of ["sprint-review", "sprint-task"]) {
    const text = readFileSync(resolve(root, s, "SKILL.md"), "utf8");
    assert.ok(text.includes("persona files and `personas/_common.md`"), `${s} must name _common.md in the substitution rule`);
  }
  const review = readFileSync(resolve(root, "sprint-review", "SKILL.md"), "utf8");
  const phases = review.split(/\r?\n/).filter((l) => /^\*\*[12]\. /.test(l));
  assert.equal(phases.length, 2);
  for (const l of phases) assert.match(l, /replac\w+ `<riker>`/, "Phase 1 and 2 steps remind to substitute <riker>");
  const task = readFileSync(resolve(root, "sprint-task", "SKILL.md"), "utf8").split(/\r?\n/).find((l) => l.startsWith("6. **Diff review"));
  assert.ok(task && /replace `<riker>` in both/.test(task), "sprint-task step 6 reminds to substitute <riker> in _common.md");
});

test("README and e2e.md explain <riker> and RIKER_HOME", () => {
  const readme = readFileSync(resolve(import.meta.dirname, "../README.md"), "utf8");
  assert.match(readme, /RIKER_HOME` is read by the orchestrating skill/);
  const e2e = readFileSync(resolve(import.meta.dirname, "e2e.md"), "utf8");
  assert.match(e2e, /`<riker>` is the root of the riker clone/);
});
