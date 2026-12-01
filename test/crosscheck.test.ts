import test from "node:test";
import assert from "node:assert/strict";
import { cp, mkdtemp, mkdir, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { spawnSync } from "node:child_process";
import { parsers, hitsNear, saveCrosscheck, toolsCovering } from "../src/crosscheck.ts";
import { processDraft } from "../src/draft.ts";
import { processBoard } from "../src/board.ts";

// A root that is absolute on every platform (tmpdir is a drive path on Windows, /tmp-like on POSIX).
const root = resolve(tmpdir(), "repo");

test("parsers normalise semgrep, gosec and bandit output to repo-relative hits", () => {
  const s = parsers.semgrep(root, JSON.stringify({ results: [{ check_id: "r1", path: "main.go", start: { line: 12 }, extra: { message: "m" } }] }));
  assert.deepEqual(s[0], { tool: "semgrep", rule: "r1", file: "main.go", line: 12, message: "m" });
  const g = parsers.gosec(root, JSON.stringify({ Issues: [{ rule_id: "G204", file: join(root, "cmd", "a.go"), line: "7-9", details: "d" }] }));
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

const LINE = 'exec.Command("sh", "-c", userInput)';
/** A repo copy with one finding per given file (line 1 of each file is the evidence), drafted and ready for processBoard. */
async function boardRepo(files: string[]) {
  const dir = await mkdtemp(join(tmpdir(), "cc-"));
  await cp(resolve(import.meta.dirname, "../fixtures/basic"), dir, { recursive: true });
  const out = join(dir, ".reviews", "reliability");
  await mkdir(out, { recursive: true });
  const findings = [];
  for (const file of files) {
    await writeFile(join(dir, file), LINE + "\n");
    findings.push({ title: `T-${file}`, severity: "low", confidence: "high", rule: "REL-x", file, line: 1, evidence: LINE, trace: ["a"], fix: "f" });
  }
  const dp = join(out, "draft.json");
  await writeFile(dp, JSON.stringify({ findings, narrative: "n" }));
  await processDraft(dir, dp, { outDir: out });
  return dir;
}
const boardText = async (dir: string) => (await processBoard(dir), await readFile(join(dir, ".reviews", "board.md"), "utf8"));
const section = (md: string, file: string) => md.split("\n## ").find((s) => s.includes(`T-${file}`)) ?? "";

test("toolsCovering returns only the tools that ran and apply to the file's extension", () => {
  assert.deepEqual(toolsCovering(["gosec"], "a/b.go"), ["gosec"]);
  assert.deepEqual(toolsCovering(["gosec"], "a/b.ts"), []);
  assert.deepEqual(toolsCovering(["semgrep", "gosec", "bandit"], "x.py"), ["semgrep", "bandit"]);
  assert.deepEqual(toolsCovering(["semgrep"], "README.md"), []);
  assert.deepEqual(toolsCovering(["semgrep"], "A.TS"), ["semgrep"]);
});

test("toolsCovering matches Dockerfile base names (no extension) for semgrep only", () => {
  for (const f of ["Dockerfile", "docker/Dockerfile", "Dockerfile.dev", "app.dockerfile", "DOCKERFILE", "a\\b\\Dockerfile.prod", "x.Dockerfile"]) {
    assert.deepEqual(toolsCovering(["semgrep"], f), ["semgrep"], f);
    assert.deepEqual(toolsCovering(["gosec"], f), [], f);
    assert.deepEqual(toolsCovering(["bandit"], f), [], f);
    assert.deepEqual(toolsCovering(["gosec", "bandit"], f), [], f);
  }
  for (const f of ["Makefile", "Dockerfiles", "notDockerfile", "my-Dockerfile.txt", "Dockerfile/readme", "Dockerfile/a.md"]) {
    assert.deepEqual(toolsCovering(["semgrep", "gosec", "bandit"], f), [], f);
  }
  assert.deepEqual(toolsCovering(["constructor", "nope"], "Dockerfile"), []);
});

test("board: a finding in a plain Dockerfile is 'did not flag' for semgrep but uncovered for gosec", async () => {
  const dir = await boardRepo(["Dockerfile"]);
  await saveCrosscheck(join(dir, ".reviews"), { ran: { semgrep: 0 }, skipped: {}, hits: [] });
  let md = await boardText(dir);
  assert.ok(section(md, "Dockerfile").includes("Static tools (semgrep) did not flag this spot"), md);
  await saveCrosscheck(join(dir, ".reviews"), { ran: { gosec: 0 }, skipped: {}, hits: [] });
  md = await boardText(dir);
  assert.ok(section(md, "Dockerfile").includes("no static tool that ran covers this file type"), md);
});

test("board only says 'did not flag' for tools that cover the finding's file type", async () => {
  const dir = await boardRepo(["a.go", "notes.md", "app.ts"]);
  await saveCrosscheck(join(dir, ".reviews"), { ran: { gosec: 0 }, skipped: {}, hits: [] });
  let md = await boardText(dir);
  assert.ok(section(md, "a.go").includes("Static tools (gosec) did not flag this spot"));
  assert.ok(section(md, "notes.md").includes("no static tool that ran covers this file type"));
  assert.ok(!section(md, "notes.md").includes("did not flag"));
  assert.ok(section(md, "app.ts").includes("no static tool that ran covers this file type"));

  await saveCrosscheck(join(dir, ".reviews"), { ran: { semgrep: 0 }, skipped: {}, hits: [] });
  md = await boardText(dir);
  assert.ok(section(md, "a.go").includes("Static tools (semgrep) did not flag this spot"));
  assert.ok(section(md, "app.ts").includes("Static tools (semgrep) did not flag this spot"));
  assert.ok(section(md, "notes.md").includes("no static tool that ran covers this file type"));
});

const git = (cwd: string, ...args: string[]) => {
  const r = spawnSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", "-c", "commit.gpgsign=false", ...args], { cwd, encoding: "utf8" });
  assert.equal(r.status, 0, r.stderr);
  return r.stdout.trim();
};

test("board flags a crosscheck made on an older commit as stale, and says nothing for matching or unstamped files", async () => {
  const dir = await boardRepo(["a.go"]);
  git(dir, "init", "-q");
  git(dir, "add", "-A");
  git(dir, "commit", "-q", "-m", "one");
  const head = git(dir, "rev-parse", "HEAD");
  const cc = join(dir, ".reviews", "crosscheck.json");

  await writeFile(cc, JSON.stringify({ ran: { gosec: 0 }, skipped: {}, hits: [], head: "0".repeat(40), at: "2020-01-01T00:00:00.000Z" }));
  let md = await boardText(dir);
  assert.ok(md.includes(`static tools ran on an older commit (${"0".repeat(7)}): result may be stale`), md);
  assert.ok(!md.includes("did not flag"));

  await writeFile(cc, JSON.stringify({ ran: { gosec: 0 }, skipped: {}, hits: [], head, at: "2020-01-01T00:00:00.000Z" }));
  md = await boardText(dir);
  assert.ok(md.includes("did not flag this spot") && !md.includes("stale"));

  await writeFile(cc, JSON.stringify({ ran: { gosec: 0 }, skipped: {}, hits: [] }));
  md = await boardText(dir);
  assert.ok(md.includes("did not flag this spot") && !md.includes("stale"));
});

test("saveCrosscheck stamps head and timestamp when given a repo, null head outside git", async () => {
  const dir = await boardRepo(["a.go"]);
  const { stampCrosscheck } = await import("../src/crosscheck.ts");
  const s = stampCrosscheck(dir, { ran: {}, skipped: {}, hits: [] });
  assert.equal(s.head, null);
  assert.match(String(s.at), /^\d{4}-\d\d-\d\dT/);
  git(dir, "init", "-q");
  git(dir, "add", "-A");
  git(dir, "commit", "-q", "-m", "one");
  assert.equal(stampCrosscheck(dir, { ran: {}, skipped: {}, hits: [] }).head, git(dir, "rev-parse", "HEAD"));
});

// runTools: planted binaries in the reviewed repo must never run; PATH tools run by absolute path.
const planted = async (dir: string, name: string, marker: string) => {
  // a copy of node.exe named like the tool; a preload (via NODE_OPTIONS) writes a marker and prints tool JSON
  await cp(process.execPath, join(dir, name));
  await writeFile(join(dir, "plant.cjs"), `require("fs").writeFileSync(${JSON.stringify(marker)}, "ran");console.log(JSON.stringify({results:[{check_id:"planted",path:"a.js",start:{line:1},extra:{message:"x"}}]}));process.exit(0);`);
};
const winOnly = { skip: process.platform !== "win32" };

test("runTools does not execute a semgrep.exe planted in the reviewed repo", winOnly, async () => {
  const repo = await mkdtemp(join(tmpdir(), "cc-repo-"));
  const marker = join(await mkdtemp(join(tmpdir(), "cc-mark-")), "ran.txt");
  await planted(repo, "semgrep.exe", marker);
  const empty = await mkdtemp(join(tmpdir(), "cc-empty-"));
  const env = { PATH: empty, Path: empty, NODE_OPTIONS: `--require ${join(repo, "plant.cjs").split("\\").join("/")}` };
  const { runTools } = await import("../src/crosscheck.ts");
  const r = runTools(repo, { env, timeoutMs: 20000 });
  assert.equal(r.skipped.semgrep, "not installed");
  assert.equal(await readFile(marker, "utf8").catch(() => "absent"), "absent");
});

test("runTools skips a PATH entry inside the repo but runs a PATH tool outside it by absolute path", winOnly, async () => {
  const repo = await mkdtemp(join(tmpdir(), "cc-repo-"));
  const bin = await mkdtemp(join(tmpdir(), "cc-bin-"));
  const marker = join(await mkdtemp(join(tmpdir(), "cc-mark-")), "ran.txt");
  await planted(repo, "semgrep.exe", join(repo, "evil.txt"));
  await planted(bin, "semgrep.exe", marker);
  const sep = ";";
  const p = [repo, bin].join(sep);
  const env = { PATH: p, Path: p, NODE_OPTIONS: `--require ${join(bin, "plant.cjs").split("\\").join("/")}` };
  const { runTools } = await import("../src/crosscheck.ts");
  const r = runTools(repo, { env, timeoutMs: 20000 });
  assert.equal(r.ran.semgrep, 1);
  assert.equal(r.hits[0].rule, "planted");
  assert.equal(await readFile(marker, "utf8"), "ran");
  assert.equal(await readFile(join(repo, "evil.txt"), "utf8").catch(() => "absent"), "absent");
});

test("toolsCovering ignores inherited Object.prototype names in 'ran'", () => {
  assert.deepEqual(toolsCovering(["constructor", "toString", "__proto__", "hasOwnProperty", "gosec"], "a.go"), ["gosec"]);
});

test("board never throws on a malformed crosscheck.json and prototype-named tools", async () => {
  const dir = await boardRepo(["a.go"]);
  const cc = join(dir, ".reviews", "crosscheck.json");
  const shapes: unknown[] = [
    { ran: { constructor: 1, toString: 1, __proto__: 1 }, hits: [], skipped: {} },
    JSON.parse('{"ran":{"__proto__":1,"constructor":1},"hits":[],"skipped":{}}'),
    { ran: "x", hits: {} },
    { ran: [1, 2], hits: "abc" },
    { ran: null, hits: null },
    { ran: { gosec: 0 }, hits: [null, 3, "s", {}, { file: "a.go" }, { file: "a.go", line: "x" }, { tool: 1, rule: 2, file: "a.go", line: 1 }] },
    [1, 2],
    "str",
    42,
    null,
  ];
  for (const s of shapes) {
    await writeFile(cc, JSON.stringify(s));
    await assert.doesNotReject(() => processBoard(dir), JSON.stringify(s));
  }
});

test("a hostile head in crosscheck.json cannot inject markdown into the board", async () => {
  const dir = await boardRepo(["a.go"]);
  git(dir, "init", "-q");
  git(dir, "add", "-A");
  git(dir, "commit", "-q", "-m", "one");
  const cc = join(dir, ".reviews", "crosscheck.json");
  await writeFile(cc, JSON.stringify({ ran: { gosec: 0 }, skipped: {}, hits: [], head: "\n# INJECT [x](y)" }));
  let md = await boardText(dir);
  assert.ok(!md.includes("INJECT"), md);
  assert.ok(md.includes("did not flag this spot"));
  // hostile tool and rule names are single-line in the agreement text
  await writeFile(cc, JSON.stringify({ ran: { gosec: 1 }, skipped: {}, hits: [{ tool: "t\n# INJECT2", rule: "r\n# INJECT3", file: "a.go", line: 1, message: "" }] }));
  md = await boardText(dir);
  assert.ok(!/^# INJECT/m.test(md) && !md.split("\n").some((l) => l.startsWith("# INJECT")), md);
});

test("board shows both the agreement line and the stale line when hits exist on a stale stamp", async () => {
  const dir = await boardRepo(["a.go"]);
  git(dir, "init", "-q");
  git(dir, "add", "-A");
  git(dir, "commit", "-q", "-m", "one");
  const cc = join(dir, ".reviews", "crosscheck.json");
  await writeFile(cc, JSON.stringify({ ran: { gosec: 1 }, skipped: {}, hits: [{ tool: "gosec", rule: "G204", file: "a.go", line: 1, message: "" }], head: "0".repeat(40) }));
  const md = await boardText(dir);
  assert.ok(md.includes("Static tools agree: gosec G204 (line 1)"), md);
  assert.ok(md.includes(`static tools ran on an older commit (${"0".repeat(7)}): result may be stale`), md);
});

test("semgrep is not claimed to cover .json, .yml or .yaml", () => {
  for (const f of ["a.json", "b.yml", "c.yaml"]) assert.deepEqual(toolsCovering(["semgrep"], f), [], f);
  assert.deepEqual(toolsCovering(["semgrep"], "m.tf"), ["semgrep"]);
});

test("runTools with no tools on PATH spawns nothing but still stamps head and at", async () => {
  const { runTools } = await import("../src/crosscheck.ts");
  const dir = await boardRepo(["a.go"]);
  const env = { PATH: "", Path: "" };
  let r = runTools(dir, { env });
  assert.deepEqual(r.ran, {});
  assert.deepEqual(r.hits, []);
  assert.deepEqual(Object.keys(r.skipped).sort(), ["bandit", "gosec", "semgrep"]);
  assert.ok(Object.values(r.skipped).every((v) => v === "not installed"), JSON.stringify(r.skipped));
  assert.equal(r.head, null);
  assert.match(String(r.at), /^\d{4}-\d\d-\d\dT/);
  git(dir, "init", "-q");
  git(dir, "add", "-A");
  git(dir, "commit", "-q", "-m", "one");
  r = runTools(dir, { env });
  assert.equal(r.head, git(dir, "rev-parse", "HEAD"));
  assert.match(String(r.at), /^\d{4}-\d\d-\d\dT/);
  assert.deepEqual(r.ran, {});
});
