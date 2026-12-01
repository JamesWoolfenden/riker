import test, { after } from "node:test";
import assert from "node:assert/strict";
import { readFile, readdir, symlink, writeFile, mkdir } from "node:fs/promises";
import { cleanupTmp, mkdtemp } from "./helpers/tmp.ts";

after(cleanupTmp);
import { tmpdir } from "node:os";
import { join } from "node:path";
import { FindingStore } from "../src/store.ts";
import type { Finding } from "../src/schema.ts";

const f = (over: Partial<Finding> = {}): Finding => ({
  title: "t", severity: "high", confidence: "high", cwe: "CWE-78",
  file: "main.go", line: 12, evidence: "e", trace: ["a"], fix: "x", ...over,
});
const tmp = () => mkdtemp(join(tmpdir(), "gsa-"));

test("add dedupes on file+line+cwe", async () => {
  const s = new FindingStore(await tmp());
  assert.deepEqual(s.add(f()), { added: true });
  assert.deepEqual(s.add(f({ title: "other wording" })), { added: false });
  assert.equal(s.findings.length, 1);
});

test("same file and line with a different CWE is kept", async () => {
  const s = new FindingStore(await tmp());
  s.add(f());
  assert.deepEqual(s.add(f({ cwe: "CWE-89" })), { added: true });
  assert.equal(s.findings.length, 2);
});

test("writeJson creates .security-review/findings.json with findings and narrative", async () => {
  const root = await tmp();
  const s = new FindingStore(root);
  s.add(f());
  s.setNarrative("covered main.go");
  const p = await s.writeJson();
  assert.equal(p, join(root, ".security-review", "findings.json"));
  const parsed = JSON.parse(await readFile(p, "utf8"));
  assert.deepEqual(parsed, { findings: [f()], narrative: "covered main.go" });
});

test("writeJson with no findings writes an empty list", async () => {
  const root = await tmp();
  const p = await new FindingStore(root).writeJson();
  assert.deepEqual(JSON.parse(await readFile(p, "utf8")), { findings: [], narrative: "" });
});

async function linkOrSkip(t: { skip: (m?: string) => void }, target: string, path: string, type?: "dir" | "file" | "junction"): Promise<boolean> {
  try {
    await symlink(target, path, type);
    return true;
  } catch (e) {
    t.skip(`cannot create link: ${(e as Error).message}`);
    return false;
  }
}

test("writeJson and writeReport refuse an output directory that is a symlink out of the repo", async (t) => {
  const root = await tmp();
  const outside = await tmp();
  if (!(await linkOrSkip(t, outside, join(root, ".security-review"), "junction"))) return;
  const s = new FindingStore(root);
  s.add(f());
  await assert.rejects(s.writeJson(), /symlink|junction|outside/i);
  await assert.rejects(s.writeReport(), /symlink|junction|outside/i);
  assert.deepEqual(await readdir(outside), []);
});

test("writeJson refuses a findings.json that is a symlink to a file outside the repo", async (t) => {
  const root = await tmp();
  const outside = await tmp();
  const victim = join(outside, "victim.txt");
  await writeFile(victim, "original");
  await mkdir(join(root, ".security-review"));
  if (!(await linkOrSkip(t, victim, join(root, ".security-review", "findings.json"), "file"))) return;
  const s = new FindingStore(root);
  await assert.rejects(s.writeJson(), /symlink|junction/i);
  assert.equal(await readFile(victim, "utf8"), "original");
});

test("an output directory whose real path is outside the repo root is refused", async () => {
  const root = await tmp();
  const outside = await tmp();
  const s = new FindingStore(root, join(outside, "out"));
  await assert.rejects(s.writeJson(), /outside/i);
  assert.deepEqual(await readdir(outside), []);
});
