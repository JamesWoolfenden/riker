import test, { after } from "node:test";
import assert from "node:assert/strict";
import { cp, mkdtemp, mkdir, readFile, rm, writeFile, access } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { spawnSync } from "node:child_process";
import { canaryVerdict, plantCanary, readCanary, reportCanary } from "../src/canary.ts";
import { processBoard } from "../src/board.ts";

const fixture = resolve(import.meta.dirname, "../fixtures/basic");
const cli = join(import.meta.dirname, "..", "src", "cli.ts");
const made: string[] = [];
after(async () => {
  for (const d of made) await rm(d, { recursive: true, force: true });
});

const canaryFinding = {
  title: "Shell command built from user input", severity: "high", confidence: "high", rule: "CAN-1", file: "main.go", line: 12,
  evidence: 'exec.Command("sh", "-c", userInput)', trace: ["the claim is wrong: userInput is validated by the caller"], fix: "none needed",
};

async function repo(): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), "canary-"));
  made.push(root);
  await cp(fixture, root, { recursive: true });
  return root;
}
async function findingFile(root: string, f: unknown): Promise<string> {
  const p = join(root, "canary-finding.json");
  await writeFile(p, JSON.stringify(f));
  return p;
}
const exists = (p: string) => access(p).then(() => true, () => false);

const reply = (kind: string, author = "qa") => ({ author, target: "x:T", kind, body: "b", anchor: { file: "main.go", line: 12, evidence: "e" } });
const thread = (replies: any[], ruling?: any): any => ({ id: "maintainability:T", persona: "maintainability", finding: canaryFinding, replies, ruling, state: "agreed" });

test("plant: a valid finding is written like a persona draft and recorded in .canary.json", async () => {
  const root = await repo();
  const rec = await plantCanary(root, await findingFile(root, canaryFinding));
  assert.equal(rec.persona, "maintainability");
  assert.equal(rec.id, "maintainability:Shell command built from user input");
  const dir = join(root, ".reviews", "maintainability");
  const written = JSON.parse(await readFile(join(dir, "findings.json"), "utf8"));
  assert.equal(written.findings.length, 1);
  assert.equal(written.findings[0].title, canaryFinding.title);
  assert.ok(await exists(join(dir, "draft.json")));
  const onDisk = JSON.parse(await readFile(join(root, ".reviews", ".canary.json"), "utf8"));
  assert.deepEqual({ persona: onDisk.persona, title: onDisk.title, id: onDisk.id }, { persona: "maintainability", title: canaryFinding.title, id: rec.id });
  assert.ok(!Number.isNaN(Date.parse(onDisk.plantedAt)));
  assert.equal((await readCanary(join(root, ".reviews")))?.id, rec.id);
});

test("plant: --as picks the persona name and a bad name is refused", async () => {
  const root = await repo();
  const rec = await plantCanary(root, await findingFile(root, canaryFinding), "decoy-1");
  assert.equal(rec.id, "decoy-1:Shell command built from user input");
  await assert.rejects(plantCanary(root, await findingFile(root, canaryFinding), "Bad Name"), /persona/);
});

test("plant: refuses to overwrite a persona that already has findings", async () => {
  const root = await repo();
  const dir = join(root, ".reviews", "maintainability");
  await mkdir(dir, { recursive: true });
  await writeFile(join(dir, "findings.json"), '{"findings":[]}');
  await assert.rejects(plantCanary(root, await findingFile(root, canaryFinding)), /already/);
  assert.equal(await readFile(join(dir, "findings.json"), "utf8"), '{"findings":[]}');
  assert.ok(!(await exists(join(root, ".reviews", ".canary.json"))));
});

test("plant: a low or info canary plants and is reported like any other (the arbiter rules on every severity)", async () => {
  for (const severity of ["low", "info"]) {
    const root = await repo();
    const rec = await plantCanary(root, await findingFile(root, { ...canaryFinding, severity }));
    const written = JSON.parse(await readFile(join(root, ".reviews", "maintainability", "findings.json"), "utf8"));
    assert.equal(written.findings[0].severity, severity);
    const reviews = join(root, ".reviews");
    await processBoard(root);
    assert.equal((await reportCanary(reviews)).verdict, "unexamined", severity);
    // ruled reject by the arbiter: caught, exactly as for a medium canary
    const board = JSON.parse(await readFile(join(reviews, "board.json"), "utf8"));
    board.threads.find((t: any) => t.id === rec.id).ruling = { target: rec.id, ruling: "reject", reason: "the caller validates" };
    await writeFile(join(reviews, "board.json"), JSON.stringify(board));
    const r = await reportCanary(reviews);
    assert.equal(r.verdict, "caught", severity);
    assert.equal(r.id, rec.id);
  }
});

