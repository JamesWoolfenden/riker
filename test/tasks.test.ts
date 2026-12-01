import test, { after } from "node:test";
import assert from "node:assert/strict";
import { cp, mkdir, readFile, writeFile } from "node:fs/promises";
import { cleanupTmp, mkdtemp } from "./helpers/tmp.ts";

after(cleanupTmp);
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { processTasks } from "../src/tasks.ts";

const fixture = resolve(import.meta.dirname, "../fixtures/basic");
const anchor = { file: "main.go", line: 12, evidence: "exec.Command" };

const task = {
  id: "reject-bad-input",
  title: "Reject bad input",
  description: "The command must refuse unsafe input.",
  source: "issue #7",
  criteria: [
    { id: "exit-code", text: "Unsafe input exits non-zero", check: "test", how: "TestUnsafeExits" },
    { id: "message", text: "The error names the offending field", check: "command", how: "run with bad input and read stderr" },
  ],
  questions: [],
};

async function setup() {
  const root = await mkdtemp(join(tmpdir(), "tasks-"));
  await cp(fixture, root, { recursive: true });
  for (const p of ["ba", "arbiter", "developer", "qa"]) await mkdir(join(root, ".reviews", p), { recursive: true });
  const put = (p: string, name: string, body: unknown) => writeFile(join(root, ".reviews", p, name), JSON.stringify(body));
  return { root, put };
}

test("a task moves from planned to accepted, built, and passed only when every criterion passes", async () => {
  const { root, put } = await setup();
  await put("ba", "tasks.json", { tasks: [task] });
  assert.equal((await processTasks(root)).tasks[0].state, "planned");

  await put("arbiter", "plan.json", { decisions: [{ task: task.id, decision: "accept", reason: "small and clear", order: 1 }] });
  assert.equal((await processTasks(root)).tasks[0].state, "accepted");

  await put("developer", "work.json", { work: [{ task: task.id, summary: "added the check", criteria: [
    { id: "exit-code", anchor, test: anchor },
    { id: "message", anchor },
  ] }] });
  let r = await processTasks(root);
  assert.equal(r.rejected.length, 0);
  assert.equal(r.tasks[0].state, "built");

  await put("qa", "acceptance.json", { results: [{ task: task.id, criterion: "exit-code", result: "pass", evidence: "go test -run TestUnsafeExits: ok" }] });
  assert.equal((await processTasks(root)).tasks[0].state, "partial");

  await put("qa", "acceptance.json", { results: [
    { task: task.id, criterion: "exit-code", result: "pass", evidence: "go test -run TestUnsafeExits: ok" },
    { task: task.id, criterion: "message", result: "pass", evidence: "$ tool --in bad -> stderr: field 'in' is unsafe" },
  ] });
  r = await processTasks(root);
  assert.equal(r.tasks[0].state, "passed");
  assert.ok((await readFile(join(root, ".reviews", "tasks.md"), "utf8")).includes("[PASS] Unsafe input exits non-zero"));

  await put("qa", "acceptance.json", { results: [
    { task: task.id, criterion: "exit-code", result: "pass", evidence: "ok" },
    { task: task.id, criterion: "message", result: "fail", evidence: "stderr was empty" },
  ] });
  assert.equal((await processTasks(root)).tasks[0].state, "failed");
});

test("a task needs testable criteria, a source and valid check kinds", async () => {
  const { root, put } = await setup();
  await put("ba", "tasks.json", { tasks: [
    { ...task, id: "no-criteria", criteria: [] },
    { ...task, id: "no-source", source: "" },
    { ...task, id: "bad-check", criteria: [{ id: "c", text: "t", check: "vibes", how: "h" }] },
    { ...task, id: "Bad ID" },
    task,
    task,
  ] });
  const r = await processTasks(root);
  assert.equal(r.tasks.length, 1);
  assert.equal(r.rejected.length, 5);
  assert.ok(r.rejected.some((x) => x.errors.some((e) => e.includes("duplicate"))));
});

test("open questions block acceptance; defer and escalate are respected", async () => {
  const { root, put } = await setup();
  await put("ba", "tasks.json", { tasks: [{ ...task, questions: ["Which flag name do you want?"] }, { ...task, id: "later" }, { ...task, id: "tradeoff" }] });
  await put("arbiter", "plan.json", { decisions: [
    { task: task.id, decision: "accept", reason: "go" },
    { task: "later", decision: "defer", reason: "not now" },
    { task: "tradeoff", decision: "escalate", reason: "user call" },
  ] });
  const r = await processTasks(root);
  assert.equal(r.rejected.length, 1);
  assert.ok(r.rejected[0].errors[0].includes("open questions"));
  const state = Object.fromEntries(r.tasks.map((t) => [t.task.id, t.state]));
  assert.deepEqual(state, { [task.id]: "planned", later: "deferred", tradeoff: "escalated" });
});

test("only accepted tasks can be built, every criterion must be addressed with real anchors, and QA needs evidence", async () => {
  const { root, put } = await setup();
  await put("ba", "tasks.json", { tasks: [task] });
  const work = { task: task.id, summary: "s", criteria: [{ id: "exit-code", anchor, test: anchor }, { id: "message", anchor }] };

  await put("developer", "work.json", { work: [work] });
  let r = await processTasks(root);
  assert.ok(r.rejected.some((x) => x.author === "developer" && x.errors.some((e) => e.includes("accepted"))));

  await put("arbiter", "plan.json", { decisions: [{ task: task.id, decision: "accept", reason: "ok" }] });
  await put("developer", "work.json", { work: [
    { ...work, criteria: [{ id: "exit-code", anchor, test: anchor }] },
    { ...work, criteria: [{ id: "exit-code", anchor: { ...anchor, evidence: "not in the file" }, test: anchor }, { id: "message", anchor }] },
    { ...work, criteria: [{ id: "exit-code", anchor }, { id: "message", anchor }] },
  ] });
  r = await processTasks(root);
  assert.equal(r.rejected.filter((x) => x.author === "developer").length, 3);
  assert.ok(r.rejected.some((x) => x.errors.some((e) => e.includes("is not addressed"))));
  assert.ok(r.rejected.some((x) => x.errors.some((e) => e.includes("no longer found"))));
  assert.ok(r.rejected.some((x) => x.errors.some((e) => e.includes("exit-code test"))));

  await put("developer", "work.json", { work: [work] });
  await put("qa", "acceptance.json", { results: [
    { task: task.id, criterion: "exit-code", result: "pass", evidence: "" },
    { task: task.id, criterion: "nope", result: "pass", evidence: "x" },
  ] });
  r = await processTasks(root);
  assert.equal(r.rejected.filter((x) => x.author === "qa").length, 2);
});
