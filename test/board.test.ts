import test, { after } from "node:test";
import assert from "node:assert/strict";
import { cp, mkdir, readFile, writeFile } from "node:fs/promises";
import { cleanupTmp, mkdtemp, trackTmp } from "./helpers/tmp.ts";

after(cleanupTmp);
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { processDraft } from "../src/draft.ts";
import { processBoard, needsRuling } from "../src/board.ts";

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

async function ledgerFixRoot() {
  const root = await mkdtemp(join(tmpdir(), "fixledger-"));
  await cp(fixture, root, { recursive: true });
  for (const persona of ["reliability", "arbiter", "developer"]) await mkdir(join(root, ".reviews", persona), { recursive: true });
  const dp = join(root, ".reviews", "reliability", "draft.json");
  await writeFile(dp, JSON.stringify({ findings: [f], narrative: "n" }));
  await processDraft(root, dp, { outDir: join(root, ".reviews", "reliability") });
  await writeFile(join(root, "notes.txt"), "alpha\nthe fixed paragraph v1\nomega\n");
  const put = (persona: string, name: string, body: unknown) => writeFile(join(root, ".reviews", persona, name), JSON.stringify(body));
  await put("arbiter", "rulings.json", { rulings: [{ target: "reliability:T1", ruling: "accept", reason: "r" }] });
  const anchor = { file: "notes.txt", line: 2, evidence: "the fixed paragraph v1" };
  const fix = { target: "reliability:T1", status: "fixed", summary: "s", testCommand: "go test ./...", anchor, test: { ...anchor } };
  return { root, put, anchor, fix };
}

test("an accepted fix keeps its anchors after later work rewrites the anchored line, and its verification stays accepted", async () => {
  const { root, put, anchor, fix } = await ledgerFixRoot();
  await put("developer", "fixes.json", { fixes: [fix] });
  await put("reliability", "replies.json", { replies: [{ target: "reliability:T1", kind: "verified", body: "checked", anchor: { file: "main.go", line: 12, evidence: "exec.Command" } }] });
  let r = await processBoard(root);
  assert.equal(r.rejected.length, 0);
  assert.equal(r.threads[0].state, "verified");

  // Later work rewrites the paragraph: the evidence text is gone.
  await writeFile(join(root, "notes.txt"), "alpha\nthe fixed paragraph, reworded\nomega\n");
  r = await processBoard(root);
  assert.deepEqual(r.rejected, []);
  assert.equal(r.threads[0].fix?.status, "fixed");
  assert.equal(r.threads[0].fix?.anchor?.gone, true);
  assert.equal(r.threads[0].fix?.test?.gone, true);
  assert.equal(r.threads[0].state, "verified");
  void anchor;
});

test("a brand new fix whose evidence does not exist is rejected on a first run", async () => {
  const { root, put, fix } = await ledgerFixRoot();
  const bad = { ...fix, anchor: { ...fix.anchor, evidence: "text that is nowhere" } };
  await put("developer", "fixes.json", { fixes: [bad] });
  const r = await processBoard(root);
  assert.equal(r.rejected.length, 1);
  assert.ok(r.rejected[0].errors.some((e: string) => e.startsWith("changed code ") && e.includes("no longer found")));
  assert.equal(r.threads[0].fix, undefined);
});

test("a fix whose target has no accepted ruling is rejected even when the ledger knows the fix", async () => {
  const { root, put, fix } = await ledgerFixRoot();
  await put("developer", "fixes.json", { fixes: [fix] });
  assert.equal((await processBoard(root)).rejected.length, 0);
  // The ruling goes away and the evidence is gone: the ledger must not resurrect the fix.
  await put("arbiter", "rulings.json", { rulings: [] });
  await writeFile(join(root, "notes.txt"), "alpha\nrewritten\nomega\n");
  const r = await processBoard(root);
  assert.equal(r.rejected.length, 1);
  assert.ok(r.rejected[0].errors.some((e: string) => e.includes("only findings the arbiter accepted")));
  assert.equal(r.threads[0].fix, undefined);
});

