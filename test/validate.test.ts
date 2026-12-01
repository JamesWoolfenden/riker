import test, { after } from "node:test";
import assert from "node:assert/strict";
import { resolve, join } from "node:path";
import { writeFile } from "node:fs/promises";
import { cleanupTmp, mkdtemp } from "./helpers/tmp.ts";

after(cleanupTmp);
import { tmpdir } from "node:os";
import { validateFinding } from "../src/validate.ts";

const root = resolve(import.meta.dirname, "../fixtures/basic");
const good = {
  title: "Command injection via sh -c",
  severity: "high",
  confidence: "high",
  cwe: "CWE-78",
  file: "main.go",
  line: 12,
  evidence: 'exec.Command("sh", "-c", userInput)',
  trace: ["run(userInput) receives caller data", "passed to sh -c"],
  fix: "Avoid the shell; pass args separately and validate input.",
};

test("accepts a valid finding whose evidence is on the stated line", async () => {
  const r = await validateFinding(good, root);
  assert.equal(r.ok, true);
});

test("rejects a missing file field, naming the field", async () => {
  const { file: _f, ...rest } = good;
  const r = await validateFinding(rest, root);
  assert.equal(r.ok, false);
  assert.ok(!r.ok && r.errors.some((e) => e.includes("file")));
});

test("rejects cwe without the CWE- prefix", async () => {
  const r = await validateFinding({ ...good, cwe: "79" }, root);
  assert.equal(r.ok, false);
  assert.ok(!r.ok && r.errors.some((e) => e.includes("cwe")));
});

test("rejects a file that does not exist", async () => {
  const r = await validateFinding({ ...good, file: "nope.go" }, root);
  assert.equal(r.ok, false);
  assert.ok(!r.ok && r.errors.some((e) => e.includes("nope.go")));
});

test("rejects a line beyond the end of the file", async () => {
  const r = await validateFinding({ ...good, line: 999 }, root);
  assert.equal(r.ok, false);
  assert.ok(!r.ok && r.errors.some((e) => e.includes("line")));
});

test("rejects evidence not present on the stated line", async () => {
  const r = await validateFinding({ ...good, line: 9 }, root);
  assert.equal(r.ok, false);
  assert.ok(!r.ok && r.errors.some((e) => e.includes("evidence")));
});

test("rejects a path that escapes the repo root without reading it", async () => {
  const r1 = await validateFinding({ ...good, file: "../outside.go" }, root);
  const r2 = await validateFinding({ ...good, file: resolve(root, "../../package.json") }, root);
  assert.equal(r1.ok, false);
  assert.equal(r2.ok, false);
  assert.ok(!r1.ok && r1.errors.some((e) => e.includes("outside")));
  assert.ok(!r2.ok && r2.errors.some((e) => e.includes("outside")));
});

test("accepts a valid finding in a CRLF file", async () => {
  const r = await validateFinding({ ...good, file: "crlf.go" }, root);
  assert.equal(r.ok, true);
});

test("accepts evidence differing only in whitespace", async () => {
  const r = await validateFinding({ ...good, evidence: '  exec.Command("sh",\t"-c",   userInput)  ' }, root);
  assert.equal(r.ok, true);
});

test("a file named ..foo.go is inside the repo; .., ../x, ..\\x and absolute paths are outside", async () => {
  const dir = await mkdtemp(join(tmpdir(), "dots-"));
  await writeFile(join(dir, "..foo.go"), 'exec.Command("sh")\n');
  const r = await validateFinding({ ...good, file: "..foo.go", line: 1, evidence: "exec.Command" }, dir);
  assert.ok(r.ok, JSON.stringify(r));
  for (const file of ["..", "../x.go", "..\\x.go", resolve(dir, "../x.go")]) {
    const bad = await validateFinding({ ...good, file, line: 1, evidence: "x" }, dir);
    assert.ok(!bad.ok && bad.errors.some((e) => e.includes("outside the repository")), file);
  }
});

