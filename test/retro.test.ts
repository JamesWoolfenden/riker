import test, { after } from "node:test";
import assert from "node:assert/strict";
import { mkdir, writeFile, readFile, readdir, rm, access } from "node:fs/promises";
import { cleanupTmp, mkdtemp } from "./helpers/tmp.ts";

after(cleanupTmp);
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawnSync } from "node:child_process";
import { computeMetrics, describeTrend, processRetro as processRetroRaw, sprintIdFor, trendTotals, validateProposals } from "../src/retro.ts";

// every retro run must report its trend, so a missing trend fails at this assertion rather than as a TypeError in a later test
const processRetro = async (dir: string, personas: string, opts: any = {}): Promise<any> => {
  const r: any = await processRetroRaw(dir, personas, opts);
  assert.ok(r.trend, "processRetro must return a trend");
  return r;
};

const finding = (title: string, severity = "low") => ({ title, severity, confidence: "high", cwe: "X-1", file: "a.go", line: 1, evidence: "e", trace: [], fix: "f" });
const anchor = { file: "a.go", line: 1, evidence: "e" };

async function setup() {
  const root = await mkdtemp(join(tmpdir(), "retro-"));
  const dir = join(root, ".reviews");
  await mkdir(join(dir, "retro"), { recursive: true });
  const personas = join(root, "personas");
  await mkdir(personas);
  await writeFile(join(personas, "qa.md"), "# qa");
  const threads = [
    {
      id: "qa:A", persona: "qa", finding: finding("A", "high"),
      replies: [{ author: "ba", target: "qa:A", kind: "challenge", body: "x", anchor: { ...anchor, relocatedFrom: 9 } }],
      ruling: { target: "qa:A", ruling: "reject", reason: "r", anchor: { ...anchor, gone: true } },
      state: "ruled",
    },
    { id: "qa:B", persona: "qa", finding: finding("B"), replies: [], state: "agreed" },
    {
      id: "ba:C", persona: "ba", finding: finding("C"), replies: [], ruling: { target: "ba:C", ruling: "accept", reason: "r" },
      fix: { target: "ba:C", status: "fixed", summary: "s", anchor, test: anchor }, state: "verified",
    },
  ];
  await writeFile(join(dir, "board.json"), JSON.stringify({ threads, rejected: [{ author: "qa", index: 0, errors: ["e"] }] }));
  await writeFile(join(dir, "accepted.json"), JSON.stringify(["k1", "k2"]));
  return { root, dir, personas, ids: new Set(threads.map((t) => t.id)) };
}

test("metrics count findings, rulings, challenges, fixes, rejected posts and anchor drift per persona", async () => {
  const { dir } = await setup();
  const m = await computeMetrics(dir);
  assert.equal(m.threads, 3);
  assert.equal(m.personas.qa.findings, 2);
  assert.equal(m.personas.qa.rulings.reject, 1);
  assert.equal(m.personas.qa.uncontested, 1);
  assert.equal(m.personas.qa.challengesReceived, 1);
  assert.equal(m.personas.qa.rejectedPosts, 1);
  assert.equal(m.personas.ba.repliesWritten.challenge, 1);
  assert.equal(m.personas.ba.fixes.verified, 1);
  assert.equal(m.personas.ba.relocatedAnchors, 1);
  assert.equal(m.personas.arbiter.goneAnchors, 1);
  assert.equal(m.total.ledgerSize, 2);
});

test("proposals need a real persona, prompt file and evidence from the board or the metrics", async () => {
  const { dir, personas, ids } = await setup();
  const m = await computeMetrics(dir);
  const ok = { persona: "qa", file: "qa.md", change: "Check the code still matches before reporting.", evidence: ["qa:A", "total.goneAnchors"] };
  const r = await validateProposals(
    { proposals: [
      ok,
      { ...ok, persona: "nobody" },
      { ...ok, file: "missing.md" },
      { ...ok, file: "../escape.md" },
      { ...ok, evidence: [] },
      { ...ok, evidence: ["qa:invented"] },
      { ...ok, evidence: ["qa.nonsense"] },
      { ...ok, change: " " },
    ] },
    m, ids, personas,
  );
  assert.equal(r.accepted.length, 1);
  assert.equal(r.rejected.length, 7);
});

test("a proposal for the shared rules may use persona common, but only with file _common.md", async () => {
  const { dir, personas, ids } = await setup();
  await writeFile(join(personas, "_common.md"), "# common");
  await writeFile(join(personas, "ba.md"), "# ba");
  const m = await computeMetrics(dir);
  const base = { persona: "common", file: "_common.md", change: "Say how to quote evidence.", evidence: ["qa:A", "total.goneAnchors"] };
  const r = await validateProposals(
    { proposals: [
      base,
      { ...base, file: "ba.md" },
      { ...base, persona: "nobody" },
      { ...base, persona: "reliability" },
      { ...base, persona: "qa" },
      { ...base, evidence: ["nobody.rulings"] },
      { ...base, evidence: ["qa:invented"] },
      { ...base, evidence: ["total.nonsense"] },
    ] },
    m, ids, personas,
  );
  assert.deepEqual(r.accepted.map((p) => p.persona), ["common", "qa"]);
  const msg = (i: number) => (r.rejected.find((x) => x.index === i)?.errors ?? []).join(" | ");
  assert.match(msg(1), /common.*_common\.md/, msg(1));
  assert.match(msg(2), /nobody/, msg(2));
  assert.match(msg(5), /nobody\.rulings/, msg(5));
  assert.match(msg(6), /qa:invented/, msg(6));
  assert.match(msg(7), /total\.nonsense/, msg(7));
});

test("a proposal with file _common.md and an ordinary persona keeps working", async () => {
  const { dir, personas, ids } = await setup();
  await writeFile(join(personas, "_common.md"), "# common");
  await writeFile(join(personas, "reliability.md"), "# reliability");
  const m = await computeMetrics(dir);
  const r = await validateProposals(
    { proposals: [{ persona: "reliability", file: "_common.md", change: "c", evidence: ["qa:A"] }] }, m, ids, personas);
  assert.equal(r.accepted.length, 1);
  assert.equal(r.rejected.length, 0);
});

test("processRetro records a common proposal for _common.md", async () => {
  const { dir, personas } = await setup();
  await writeFile(join(personas, "_common.md"), "# common");
  await writeFile(join(dir, "retro", "proposals.json"), JSON.stringify({ proposals: [
    { persona: "common", file: "_common.md", change: "Tighten the shared rule.", evidence: ["qa:A"] },
  ] }));
  const r = await processRetro(dir, personas);
  assert.equal(r.accepted.length, 1);
  assert.equal(r.rejected.length, 0);
  assert.ok((await readFile(r.mdPath, "utf8")).includes("**common** (_common.md)"));
});

