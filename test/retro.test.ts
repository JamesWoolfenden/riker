import test, { after } from "node:test";
import assert from "node:assert/strict";
import { mkdir, writeFile, readFile, readdir, rm, access } from "node:fs/promises";
import { cleanupTmp, mkdtemp } from "./helpers/tmp.ts";

after(cleanupTmp);
import { tmpdir } from "node:os";
import { join } from "node:path";
import { computeMetrics, describeTrend, processRetro as processRetroRaw, validateProposals } from "../src/retro.ts";

// every retro run must report its trend, so a missing trend fails at this assertion rather than as a TypeError in a later test
const processRetro = async (dir: string, personas: string): Promise<any> => {
  const r: any = await processRetroRaw(dir, personas);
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
  assert.deepEqual(Object.keys(written).sort(), ["personas", "threads", "total"]);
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
    findings: 3, accept: 1, reject: 1, defer: 0, uncorroborated: 0, agreed: 1, challenges: 1, repliesWritten: 1,
    rejectedPosts: 1, goneAnchors: 1, relocatedAnchors: 1, fixesVerified: 1, fixesUnverified: 0, reopened: 0,
  });
  assert.equal(e.canary, null);
  assert.ok(r.trend.lines.some((l: string) => l.includes("first recorded sprint")), r.trend.lines.join("\n"));
  assert.match(await readFile(r.mdPath, "utf8"), /first recorded sprint/);
});

test("trend: a second, different board is appended with a delta labelled better, worse, same and n/a", async () => {
  const { dir, personas } = await setupTracked();
  await processRetro(dir, personas);
  const board = JSON.parse(await readFile(join(dir, "board.json"), "utf8"));
  const qaA = board.threads[0];
  qaA.replies.push(reply("ba", "challenge", "qa:A"), reply("ba", "challenge", "qa:A"));
  board.threads[1].state = "uncorroborated";
  board.threads.push({ id: "qa:D", persona: "qa", finding: finding("D"), replies: [], state: "uncorroborated" });
  board.rejected.push({ author: "qa", index: 1, errors: ["e"] });
  board.threads[2].state = "fixed-unverified";
  await writeFile(join(dir, "board.json"), JSON.stringify(board));
  const r = await processRetro(dir, personas);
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
  await processRetro(dir, personas);
  const board = JSON.parse(await readFile(join(dir, "board.json"), "utf8"));
  board.threads[0].replies.push(reply("ba", "challenge", "qa:A"));
  await writeFile(join(dir, "board.json"), JSON.stringify(board));
  await processRetro(dir, personas);
  const again = await processRetro(dir, personas);
  assert.equal(JSON.parse(await readFile(join(dir, "retro-history.json"), "utf8")).length, 2);
  assert.ok(again.trend.lines.includes("challenges 1/3 (33%) -> 2/3 (67%) better"), again.trend.lines.join("\n"));
});

test("trend: canary caught after missed is better and the reverse is worse", async () => {
  const { dir, personas } = await setupTracked();
  await plantCanaryOnBoard(dir, [], { target: "mnt:Z", ruling: "accept", reason: "r" });
  await processRetro(dir, personas);
  const board = JSON.parse(await readFile(join(dir, "board.json"), "utf8"));
  board.threads.find((t: any) => t.id === "mnt:Z").ruling.ruling = "reject";
  await writeFile(join(dir, "board.json"), JSON.stringify(board));
  const r = await processRetro(dir, personas);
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
