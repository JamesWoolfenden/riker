import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, mkdir, writeFile, readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { computeMetrics, processRetro, validateProposals } from "../src/retro.ts";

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
