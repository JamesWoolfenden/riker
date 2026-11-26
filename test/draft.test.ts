import test from "node:test";
import assert from "node:assert/strict";
import { cp, mkdtemp, mkdir, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { processDraft } from "../src/draft.ts";

const fixture = resolve(import.meta.dirname, "../fixtures/basic");
const good = {
  title: "Command injection", severity: "high", confidence: "high", cwe: "CWE-78",
  file: "main.go", line: 12, evidence: 'exec.Command("sh", "-c", userInput)',
  trace: ["a", "b"], fix: "no shell",
};

async function setup(draft: unknown) {
  const root = await mkdtemp(join(tmpdir(), "gsa-"));
  await cp(fixture, root, { recursive: true });
  await mkdir(join(root, ".security-review"));
  const p = join(root, ".security-review", "draft.json");
  await writeFile(p, typeof draft === "string" ? draft : JSON.stringify(draft));
  return { root, p };
}

test("accepts valid findings, rejects bad ones with reasons, and writes outputs from the accepted ones", async () => {
  const { root, p } = await setup({
    findings: [good, { ...good, title: "bad line", line: 9, cwe: "CWE-1" }],
    narrative: "covered main.go",
  });
  const r = await processDraft(root, p);
  assert.equal(r.accepted, 1);
  assert.equal(r.rejected.length, 1);
  assert.equal(r.rejected[0].index, 1);
  assert.ok(r.rejected[0].errors.some((e) => e.includes("evidence")));
  const j = JSON.parse(await readFile(join(root, ".security-review", "findings.json"), "utf8"));
  assert.equal(j.findings.length, 1);
  assert.equal(j.narrative, "covered main.go");
  assert.ok((await readFile(join(root, ".security-review", "report.md"), "utf8")).includes("Command injection"));
});

test("a bare array of findings is accepted as a draft", async () => {
  const { root, p } = await setup([good]);
  const r = await processDraft(root, p);
  assert.equal(r.accepted, 1);
  assert.equal(r.rejected.length, 0);
});

test("duplicates are counted once", async () => {
  const { root, p } = await setup({ findings: [good, good], narrative: "" });
  const r = await processDraft(root, p);
  assert.equal(r.accepted, 1);
  assert.equal(r.duplicates, 1);
});

test("an empty draft still writes both files", async () => {
  const { root, p } = await setup({ findings: [], narrative: "nothing found" });
  const r = await processDraft(root, p);
  assert.equal(r.accepted, 0);
  assert.ok((await readFile(join(root, ".security-review", "report.md"), "utf8")).includes("No findings reported"));
});

test("unparseable JSON throws an error naming the draft", async () => {
  const { root, p } = await setup("{ not json");
  await assert.rejects(() => processDraft(root, p), /draft/i);
});

test("a non-object entry in findings is rejected, not a crash", async () => {
  const { root, p } = await setup({ findings: [42, null, good], narrative: "" });
  const r = await processDraft(root, p);
  assert.equal(r.accepted, 1);
  assert.equal(r.rejected.length, 2);
});