// ---- real-path containment (symlink / junction escapes) ----
import { mkdir, symlink, realpath } from "node:fs/promises";
import { checkAnchor, resolveAnchor } from "../src/validate.ts";

const SECRET = "TOP-SECRET-DISTINCTIVE-LINE-9f3a";
async function linkRepo() {
  const base = await mkdtemp(join(tmpdir(), "realpath-"));
  const repo = join(base, "repo");
  const out = join(base, "outside");
  await mkdir(repo, { recursive: true });
  await mkdir(out, { recursive: true });
  await writeFile(join(out, "outside.txt"), `first\n${SECRET}\nthird\n`);
  await writeFile(join(repo, "in.txt"), "alpha\nbeta\n");
  await mkdir(join(repo, "sub"));
  await writeFile(join(repo, "sub", "deep.txt"), "deep line\n");
  await symlink(out, join(repo, "lnk"), "junction");
  await symlink(join(repo, "sub"), join(repo, "inlnk"), "junction");
  return { base, repo, out };
}

test("a junction inside the repo pointing outside is rejected as outside the repository and echoes nothing", async () => {
  const { repo } = await linkRepo();
  const outsideMsg = (f: string) => `file: "${f}" is outside the repository`;
  // wrong evidence would normally echo the line: it must not
  const a = await checkAnchor(repo, "", "lnk/outside.txt", 2, "nope");
  assert.deepEqual(a, [outsideMsg("lnk/outside.txt")]);
  // existing and nonexistent targets under the link are indistinguishable
  const b = await checkAnchor(repo, "", "lnk/no-such.txt", 2, "nope");
  assert.deepEqual(b, [outsideMsg("lnk/no-such.txt")]);
  // correct evidence and a bad line number: still no oracle on line count
  assert.deepEqual(await checkAnchor(repo, "", "lnk/outside.txt", 99, ""), [outsideMsg("lnk/outside.txt")]);
  assert.deepEqual(await checkAnchor(repo, "", "lnk/outside.txt", 2, SECRET), [outsideMsg("lnk/outside.txt")]);
  const r = await resolveAnchor(repo, "", "lnk/outside.txt", 1, SECRET);
  assert.deepEqual(r.errors, [outsideMsg("lnk/outside.txt")]);
  assert.equal(r.line, undefined);
  const v = await validateFinding({ ...good, file: "lnk/outside.txt", line: 2, evidence: "nope" }, repo);
  assert.ok(!v.ok && JSON.stringify(v.errors).includes("outside the repository") && !JSON.stringify(v.errors).includes(SECRET));
});

test("a junction pointing inside the repo is accepted; ordinary in-repo files still validate", async () => {
  const { repo } = await linkRepo();
  assert.deepEqual(await checkAnchor(repo, "", "inlnk/deep.txt", 1, "deep line"), []);
  assert.deepEqual(await checkAnchor(repo, "", "in.txt", 2, "beta"), []);
  assert.match((await checkAnchor(repo, "", "missing.txt", 1, "x"))[0], /does not exist/);
});

test("a repo root reached through a junction still validates its own files (case-insensitively on win32)", async () => {
  const { base, repo } = await linkRepo();
  const viaLink = join(base, "rootlink");
  await symlink(repo, viaLink, "junction");
  assert.deepEqual(await checkAnchor(viaLink, "", "in.txt", 1, "alpha"), []);
  assert.deepEqual(await checkAnchor(viaLink, "", "sub/deep.txt", 1, "deep line"), []);
  assert.deepEqual(await checkAnchor(viaLink, "", "inlnk/deep.txt", 1, "deep line"), []);
  assert.deepEqual(await checkAnchor(viaLink, "", "lnk/outside.txt", 2, "x"), [`file: "lnk/outside.txt" is outside the repository`]);
  if (process.platform === "win32") {
    const upper = (await realpath(repo)).toUpperCase();
    assert.deepEqual(await checkAnchor(upper, "", "in.txt", 1, "alpha"), []);
  }
});

