import test, { after } from "node:test";
import assert from "node:assert/strict";
import { cp, mkdir, readdir, readFile, writeFile } from "node:fs/promises";
import { cleanupTmp, mkdtemp } from "./helpers/tmp.ts";

after(cleanupTmp);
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

test("reruns reconcile against the last clean review and archive the old baseline", async () => {
  const { root, p } = await setup({ findings: [good], narrative: "first" });
  assert.equal((await processDraft(root, p)).rejected.length, 0);
  const base = join(root, ".security-review", "baseline.json");
  assert.ok(await readFile(base, "utf8"));

  // Same code, same finding: carried over automatically as still-present.
  await writeFile(p, JSON.stringify({ findings: [good], narrative: "second" }));
  let r = await processDraft(root, p);
  assert.equal(r.unreconciled.length, 0);
  assert.equal(r.previous[0].status, "still-present");
  assert.ok((await readdir(join(root, ".security-review", "history"))).length >= 1);

  // Finding gone and not accounted for: flagged, baseline not replaced.
  await writeFile(p, JSON.stringify({ findings: [], narrative: "third" }));
  r = await processDraft(root, p);
  assert.equal(r.unreconciled.length, 1);
  assert.ok((await readFile(base, "utf8")).includes("first") || (await readFile(base, "utf8")).includes("second"));

  // Declared fixed: accepted, shows in the report, becomes the new baseline.
  await writeFile(p, JSON.stringify({ findings: [], narrative: "fourth", previous: [{ title: good.title, status: "fixed", note: "removed" }] }));
  r = await processDraft(root, p);
  assert.equal(r.unreconciled.length, 0);
  assert.equal(r.previousErrors.length, 0);
  assert.ok((await readFile(join(root, ".security-review", "report.md"), "utf8")).includes("[fixed] Command injection"));
  assert.ok((await readFile(base, "utf8")).includes("fourth"));
});

test("marking a finding fixed while its evidence is still reported is an error", async () => {
  const { root, p } = await setup({ findings: [good], narrative: "first" });
  await processDraft(root, p);
  await writeFile(p, JSON.stringify({ findings: [good], narrative: "x", previous: [{ title: good.title, status: "fixed" }] }));
  const r = await processDraft(root, p);
  assert.ok(r.previousErrors.some((e) => e.includes("marked fixed")));
});

test("reconcile treats evidence differing only by whitespace as the same finding", async () => {
  const { root, p } = await setup({ findings: [good], narrative: "first" });
  await processDraft(root, p);
  const spaced = { ...good, evidence: 'exec.Command("sh",   "-c",\t userInput)' };
  await writeFile(p, JSON.stringify({ findings: [spaced], narrative: "second" }));
  const r = await processDraft(root, p);
  assert.equal(r.rejected.length, 0);
  assert.equal(r.unreconciled.length, 0);
  assert.equal(r.previous[0].status, "still-present");
});

test("reconcile does not treat evidence differing by the letter s as the same finding", async () => {
  const { root, p } = await setup({ findings: [], narrative: "x" });
  await writeFile(join(root, "t.txt"), "pass\n");
  const a = { ...good, file: "t.txt", line: 1, evidence: "pass" };
  await writeFile(p, JSON.stringify({ findings: [a], narrative: "first" }));
  assert.equal((await processDraft(root, p)).rejected.length, 0);
  const b = { ...a, evidence: "pa" };
  await writeFile(p, JSON.stringify({ findings: [b], narrative: "second" }));
  const r = await processDraft(root, p);
  assert.equal(r.rejected.length, 0);
  assert.equal(r.unreconciled.length, 1);
});

test("two findings with the same title at different places: the second is rejected, the first kept", async () => {
  const second = { ...good, line: 9, evidence: 'fmt.Println("running")' };
  const { root, p } = await setup({ findings: [good, second], narrative: "" });
  const r = await processDraft(root, p);
  assert.equal(r.accepted, 1);
  assert.equal(r.duplicates, 0);
  assert.equal(r.rejected.length, 1);
  assert.equal(r.rejected[0].index, 1);
  assert.ok(r.rejected[0].errors.some((e) => e.includes("already used by another finding in this draft")));
});

const malformedTopLevel: [string, unknown][] = [
  ["a number", 42],
  ["a string", "hello"],
  ["null", null],
  ["a boolean", true],
  ["findings is a string", { findings: "x" }],
  ["findings is an object", { findings: {} }],
  ["findings is a number", { findings: 5 }],
  ["findings is null", { findings: null }],
  ["narrative is a number", { findings: [], narrative: 5 }],
  ["narrative is an object", { findings: [], narrative: {} }],
  ["narrative is an array", { findings: [], narrative: ["a"] }],
  ["previous is a string", { findings: [], previous: "x" }],
  ["previous is an object", { findings: [], previous: {} }],
];

for (const [name, draft] of malformedTopLevel) {
  test(`malformed draft shape (${name}) throws a clear error naming the draft, not a TypeError`, async () => {
    const { root, p } = await setup(draft as unknown);
    await assert.rejects(
      () => processDraft(root, p),
      (e: unknown) => {
        assert.ok(e instanceof Error);
        assert.ok(!(e instanceof TypeError), `got a TypeError: ${(e as Error).message}`);
        assert.ok(e.message.includes(p), `message does not name the draft: ${e.message}`);
        return true;
      },
    );
  });
}

const malformedEntries: [string, unknown][] = [
  ["null", null],
  ["a number", 42],
  ["a string", "s"],
  ["an array", [good]],
  ["an empty object", {}],
  ["a wrong-typed field", { ...good, line: "12" }],
];

for (const [name, entry] of malformedEntries) {
  test(`malformed finding entry (${name}) is a per-entry rejection with its index`, async () => {
    const { root, p } = await setup({ findings: [good, entry], narrative: "" });
    const r = await processDraft(root, p);
    assert.equal(r.accepted, 1);
    assert.equal(r.rejected.length, 1);
    assert.equal(r.rejected[0].index, 1);
    assert.ok(r.rejected[0].errors.length > 0);
  });
}

test("the missing-baseline message names the outDir in use in persona mode, not .security-review", async () => {
  const { root, p } = await setup({ findings: [], previous: [{ title: "x", status: "fixed" }] });
  const outDir = join(root, ".reviews", "developer");
  const r = await processDraft(root, p, { outDir });
  const msg = r.previousErrors.join("\n");
  assert.ok(msg.includes(join(outDir, "baseline.json")), msg);
  assert.ok(!msg.includes(".security-review"), msg);
});

test("the missing-baseline message still names .security-review in the default mode", async () => {
  const { root, p } = await setup({ findings: [], previous: [{ title: "x", status: "fixed" }] });
  const r = await processDraft(root, p);
  assert.ok(r.previousErrors.join("\n").includes(".security-review"));
});

test('"previous": null is treated like a missing previous, not an error', async () => {
  const { root, p } = await setup({ findings: [good], narrative: "x", previous: null });
  const r = await processDraft(root, p);
  assert.equal(r.accepted, 1);
  assert.equal(r.previous.length, 0);
  assert.equal(r.previousErrors.length, 0);
});
