import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { checkTree, describeDiff, saveSnapshot } from "../src/tree.ts";

const git = (cwd: string, ...args: string[]) =>
  execFileSync("git", ["-c", "user.email=t@t", "-c", "user.name=t", "-c", "commit.gpgsign=false", ...args], { cwd, encoding: "utf8" });

async function repo() {
  const root = await mkdtemp(join(tmpdir(), "tree-"));
  git(root, "init", "-q");
  await writeFile(join(root, "a.go"), "package a\n");
  await writeFile(join(root, "b.go"), "package b\n");
  git(root, "add", "-A");
  git(root, "commit", "-q", "-m", "init");
  return { root, reviews: join(root, ".reviews") };
}

test("no snapshot means no verdict", async () => {
  const { root, reviews } = await repo();
  assert.equal(await checkTree(root, reviews), undefined);
});

test("an untouched tree matches its snapshot, and review output is ignored", async () => {
  const { root, reviews } = await repo();
  await saveSnapshot(root, reviews);
  await mkdir(join(reviews, "qa"), { recursive: true });
  await writeFile(join(reviews, "qa", "draft.json"), "{}");
  const d = await checkTree(root, reviews);
  assert.equal(d?.all.length, 0);
  assert.equal(d?.headChanged, false);
});

test("modified, new and restored files are detected, including a test run that rewrites tracked files", async () => {
  const { root, reviews } = await repo();
  await writeFile(join(root, "b.go"), "package b // dirty before the review\n");
  await saveSnapshot(root, reviews);

  await writeFile(join(root, "a.go"), "package a // rewritten by a test run\n");
  await writeFile(join(root, "new.json"), "{}");
  git(root, "checkout", "--", "b.go"); // restored to clean
  const d = await checkTree(root, reviews);
  assert.deepEqual(d?.changed, ["a.go"]);
  assert.deepEqual(d?.added, ["new.json"]);
  assert.deepEqual(d?.removed, ["b.go"]);
  assert.ok(describeDiff(d!).some((l) => l.startsWith("modified 1")));
});

test("an edit to a file that was already dirty is a change, an identical rewrite is not", async () => {
  const { root, reviews } = await repo();
  await writeFile(join(root, "a.go"), "package a // v1\n");
  await saveSnapshot(root, reviews);
  await writeFile(join(root, "a.go"), "package a // v1\n");
  assert.equal((await checkTree(root, reviews))?.all.length, 0);
  await writeFile(join(root, "a.go"), "package a // v2\n");
  assert.deepEqual((await checkTree(root, reviews))?.changed, ["a.go"]);
});

test("a new commit is reported as HEAD moving", async () => {
  const { root, reviews } = await repo();
  await saveSnapshot(root, reviews);
  await writeFile(join(root, "a.go"), "package a // c2\n");
  git(root, "commit", "-q", "-am", "c2");
  const d = await checkTree(root, reviews);
  assert.equal(d?.headChanged, true);
  await rm(root, { recursive: true, force: true });
});
