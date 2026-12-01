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
        { target: "reliability:T1", kind: "challenge", body: "no test covers this", anchor, counter: "crlf.go:5 is the only caller and validates first" },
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
  await reply({ counter: "crlf.go:5 is only reached after validation" });
  r = await processBoard(root);
  assert.equal(r.rejected.length, 0);
  assert.equal(r.threads[0].state, "disputed-unruled");

  await writeFile(join(root, ".reviews", "qa", "replies.json"), JSON.stringify({ replies: [{ target: "reliability:T1", kind: "support", body: "confirmed", anchor }] }));
  assert.equal((await processBoard(root)).threads[0].state, "agreed");
});

async function counterRepo(prefix: string) {
  const root = await mkdtemp(join(tmpdir(), prefix));
  await cp(fixture, root, { recursive: true });
  for (const persona of ["reliability", "qa"]) await mkdir(join(root, ".reviews", persona), { recursive: true });
  const dp = join(root, ".reviews", "reliability", "draft.json");
  await writeFile(dp, JSON.stringify({ findings: [f], narrative: "n" }));
  await processDraft(root, dp, { outDir: join(root, ".reviews", "reliability") });
  const anchor = { file: "main.go", line: 12, evidence: "exec.Command" };
  const challenge = async (counter: string) => {
    await writeFile(join(root, ".reviews", "qa", "replies.json"), JSON.stringify({ replies: [{ target: "reliability:T1", kind: "challenge", body: "wrong", anchor, counter }] }));
    return processBoard(root);
  };
  return { root, challenge };
}

test("counter-trace containment: paths outside the repo are rejected without revealing existence", async () => {
  const { root, challenge } = await counterRepo("counter-contain-");
  const outside = join(root, "..", `outside-${Date.now()}.txt`);
  await writeFile(outside, "a\nb\nc\n");
  const name = outside.split(/[\\/]/).pop()!;
  const forms = (n: string, abs: string) => [`../${n}:1`, `..\\${n}:1`, `${abs.replace(/\\/g, "/")}:1`];
  const present = forms(name, outside);
  const absent = forms("no-such-file.txt", join(root, "..", "no-such-file.txt"));
  for (let i = 0; i < present.length; i++) {
    const a = await challenge(`crlf.go:5 and ${present[i]}`);
    const b = await challenge(`crlf.go:5 and ${absent[i]}`);
    assert.equal(a.rejected.length, 1, present[i]);
    assert.equal(b.rejected.length, 1, absent[i]);
    assert.deepEqual(a.rejected[0].errors, b.rejected[0].errors, `existence leaked for ${present[i]}`);
    assert.ok(a.rejected[0].errors.every((e: string) => /outside the repository/.test(e) && !/does not exist|lines/.test(e)));
  }
});

