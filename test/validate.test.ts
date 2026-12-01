import test from "node:test";
import assert from "node:assert/strict";
import { resolve, join } from "node:path";
import { mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { validateFinding } from "../src/validate.ts";

const root = resolve(import.meta.dirname, "../fixtures/basic");
const good = {
  title: "Command injection via sh -c",
  severity: "high",
  confidence: "high",
  cwe: "CWE-78",
  file: "main.go",
  line: 12,
  evidence: 'exec.Command("sh", "-c", userInput)',
  trace: ["run(userInput) receives caller data", "passed to sh -c"],
  fix: "Avoid the shell; pass args separately and validate input.",
};

test("accepts a valid finding whose evidence is on the stated line", async () => {
  const r = await validateFinding(good, root);
  assert.equal(r.ok, true);
});

test("rejects a missing file field, naming the field", async () => {
  const { file: _f, ...rest } = good;
  const r = await validateFinding(rest, root);
  assert.equal(r.ok, false);
  assert.ok(!r.ok && r.errors.some((e) => e.includes("file")));
});

test("rejects cwe without the CWE- prefix", async () => {
  const r = await validateFinding({ ...good, cwe: "79" }, root);
  assert.equal(r.ok, false);
  assert.ok(!r.ok && r.errors.some((e) => e.includes("cwe")));
});

test("rejects a file that does not exist", async () => {
  const r = await validateFinding({ ...good, file: "nope.go" }, root);
  assert.equal(r.ok, false);
  assert.ok(!r.ok && r.errors.some((e) => e.includes("nope.go")));
});

test("rejects a line beyond the end of the file", async () => {
  const r = await validateFinding({ ...good, line: 999 }, root);
  assert.equal(r.ok, false);
  assert.ok(!r.ok && r.errors.some((e) => e.includes("line")));
});

test("rejects evidence not present on the stated line", async () => {
  const r = await validateFinding({ ...good, line: 9 }, root);
  assert.equal(r.ok, false);
  assert.ok(!r.ok && r.errors.some((e) => e.includes("evidence")));
});

test("rejects a path that escapes the repo root without reading it", async () => {
  const r1 = await validateFinding({ ...good, file: "../outside.go" }, root);
  const r2 = await validateFinding({ ...good, file: resolve(root, "../../package.json") }, root);
  assert.equal(r1.ok, false);
  assert.equal(r2.ok, false);
  assert.ok(!r1.ok && r1.errors.some((e) => e.includes("outside")));
  assert.ok(!r2.ok && r2.errors.some((e) => e.includes("outside")));
});

test("accepts a valid finding in a CRLF file", async () => {
  const r = await validateFinding({ ...good, file: "crlf.go" }, root);
  assert.equal(r.ok, true);
});

test("accepts evidence differing only in whitespace", async () => {
  const r = await validateFinding({ ...good, evidence: '  exec.Command("sh",\t"-c",   userInput)  ' }, root);
  assert.equal(r.ok, true);
});

test("a file named ..foo.go is inside the repo; .., ../x, ..\\x and absolute paths are outside", async () => {
  const dir = await mkdtemp(join(tmpdir(), "dots-"));
  await writeFile(join(dir, "..foo.go"), 'exec.Command("sh")\n');
  const r = await validateFinding({ ...good, file: "..foo.go", line: 1, evidence: "exec.Command" }, dir);
  assert.ok(r.ok, JSON.stringify(r));
  for (const file of ["..", "../x.go", "..\\x.go", resolve(dir, "../x.go")]) {
    const bad = await validateFinding({ ...good, file, line: 1, evidence: "x" }, dir);
    assert.ok(!bad.ok && bad.errors.some((e) => e.includes("outside the repository")), file);
  }
});