test("processRetro writes metrics and a report that lists accepted proposals", async () => {
  const { dir, personas } = await setup();
  await writeFile(join(dir, "retro", "proposals.json"), JSON.stringify({ proposals: [
    { persona: "qa", file: "qa.md", change: "Add a staleness check.", evidence: ["qa:A"] },
  ] }));
  const r = await processRetro(dir, personas);
  assert.equal(r.accepted.length, 1);
  const md = await (await import("node:fs/promises")).readFile(r.mdPath, "utf8");
  assert.ok(md.includes("Add a staleness check.") && md.includes("| qa | 2 |"));
});

test("persona names like __proto__ and constructor are recorded as plain keys without touching Object.prototype", async () => {
  const { root, dir, personas } = await setup();
  const mk = (id: string, persona: string) => ({ id, persona, finding: finding("T", "high"), replies: [], state: "agreed" });
  const threads = [mk("__proto__:T", "__proto__"), mk("constructor:T", "constructor"), mk("toString:T", "toString")];
  await writeFile(join(dir, "board.json"), JSON.stringify({ threads, rejected: [{ author: "__proto__", index: 0, errors: ["e"] }] }));
  for (const p of ["__proto__", "constructor", "toString"]) await mkdir(join(dir, p, "history", "h1"), { recursive: true });
  const m = await computeMetrics(dir);
  for (const p of ["__proto__", "constructor", "toString"]) {
    assert.ok(Object.hasOwn(m.personas, p) || Object.getOwnPropertyDescriptor(m.personas, p), p);
    assert.equal(m.personas[p].findings, 1, p);
    assert.equal(m.personas[p].bySeverity.high, 1, p);
    assert.equal(m.personas[p].reruns, 1, p);
  }
  assert.equal(m.personas["__proto__"].rejectedPosts, 1);
  assert.equal(({} as any).polluted, undefined);
  assert.equal(({} as any).findings, undefined);
  assert.equal(Object.getPrototypeOf({}), Object.prototype);
  const r = await processRetro(dir, personas);
  const written = JSON.parse(await readFile(r.metricsPath, "utf8"));
  assert.equal(Object.getOwnPropertyDescriptor(written.personas, "__proto__")?.value?.findings, 1);
  assert.equal(written.personas.constructor.findings, 1);
  void root;
});

test("folders with no board activity are not counted as personas", async () => {
  const { dir } = await setup();
  const m = await computeMetrics(dir);
  assert.ok(!("retro" in m.personas));
});

const cleanup: string[] = [];
after(async () => {
  for (const d of cleanup) await rm(d, { recursive: true, force: true });
});
const setupTracked = async () => {
  const s = await setup();
  cleanup.push(s.root);
  return s;
};
const reply = (author: string, kind: string, target: string) => ({ author, target, kind, body: "x", anchor });
const exists = (p: string) => access(p).then(() => true, () => false);

async function plantCanaryOnBoard(dir: string, replies: any[], ruling?: any) {
  const board = JSON.parse(await readFile(join(dir, "board.json"), "utf8"));
  board.threads.push({ id: "mnt:Z", persona: "mnt", finding: finding("Z", "high"), replies, ruling, state: "agreed" });
  board.rejected.push({ author: "mnt", index: 0, errors: ["e"] });
  await writeFile(join(dir, "board.json"), JSON.stringify(board));
  await writeFile(join(dir, ".canary.json"), JSON.stringify({ persona: "mnt", title: "Z", plantedAt: new Date().toISOString(), id: "mnt:Z" }));
}