test("counter-trace must cite a line other than the flagged one", async () => {
  const { challenge } = await counterRepo("counter-own-");
  let r = await challenge("main.go:12 is only reached after validation");
  assert.equal(r.rejected.length, 1);
  assert.ok(r.rejected[0].errors.some((e: string) => /other than the finding/.test(e)));
  r = await challenge("main.go:12 is reached after crlf.go:5 validates it");
  assert.equal(r.rejected.length, 0);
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

async function boardRoot() {
  const root = await mkdtemp(join(tmpdir(), "boardjson-"));
  await cp(fixture, root, { recursive: true });
  for (const persona of ["reliability", "qa", "arbiter"]) await mkdir(join(root, ".reviews", persona), { recursive: true });
  const dp = join(root, ".reviews", "reliability", "draft.json");
  await writeFile(dp, JSON.stringify({ findings: [f], narrative: "n" }));
  await processDraft(root, dp, { outDir: join(root, ".reviews", "reliability") });
  return root;
}

test("an unparsable replies.json is rejected, not silently dropped, and other personas stay intact", async () => {
  const root = await boardRoot();
  await writeFile(join(root, ".reviews", "qa", "replies.json"), "{ not json");
  const r = await processBoard(root);
  assert.equal(r.threads.length, 1);
  assert.equal(r.rejected.length, 1);
  assert.equal(r.rejected[0].author, "qa");
  assert.ok(r.rejected[0].errors[0].includes("replies.json: invalid JSON"));
});

test("an unparsable findings.json is rejected and a non-object top level too", async () => {
  const root = await boardRoot();
  await writeFile(join(root, ".reviews", "qa", "findings.json"), "{ not json");
  await writeFile(join(root, ".reviews", "arbiter", "rulings.json"), "[]");
  const r = await processBoard(root);
  assert.equal(r.threads.length, 1);
  assert.equal(r.threads[0].id, "reliability:T1");
  const by = Object.fromEntries(r.rejected.map((x) => [x.author, x.errors[0]]));
  assert.ok(by.qa.includes("findings.json: invalid JSON"));
  assert.ok(by.arbiter.includes("rulings.json: top level must be a JSON object"));
});

test("missing persona files are not a rejection", async () => {
  const root = await boardRoot();
  const r = await processBoard(root);
  assert.equal(r.rejected.length, 0);
  assert.equal(r.threads.length, 1);
});

test("valid JSON with the wrong inner shape never throws from processBoard and leaves healthy personas on the board", async () => {
  const bodies = [
    '{"X":"abc"}', '{"X":{}}', '{"X":[null]}', '{"X":[1]}', '{"X":["s"]}', '{"X":[[]]}', '{"X":[[[]]]}',
    '{"X":[true,{}]}', '{"X":7}', '{"X":null}', '{"X":{"a":[]}}', '{}',
  ];
  const targets: [string, string, string, string][] = [
    ["qa", "findings.json", "findings", "qa"],
    ["qa", "replies.json", "replies", "qa"],
    ["arbiter", "rulings.json", "rulings", "arbiter"],
    ["developer", "fixes.json", "fixes", "developer"],
  ];
  for (const [dir, file, field] of targets) {
    for (const body of bodies) {
      const root = await boardRoot();
      await mkdir(join(root, ".reviews", dir), { recursive: true });
      await writeFile(join(root, ".reviews", dir, file), body.replace('"X"', JSON.stringify(field)));
      const label = `${dir}/${file} ${body}`;
      let r: Awaited<ReturnType<typeof processBoard>> | undefined;
      try {
        r = await processBoard(root);
      } catch (e) {
        assert.fail(`${label} threw ${(e as Error).message}`);
      }
      assert.ok(r!.threads.some((t) => t.id === "reliability:T1"), `${label}: healthy persona dropped`);
      const bad = !body.startsWith("{}") && !body.includes('"X":null');
      if (bad) assert.ok(r!.rejected.some((x) => x.author === dir), `${label}: no rejection recorded`);
    }
  }
  // Non-array top-level field is a file-level rejection with a clear message.
  const root = await boardRoot();
  await writeFile(join(root, ".reviews", "qa", "findings.json"), '{"findings":"abc"}');
  const r = await processBoard(root);
  assert.equal(r.rejected[0].index, -1);
  assert.ok(r.rejected[0].errors[0].includes('"findings" must be an array'));
});

test("a finding without a string title is rejected per entry, not keyed as persona:undefined", async () => {
  const root = await boardRoot();
  await writeFile(join(root, ".reviews", "qa", "findings.json"), JSON.stringify({ findings: [{ file: "x" }, null, { ...f, title: "Ok", cwe: "REL-x" }] }));
  const r = await processBoard(root);
  assert.ok(!r.threads.some((t) => t.id.includes("undefined")));
  assert.deepEqual(r.rejected.filter((x) => x.author === "qa").map((x) => x.index), [0, 1]);
});

test("when a persona's findings.json was rejected, later no-finding errors point back to the file rejection", async () => {
  const root = await boardRoot();
  await writeFile(join(root, ".reviews", "qa", "findings.json"), "{ not json");
  await writeFile(join(root, ".reviews", "arbiter", "rulings.json"), JSON.stringify({ rulings: [{ target: "qa:Gone", ruling: "accept", reason: "r" }] }));
  const r = await processBoard(root);
  const rej = r.rejected.find((x) => x.author === "arbiter");
  assert.ok(rej, "ruling should be rejected");
  assert.ok(rej!.errors.some((e) => e.includes("qa/findings.json was rejected")), rej!.errors.join("|"));
});

test("two findings with the same title in one findings.json: the first is kept, the second is reported", async () => {
  const root = await boardRoot();
  const first = { ...f, cwe: "REL-x", title: "Dup", line: 12 };
  const second = { ...f, cwe: "REL-x", title: "Dup", line: 9, evidence: 'fmt.Println("running")' };
  await writeFile(join(root, ".reviews", "qa", "findings.json"), JSON.stringify({ findings: [first, second], narrative: "" }));
  const r = await processBoard(root);
  const dup = r.threads.filter((t) => t.id === "qa:Dup");
  assert.equal(dup.length, 1);
  assert.equal(dup[0].finding.line, 12);
  assert.equal(r.rejected.length, 1);
  assert.equal(r.rejected[0].author, "qa");
  assert.equal(r.rejected[0].index, 1);
  assert.ok(r.rejected[0].errors[0].includes("already used by an earlier finding"));
});

import { execFileSync, spawnSync } from "node:child_process";
import { renderBoard } from "../src/board.ts";

const cli = resolve(import.meta.dirname, "../src/cli.ts");
const runBoard = (root: string) => {
  const p = spawnSync(process.execPath, [cli, "board", root], { encoding: "utf8" });
  return { code: p.status, out: p.stdout + p.stderr };
};
async function severityRoot(findings: object[]) {
  const root = await mkdtemp(join(tmpdir(), "needs-"));
  await cp(fixture, root, { recursive: true });
  for (const persona of ["reliability", "qa", "arbiter", "developer"]) await mkdir(join(root, ".reviews", persona), { recursive: true });
  const dp = join(root, ".reviews", "reliability", "draft.json");
  await writeFile(dp, JSON.stringify({ findings, narrative: "n" }));
  const r = await processDraft(root, dp, { outDir: join(root, ".reviews", "reliability") });
  assert.equal(r.rejected.length, 0);
  return root;
}

test("needs-ruling: uncorroborated medium and high findings without a ruling fail the board; low does not", async () => {
  const mk = (title: string, severity: string, line: number, evidence: string) => ({ ...f, title, severity, line, evidence });
  const root = await severityRoot([mk("Med", "medium", 12, 'exec.Command("sh", "-c", userInput)')]);
  let p = runBoard(root);
  assert.equal(p.code, 1, p.out);
  assert.ok(p.out.includes("NEEDS-RULING reliability:Med"), p.out);
  assert.ok(p.out.includes("1 needs-ruling"), p.out);
  assert.ok((await readFile(join(root, ".reviews", "board.md"), "utf8")).includes("NEEDS-RULING"));

  await writeFile(join(root, ".reviews", "arbiter", "rulings.json"), JSON.stringify({ rulings: [{ target: "reliability:Med", ruling: "reject", reason: "fine" }] }));
  p = runBoard(root);
  assert.equal(p.code, 0, p.out);
  assert.ok(!p.out.includes("NEEDS-RULING"), p.out);

  const low = await severityRoot([mk("Low", "low", 12, 'exec.Command("sh", "-c", userInput)')]);
  p = runBoard(low);
  assert.equal(p.code, 0, p.out);
  assert.ok(!p.out.includes("NEEDS-RULING"), p.out);

  const high = await severityRoot([mk("Hi", "high", 12, 'exec.Command("sh", "-c", userInput)')]);
  await writeFile(join(high, ".reviews", "qa", "replies.json"), JSON.stringify({ replies: [{ target: "reliability:Hi", kind: "support", body: "yes", anchor: { file: "main.go", line: 12, evidence: "exec.Command" } }] }));
  p = runBoard(high);
  assert.equal(p.code, 1, p.out);
  assert.ok(p.out.includes("NEEDS-RULING reliability:Hi"), p.out);
});

test("uncorroborated state: extend moves to agreed, skipped fix stays ruled, fixed-unverified stays unverified, summary spacing", async () => {
  const root = await boardRoot();
  await mkdir(join(root, ".reviews", "developer"), { recursive: true });
  const anchor = { file: "main.go", line: 12, evidence: "exec.Command" };
  const put = (persona: string, name: string, body: unknown) => writeFile(join(root, ".reviews", persona, name), JSON.stringify(body));
  let r = await processBoard(root);
  assert.equal(r.threads[0].state, "uncorroborated");
  await put("qa", "replies.json", { replies: [{ target: "reliability:T1", kind: "extend", body: "also here", anchor }] });
  r = await processBoard(root);
  assert.equal(r.threads[0].state, "agreed");

  await put("arbiter", "rulings.json", { rulings: [{ target: "reliability:T1", ruling: "accept", reason: "yes" }] });
  await put("developer", "fixes.json", { fixes: [{ target: "reliability:T1", status: "skipped", summary: "needs a decision" }] });
  r = await processBoard(root);
  assert.equal(r.rejected.length, 0);
  assert.equal(r.threads[0].state, "ruled");

  const fix = { target: "reliability:T1", status: "fixed-unverified", summary: "done", anchor, test: anchor };
  await put("developer", "fixes.json", { fixes: [fix] });
  await put("reliability", "replies.json", { replies: [{ target: "reliability:T1", kind: "verified", body: "checked", anchor }] });
  r = await processBoard(root);
  assert.equal(r.rejected.length, 0);
  assert.equal(r.threads[0].state, "fixed-unverified");

  assert.ok(
    renderBoard(r.threads).includes("0 corroborated, 0 uncorroborated (no other persona examined them), 0 ruled, 0 disputed and awaiting a ruling, 1 fixed awaiting verification, 0 verified, 0 reopened."),
  );
});
