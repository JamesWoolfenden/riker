import test from "node:test";
import assert from "node:assert/strict";
import { cp, mkdtemp, mkdir, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { parsers, hitsNear, saveCrosscheck } from "../src/crosscheck.ts";
import { processDraft } from "../src/draft.ts";
import { processBoard } from "../src/board.ts";

const root = resolve("C:/repo");

test("parsers normalise semgrep, gosec and bandit output to repo-relative hits", () => {
  const s = parsers.semgrep(root, JSON.stringify({ results: [{ check_id: "r1", path: "main.go", start: { line: 12 }, extra: { message: "m" } }] }));
  assert.deepEqual(s[0], { tool: "semgrep", rule: "r1", file: "main.go", line: 12, message: "m" });
  const g = parsers.gosec(root, JSON.stringify({ Issues: [{ rule_id: "G204", file: "C:\\repo\\cmd\\a.go", line: "7-9", details: "d" }] }));
  assert.equal(g[0].file, "cmd/a.go");
  assert.equal(g[0].line, 7);
  const b = parsers.bandit(root, JSON.stringify({ results: [{ test_id: "B602", filename: "x/y.py", line_number: 4, issue_text: "t" }] }));
  assert.equal(b[0].file, "x/y.py");
});

test("hitsNear matches the same file within the window only", () => {
  const hits = [
    { tool: "semgrep", rule: "r", file: "main.go", line: 12, message: "" },
    { tool: "semgrep", rule: "r", file: "main.go", line: 40, message: "" },
    { tool: "semgrep", rule: "r", file: "other.go", line: 12, message: "" },
  ];
  assert.equal(hitsNear(hits, "main.go", 14).length, 1);
  assert.equal(hitsNear(hits, "./main.go", 12).length, 1);
  assert.equal(hitsNear(hits, "main.go", 30).length, 0);
});

test("board shows whether a static tool agreed with a finding", async () => {
  const fixture = resolve(import.meta.dirname, "../fixtures/basic");
  const dir = await mkdtemp(join(tmpdir(), "cc-"));
  await cp(fixture, dir, { recursive: true });
  const out = join(dir, ".reviews", "reliability");
  await mkdir(out, { recursive: true });
  const f = { title: "T1", severity: "low", confidence: "high", rule: "REL-x", file: "main.go", line: 12, evidence: 'exec.Command("sh", "-c", userInput)', trace: ["a"], fix: "f" };
  const dp = join(out, "draft.json");
  await writeFile(dp, JSON.stringify({ findings: [f], narrative: "n" }));
  await processDraft(dir, dp, { outDir: out });
  let r = await processBoard(dir);
  assert.equal(r.threads[0].tools, undefined);

  await saveCrosscheck(join(dir, ".reviews"), { ran: { semgrep: 1 }, skipped: {}, hits: [{ tool: "semgrep", rule: "r1", file: "main.go", line: 13, message: "" }] });
  r = await processBoard(dir);
  assert.equal(r.threads[0].tools?.hits.length, 1);
  assert.ok((await readFile(join(dir, ".reviews", "board.md"), "utf8")).includes("Static tools agree: semgrep r1 (line 13)"));

  await saveCrosscheck(join(dir, ".reviews"), { ran: { semgrep: 0 }, skipped: {}, hits: [] });
  await processBoard(dir);
  assert.ok((await readFile(join(dir, ".reviews", "board.md"), "utf8")).includes("did not flag this spot"));
});