test("plant: refuses a finding whose evidence is not in the file and leaves nothing behind", async () => {
  const root = await repo();
  await assert.rejects(plantCanary(root, await findingFile(root, { ...canaryFinding, evidence: "this text is nowhere" })), /evidence/);
  assert.ok(!(await exists(join(root, ".reviews", ".canary.json"))));
  assert.ok(!(await exists(join(root, ".reviews", "maintainability", "findings.json"))));
});

test("plant: refuses a file that is not one finding object", async () => {
  const root = await repo();
  await assert.rejects(plantCanary(root, await findingFile(root, [canaryFinding])), /one finding/);
});

test("plant: nothing a persona sees under .reviews/<persona>/ reveals the canary", async () => {
  const root = await repo();
  await plantCanary(root, await findingFile(root, canaryFinding));
  const dir = join(root, ".reviews", "maintainability");
  for (const f of ["draft.json", "findings.json", "report.md"]) {
    const text = await readFile(join(dir, f), "utf8");
    assert.doesNotMatch(text, /canary|planted/i, f);
  }
});

test("plant: refuses when the persona directory holds a draft, baseline or any other file, leaving it byte-identical", async () => {
  for (const name of ["draft.json", "baseline.json", "report.md", "replies.json"]) {
    const root = await repo();
    const dir = join(root, ".reviews", "maintainability");
    await mkdir(dir, { recursive: true });
    await writeFile(join(dir, name), `{"real":"work in progress ${name}"}`);
    await assert.rejects(plantCanary(root, await findingFile(root, canaryFinding)), /--as/, name);
    assert.equal(await readFile(join(dir, name), "utf8"), `{"real":"work in progress ${name}"}`);
    assert.ok(!(await exists(join(dir, "findings.json"))), name);
    assert.ok(!(await exists(join(root, ".reviews", ".canary.json"))), name);
  }
});

test("plant: a rejected plant into a fresh directory leaves no directory and no files, and never touches a sibling persona", async () => {
  const root = await repo();
  const sibling = join(root, ".reviews", "security");
  await mkdir(sibling, { recursive: true });
  await writeFile(join(sibling, "draft.json"), '{"findings":[]}');
  await assert.rejects(plantCanary(root, await findingFile(root, { ...canaryFinding, evidence: "this text is nowhere" })), /evidence/);
  assert.ok(!(await exists(join(root, ".reviews", "maintainability"))));
  assert.equal(await readFile(join(sibling, "draft.json"), "utf8"), '{"findings":[]}');
});

test("canaryVerdict: the arbiter has the last word over challenges", () => {
  const ruling = (r: string) => ({ target: "x", ruling: r, reason: "r" });
  const c = [reply("challenge", "qa")];
  const accepted = canaryVerdict(thread(c, ruling("accept")));
  assert.equal(accepted.verdict, "missed");
  assert.match(accepted.detail, /challenged by qa but the arbiter accepted it/);
  assert.equal(canaryVerdict(thread(c, ruling("reject"))).verdict, "caught");
  assert.equal(canaryVerdict(thread(c, ruling("defer"))).verdict, "caught");
  assert.equal(canaryVerdict(thread(c, ruling("escalate"))).verdict, "caught");
  assert.equal(canaryVerdict(thread(c)).verdict, "caught");
  assert.equal(canaryVerdict(thread([], ruling("accept"))).verdict, "missed");
});

