import test, { after } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, mkdir, writeFile, cp, readdir, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { spawnSync } from "node:child_process";

const root = resolve(import.meta.dirname, "..");

test("retro defaults to the personas directory of the clone it runs from, wherever that is", async () => {
  const copy = await mkdtemp(join(tmpdir(), "riker-copy-"));
  after(() => rm(copy, { recursive: true, force: true }));
  await cp(join(root, "src"), join(copy, "src"), { recursive: true });
  await cp(join(root, "claude-skills"), join(copy, "claude-skills"), { recursive: true });
  // a persona prompt that exists only in the copy
  await writeFile(join(copy, "claude-skills", "sprint-review", "personas", "copyonly.md"), "# copy only\n");

  const repo = await mkdtemp(join(tmpdir(), "riker-repo-"));
  after(() => rm(repo, { recursive: true, force: true }));
  await mkdir(join(repo, ".reviews", "retro"), { recursive: true });
  await writeFile(join(repo, ".reviews", "board.json"), JSON.stringify({ threads: [] }));
  await writeFile(join(repo, ".reviews", "retro", "proposals.json"), JSON.stringify({ proposals: [
    { persona: "developer", file: "copyonly.md", change: "Only the copy has this file.", evidence: ["total.goneAnchors"] },
  ] }));

  const r = spawnSync(process.execPath, [join(copy, "src", "cli.ts"), "retro", repo], { encoding: "utf8" });
  assert.equal(r.status, 0, r.stdout + r.stderr);
  assert.match(r.stdout, /1 proposal\(s\) accepted, 0 rejected/);
});

async function walk(dir: string): Promise<string[]> {
  const out: string[] = [];
  for (const e of await readdir(dir, { withFileTypes: true })) {
    const p = join(dir, e.name);
    if (e.isDirectory()) out.push(...(await walk(p)));
    else out.push(p);
  }
  return out;
}

const hardCoded = /(?:[a-z]:|\/mnt\/[a-z]|\/[a-z]|~)?[\\/]+code[\\/]+riker/i;

test("the hard-coded location pattern catches every spelling of the clone path", () => {
  const forms = [
    "C:/code/riker", "C:\\code\\riker", "C:\\\\code\\\\riker", "C:\\code/riker", "C:/code\\riker",
    "/c/code/riker", "/mnt/c/code/riker", "~/code/riker", "D:/code/riker/src", "d:\\code\\riker",
  ];
  for (const f of forms) assert.match(f, hardCoded, f);
  for (const ok of ["<riker>/src/cli.ts", "<clone>/claude-skills", "C:/code/other", "see the riker clone"]) {
    assert.doesNotMatch(ok, hardCoded, ok);
  }
});

test("no skill, persona, source, doc or package file hard-codes the clone location", async () => {
  // The two test files that deliberately contain the pattern are left out; everything else is scanned.
  const skip = new Set(["readme.test.ts", "paths.test.ts"]);
  const dirs = ["claude-skills", "src", "docs", "agents", "skills", "test"];
  const files = [join(root, "README.md"), join(root, "package.json")];
  for (const d of dirs) {
    try { files.push(...(await walk(join(root, d)))); } catch { /* directory absent */ }
  }
  const bad: string[] = [];
  for (const f of files) {
    if (skip.has(f.split(/[\\/]/).pop()!)) continue;
    const t = await readFile(f, "utf8");
    if (hardCoded.test(t)) bad.push(f);
  }
  assert.deepEqual(bad, []);
});

test("every SKILL.md that uses <riker> says how to resolve it", async () => {
  const skills = (await walk(join(root, "claude-skills"))).filter((f) => f.endsWith("SKILL.md"));
  assert.ok(skills.length >= 6);
  const bad: string[] = [];
  for (const f of skills) {
    const t = await readFile(f, "utf8");
    if (t.includes("<riker>") && !t.includes("RIKER_HOME")) bad.push(f);
  }
  assert.deepEqual(bad, []);
});

test("every SKILL.md that runs the validator uses <riker>, not a bare relative path", async () => {
  const skills = (await walk(join(root, "claude-skills"))).filter((f) => f.endsWith("SKILL.md"));
  const bad: string[] = [];
  for (const f of skills) {
    const t = await readFile(f, "utf8");
    if (/node \S*src\/cli\.ts/.test(t) && !t.includes("<riker>/src/cli.ts")) bad.push(f);
  }
  assert.deepEqual(bad, []);
});
