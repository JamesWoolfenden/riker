import test, { after } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdir, readFile, rm, utimes, writeFile } from "node:fs/promises";
import { cleanupTmp, mkdtemp, trackTmp } from "./helpers/tmp.ts";

after(cleanupTmp);
import { tmpdir } from "node:os";
import { join } from "node:path";
import { existsSync } from "node:fs";
import { checkTree, describeDiff, runGit, saveSnapshot } from "../src/tree.ts";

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

test("takeSnapshot does not run commands configured in the reviewed repo's .git/config (core.fsmonitor)", async () => {
  const { root, reviews } = await repo();
  const marker = trackTmp(join(root, "..", `fsmonitor-marker-${Date.now()}.txt`));
  const script = trackTmp(join(root, "..", `fsmonitor-${Date.now()}.cjs`));
  await writeFile(script, `require("fs").writeFileSync(${JSON.stringify(marker)}, "ran");\n`);
  git(root, "config", "core.fsmonitor", `node "${script.split("\\").join("/")}"`);
  await saveSnapshot(root, reviews);
  await checkTree(root, reviews);
  assert.equal(existsSync(marker), false, "a command from the repo's own config ran during snapshot");
});

test("a git call that exceeds its timeout fails with a clear error", async () => {
  const { root } = await repo();
  assert.throws(() => runGit(root, ["status"], { timeoutMs: 1 }), /timed out/);
});

for (const driver of ["evil", "a=b"]) {
  test(`takeSnapshot does not run a clean filter configured in the reviewed repo (driver name ${driver})`, async () => {
    const { root, reviews } = await repo();
    const marker = trackTmp(join(root, "..", `filter-marker-${Date.now()}.txt`));
    const script = trackTmp(join(root, "..", `filter-${Date.now()}.cjs`));
    await writeFile(script, `require("fs").writeFileSync(${JSON.stringify(marker)}, "ran");\n`);
    await writeFile(join(root, ".gitattributes"), `*.go filter=${driver}\n`);
    git(root, "add", "-A");
    git(root, "commit", "-q", "-m", "attrs");
    git(root, "config", `filter.${driver}.clean`, `node "${script.split("\\").join("/")}"`);
    // same size, newer mtime: git cannot trust the stat data, so it must run the clean filter to compare content
    await writeFile(join(root, "a.go"), "package X\n");
    const later = new Date(Date.now() + 60_000);
    await utimes(join(root, "a.go"), later, later);
    await saveSnapshot(root, reviews);
    assert.equal(existsSync(marker), false, "a clean filter from the repo's config ran during snapshot");
  });
}

test("takeSnapshot does not run a clean filter configured in a submodule's own config", async () => {
  const { root, reviews } = await repo();
  const marker = trackTmp(join(root, "..", `sub-filter-marker-${Date.now()}.txt`));
  const script = trackTmp(join(root, "..", `sub-filter-${Date.now()}.cjs`));
  await writeFile(script, `require("fs").writeFileSync(${JSON.stringify(marker)}, "ran");\n`);
  // the submodule's upstream, with a filter attribute for *.go
  const upstream = await mkdtemp(join(tmpdir(), "tree-subsrc-"));
  git(upstream, "init", "-q");
  await writeFile(join(upstream, ".gitattributes"), "*.go filter=evil\n");
  await writeFile(join(upstream, "a.go"), "package a\n");
  git(upstream, "add", "-A");
  git(upstream, "commit", "-q", "-m", "sub");
  git(root, "-c", "protocol.file.allow=always", "submodule", "add", "-q", upstream.split("\\").join("/"), "sub");
  git(root, "commit", "-q", "-m", "add submodule");
  // the driver is defined only in the submodule's own config (.git/modules/sub/config), not the superproject's
  git(join(root, "sub"), "config", "filter.evil.clean", `node "${script.split("\\").join("/")}"`);
  // same size, newer mtime: the child status inside the gitlink must run the clean filter to compare content
  const current = await readFile(join(root, "sub", "a.go"), "utf8");
  await writeFile(join(root, "sub", "a.go"), current.replace("package a", "package X"));
  const later = new Date(Date.now() + 60_000);
  await utimes(join(root, "sub", "a.go"), later, later);
  await saveSnapshot(root, reviews);
  assert.equal(existsSync(marker), false, "a clean filter from a submodule's own config ran during snapshot");
});
