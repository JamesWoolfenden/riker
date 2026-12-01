import test, { after } from "node:test";
import assert from "node:assert/strict";
import { readFile, cp } from "node:fs/promises";
import { cleanupTmp, mkdtemp } from "./helpers/tmp.ts";

after(cleanupTmp);
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { FindingStore } from "../src/store.ts";
import { handleFinish, handleReportFinding } from "../src/handlers.ts";

const fixture = resolve(import.meta.dirname, "../fixtures/basic");
const good = {
  title: "Command injection", severity: "high", confidence: "high", cwe: "CWE-78",
  file: "main.go", line: 12, evidence: 'exec.Command("sh", "-c", userInput)',
  trace: ["a", "b"], fix: "no shell",
};
async function repo() {
  const d = await mkdtemp(join(tmpdir(), "gsa-"));
  await cp(fixture, d, { recursive: true });
  return d;
}

test("invalid input returns an error with validator messages and stores nothing", async () => {
  const s = new FindingStore(await repo());
  const r = await handleReportFinding(s, { ...good, line: 9 });
  assert.equal(r.isError, true);
  assert.ok(r.text.includes("evidence"));
  assert.equal(s.findings.length, 0);
});

test("valid input is recorded; repeating it reports a duplicate", async () => {
  const s = new FindingStore(await repo());
  const r1 = await handleReportFinding(s, good);
  assert.equal(r1.isError, false);
  assert.ok(r1.text.includes("recorded"));
  const r2 = await handleReportFinding(s, good);
  assert.equal(r2.isError, false);
  assert.ok(r2.text.includes("duplicate"));
  assert.equal(s.findings.length, 1);
});

test("handleFinish writes both files and returns their paths", async () => {
  const root = await repo();
  const s = new FindingStore(root);
  await handleReportFinding(s, good);
  const r = await handleFinish(s, "covered main.go");
  assert.equal(r.isError, false);
  assert.ok(r.text.includes("findings.json") && r.text.includes("report.md"));
  const j = JSON.parse(await readFile(join(root, ".security-review", "findings.json"), "utf8"));
  assert.equal(j.narrative, "covered main.go");
  assert.ok((await readFile(join(root, ".security-review", "report.md"), "utf8")).includes("Command injection"));
});

test("a finding reported after finish_review is rejected with a clear error and not stored", async () => {
  const root = await repo();
  const s = new FindingStore(root);
  await handleFinish(s, "done");
  const r = await handleReportFinding(s, good);
  assert.equal(r.isError, true);
  assert.ok(/finished/i.test(r.text));
  assert.equal(s.findings.length, 0);
});