test("a file symlink pointing outside is rejected (skipped where symlinks need privilege)", async (t) => {
  const { repo, out } = await linkRepo();
  try {
    await symlink(join(out, "outside.txt"), join(repo, "flink.txt"), "file");
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === "EPERM") return t.skip("file symlinks need privilege");
    throw e;
  }
  assert.deepEqual(await checkAnchor(repo, "", "flink.txt", 2, "nope"), [`file: "flink.txt" is outside the repository`]);
});

test("junctions to an existing outside dir, a nonexistent dir and a dangling path give byte-identical errors; plain missing still says so", async () => {
  const { base, repo, out } = await linkRepo();
  const { rm } = await import("node:fs/promises");
  await symlink(join(base, "never-existed"), join(repo, "nolink"), "junction");
  const gone = join(base, "gone2");
  await mkdir(gone);
  await symlink(gone, join(repo, "dang"), "junction");
  await rm(gone, { recursive: true });
  await symlink(join(out, "no", "such", "deeper"), join(repo, "deeplink"), "junction");
  const files = ["lnk/outside.txt", "nolink/x.txt", "dang/x.txt", "deeplink/x.txt", "nolink", "dang/a/b/c.txt"];
  const msgs = await Promise.all(files.map((f) => checkAnchor(repo, "", f, 1, "x")));
  // identical modulo the echoed file name
  const strip = (m: string[], f: string) => m.map((s) => s.replace(f, "F"));
  const first = strip(msgs[0], files[0]);
  msgs.forEach((m, i) => assert.deepEqual(strip(m, files[i]), first));
  const v = await Promise.all(["lnk/outside.txt", "nolink/x.txt", "dang/x.txt"].map((f) => validateFinding({ ...good, file: f, line: 1, evidence: "x" }, repo)));
  const vt = v.map((r, i) => JSON.stringify(r.ok ? [] : r.errors).replace(["lnk/outside.txt", "nolink/x.txt", "dang/x.txt"][i], "F"));
  assert.equal(new Set(vt).size, 1);
  assert.match(vt[0], /outside the repository/);
  assert.match((await checkAnchor(repo, "", "plain-missing.txt", 1, "x"))[0], /does not exist/);
});

test("an over-long path is rejected quickly with the outside error, before filesystem work; a 255-component in-repo path still works", async () => {
  const { repo } = await linkRepo();
  const huge = Array.from({ length: 20000 }, () => "a").join("/") + "/f.txt";
  const t0 = Date.now();
  assert.deepEqual(await checkAnchor(repo, "", huge, 1, "x"), [`file: "${huge}" is outside the repository`]);
  assert.ok(Date.now() - t0 < 1000, `took ${Date.now() - t0}ms`);
  const long = "x".repeat(5000);
  assert.deepEqual(await checkAnchor(repo, "", long, 1, "x"), [`file: "${long}" is outside the repository`]);
  const parts = Array.from({ length: 254 }, () => "d");
  await mkdir(join(repo, ...parts), { recursive: true });
  await writeFile(join(repo, ...parts, "f.txt"), "ok line\n");
  assert.deepEqual(await checkAnchor(repo, "", [...parts, "f.txt"].join("/"), 1, "ok line"), []);
});

test("a dangling link is not found and does not reveal where it points", async () => {
  const { base, repo } = await linkRepo();
  const gone = join(base, "gone-dir");
  await mkdir(gone);
  await symlink(gone, join(repo, "dangling"), "junction");
  const { rm } = await import("node:fs/promises");
  await rm(gone, { recursive: true });
  const e = await checkAnchor(repo, "", "dangling/x.txt", 1, "x");
  assert.equal(e.length, 1);
  assert.ok(!e[0].includes("gone-dir"));
});
