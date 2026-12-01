import test, { after } from "node:test";
import assert from "node:assert/strict";
import { readFile, access } from "node:fs/promises";
import { cleanupTmp, mkdtemp } from "./helpers/tmp.ts";

after(cleanupTmp);
import { tmpdir } from "node:os";
import { join } from "node:path";
import { renderReport } from "../src/report.ts";
import { FindingStore } from "../src/store.ts";
import type { Finding } from "../src/schema.ts";

const f = (over: Partial<Finding> = {}): Finding => ({
  title: "Command injection", severity: "high", confidence: "medium", cwe: "CWE-78",
  file: "main.go", line: 12, evidence: 'exec.Command("sh", "-c", userInput)',
  trace: ["input arrives", "reaches sh -c"], fix: "Pass args directly.", ...over,
});

test("orders by severity then file then line", () => {
  const md = renderReport([
    f({ title: "low one", severity: "low", file: "a.go" }),
    f({ title: "crit one", severity: "critical", file: "z.go", cwe: "CWE-1" }),
    f({ title: "high b", severity: "high", file: "b.go", line: 5, cwe: "CWE-2" }),
    f({ title: "high a", severity: "high", file: "a.go", line: 9, cwe: "CWE-3" }),
  ], "");
  const order = ["crit one", "high a", "high b", "low one"].map((t) => md.indexOf(t));
  assert.deepEqual([...order].sort((x, y) => x - y), order);
  assert.ok(order.every((i) => i >= 0));
});

test("each finding shows all fields", () => {
  const md = renderReport([f()], "");
  for (const s of ["Command injection", "high", "medium", "CWE-78", "main.go:12",
    'exec.Command("sh", "-c", userInput)', "1. input arrives", "2. reaches sh -c", "Pass args directly."]) {
    assert.ok(md.includes(s), `missing ${s}`);
  }
});

test("zero findings still shows narrative and a no-findings line", () => {
  const md = renderReport([], "Checked everything reachable.");
  assert.ok(md.includes("Checked everything reachable."));
  assert.ok(md.includes("No findings reported"));
});

test("a hostile title cannot add headings or break fences", () => {
  const md = renderReport([f({ title: "x\n# Injected heading\n```" })], "");
  assert.ok(!md.split("\n").some((l) => l.startsWith("# Injected")));
});

test("evidence containing a code fence does not break the block", () => {
  const md = renderReport([f({ evidence: "a ``` b" })], "");
  const fences = md.split("\n").filter((l) => /^`{3,}\s*\w*$/.test(l));
  assert.equal(fences.length % 2, 0);
  assert.ok(md.includes("a ``` b"));
});

test("writeReport writes report.md next to findings.json", async () => {
  const root = await mkdtemp(join(tmpdir(), "gsa-"));
  const s = new FindingStore(root);
  s.add(f());
  s.setNarrative("n");
  await s.writeJson();
  const p = await s.writeReport();
  assert.equal(p, join(root, ".security-review", "report.md"));
  await access(join(root, ".security-review", "findings.json"));
  assert.ok((await readFile(p, "utf8")).includes("Command injection"));
});

test("code fence language follows the file extension", () => {
  const lang = (file: string) => {
    const md = renderReport([f({ file })], "");
    return md.split("\n").find((l) => /^`{3,}/.test(l)) ?? "";
  };
  assert.equal(lang("main.go"), "```go");
  assert.equal(lang("src/app.js"), "```js");
  assert.equal(lang("src/app.ts"), "```ts");
  assert.equal(lang("app/views.py"), "```python");
  assert.equal(lang("Makefile"), "```");
});

test("report heading is language-neutral", () => {
  const md = renderReport([], "n");
  assert.equal(md.split("\n")[0], "# Security review");
});