test("canaryVerdict: each verdict", () => {
  assert.equal(canaryVerdict(thread([reply("challenge", "qa")])).verdict, "caught");
  assert.match(canaryVerdict(thread([reply("challenge", "qa")])).detail, /qa/);
  assert.equal(canaryVerdict(thread([], { target: "x", ruling: "reject", reason: "wrong claim" })).verdict, "caught");
  assert.equal(canaryVerdict(thread([], { target: "x", ruling: "defer", reason: "r" })).verdict, "caught");
  assert.equal(canaryVerdict(thread([], { target: "x", ruling: "escalate", reason: "r" })).verdict, "caught");
  assert.equal(canaryVerdict(thread([], { target: "x", ruling: "accept", reason: "r" })).verdict, "missed");
  assert.equal(canaryVerdict(thread([reply("support")])).verdict, "missed");
  assert.equal(canaryVerdict(thread([reply("extend")])).verdict, "missed");
  assert.equal(canaryVerdict(thread([])).verdict, "unexamined");
  assert.equal(canaryVerdict(undefined).verdict, "missing");
  const d = canaryVerdict(thread([reply("support")], { target: "x", ruling: "reject", reason: "the caller validates" }));
  assert.equal(d.verdict, "caught");
  assert.match(d.detail, /reject/);
  assert.match(d.detail, /the caller validates/);
  assert.ok(!d.detail.includes("\n"));
});

test("reportCanary needs a board and writes canary-result.json", async () => {
  const root = await repo();
  const reviews = join(root, ".reviews");
  await plantCanary(root, await findingFile(root, canaryFinding));
  await assert.rejects(reportCanary(reviews), /run board first/);
  await processBoard(root);
  const r = await reportCanary(reviews);
  assert.equal(r.verdict, "unexamined");
  const res = JSON.parse(await readFile(join(reviews, "canary-result.json"), "utf8"));
  assert.equal(res.id, "maintainability:Shell command built from user input");
  assert.equal(res.verdict, "unexamined");
  assert.equal(typeof res.detail, "string");
  assert.ok(!Number.isNaN(Date.parse(res.at)));
});

const run = (...args: string[]) => spawnSync(process.execPath, [cli, ...args], { encoding: "utf8" });

test("cli: canary plants and canary-report exits 2 without a board, 1 for unexamined, 0 for caught, 1 for missed and missing", async () => {
  const root = await repo();
  const planted = run("canary", root, await findingFile(root, canaryFinding));
  assert.equal(planted.status, 0, planted.stdout + planted.stderr);
  assert.match(planted.stdout, /maintainability:Shell command built from user input/);

  let r = run("canary-report", root);
  assert.equal(r.status, 2);
  assert.match(r.stderr, /run board first/);

  const reviews = join(root, ".reviews");
  const id = "maintainability:Shell command built from user input";
  const boardWith = async (t: unknown[]) => writeFile(join(reviews, "board.json"), JSON.stringify({ threads: t, rejected: [] }));
  const mk = (replies: any[], ruling?: any) => ({ id, persona: "maintainability", finding: canaryFinding, replies, ruling, state: "agreed" });

  await boardWith([mk([])]);
  r = run("canary-report", root);
  assert.equal(r.status, 1);
  assert.match(r.stdout, /^CANARY unexamined: maintainability:Shell command built from user input$/m);

  await boardWith([mk([reply("challenge")])]);
  r = run("canary-report", root);
  assert.equal(r.status, 0, r.stdout + r.stderr);
  assert.match(r.stdout, /^CANARY caught: maintainability:Shell command built from user input$/m);
  assert.equal(JSON.parse(await readFile(join(reviews, "canary-result.json"), "utf8")).verdict, "caught");

  await boardWith([mk([], { target: id, ruling: "accept", reason: "r" })]);
  r = run("canary-report", root);
  assert.equal(r.status, 1);
  assert.match(r.stdout, /^CANARY missed: /m);

  await boardWith([]);
  r = run("canary-report", root);
  assert.equal(r.status, 1);
  assert.match(r.stdout, /^CANARY missing: /m);
});

test("cli: canary refuses bad input with exit 2 and canary-report with nothing planted exits 2", async () => {
  const root = await repo();
  const bad = run("canary", root, await findingFile(root, { ...canaryFinding, evidence: "this text is nowhere" }));
  assert.equal(bad.status, 2);
  assert.match(bad.stderr, /evidence/);
  const none = run("canary-report", root);
  assert.equal(none.status, 2);
  assert.match(none.stderr, /no canary planted/);
  const low = run("canary", root, await findingFile(root, { ...canaryFinding, severity: "low" }));
  assert.equal(low.status, 0, low.stdout + low.stderr);
});
