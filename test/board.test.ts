import test from "node:test";
import assert from "node:assert/strict";
import { cp, mkdtemp, mkdir, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { processDraft } from "../src/draft.ts";
import { processBoard } from "../src/board.ts";

const fixture = resolve(import.meta.dirname, "../fixtures/basic");
const f = {
  title: "T1", severity: "low", confidence: "high", rule: "REL-x", file: "main.go", line: 12,
  evidence: 'exec.Command("sh", "-c", userInput)', trace: ["a"], fix: "f",
};

test("board merges findings, replies and rulings and flags unruled disputes", async () => {
  const root = await mkdtemp(join(tmpdir(), "board-"));
  await cp(fixture, root, { recursive: true });
  for (const persona of ["reliability", "qa", "arbiter"]) await mkdir(join(root, ".reviews", persona), { recursive: true });
  const dp = join(root, ".reviews", "reliability", "draft.json");
  await writeFile(dp, JSON.stringify({ findings: [f], narrative: "n" }));
  await processDraft(root, dp, { outDir: join(root, ".reviews", "reliability") });

  const anchor = { file: "main.go", line: 12, evidence: "exec.Command" };
  await writeFile(
    join(root, ".reviews", "qa", "replies.json"),
    JSON.stringify({
      replies: [
        { target: "reliability:T1", kind: "challenge", body: "no test covers this", anchor, counter: "main.go:12 is never reached from input" },
        { target: "reliability:nope", kind: "support", body: "x", anchor },
        { target: "reliability:T1", kind: "support", body: "bad anchor", anchor: { ...anchor, evidence: "zzz" } },
      ],
    }),
  );
  let r = await processBoard(root);
  assert.equal(r.threads[0].state, "disputed-unruled");
  assert.equal(r.rejected.length, 2);

  await writeFile(
    join(root, ".reviews", "arbiter", "rulings.json"),
    JSON.stringify({ rulings: [{ target: "reliability:T1", ruling: "accept", reason: "add a test" }] }),
  );
  r = await processBoard(root);
  assert.equal(r.threads[0].state, "ruled");
  assert.ok((await readFile(join(root, ".reviews", "board.md"), "utf8")).includes("Ruling: accept"));
});

test("a persona finding can use rule instead of cwe and carries a validated claim anchor", async () => {
  const root = await mkdtemp(join(tmpdir(), "claim-"));
  await cp(fixture, root, { recursive: true });
  const out = join(root, ".reviews", "qa");
  await mkdir(out, { recursive: true });
  const dp = join(out, "draft.json");
  await writeFile(dp, JSON.stringify({ findings: [{ ...f, claim: { file: "main.go", line: 12, evidence: "exec.Command" } }], narrative: "n" }));
  const r = await processDraft(root, dp, { outDir: out, title: "Qa review" });
  assert.equal(r.rejected.length, 0);
  const md = await readFile(join(out, "report.md"), "utf8");
  assert.ok(md.startsWith("# Qa review") && md.includes("Claim: main.go:12"));

  await writeFile(dp, JSON.stringify({ findings: [{ ...f, claim: { file: "main.go", line: 12, evidence: "nope" } }], narrative: "n" }));
  assert.equal((await processDraft(root, dp, { outDir: out })).rejected.length, 1);
});

test("developer fixes need an accepted ruling and real anchors; the author verifies, the developer cannot", async () => {
  const root = await mkdtemp(join(tmpdir(), "fix-"));
  await cp(fixture, root, { recursive: true });
  for (const persona of ["reliability", "developer", "arbiter"]) await mkdir(join(root, ".reviews", persona), { recursive: true });
  const dp = join(root, ".reviews", "reliability", "draft.json");
  await writeFile(dp, JSON.stringify({ findings: [f], narrative: "n" }));
  await processDraft(root, dp, { outDir: join(root, ".reviews", "reliability") });
  const anchor = { file: "main.go", line: 12, evidence: "exec.Command" };
  const fix = { target: "reliability:T1", status: "fixed", summary: "done", testCommand: "go test ./...", anchor, test: anchor };
  const put = (persona: string, name: string, body: unknown) => writeFile(join(root, ".reviews", persona, name), JSON.stringify(body));

  // Not accepted yet: the fix is rejected.
  await put("developer", "fixes.json", { fixes: [fix] });
  let r = await processBoard(root);
  assert.ok(r.rejected.some((x) => x.author === "developer" && x.errors.some((e) => e.includes("accepted"))));

  await put("arbiter", "rulings.json", { rulings: [{ target: "reliability:T1", ruling: "accept", reason: "yes" }] });
  r = await processBoard(root);
  assert.equal(r.rejected.length, 0);
  assert.equal(r.threads[0].state, "fixed-unverified");

  // The developer cannot verify itself; the finding's author can.
  await put("developer", "replies.json", { replies: [{ target: "reliability:T1", kind: "verified", body: "ok", anchor }] });
  r = await processBoard(root);
  assert.ok(r.rejected.some((x) => x.errors.some((e) => e.includes("cannot verify"))));
  await put("reliability", "replies.json", { replies: [{ target: "reliability:T1", kind: "verified", body: "checked", anchor }] });
  await put("developer", "replies.json", { replies: [] });
  r = await processBoard(root);
  assert.equal(r.threads[0].state, "verified");

  await put("reliability", "replies.json", { replies: [{ target: "reliability:T1", kind: "not-fixed", body: "still broken", anchor }] });
  r = await processBoard(root);
  assert.equal(r.threads[0].state, "reopened");

  // A fix whose test anchor does not match the code is rejected.
  await put("developer", "fixes.json", { fixes: [{ ...fix, test: { ...anchor, evidence: "zzz" } }] });
  r = await processBoard(root);
  assert.ok(r.rejected.some((x) => x.errors.some((e) => e.startsWith("test "))));
});

test("board anchors survive line drift but not deleted evidence", async () => {
  const root = await mkdtemp(join(tmpdir(), "drift-"));
  await cp(fixture, root, { recursive: true });
  for (const persona of ["reliability", "qa"]) await mkdir(join(root, ".reviews", persona), { recursive: true });
  const dp = join(root, ".reviews", "reliability", "draft.json");
  await writeFile(dp, JSON.stringify({ findings: [f], narrative: "n" }));
  await processDraft(root, dp, { outDir: join(root, ".reviews", "reliability") });

  // Code changes: three lines are inserted above the evidence.
  const mainPath = join(root, "main.go");
  const src = (await readFile(mainPath, "utf8")).split("\n");
  src.splice(2, 0, "// a", "// b", "// c");
  await writeFile(mainPath, src.join("\n"));

  const anchor = { file: "main.go", line: 12, evidence: "exec.Command" };
  await writeFile(join(root, ".reviews", "qa", "replies.json"), JSON.stringify({ replies: [
    { target: "reliability:T1", kind: "support", body: "still true", anchor },
    { target: "reliability:T1", kind: "extend", body: "gone", anchor: { ...anchor, evidence: "not in the file anywhere" } },
  ] }));
  const r = await processBoard(root);
  assert.equal(r.rejected.length, 1);
  assert.ok(r.rejected[0].errors[0].includes("no longer found"));
  assert.equal(r.threads[0].replies[0].anchor.line, 15);
});

test("a post accepted earlier stays valid after a fix deletes its evidence; a new post does not", async () => {
  const root = await mkdtemp(join(tmpdir(), "gone-"));
  await cp(fixture, root, { recursive: true });
  for (const persona of ["reliability", "arbiter"]) await mkdir(join(root, ".reviews", persona), { recursive: true });
  const dp = join(root, ".reviews", "reliability", "draft.json");
  await writeFile(dp, JSON.stringify({ findings: [f], narrative: "n" }));
  await processDraft(root, dp, { outDir: join(root, ".reviews", "reliability") });
  const ruling = { target: "reliability:T1", ruling: "accept", reason: "fix it", anchor: { file: "main.go", line: 12, evidence: 'exec.Command("sh"' } };
  const rulings = join(root, ".reviews", "arbiter", "rulings.json");
  await writeFile(rulings, JSON.stringify({ rulings: [ruling] }));
  assert.equal((await processBoard(root)).rejected.length, 0);

  // The fix removes the vulnerable code.
  const mainPath = join(root, "main.go");
  await writeFile(mainPath, (await readFile(mainPath, "utf8")).replace('exec.Command("sh"', 'exec.Command("echo"'));
  let r = await processBoard(root);
  assert.equal(r.rejected.length, 0);
  assert.equal(r.threads[0].ruling?.ruling, "accept");

  // A different ruling pointing at the deleted code was never accepted, so it is rejected.
  await writeFile(rulings, JSON.stringify({ rulings: [{ ...ruling, reason: "something new" }] }));
  r = await processBoard(root);
  assert.equal(r.rejected.length, 1);
});

test("a challenge needs a real counter-trace; silence is uncorroborated, not agreed", async () => {
  const root = await mkdtemp(join(tmpdir(), "counter-"));
  await cp(fixture, root, { recursive: true });
  for (const persona of ["reliability", "qa"]) await mkdir(join(root, ".reviews", persona), { recursive: true });
  const dp = join(root, ".reviews", "reliability", "draft.json");
  await writeFile(dp, JSON.stringify({ findings: [f], narrative: "n" }));
  await processDraft(root, dp, { outDir: join(root, ".reviews", "reliability") });
  let r = await processBoard(root);
  assert.equal(r.threads[0].state, "uncorroborated");

  const anchor = { file: "main.go", line: 12, evidence: "exec.Command" };
  const reply = (extra: object) => writeFile(join(root, ".reviews", "qa", "replies.json"), JSON.stringify({ replies: [{ target: "reliability:T1", kind: "challenge", body: "wrong", anchor, ...extra }] }));
  for (const counter of [undefined, "it is fine", "nope.go:3 guards it", "main.go:99999 guards it"]) {
    await reply(counter === undefined ? {} : { counter });
    r = await processBoard(root);
    assert.equal(r.rejected.length, 1, String(counter));
    assert.equal(r.threads[0].state, "uncorroborated");
  }
  await reply({ counter: "main.go:12 is only reached after validation" });
  r = await processBoard(root);
  assert.equal(r.rejected.length, 0);
  assert.equal(r.threads[0].state, "disputed-unruled");

  await writeFile(join(root, ".reviews", "qa", "replies.json"), JSON.stringify({ replies: [{ target: "reliability:T1", kind: "support", body: "confirmed", anchor }] }));
  assert.equal((await processBoard(root)).threads[0].state, "agreed");
});

test("a fixed entry without a testCommand is rejected", async () => {
  const root = await mkdtemp(join(tmpdir(), "tc-"));
  await cp(fixture, root, { recursive: true });
  for (const persona of ["reliability", "arbiter", "developer"]) await mkdir(join(root, ".reviews", persona), { recursive: true });
  const dp = join(root, ".reviews", "reliability", "draft.json");
  await writeFile(dp, JSON.stringify({ findings: [f], narrative: "n" }));
  await processDraft(root, dp, { outDir: join(root, ".reviews", "reliability") });
  await writeFile(join(root, ".reviews", "arbiter", "rulings.json"), JSON.stringify({ rulings: [{ target: "reliability:T1", ruling: "accept", reason: "r" }] }));
  const anchor = { file: "main.go", line: 12, evidence: "exec.Command" };
  await writeFile(join(root, ".reviews", "developer", "fixes.json"), JSON.stringify({ fixes: [{ target: "reliability:T1", status: "fixed", summary: "s", anchor, test: anchor }] }));
  const r = await processBoard(root);
  assert.equal(r.rejected.length, 1);
  assert.ok(r.rejected[0].errors[0].startsWith("testCommand"));
});