test("--trust-gone still lets a new reply with vanished evidence through, and without it that reply is rejected", async () => {
  const { root, put } = await ledgerFixRoot();
  const reply = { target: "reliability:T1", kind: "support", body: "b", anchor: { file: "notes.txt", line: 2, evidence: "not anywhere" } };
  await put("qa", "replies.json", { replies: [reply] }).catch(async () => {
    await mkdir(join(root, ".reviews", "qa"), { recursive: true });
    await put("qa", "replies.json", { replies: [reply] });
  });
  let r = await processBoard(root);
  assert.equal(r.rejected.length, 1);
  r = await processBoard(root, undefined, { trustGone: true });
  assert.equal(r.rejected.length, 0);
  assert.equal(r.threads[0].replies[0].anchor.gone, true);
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
  const outside = trackTmp(join(root, "..", `outside-${Date.now()}.txt`));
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

// Findings read from a hand-edited or stale findings.json must have the shape the board relies on.
const goodF = (title: string): Record<string, unknown> => ({
  title, severity: "low", confidence: "high", cwe: "REL-x", file: "main.go", line: 12, evidence: "e", trace: ["a"], fix: "f",
});
const deep = (n: number) => "[".repeat(n) + "]".repeat(n);
/** JSON text of an object with one extra field nested n arrays deep */
const withDeep = (o: Record<string, unknown>, n: number) => JSON.stringify(o).slice(0, -1) + `,"x":${deep(n)}}`;

test("board shape: findings with missing or wrong-typed fields are rejected per entry, never crash, and the healthy thread survives (processBoard and CLI)", async () => {
  const { cwe: _c, ...noCwe } = goodF("NoCwe");
  const bad: [string, unknown][] = [
    ["no cwe/severity/line", { title: "Bare", file: "a.txt" }],
    ["no cwe", noCwe],
    ["cwe object", { ...goodF("CweObj"), cwe: { a: 1 } }],
    ["line string", { ...goodF("LineStr"), line: "12" }],
    ["line zero", { ...goodF("LineZero"), line: 0 }],
    ["line fraction", { ...goodF("LineFrac"), line: 1.5 }],
    ["severity number", { ...goodF("SevNum"), severity: 5 }],
    ["severity unknown", { ...goodF("SevUnk"), severity: "urgent" }],
    ["confidence unknown", { ...goodF("ConfUnk"), confidence: "sure" }],
    ["trace not strings", { ...goodF("TraceBad"), trace: [1] }],
    ["evidence missing", { ...goodF("EvMissing"), evidence: undefined }],
  ];
  for (const [label, entry] of bad) {
    const root = await boardRoot();
    await writeFile(join(root, ".reviews", "qa", "findings.json"), JSON.stringify({ findings: [entry, goodF("QaOk")] }));
    let r: Awaited<ReturnType<typeof processBoard>>;
    try {
      r = await processBoard(root);
    } catch (e) {
      assert.fail(`${label}: processBoard threw ${(e as Error).message}`);
    }
    assert.deepEqual(r.rejected.filter((x) => x.author === "qa").map((x) => x.index), [0], label);
    assert.ok(r.threads.some((t) => t.id === "reliability:T1") && r.threads.some((t) => t.id === "qa:QaOk"), `${label}: healthy threads lost`);
    const c = runBoard(root);
    assert.equal(c.code, 1, `${label}: ${c.out}`);
    assert.ok(c.out.includes("REJECTED qa #0") && !/TypeError|RangeError|\n\s+at /.test(c.out), `${label}: ${c.out}`);
  }
});

test("board shape: a finding that uses rule instead of cwe is accepted and renders; renderBoard tolerates missing fields", async () => {
  const root = await boardRoot();
  const { cwe: _c, ...ruleOnly } = goodF("RuleOnly");
  await writeFile(join(root, ".reviews", "qa", "findings.json"), JSON.stringify({ findings: [{ ...ruleOnly, rule: "REL-y" }] }));
  const r = await processBoard(root);
  assert.equal(r.rejected.length, 0);
  assert.ok((await readFile(join(root, ".reviews", "board.md"), "utf8")).includes("REL-y"));
  assert.doesNotThrow(() => renderBoard([{ id: "x:y", persona: "x", finding: { title: "y" } as never, replies: [], state: "agreed" }]));
});

test("board shape: a reply challenging a finding that was rejected for missing fields is rejected, not a crash", async () => {
  const root = await boardRoot();
  await writeFile(join(root, ".reviews", "qa", "findings.json"), JSON.stringify({ findings: [{ title: "Bare", file: "a.txt" }] }));
  await writeFile(
    join(root, ".reviews", "reliability", "replies.json"),
    JSON.stringify({ replies: [{ target: "qa:Bare", kind: "challenge", body: "b", anchor: { file: "main.go", line: 12, evidence: "exec.Command" }, counter: "crlf.go:5 guards it" }] }),
  );
  const r = await processBoard(root);
  assert.ok(r.rejected.some((x) => x.author === "reliability"));
  assert.ok(r.threads.some((t) => t.id === "reliability:T1"));
});

test("board depth: an entry nested too deeply is rejected per entry in findings, replies, rulings and fixes; the board still writes and the CLI exits non-zero without a stack trace", async () => {
  const anchor = { file: "main.go", line: 12, evidence: "exec.Command" };
  const cases: [string, string, string, string][] = [
    ["qa", "findings.json", "findings", withDeep(goodF("Deep"), 5000)],
    ["qa", "findings.json", "findings", JSON.stringify(goodF("DeepTrace")).replace('"trace":["a"]', `"trace":[${deep(5000)}]`)],
    ["qa", "replies.json", "replies", withDeep({ target: "reliability:T1", kind: "support", body: "b", anchor }, 5000)],
    ["qa", "replies.json", "replies", JSON.stringify({ target: "reliability:T1", kind: "support", body: "b", anchor: { ...anchor, y: "@@" } }).replace('"@@"', deep(5000))],
    ["arbiter", "rulings.json", "rulings", withDeep({ target: "reliability:T1", ruling: "accept", reason: "r" }, 5000)],
    ["developer", "fixes.json", "fixes", withDeep({ target: "reliability:T1", status: "skipped", summary: "s" }, 5000)],
  ];
  for (const [dir, file, field, entry] of cases) {
    const root = await boardRoot();
    await mkdir(join(root, ".reviews", dir), { recursive: true });
    await writeFile(join(root, ".reviews", dir, file), `{"${field}":[${entry}]}`);
    let r: Awaited<ReturnType<typeof processBoard>>;
    try {
      r = await processBoard(root);
    } catch (e) {
      assert.fail(`${dir}/${file}: processBoard threw ${(e as Error).message}`);
    }
    assert.ok(r.rejected.some((x) => x.author === dir && x.index === 0 && x.errors.some((e) => e.includes("nested"))), `${dir}/${file}: ${JSON.stringify(r.rejected)}`);
    assert.ok(r.threads.some((t) => t.id === "reliability:T1"), `${dir}/${file}: healthy thread lost`);
    assert.ok(JSON.parse(await readFile(join(root, ".reviews", "board.json"), "utf8")).threads.length >= 1);
    const c = runBoard(root);
    assert.equal(c.code, 1, `${dir}/${file}: ${c.out}`);
    assert.ok(!/TypeError|RangeError|\n\s+at /.test(c.out), c.out);
  }
});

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

test("needs-ruling: uncorroborated findings of any severity without a ruling fail the board", async () => {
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
  assert.equal(p.code, 1, p.out);
  assert.ok(p.out.includes("NEEDS-RULING reliability:Low"), p.out);

  const high = await severityRoot([mk("Hi", "high", 12, 'exec.Command("sh", "-c", userInput)')]);
  await writeFile(join(high, ".reviews", "qa", "replies.json"), JSON.stringify({ replies: [{ target: "reliability:Hi", kind: "support", body: "yes", anchor: { file: "main.go", line: 12, evidence: "exec.Command" } }] }));
  p = runBoard(high);
  assert.equal(p.code, 1, p.out);
  assert.ok(p.out.includes("NEEDS-RULING reliability:Hi"), p.out);
});

test("needs-ruling: every finding needs a ruling, agreed or not, of any severity; a disputed one is reported once, as UNRULED; effort is validated and shown", async () => {
  const mk = (title: string, severity: string) => ({ ...f, title, severity, rule: `REL-${title}`, line: 12, evidence: 'exec.Command("sh", "-c", userInput)' });
  const support = (title: string) => ({ target: `reliability:${title}`, kind: "support", body: "yes", anchor: { file: "main.go", line: 12, evidence: "exec.Command" } });
  const challenge = (title: string) => ({ ...support(title), kind: "challenge", body: "wrong", counter: "crlf.go:5 guards it" });

  const root = await severityRoot([mk("AgreedMed", "medium"), mk("AgreedLow", "low"), mk("LoneInfo", "info"), mk("DisputedMed", "medium")]);
  await writeFile(join(root, ".reviews", "qa", "replies.json"), JSON.stringify({ replies: [support("AgreedMed"), support("AgreedLow"), challenge("DisputedMed")] }));
  const r = await processBoard(root);
  assert.equal(r.rejected.length, 0, JSON.stringify(r.rejected));
  const state = (id: string) => r.threads.find((t) => t.id === id)?.state;
  assert.equal(state("reliability:AgreedMed"), "agreed");
  assert.equal(state("reliability:AgreedLow"), "agreed");
  assert.equal(state("reliability:LoneInfo"), "uncorroborated");
  assert.equal(state("reliability:DisputedMed"), "disputed-unruled");
  assert.deepEqual(needsRuling(r.threads).map((t) => t.id).sort(), ["reliability:AgreedLow", "reliability:AgreedMed", "reliability:LoneInfo"]);

  let p = runBoard(root);
  assert.equal(p.code, 1, p.out);
  for (const id of ["AgreedMed", "AgreedLow", "LoneInfo"]) assert.ok(p.out.includes(`NEEDS-RULING reliability:${id}`), p.out);
  assert.ok(!p.out.includes("NEEDS-RULING reliability:DisputedMed"), p.out);
  assert.equal(p.out.split("UNRULED reliability:DisputedMed").length - 1, 1, p.out);
  assert.ok(p.out.includes("3 needs-ruling"), p.out);
  assert.ok((await readFile(join(root, ".reviews", "board.md"), "utf8")).includes("NEEDS-RULING reliability:AgreedLow"));

  // a bad effort rejects the ruling, so the thread still needs one
  const rule = (target: string, ruling: string, reason: string, extra: object = {}) => ({ target, ruling, reason, ...extra });
  const write = (rulings: object[]) => writeFile(join(root, ".reviews", "arbiter", "rulings.json"), JSON.stringify({ rulings }));
  await write([rule("reliability:AgreedMed", "accept", "Priority 1: fix first", { effort: "huge" })]);
  p = runBoard(root);
  assert.ok(p.out.includes("effort"), p.out);
  assert.ok(p.out.includes("NEEDS-RULING reliability:AgreedMed"), p.out);

  // ruling clears NEEDS-RULING per thread; rulings without effort stay valid; the dispute still fails the board
  await write([rule("reliability:AgreedMed", "accept", "Priority 1: fix first", { effort: "small" }), rule("reliability:AgreedLow", "defer", "costly")]);
  p = runBoard(root);
  assert.equal(p.code, 1, p.out);
  assert.ok(!p.out.includes("NEEDS-RULING reliability:AgreedMed") && !p.out.includes("NEEDS-RULING reliability:AgreedLow"), p.out);
  assert.ok(p.out.includes("NEEDS-RULING reliability:LoneInfo"), p.out);
  assert.ok((await readFile(join(root, ".reviews", "board.md"), "utf8")).includes("**Ruling: accept (effort: small)**"));

  await write([
    rule("reliability:AgreedMed", "accept", "Priority 1: fix first", { effort: "small" }),
    rule("reliability:AgreedLow", "defer", "costly"),
    rule("reliability:LoneInfo", "reject", "noise"),
    rule("reliability:DisputedMed", "reject", "guarded"),
  ]);
  p = runBoard(root);
  assert.equal(p.code, 0, p.out);
  assert.ok(!p.out.includes("NEEDS-RULING") && !p.out.includes("UNRULED"), p.out);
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

test("counter-trace containment: a legal in-repo file named ..foo.go is inside the repo; ../x, ..\\x and absolute paths stay outside", async () => {
  const { root, challenge } = await counterRepo("counter-dots-");
  await writeFile(join(root, "..foo.go"), "a\nb\nc\n");
  const ok = await challenge("..foo.go:1 guards it");
  assert.equal(ok.rejected.length, 0, JSON.stringify(ok.rejected));
  for (const bad of ["../x.txt:1", "..\\x.txt:1", `${root.replace(/\\/g, "/")}/../x.txt:1`]) {
    const r = await challenge(`crlf.go:5 and ${bad}`);
    assert.equal(r.rejected.length, 1, bad);
    assert.ok(r.rejected[0].errors.some((e: string) => /outside the repository/.test(e)), bad);
  }
});

test("counter-trace own-anchor comparison ignores case on win32 and ./ or sub/.. spelling everywhere", async (t) => {
  const { challenge } = await counterRepo("counter-case-");
  for (const same of ["./main.go:12", "sub/../main.go:12"]) {
    const r = await challenge(`${same} is only reached after validation`);
    assert.equal(r.rejected.length, 1, same);
    assert.ok(r.rejected[0].errors.some((e: string) => /other than the finding/.test(e)), same);
  }
  if (process.platform !== "win32") { t.skip("case-insensitive paths only on win32"); return; }
  const r = await challenge("MAIN.GO:12 is only reached after validation");
  assert.equal(r.rejected.length, 1);
  assert.ok(r.rejected[0].errors.some((e: string) => /other than the finding/.test(e)), JSON.stringify(r.rejected));
});

test("needsRuling: a critical unruled finding needs a ruling; a disputed high is listed once, as UNRULED, never NEEDS-RULING (board, CLI, board.md)", async () => {
  const mk = (title: string, severity: string) => ({ ...f, title, severity });
  const crit = await severityRoot([mk("Crit", "critical")]);
  let r = await processBoard(crit);
  assert.deepEqual(needsRuling(r.threads).map((t) => t.id), ["reliability:Crit"]);
  let p = runBoard(crit);
  assert.equal(p.code, 1, p.out);
  assert.ok(p.out.includes("NEEDS-RULING reliability:Crit"), p.out);

  const hi = await severityRoot([mk("Hi", "high")]);
  await writeFile(join(hi, ".reviews", "qa", "replies.json"), JSON.stringify({ replies: [{ target: "reliability:Hi", kind: "challenge", body: "wrong", anchor: { file: "main.go", line: 12, evidence: "exec.Command" }, counter: "crlf.go:5 guards it" }] }));
  r = await processBoard(hi);
  assert.equal(r.rejected.length, 0, JSON.stringify(r.rejected));
  assert.equal(r.threads[0].state, "disputed-unruled");
  assert.deepEqual(needsRuling(r.threads), []);
  p = runBoard(hi);
  assert.equal(p.code, 1, p.out);
  assert.equal(p.out.split("UNRULED reliability:Hi").length - 1, 1, p.out);
  assert.ok(!p.out.includes("NEEDS-RULING"), p.out);
  assert.ok(p.out.includes("0 needs-ruling"), p.out);
  const md = await readFile(join(hi, ".reviews", "board.md"), "utf8");
  assert.ok(!md.includes("NEEDS-RULING") && !md.includes("Needs a ruling"), md);
});

test("summary line: distinct non-zero counts for every state land under the right label", async () => {
  const counts = { agreed: 1, uncorroborated: 2, ruled: 3, disputed: 4, unverified: 5, verified: 6, reopened: 7 };
  const titles = (k: keyof typeof counts) => Array.from({ length: counts[k] }, (_, i) => `${k}${i}`);
  const all = Object.keys(counts).flatMap((k) => titles(k as keyof typeof counts));
  const root = await severityRoot(all.map((title) => ({ ...f, title, rule: `REL-${title}` })));
  const anchor = { file: "main.go", line: 12, evidence: "exec.Command" };
  const id = (t: string) => `reliability:${t}`;
  const put = (persona: string, name: string, body: unknown) => writeFile(join(root, ".reviews", persona, name), JSON.stringify(body));
  const accepted = [...titles("ruled"), ...titles("unverified"), ...titles("verified"), ...titles("reopened")];
  await put("arbiter", "rulings.json", { rulings: accepted.map((t) => ({ target: id(t), ruling: "accept", reason: "yes" })) });
  const fix = (t: string, status: string) => ({ target: id(t), status, summary: "s", testCommand: "npm test", anchor, test: anchor });
  await put("developer", "fixes.json", {
    fixes: [...titles("unverified").map((t) => fix(t, "fixed-unverified")), ...titles("verified").map((t) => fix(t, "fixed")), ...titles("reopened").map((t) => fix(t, "fixed"))],
  });
  await put("qa", "replies.json", {
    replies: [
      ...titles("agreed").map((t) => ({ target: id(t), kind: "support", body: "yes", anchor })),
      ...titles("disputed").map((t) => ({ target: id(t), kind: "challenge", body: "wrong", anchor, counter: "crlf.go:5 guards it" })),
    ],
  });
  await put("reliability", "replies.json", {
    replies: [
      ...titles("verified").map((t) => ({ target: id(t), kind: "verified", body: "checked", anchor })),
      ...titles("reopened").map((t) => ({ target: id(t), kind: "not-fixed", body: "still broken", anchor })),
    ],
  });
  const r = await processBoard(root);
  assert.equal(r.rejected.length, 0, JSON.stringify(r.rejected));
  assert.ok(
    renderBoard(r.threads).split("\n").includes(
      "28 finding(s): 1 corroborated, 2 uncorroborated (no other persona examined them), 3 ruled, 4 disputed and awaiting a ruling, 5 fixed awaiting verification, 6 verified, 7 reopened.",
    ),
    renderBoard(r.threads).split("\n")[2],
  );
});

// ---- testCommand acceptance (processBoard) ----
async function fixRoot() {
  const root = await mkdtemp(join(tmpdir(), "tcmatrix-"));
  await cp(fixture, root, { recursive: true });
  for (const persona of ["reliability", "arbiter", "developer"]) await mkdir(join(root, ".reviews", persona), { recursive: true });
  const dp = join(root, ".reviews", "reliability", "draft.json");
  await writeFile(dp, JSON.stringify({ findings: [f], narrative: "n" }));
  await processDraft(root, dp, { outDir: join(root, ".reviews", "reliability") });
  await writeFile(join(root, ".reviews", "arbiter", "rulings.json"), JSON.stringify({ rulings: [{ target: "reliability:T1", ruling: "accept", reason: "r" }] }));
  const anchor = { file: "main.go", line: 12, evidence: "exec.Command" };
  const run = async (entries: object[]) => {
    await writeFile(join(root, ".reviews", "developer", "fixes.json"), JSON.stringify({ fixes: entries }));
    return processBoard(root);
  };
  const base = { target: "reliability:T1", summary: "s", anchor, test: anchor };
  return { root, run, base };
}

test("testCommand: a fixed entry with a missing, empty, blank or non-string testCommand is rejected with the existing message, index preserved", async () => {
  const { run, base } = await fixRoot();
  const bad: unknown[] = [undefined, "", "   \t\n", 42, ["go test"], { cmd: "go test" }, null];
  for (const v of bad) {
    const entry: Record<string, unknown> = { ...base, status: "fixed" };
    if (v !== undefined) entry.testCommand = v;
    // A healthy skipped entry first, so the bad one is index 1.
    const r = await run([{ target: "reliability:T1", status: "skipped", summary: "s" }, entry]);
    assert.equal(r.rejected.length, 1, JSON.stringify(v));
    assert.equal(r.rejected[0].index, 1, JSON.stringify(v));
    assert.equal(r.rejected[0].author, "developer");
    assert.ok(r.rejected[0].errors.some((e: string) => e.startsWith("testCommand: a fixed entry needs the command")), JSON.stringify(v));
  }
});

test("testCommand: fixed-unverified and skipped need none; a valid fixed entry carries it onto the thread and into board.md on one line", async () => {
  const { root, run, base } = await fixRoot();
  let r = await run([{ ...base, status: "fixed-unverified" }]);
  assert.equal(r.rejected.length, 0);
  r = await run([{ target: "reliability:T1", status: "skipped", summary: "s" }]);
  assert.equal(r.rejected.length, 0);
  r = await run([{ ...base, status: "fixed", testCommand: "node --test x.test.ts" }]);
  assert.equal(r.rejected.length, 0);
  assert.equal(r.threads[0].fix?.testCommand, "node --test x.test.ts");
  assert.match(await readFile(join(root, ".reviews", "board.md"), "utf8"), /node --test x\.test\.ts/);

  // Newlines and markdown cannot break out of the line it is rendered on.
  r = await run([{ ...base, status: "fixed", testCommand: "npm test\n\n# INJECTED HEADING\n- bullet `x`" }]);
  assert.equal(r.rejected.length, 0);
  const md = await readFile(join(root, ".reviews", "board.md"), "utf8");
  assert.ok(!/^# INJECTED HEADING/m.test(md), "heading injected");
  assert.ok(!/^- bullet/m.test(md), "bullet injected");
  const line = md.split("\n").find((l) => l.includes("INJECTED HEADING"));
  assert.ok(line && line.includes("npm test"), "testCommand not rendered on a single line");
});

test("counter-trace through a junction that points outside is rejected exactly like a nonexistent outside ref, without echoing", async () => {
  const { root, challenge } = await counterRepo("counter-junction-");
  const { symlink } = await import("node:fs/promises");
  const out = await mkdtemp(join(tmpdir(), "counter-out-"));
  await writeFile(join(out, "outside.txt"), "one\ntwo\nthree\n");
  await symlink(out, join(root, "lnk"), "junction");
  const a = await challenge("crlf.go:5 and lnk/outside.txt:1");
  const b = await challenge("crlf.go:5 and ../no-such-file.txt:1");
  const c = await challenge("crlf.go:5 and lnk/outside.txt:99");
  const d = await challenge("crlf.go:5 and lnk/no-such.txt:1");
  assert.equal(a.rejected.length, 1);
  assert.deepEqual(a.rejected[0].errors, b.rejected[0].errors);
  assert.deepEqual(c.rejected[0].errors, b.rejected[0].errors);
  assert.deepEqual(d.rejected[0].errors, b.rejected[0].errors);
  assert.deepEqual(a.rejected[0].errors, ["counter: a file:line points outside the repository"]);
});

test("counter-trace via junctions to nonexistent/dangling targets or over-long paths is rejected exactly like an outside ref; plain missing still says so", async () => {
  const { root, challenge } = await counterRepo("counter-dangle-");
  const { symlink, rm } = await import("node:fs/promises");
  const out = await mkdtemp(join(tmpdir(), "counter-out2-"));
  await writeFile(join(out, "outside.txt"), "one\ntwo\n");
  await symlink(out, join(root, "lnk"), "junction");
  await symlink(join(out, "never-existed"), join(root, "nolink"), "junction");
  const gone = await mkdtemp(join(tmpdir(), "counter-gone-"));
  await symlink(gone, join(root, "dang"), "junction");
  await rm(gone, { recursive: true });
  const ref = await challenge("crlf.go:5 and ../no-such-file.txt:1");
  const huge = Array.from({ length: 20000 }, () => "a").join("/") + "/f.txt";
  const t0 = Date.now();
  for (const p of ["lnk/outside.txt", "nolink/x.txt", "dang/x.txt", huge]) {
    const r = await challenge(`crlf.go:5 and ${p}:1`);
    assert.deepEqual(r.rejected[0].errors, ref.rejected[0].errors, p.slice(0, 30));
  }
  assert.ok(Date.now() - t0 < 2000, `took ${Date.now() - t0}ms`);
  const plain = await challenge("crlf.go:5 and plain-missing.txt:1");
  assert.deepEqual(plain.rejected[0].errors, ["counter: plain-missing.txt does not exist"]);
});

test("counter-trace through a junction pointing inside the repo still works", async () => {
  const { root, challenge } = await counterRepo("counter-injunction-");
  const { symlink } = await import("node:fs/promises");
  await mkdir(join(root, "sub"), { recursive: true });
  await writeFile(join(root, "sub", "x.txt"), "a\nb\n");
  await symlink(join(root, "sub"), join(root, "inlnk"), "junction");
  const r = await challenge("main.go:12 is guarded by inlnk/x.txt:2");
  assert.equal(r.rejected.length, 0);
});

test("needs-info: it requires a revisit (1 to 300 characters), clears NEEDS-RULING and is listed under Waiting; defer shows its optional revisit", async () => {
  const mk = (title: string) => ({ ...f, title, rule: `REL-${title}`, severity: "medium", line: 12, evidence: 'exec.Command("sh", "-c", userInput)' });
  const root = await severityRoot([mk("Limit"), mk("Later"), mk("Plain")]);
  const write = (rulings: object[]) => writeFile(join(root, ".reviews", "arbiter", "rulings.json"), JSON.stringify({ rulings }));
  const rule = (title: string, ruling: string, extra: object = {}) => ({ target: `reliability:${title}`, ruling, reason: "why", ...extra });
  const errorsFor = async (rulings: object[]) => {
    await write(rulings);
    const r = await processBoard(root);
    return { r, errors: r.rejected.flatMap((x) => x.errors) };
  };

  for (const bad of [{}, { revisit: "" }, { revisit: "   " }, { revisit: "x".repeat(301) }, { revisit: 5 }]) {
    const { r, errors } = await errorsFor([rule("Limit", "needs-info", bad)]);
    assert.equal(r.rejected.length, 1, JSON.stringify(bad));
    assert.ok(errors.some((e) => e.startsWith("revisit")), errors.join("; "));
    assert.ok(needsRuling(r.threads).some((t) => t.id === "reliability:Limit"));
  }
  assert.ok((await errorsFor([rule("Limit", "needs-info")])).errors.join(" ").includes("who or what can supply it"));
  // a defer with a non-string revisit is a shape error; elsewhere a string revisit is harmless
  assert.equal((await errorsFor([rule("Later", "defer", { revisit: 7 })])).r.rejected.length, 1);
  assert.equal((await errorsFor([rule("Plain", "reject", { revisit: "ignored" })])).r.rejected.length, 0);

  const { r, errors } = await errorsFor([
    rule("Limit", "needs-info", { revisit: "x".repeat(300) }),
    rule("Later", "defer", { revisit: "next sprint, once the migration lands" }),
    rule("Plain", "defer"),
  ]);
  assert.deepEqual(errors, []);
  assert.deepEqual(needsRuling(r.threads), []);
  const md = await readFile(join(root, ".reviews", "board.md"), "utf8");
  assert.ok(md.includes("## Waiting"), md);
  assert.ok(md.includes(`- reliability:Limit (needs-info): ${"x".repeat(300)}`), md);
  assert.ok(md.includes("- reliability:Later (defer): next sprint, once the migration lands"), md);
  assert.ok(md.includes("- reliability:Plain (defer): no revisit text given"), md);
  const p = runBoard(root);
  assert.equal(p.code, 0, p.out);
  assert.ok(p.out.includes("0 needs-ruling, 3 waiting"), p.out);
  assert.ok(!md.includes("NEEDS-RULING"));

  // old rulings (no revisit) and a board with nothing waiting stay as they were
  await write([rule("Limit", "reject"), rule("Later", "accept"), rule("Plain", "escalate")]);
  const again = await processBoard(root);
  assert.equal(again.rejected.length, 0);
  assert.ok(!(await readFile(join(root, ".reviews", "board.md"), "utf8")).includes("## Waiting"));
});

test("fix targets: only accept can be fixed; reject, defer, needs-info and escalate are refused", async () => {
  const mk = (title: string) => ({ ...f, title, rule: `REL-${title}`, line: 12, evidence: 'exec.Command("sh", "-c", userInput)' });
  const titles = ["Acc", "Rej", "Def", "Info", "Esc"];
  const root = await severityRoot(titles.map(mk));
  const t = (title: string) => `reliability:${title}`;
  await writeFile(join(root, ".reviews", "arbiter", "rulings.json"), JSON.stringify({ rulings: [
    { target: t("Acc"), ruling: "accept", reason: "r" },
    { target: t("Rej"), ruling: "reject", reason: "r" },
    { target: t("Def"), ruling: "defer", reason: "r", revisit: "later" },
    { target: t("Info"), ruling: "needs-info", reason: "r", revisit: "ask ops" },
    { target: t("Esc"), ruling: "escalate", reason: "r" },
  ] }));
  const anchor = { file: "main.go", line: 12, evidence: "exec.Command" };
  await writeFile(join(root, ".reviews", "developer", "fixes.json"), JSON.stringify({ fixes: titles.map((title) => ({ target: t(title), status: "fixed", summary: "s", testCommand: "npm test", anchor, test: anchor })) }));
  const r = await processBoard(root);
  assert.deepEqual(r.rejected.map((x) => x.errors[0].slice(0, 6)), ["target", "target", "target", "target"]);
  assert.equal(r.rejected.length, 4);
  assert.ok(r.threads.find((x) => x.id === t("Acc"))?.fix);
  for (const title of titles.slice(1)) assert.equal(r.threads.find((x) => x.id === t(title))?.fix, undefined, title);
  assert.ok(r.rejected.every((x) => x.errors.some((e) => e.includes("only findings the arbiter accepted can be fixed"))));
});