test("the canary persona is excluded from the table and the totals, and the retro has a Canary section", async () => {
  const { dir, personas } = await setupTracked();
  const before = await computeMetrics(dir);
  await plantCanaryOnBoard(dir, [reply("qa", "challenge", "mnt:Z")]);
  const m = await computeMetrics(dir);
  assert.ok(!Object.hasOwn(m.personas, "mnt"));
  assert.equal(m.threads, before.threads);
  assert.deepEqual(m.total, before.total);
  assert.equal(m.personas.qa.repliesWritten.challenge, undefined);
  assert.equal(m.personas.qa.challengesReceived, before.personas.qa.challengesReceived);
  const r = await processRetro(dir, personas);
  const md = await readFile(r.mdPath, "utf8");
  assert.ok(!md.includes("| mnt |"), md);
  assert.match(md, /## Canary/);
  assert.match(md, /caught/);
  assert.match(md, /mnt:Z/);
  const written = JSON.parse(await readFile(r.metricsPath, "utf8"));
  assert.equal(written.canary.verdict, "caught");
  assert.equal(r.trend.entry.canary, "caught");
  assert.equal(r.trend.entry.totals.findings, 3);
});

test("a normal run has no canary field in retro-metrics.json and says no canary planted", async () => {
  const { dir, personas } = await setupTracked();
  const r = await processRetro(dir, personas);
  const written = JSON.parse(await readFile(r.metricsPath, "utf8"));
  assert.ok(!("canary" in written), Object.keys(written).join());
  assert.deepEqual(Object.keys(written).sort(), ["personas", "threads", "total", "yield"]);
  const md = await readFile(r.mdPath, "utf8");
  assert.match(md, /## Canary\s+no canary planted/);
  assert.equal(r.trend.entry.canary, null);
});

test("a canary that is planted but not on the board reads as missing", async () => {
  const { dir, personas } = await setupTracked();
  await writeFile(join(dir, ".canary.json"), JSON.stringify({ persona: "mnt", title: "Z", plantedAt: new Date().toISOString(), id: "mnt:Z" }));
  const r = await processRetro(dir, personas);
  assert.equal(r.trend.entry.canary, "missing");
});

test("trend: the first sprint records an entry and says so", async () => {
  const { dir, personas } = await setupTracked();
  const r = await processRetro(dir, personas);
  const hist = JSON.parse(await readFile(join(dir, "retro-history.json"), "utf8"));
  assert.equal(hist.length, 1);
  const e = hist[0];
  assert.ok(!Number.isNaN(Date.parse(e.at)));
  assert.ok(e.head === null || /^[0-9a-f]{40}$/.test(e.head), String(e.head));
  assert.match(e.boardHash, /^[0-9a-f]{40}$/);
  assert.deepEqual(e.totals, {
    findings: 3, accept: 1, reject: 1, defer: 0, needsInfo: 0, unruled: 1, uncorroborated: 0, agreed: 1, challenges: 1, repliesWritten: 1,
    rejectedPosts: 1, goneAnchors: 1, relocatedAnchors: 1, fixesVerified: 1, fixesUnverified: 0, reopened: 0,
  });
  assert.equal(e.canary, null);
  assert.ok(r.trend.lines.some((l: string) => l.includes("first recorded sprint")), r.trend.lines.join("\n"));
  assert.match(await readFile(r.mdPath, "utf8"), /first recorded sprint/);
});

test("trend: a second sprint with a different board is appended with a delta labelled better, worse, same and n/a", async () => {
  const { dir, personas } = await setupTracked();
  await processRetro(dir, personas, { sprintIdOf: async () => "sprint-a" });
  const board = JSON.parse(await readFile(join(dir, "board.json"), "utf8"));
  const qaA = board.threads[0];
  qaA.replies.push(reply("ba", "challenge", "qa:A"), reply("ba", "challenge", "qa:A"));
  board.threads[1].state = "uncorroborated";
  board.threads.push({ id: "qa:D", persona: "qa", finding: finding("D"), replies: [], state: "uncorroborated" });
  board.rejected.push({ author: "qa", index: 1, errors: ["e"] });
  board.threads[2].state = "fixed-unverified";
  await writeFile(join(dir, "board.json"), JSON.stringify(board));
  const r = await processRetro(dir, personas, { sprintIdOf: async () => "sprint-b" });
  const hist = JSON.parse(await readFile(join(dir, "retro-history.json"), "utf8"));
  assert.equal(hist.length, 2);
  const line = (name: string) => r.trend.lines.find((l: string) => l.startsWith(name + " ")) ?? "";
  assert.equal(line("challenges"), "challenges 1/3 (33%) -> 3/4 (75%) better");
  assert.equal(line("uncorroborated"), "uncorroborated 0/3 (0%) -> 2/4 (50%) worse");
  assert.equal(line("rejectedPosts"), "rejectedPosts 1 -> 2 (+1) worse");
  assert.equal(line("fixesVerified"), "fixesVerified 1/1 (100%) -> 0/1 (0%) worse");
  assert.equal(line("findings"), "findings 3 -> 4 (+1) n/a");
  assert.equal(line("goneAnchors"), "goneAnchors 1 -> 1 (+0) n/a");
  assert.ok(!r.trend.lines.some((l: string) => l.includes("first recorded sprint")));
  assert.ok((await readFile(r.mdPath, "utf8")).includes("challenges 1/3 (33%) -> 3/4 (75%) better"));
});

const zeroTotals = { findings: 0, accept: 0, reject: 0, defer: 0, uncorroborated: 0, agreed: 0, challenges: 0, repliesWritten: 0, rejectedPosts: 0, goneAnchors: 0, relocatedAnchors: 0, fixesVerified: 0, fixesUnverified: 0, reopened: 0 };
const entryOf = (totals: Partial<typeof zeroTotals>): any => ({ at: "t", head: null, boardHash: "h", totals: { ...zeroTotals, ...totals }, canary: null });
const sprint1 = entryOf({ findings: 30, uncorroborated: 14, challenges: 0, fixesVerified: 11, fixesUnverified: 1, reopened: 0 });
const sprint2 = entryOf({ findings: 18, uncorroborated: 10, challenges: 1 });

test("trend: uncorroborated is compared as a share of findings, so fewer findings do not read as better", () => {
  const lines = describeTrend(sprint1, sprint2);
  const l = lines.find((x) => x.startsWith("uncorroborated ")) ?? "";
  assert.equal(l, "uncorroborated 14/30 (47%) -> 10/18 (56%) worse");
});

test("trend: fix metrics are n/a when a sprint had no fix phase", () => {
  const lines = describeTrend(sprint1, sprint2);
  for (const k of ["fixesVerified", "fixesUnverified", "reopened"]) {
    const l = lines.find((x) => x.startsWith(k + " ")) ?? "";
    assert.match(l, /n\/a \(no fix phase\)$/, l);
  }
  const both = describeTrend(entryOf({ findings: 5, fixesVerified: 2 }), entryOf({ findings: 5, fixesVerified: 1, fixesUnverified: 1 }));
  assert.equal(both.find((x) => x.startsWith("fixesVerified ")), "fixesVerified 2/2 (100%) -> 1/2 (50%) worse");
});

test("trend: fixes are compared as the share that ended verified, not as a count", () => {
  const final2 = entryOf({ findings: 18, fixesVerified: 3, fixesUnverified: 0, reopened: 0 });
  const line = (a: any, b: any) => describeTrend(a, b).find((x) => x.startsWith("fixesVerified ")) ?? "";
  assert.equal(line(sprint1, final2), "fixesVerified 11/12 (92%) -> 3/3 (100%) better");
  assert.equal(line(entryOf({ fixesVerified: 9, fixesUnverified: 1 }), entryOf({ fixesVerified: 3, fixesUnverified: 2, reopened: 1 })), "fixesVerified 9/10 (90%) -> 3/6 (50%) worse");
  assert.equal(line(entryOf({ fixesVerified: 2, fixesUnverified: 2 }), entryOf({ fixesVerified: 1, fixesUnverified: 1 })), "fixesVerified 2/4 (50%) -> 1/2 (50%) same");
  assert.equal(line(sprint1, sprint2), "fixesVerified 11 -> 0 (-11) n/a (no fix phase)");
});

test("trend: challenges are compared per finding", () => {
  const lines = describeTrend(entryOf({ findings: 30, challenges: 3 }), entryOf({ findings: 6, challenges: 1 }));
  assert.equal(lines.find((x) => x.startsWith("challenges ")), "challenges 3/30 (10%) -> 1/6 (17%) better");
});

test("trend: history entries from before the fields existed compare as n/a", () => {
  const old: any = { at: "t", head: null, boardHash: "o", totals: { accept: 1 }, canary: null };
  const lines = describeTrend(old, sprint2);
  assert.ok(/^uncorroborated .*n\/a$/.test(lines.find((x) => x.startsWith("uncorroborated ")) ?? ""), lines.join("\n"));
  assert.ok(/^challenges .*n\/a$/.test(lines.find((x) => x.startsWith("challenges ")) ?? ""), lines.join("\n"));
  assert.match(lines.find((x) => x.startsWith("fixesVerified ")) ?? "", /n\/a \(no fix phase\)$/);
});

test("trend: an unchanged board replaces the last entry instead of stacking", async () => {
  const { dir, personas } = await setupTracked();
  await processRetro(dir, personas);
  const second = await processRetro(dir, personas);
  const hist = JSON.parse(await readFile(join(dir, "retro-history.json"), "utf8"));
  assert.equal(hist.length, 1);
  assert.ok(second.trend.lines.some((l: string) => l.includes("first recorded sprint")));
  const files = await readdir(dir);
  assert.deepEqual(files.filter((f) => f.includes("retro-history") && f !== "retro-history.json"), []);
});

test("trend: replacing the last entry still compares against the one before it", async () => {
  const { dir, personas } = await setupTracked();
  await processRetro(dir, personas, { sprintIdOf: async () => "sprint-a" });
  const board = JSON.parse(await readFile(join(dir, "board.json"), "utf8"));
  board.threads[0].replies.push(reply("ba", "challenge", "qa:A"));
  await writeFile(join(dir, "board.json"), JSON.stringify(board));
  await processRetro(dir, personas, { sprintIdOf: async () => "sprint-b" });
  const again = await processRetro(dir, personas, { sprintIdOf: async () => "sprint-b" });
  assert.equal(JSON.parse(await readFile(join(dir, "retro-history.json"), "utf8")).length, 2);
  assert.ok(again.trend.lines.includes("challenges 1/3 (33%) -> 2/3 (67%) better"), again.trend.lines.join("\n"));
});

test("trend: canary caught after missed is better and the reverse is worse", async () => {
  const { dir, personas } = await setupTracked();
  await plantCanaryOnBoard(dir, [], { target: "mnt:Z", ruling: "accept", reason: "r" });
  await processRetro(dir, personas, { sprintIdOf: async () => "sprint-a" });
  const board = JSON.parse(await readFile(join(dir, "board.json"), "utf8"));
  board.threads.find((t: any) => t.id === "mnt:Z").ruling.ruling = "reject";
  await writeFile(join(dir, "board.json"), JSON.stringify(board));
  const r = await processRetro(dir, personas, { sprintIdOf: async () => "sprint-b" });
  assert.ok(r.trend.lines.includes("canary missed -> caught better"), r.trend.lines.join("\n"));
});

test("trend: corrupt or non-array history is treated as empty with a one-line warning and never throws", async () => {
  for (const bad of ["{ not json", '{"a":1}', "null"]) {
    const { dir, personas } = await setupTracked();
    await writeFile(join(dir, "retro-history.json"), bad);
    const r = await processRetro(dir, personas);
    assert.ok(r.trend.warning, bad);
    assert.ok(!r.trend.warning.includes("\n"));
    assert.match(r.trend.warning, /retro-history\.json/);
    assert.ok(r.trend.lines.some((l: string) => l.includes("first recorded sprint")));
    const hist = JSON.parse(await readFile(join(dir, "retro-history.json"), "utf8"));
    assert.equal(hist.length, 1);
  }
});

test("trend: a missing history file gives no warning", async () => {
  const { dir, personas } = await setupTracked();
  const r = await processRetro(dir, personas);
  assert.equal(r.trend.warning, undefined);
  assert.ok(await exists(join(dir, "retro-history.json")));
});

// ---- yield: do more sprints on the same code still pay off? ----

const gitIn = (cwd: string, ...args: string[]) => {
  const r = spawnSync("git", ["-c", "user.name=t", "-c", "user.email=t@example.com", "-c", "commit.gpgsign=false", ...args], { cwd, encoding: "utf8" });
  assert.equal(r.status, 0, `git ${args.join(" ")}: ${r.stderr}`);
  return r.stdout.trim();
};
const lines10 = Array.from({ length: 10 }, (_, i) => `l${i + 1}`);

/** A repo whose first commit holds a.txt (l1..l10); returns that commit. */
async function yieldRepo() {
  const root = await mkdtemp(join(tmpdir(), "yield-"));
  const dir = join(root, ".reviews");
  await mkdir(join(dir, "retro"), { recursive: true });
  const personas = join(root, "personas");
  await mkdir(personas);
  await writeFile(join(root, "a.txt"), lines10.join("\n") + "\n");
  gitIn(root, "init", "-q");
  gitIn(root, "add", "a.txt");
  gitIn(root, "commit", "-q", "-m", "A");
  return { root, dir, personas, headA: gitIn(root, "rev-parse", "HEAD") };
}
const aThread = (persona: string, title: string, file: string, line: number, severity = "low", ruling = "accept", replies: any[] = []) => ({
  id: `${persona}:${title}`, persona, finding: { ...finding(title, severity), file, line },
  replies, ruling: { target: `${persona}:${title}`, ruling, reason: "r" }, state: "ruled",
});
const writeBoard = (dir: string, threads: any[]) => writeFile(join(dir, "board.json"), JSON.stringify({ threads, rejected: [] }));
const sev0 = { critical: 0, high: 0, medium: 0, low: 0, info: 0 };
const yieldOf = (churned: number | null, unchanged: number | null, accepted = (churned ?? 0) + (unchanged ?? 0)) =>
  ({ accepted, acceptedChurned: churned, acceptedUnchanged: unchanged, acceptedBySeverity: { ...sev0 }, notFixedVerdicts: 0, agents: null });
const histEntry = (n: number, head: string | null, y?: unknown) => ({ at: `2026-01-0${n}T00:00:00.000Z`, head, boardHash: `old-${n}`, totals: { ...zeroTotals }, canary: null, ...(y ? { yield: y } : {}) });
const lastEntry = async (dir: string) => {
  const h = JSON.parse(await readFile(join(dir, "retro-history.json"), "utf8"));
  return h[h.length - 1];
};
const retroMd = (dir: string) => readFile(join(dir, "retro.md"), "utf8");

test("yield: accepted findings are classified churned or unchanged against the previous sprint's head, uncommitted and untracked work included", async () => {
  const { root, dir, personas, headA } = await yieldRepo();
  // a.txt: line 3 changed, line 8 deleted (a pure-deletion hunk "-8 +7,0"); b1.txt committed after A; b2.txt untracked
  await writeFile(join(root, "a.txt"), lines10.filter((l) => l !== "l8").map((l) => (l === "l3" ? "CHANGED3" : l)).join("\n") + "\n");
  await writeFile(join(root, "b1.txt"), "one\ntwo\n");
  gitIn(root, "add", "b1.txt");
  gitIn(root, "commit", "-q", "-m", "B");
  await writeFile(join(root, "b2.txt"), "untracked\n");
  await writeFile(join(dir, "retro-history.json"), JSON.stringify([histEntry(1, headA)]));
  await writeFile(join(dir, ".canary.json"), JSON.stringify({ persona: "maint", id: "maint:Canary", title: "Canary" }));
  await writeBoard(dir, [
    aThread("qa", "unchanged-5", "a.txt", 5, "high"),
    aThread("qa", "changed-3", "a.txt", 3, "medium", "accept", [{ author: "ba", target: "qa:changed-3", kind: "not-fixed", body: "x", anchor }]),
    aThread("ba", "committed-new-file", "b1.txt", 1, "medium"),
    aThread("ba", "untracked-new-file", "b2.txt", 1, "low"),
    aThread("rel", "deletion-neighbour-7", "a.txt", 7, "low"),
    aThread("rel", "deletion-neighbour-8", "a.txt", 8, "low"),
    aThread("qa", "rejected-on-changed-line", "a.txt", 3, "critical", "reject"),
    aThread("maint", "Canary", "a.txt", 3, "critical"),
  ]);
  const r = await processRetro(dir, personas);
  const y = (await lastEntry(dir)).yield;
  assert.ok(y, "the history entry must carry a yield field");
  assert.deepEqual(y, {
    accepted: 6, acceptedChurned: 3, acceptedUnchanged: 3,
    acceptedBySeverity: { critical: 0, high: 1, medium: 2, low: 3, info: 0 }, notFixedVerdicts: 1, agents: null, baseline: "current-tree",
  });
  assert.match(await retroMd(dir), /baseline: the current tree \(no \.reviews\/sprint-start\.json\), so the churned number may include this sprint's own edits/);
  assert.ok(r.trend.yieldLines.length > 0);
  const m = JSON.parse(await readFile(join(dir, "retro-metrics.json"), "utf8"));
  assert.deepEqual(m.yield, y);
  assert.equal(m.threads, 7, "the existing metrics keys are untouched (canary left out)");
  const md = await retroMd(dir);
  assert.match(md, /^## Yield$/m);
  assert.match(md, /accepted this sprint: 6 \(3 in churned code, 3 in unchanged code\)/);
  assert.match(md, /unchanged-code findings: qa:unchanged-5, rel:deletion-neighbour-7, rel:deletion-neighbour-8/);
  assert.match(md, /accepted by severity: critical 0, high 1, medium 2, low 3, info 0/);
  assert.match(md, /not-fixed verdicts: 1/);
  assert.match(md, /change since the previous sprint: n\/a/);
  assert.ok(!md.includes("cost per accepted"), "no agents given, so no cost");
});

test("yield: --agents gives the cost per accepted finding, and it is stored", async () => {
  const { root, dir, personas, headA } = await yieldRepo();
  await writeFile(join(dir, "retro-history.json"), JSON.stringify([histEntry(1, headA, yieldOf(2, 1))]));
  await writeBoard(dir, [aThread("qa", "x", "a.txt", 2), aThread("qa", "y", "a.txt", 4), aThread("qa", "z", "a.txt", 6), aThread("qa", "w", "a.txt", 9)]);
  await processRetroRaw(dir, personas, { agents: 12 });
  assert.equal((await lastEntry(dir)).yield?.agents, 12);
  const md = await retroMd(dir);
  assert.match(md, /agents: 12, cost per accepted finding: 3\.0 agents/);
  assert.match(md, /change since the previous sprint: accepted 3 -> 4 \(\+1\), unchanged 1 -> 4 \(\+3\)/);
  // nothing accepted: agents known, no division
  await writeBoard(dir, [aThread("qa", "x", "a.txt", 2, "low", "reject")]);
  await processRetroRaw(dir, personas, { agents: 12 });
  const md2 = await retroMd(dir);
  assert.match(md2, /agents: 12/);
  assert.ok(!md2.includes("cost per accepted"), md2);
  assert.ok(root);
});

test("yield verdict: fewer than 3 sprints with yield data is not enough", async () => {
  const { dir, personas, headA } = await yieldRepo();
  await writeFile(join(dir, "retro-history.json"), JSON.stringify([histEntry(1, headA), histEntry(2, headA, yieldOf(0, 0))]));
  await writeBoard(dir, [aThread("qa", "x", "a.txt", 2)]);
  await processRetro(dir, personas);
  assert.match(await retroMd(dir), /not enough sprints yet \(need 3 with yield data, have 2\)/);
});

test("yield verdict: no accepted finding in unchanged code in the last 2 sprints is diminishing returns, with the caveat", async () => {
  const { root, dir, personas, headA } = await yieldRepo();
  await writeFile(join(root, "a.txt"), "ALL NEW\n");
  await writeFile(join(dir, "retro-history.json"), JSON.stringify([histEntry(1, headA, yieldOf(3, 2)), histEntry(2, headA, yieldOf(1, 0)), histEntry(3, headA, yieldOf(0, 0))]));
  await writeBoard(dir, [aThread("qa", "x", "a.txt", 1), aThread("qa", "y", "a.txt", 1)]);
  await processRetro(dir, personas);
  const md = await retroMd(dir);
  assert.match(md, /diminishing returns on unchanged code: no accepted finding there in the last 2 sprints \(new code still yields 2\)/);
  assert.match(md, /zero findings can also mean a shared blind spot, not exhaustion/);
  assert.match(md, /canary/i);
});

test("yield verdict: accepted findings in unchanged code in the latest sprint mean it is still yielding", async () => {
  const { dir, personas, headA } = await yieldRepo();
  await writeFile(join(dir, "retro-history.json"), JSON.stringify([histEntry(1, headA, yieldOf(0, 0)), histEntry(2, headA, yieldOf(0, 0))]));
  await writeBoard(dir, [aThread("qa", "x", "a.txt", 2), aThread("qa", "y", "a.txt", 5)]);
  await processRetro(dir, personas);
  assert.match(await retroMd(dir), /unchanged code is still yielding \(2 accepted\)/);
});

test("yield verdict: a zero then a non-zero is no clear signal; an unclassified sprint never counts as zero", async () => {
  const { root, dir, personas, headA } = await yieldRepo();
  await writeFile(join(root, "a.txt"), "ALL NEW\n");
  await writeFile(join(dir, "retro-history.json"), JSON.stringify([histEntry(1, headA, yieldOf(0, 0)), histEntry(2, headA, yieldOf(0, 4))]));
  await writeBoard(dir, [aThread("qa", "x", "a.txt", 1)]);
  await processRetro(dir, personas);
  assert.match(await retroMd(dir), /no clear signal/);
  // earlier sprints that could not be classified (null) must not read as "zero in unchanged code"
  await writeFile(join(dir, "retro-history.json"), JSON.stringify([histEntry(1, null, yieldOf(null, null, 2)), histEntry(2, null, yieldOf(null, null, 2))]));
  await processRetro(dir, personas);
  const md = await retroMd(dir);
  assert.ok(!md.includes("diminishing returns"), md);
  assert.match(md, /no clear signal/);
});

test("yield: old history entries without a yield field do not break the comparison", async () => {
  const { dir, personas, headA } = await yieldRepo();
  await writeFile(join(dir, "retro-history.json"), JSON.stringify([histEntry(1, headA), histEntry(2, headA)]));
  await writeBoard(dir, [aThread("qa", "x", "a.txt", 2)]);
  const r = await processRetro(dir, personas);
  assert.ok((await lastEntry(dir)).yield, "this sprint's entry carries yield");
  const md = await retroMd(dir);
  assert.match(md, /change since the previous sprint: n\/a/);
  assert.match(md, /not enough sprints yet \(need 3 with yield data, have 1\)/);
  assert.ok(r.trend.lines.length > 0);
});

test("yield: no previous entry, a null previous head, or no git is reported plainly and never throws", async () => {
  const { dir, personas, headA } = await yieldRepo();
  await writeBoard(dir, [aThread("qa", "x", "a.txt", 2)]);
  await processRetro(dir, personas);
  assert.match(await retroMd(dir), /no previous sprint to compare/);
  assert.equal((await lastEntry(dir)).yield?.acceptedUnchanged, null);
  assert.equal((await lastEntry(dir)).yield?.accepted, 1);

  await writeFile(join(dir, "retro-history.json"), JSON.stringify([histEntry(1, null, yieldOf(0, 0))]));
  await processRetro(dir, personas);
  assert.match(await retroMd(dir), /no previous sprint to compare/);

  await writeFile(join(dir, "retro-history.json"), JSON.stringify([histEntry(1, "0".repeat(40), yieldOf(0, 0))]));
  await processRetro(dir, personas);
  assert.match(await retroMd(dir), /git unavailable/);

  const plain = await mkdtemp(join(tmpdir(), "yield-nogit-"));
  const pdir = join(plain, ".reviews");
  await mkdir(pdir, { recursive: true });
  await writeBoard(pdir, [aThread("qa", "x", "a.txt", 2)]);
  await writeFile(join(pdir, "retro-history.json"), JSON.stringify([histEntry(1, headA, yieldOf(0, 0))]));
  await processRetro(pdir, personas);
  assert.match(await retroMd(pdir), /git unavailable/);
  assert.equal((await lastEntry(pdir)).yield?.acceptedChurned, null);
});

test("yield: an unchanged board replaces the sprint's entry, yield included", async () => {
  const { dir, personas, headA } = await yieldRepo();
  await writeFile(join(dir, "retro-history.json"), JSON.stringify([histEntry(1, headA, yieldOf(1, 1))]));
  await writeBoard(dir, [aThread("qa", "x", "a.txt", 2)]);
  await processRetroRaw(dir, personas, { agents: 4 });
  await processRetroRaw(dir, personas, { agents: 6 });
  const h = JSON.parse(await readFile(join(dir, "retro-history.json"), "utf8"));
  assert.equal(h.length, 2);
  assert.equal(h[1].yield?.agents, 6);
});

// a test cannot choose a directory's birth time, so the sprint id lookup is injectable
const sprintIs = (id: string | null) => ({ sprintIdOf: async () => id });
const challengeOnBoard = async (dir: string) => {
  const board = JSON.parse(await readFile(join(dir, "board.json"), "utf8"));
  board.threads[0].replies.push(reply("ba", "challenge", "qa:A"));
  await writeFile(join(dir, "board.json"), JSON.stringify(board));
};
const readHist = async (dir: string) => JSON.parse(await readFile(join(dir, "retro-history.json"), "utf8"));

test("sprint id: a changed board in the same sprint replaces the entry instead of adding a second one", async () => {
  const { dir, personas } = await setupTracked();
  await processRetroRaw(dir, personas, sprintIs("1796139563703"));
  const before = (await readHist(dir))[0];
  await challengeOnBoard(dir); // the fix phase and later board runs change board.json during one sprint
  const r: any = await processRetroRaw(dir, personas, sprintIs("1796139563703"));
  const hist = await readHist(dir);
  assert.equal(hist.length, 1);
  assert.equal(hist[0].sprintId, "1796139563703");
  assert.notEqual(hist[0].boardHash, before.boardHash);
  assert.ok(r.trend.lines.some((l: string) => l.includes("first recorded sprint")), r.trend.lines.join("\n"));
});

test("sprint id: a different sprint id appends and the trend compares against the earlier sprint", async () => {
  const { dir, personas } = await setupTracked();
  await processRetroRaw(dir, personas, sprintIs("100"));
  await challengeOnBoard(dir);
  const r: any = await processRetroRaw(dir, personas, sprintIs("200"));
  const hist = await readHist(dir);
  assert.deepEqual(hist.map((e: any) => e.sprintId), ["100", "200"]);
  assert.ok(r.trend.lines.includes("challenges 1/3 (33%) -> 2/3 (67%) better"), r.trend.lines.join("\n"));
});

test("sprint id: old entries without one still dedupe by board hash", async () => {
  const { dir, personas } = await setupTracked();
  await processRetroRaw(dir, personas, sprintIs(null));
  const legacy = await readHist(dir);
  assert.equal(legacy[0].sprintId, undefined);
  await processRetroRaw(dir, personas, sprintIs("100")); // same board, last entry has no id: the hash rule replaces it
  assert.equal((await readHist(dir)).length, 1);
  await writeFile(join(dir, "retro-history.json"), JSON.stringify(legacy));
  await challengeOnBoard(dir);
  await processRetroRaw(dir, personas, sprintIs("100")); // different board, last entry has no id: appended
  const hist = await readHist(dir);
  assert.equal(hist.length, 2);
  assert.equal(hist[1].sprintId, "100");
});

test("sprint id: an unavailable birth time stores no id and falls back to the board hash rule", async () => {
  const { dir, personas } = await setupTracked();
  await processRetroRaw(dir, personas, sprintIs(null));
  await processRetroRaw(dir, personas, sprintIs(null));
  assert.equal((await readHist(dir)).length, 1);
  await challengeOnBoard(dir);
  await processRetroRaw(dir, personas, sprintIs(null));
  const hist = await readHist(dir);
  assert.equal(hist.length, 2);
  assert.ok(hist.every((e: any) => !("sprintId" in e)), JSON.stringify(hist));
  assert.equal(await sprintIdFor(join(dir, "does-not-exist")), null);
  const real = await sprintIdFor(dir); // the real stat: a whole-millisecond string, or null where the filesystem has no birth time
  assert.ok(real === null || /^[1-9]\d*$/.test(real), String(real));
});

test("sprint id: replacing never compares an entry with itself, and the previous sprint skips same-sprint entries", async () => {
  const { dir, personas, headA } = await yieldRepo();
  const withId = (n: number, id: string, accepted: number, findings: number) =>
    ({ ...histEntry(n, headA, yieldOf(0, 0, accepted)), sprintId: id, totals: { ...zeroTotals, findings } });
  // sprint "1" was recorded twice before the fix (two entries), sprint "2" once
  await writeFile(join(dir, "retro-history.json"), JSON.stringify([withId(1, "1", 5, 11), withId(2, "1", 4, 12), withId(3, "2", 9, 13)]));
  await writeBoard(dir, [aThread("qa", "x", "a.txt", 2)]);
  const r: any = await processRetroRaw(dir, personas, { agents: 1, ...sprintIs("2") });
  const hist = await readHist(dir);
  assert.deepEqual(hist.map((e: any) => e.sprintId), ["1", "1", "2"]);
  assert.equal(hist[2].totals.findings, 1);
  assert.ok(r.trend.lines.includes("findings 12 -> 1 (-11) n/a"), r.trend.lines.join("\n"));
  assert.ok(r.trend.yieldLines.some((l: string) => l === "change since the previous sprint: accepted 4 -> 1 (-3), unchanged 0 -> 1 (+1)"), r.trend.yieldLines.join("\n"));
});

test("needs-info: retro counts it per persona and in the totals, and an old history entry without it compares as n/a", async () => {
  const { dir } = await setupTracked();
  const board = JSON.parse(await readFile(join(dir, "board.json"), "utf8"));
  board.threads[1].ruling = { target: "qa:B", ruling: "needs-info", reason: "r", revisit: "ask the platform team about the body limit" };
  board.threads[1].state = "ruled";
  await writeFile(join(dir, "board.json"), JSON.stringify(board));
  const m = await computeMetrics(dir);
  assert.equal(m.personas.qa.rulings["needs-info"], 1);
  const totals = trendTotals(m, board.threads);
  assert.equal(totals.needsInfo, 1);
  assert.equal(totals.defer, 0);

  // an entry written before the total existed: no throw, shown as n/a, other lines unchanged
  const old: any = { at: "t", head: null, boardHash: "o", totals: { ...zeroTotals, findings: 3 }, canary: null };
  const cur: any = { at: "t2", head: null, boardHash: "c", totals, canary: null };
  const lines = describeTrend(old, cur);
  assert.equal(lines.find((x) => x.startsWith("needsInfo ")), "needsInfo n/a -> 1 n/a");
  assert.ok(lines.some((x) => x.startsWith("defer 0 -> 0")), lines.join("\n"));
  // both entries have it: a plain delta, n/a direction
  assert.equal(describeTrend({ ...old, totals: { ...old.totals, needsInfo: 2 } }, cur).find((x) => x.startsWith("needsInfo ")), "needsInfo 2 -> 1 (-1) n/a");
  // a whole retro run over an old history file on disk
  await writeFile(join(dir, "retro-history.json"), JSON.stringify([{ at: "t", head: null, boardHash: "o", totals: { findings: 3, accept: 1 }, canary: null }]));
  const r = await processRetro(dir, join(dir, "..", "personas"));
  assert.ok(r.trend.lines.includes("needsInfo n/a -> 1 n/a"), r.trend.lines.join("\n"));
  assert.match(await readFile(r.mdPath, "utf8"), /\| needs-info \|/);
});

// ---- yield baseline: the tree the reviewers read, not the tree after the fix phase ----

const cliPath = join(import.meta.dirname, "..", "src", "cli.ts");
const lines20 = (p: string) => Array.from({ length: 20 }, (_, i) => `${p}${i + 1}`);
const replaceLine = (list: string[], n: number, text: string) => list.map((l, i) => (i + 1 === n ? text : l));

/**
 * previous sprint's head A (a.txt and f.txt, 20 lines each); sprint start = commit B (a.txt line 3 changed) plus an uncommitted
 * edit of f.txt line 9; then `snapshot` (the sprint-start record); then the fix phase edits a.txt line 5 (committed, so HEAD
 * moves) and line 8 (uncommitted) and the snapshot is re-taken.
 */
async function sprintRepo(opts: { snapshot?: boolean } = {}) {
  const root = await mkdtemp(join(tmpdir(), "baseline-"));
  const dir = join(root, ".reviews");
  await mkdir(join(dir, "retro"), { recursive: true });
  const personas = join(root, "personas");
  await mkdir(personas);
  const a = lines20("a");
  await writeFile(join(root, "a.txt"), a.join("\n") + "\n");
  await writeFile(join(root, "f.txt"), lines20("f").join("\n") + "\n");
  gitIn(root, "init", "-q");
  gitIn(root, "add", "a.txt", "f.txt");
  gitIn(root, "commit", "-q", "-m", "A");
  const headA = gitIn(root, "rev-parse", "HEAD");
  await writeFile(join(root, "a.txt"), replaceLine(a, 3, "B-CHANGED-3").join("\n") + "\n");
  gitIn(root, "commit", "-q", "-a", "-m", "B");
  const headB = gitIn(root, "rev-parse", "HEAD");
  await writeFile(join(root, "f.txt"), replaceLine(lines20("f"), 9, "DIRTY-AT-START").join("\n") + "\n");
  if (opts.snapshot !== false) {
    const r = spawnSync(process.execPath, [cliPath, "snapshot", root], { encoding: "utf8" });
    assert.equal(r.status, 0, r.stdout + r.stderr);
  }
  // the fix phase
  const afterB = replaceLine(replaceLine(a, 3, "B-CHANGED-3"), 5, "FIX-5");
  await writeFile(join(root, "a.txt"), afterB.join("\n") + "\n");
  gitIn(root, "commit", "-q", "-m", "fix 5", "--", "a.txt");
  await writeFile(join(root, "a.txt"), replaceLine(afterB, 8, "FIX-8").join("\n") + "\n");
  if (opts.snapshot !== false) {
    const r = spawnSync(process.execPath, [cliPath, "snapshot", root], { encoding: "utf8" });
    assert.equal(r.status, 0, r.stdout + r.stderr);
  }
  await writeFile(join(dir, "retro-history.json"), JSON.stringify([histEntry(1, headA)]));
  await writeBoard(dir, [
    aThread("qa", "fixed-in-sprint-5", "a.txt", 5),
    aThread("qa", "fixed-in-sprint-8", "a.txt", 8),
    aThread("qa", "untouched-9", "a.txt", 9),
    aThread("qa", "changed-between-sprints-3", "a.txt", 3),
    aThread("qa", "dirty-at-start-2", "f.txt", 2),
  ]);
  return { root, dir, personas, headA, headB };
}

test("yield baseline: the sprint's own fix edits do not make a finding churned; changes before the sprint and dirty-at-start files do", async () => {
  const { dir, personas, headB } = await sprintRepo();
  const start = JSON.parse(await readFile(join(dir, "sprint-start.json"), "utf8"));
  assert.equal(start.head, headB);
  assert.deepEqual(Object.keys(start.files), ["f.txt"]);
  await processRetro(dir, personas);
  const e = await lastEntry(dir);
  assert.equal(e.yield.baseline, "sprint-start");
  assert.equal(e.yield.accepted, 5);
  assert.equal(e.yield.acceptedChurned, 2, JSON.stringify(e.yield));
  assert.equal(e.yield.acceptedUnchanged, 3, JSON.stringify(e.yield));
  const md = await retroMd(dir);
  assert.match(md, /accepted this sprint: 5 \(2 in churned code, 3 in unchanged code\)/);
  assert.match(md, /unchanged-code findings: qa:fixed-in-sprint-5, qa:fixed-in-sprint-8, qa:untouched-9(?!\w)/);
  assert.match(md, /baseline: the tree when the sprint started \([0-9a-f]{8}\)/);
  assert.match(md, /already modified or untracked then counts as churned as a whole file/);
  assert.ok(!md.includes("the churned number may include"), md);
});

test("yield baseline: without sprint-start.json it falls back to the current tree and says so", async () => {
  const { dir, personas } = await sprintRepo();
  await rm(join(dir, "sprint-start.json"));
  await processRetro(dir, personas);
  const e = await lastEntry(dir);
  assert.equal(e.yield.baseline, "current-tree");
  // the old behaviour: the fix edits at lines 5 and 8 count (and so does line 3), f.txt line 2 is outside the dirty hunk
  assert.equal(e.yield.acceptedUnchanged, 2, JSON.stringify(e.yield));
  assert.equal(e.yield.acceptedChurned, 3);
  const md = await retroMd(dir);
  assert.match(md, /baseline: the current tree \(no \.reviews\/sprint-start\.json\), so the churned number may include this sprint's own edits/);
  assert.ok(!md.includes("the tree when the sprint started"), md);
});

test("yield baseline: a change of baseline between two sprints is flagged rather than silently compared", async () => {
  const { dir, personas, headA } = await sprintRepo();
  await writeFile(join(dir, "retro-history.json"), JSON.stringify([histEntry(1, headA, yieldOf(1, 1))])); // an old entry: no baseline field
  await processRetro(dir, personas);
  assert.match(await retroMd(dir), /change since the previous sprint: accepted 2 -> 5 \(\+3\), unchanged 1 -> 3 \(\+2\) \(the two sprints used different baselines/);
});

test("snapshot: the first one writes sprint-start.json and a later one never overwrites it", async () => {
  const { root, dir } = await sprintRepo({ snapshot: false });
  const run = () => spawnSync(process.execPath, [cliPath, "snapshot", root], { encoding: "utf8" });
  const first = run();
  assert.equal(first.status, 0, first.stdout + first.stderr);
  assert.match(first.stdout, /also saved to \.reviews\/sprint-start\.json/);
  const start = await readFile(join(dir, "sprint-start.json"), "utf8");
  const snap1 = await readFile(join(dir, "snapshot.json"), "utf8");
  const parsed = JSON.parse(start);
  assert.match(parsed.head, /^[0-9a-f]{40}$/);
  assert.match(parsed.files["f.txt"], /^[0-9a-f]{40}$/, "the content hash is kept");
  // the fix phase changes the tree; the re-taken snapshot follows it, the sprint-start record does not
  await writeFile(join(root, "a.txt"), "changed after the sprint started\n");
  gitIn(root, "commit", "-q", "-a", "-m", "fix");
  const second = run();
  assert.equal(second.status, 0, second.stdout + second.stderr);
  assert.match(second.stdout, /sprint-start\.json already exists/);
  assert.equal(await readFile(join(dir, "sprint-start.json"), "utf8"), start);
  assert.notEqual(await readFile(join(dir, "snapshot.json"), "utf8"), snap1);
});

// ---- unruled findings count against the sprint ----

test("unruled: findings with no ruling and no fix, disputed ones included, are counted, the canary is not", async () => {
  const { dir, personas } = await setupTracked();
  const board = JSON.parse(await readFile(join(dir, "board.json"), "utf8"));
  board.threads.push({ id: "qa:D", persona: "qa", finding: finding("D"), replies: [], state: "disputed-unruled" });
  await writeFile(join(dir, "board.json"), JSON.stringify(board));
  await plantCanaryOnBoard(dir, []); // an unruled canary thread must not count
  const m = await computeMetrics(dir);
  assert.equal(m.total.unruled, 2); // qa:B (agreed, no ruling) and qa:D (disputed-unruled)
  const r = await processRetro(dir, personas);
  assert.equal(r.trend.entry.totals.unruled, 2);
  assert.match(await readFile(r.mdPath, "utf8"), /2 findings ended the sprint with no decision/);
  assert.equal(JSON.parse(await readFile(r.metricsPath, "utf8")).total.unruled, 2);
  // every thread decided: no sentence
  const b2 = JSON.parse(await readFile(join(dir, "board.json"), "utf8"));
  for (const t of b2.threads) if (!t.ruling && !t.fix) t.ruling = { target: t.id, ruling: "defer", reason: "r" };
  await writeFile(join(dir, "board.json"), JSON.stringify(b2));
  const r2 = await processRetro(dir, personas);
  assert.equal(r2.trend.entry.totals.unruled, 0);
  assert.ok(!(await readFile(r2.mdPath, "utf8")).includes("ended the sprint with no decision"));
});

test("unruled: lower is better, labelled in the trend, and an old entry without the field compares as n/a", async () => {
  const mk = (unruled?: number): any => entryOf({ findings: 5, ...(unruled === undefined ? {} : { unruled }) } as any);
  const line = (a: any, b: any) => describeTrend(a, b).find((x) => x.startsWith("unruled ")) ?? "";
  assert.equal(line(mk(3), mk(0)), "unruled 3 -> 0 better");
  assert.equal(line(mk(0), mk(2)), "unruled 0 -> 2 worse");
  assert.equal(line(mk(2), mk(2)), "unruled 2 -> 2 same");
  assert.equal(line(mk(), mk(1)), "unruled n/a -> 1 n/a");
  assert.equal(line(mk(1), mk()), "unruled 1 -> n/a n/a");
  // a whole retro run over an old history file on disk
  const { dir, personas } = await setupTracked();
  await writeFile(join(dir, "retro-history.json"), JSON.stringify([{ at: "t", head: null, boardHash: "o", totals: { findings: 3, accept: 1 }, canary: null }]));
  const r = await processRetro(dir, personas);
  assert.ok(r.trend.lines.includes("unruled n/a -> 1 n/a"), r.trend.lines.join("\n"));
});
