import { resolve, join } from "node:path";
import { processDraft } from "./draft.ts";
import { processBoard, needsRuling, waitingThreads } from "./board.ts";
import { processRetro } from "./retro.ts";
import { plantCanary, reportCanary } from "./canary.ts";
import { access } from "node:fs/promises";
import { checkTree, describeDiff, saveSnapshot, snapshotPath, sprintStartPath, loadSnapshot } from "./tree.ts";
import { processTasks } from "./tasks.ts";
import { runTools, saveCrosscheck } from "./crosscheck.ts";

const USAGE = [
  "usage: node src/cli.ts <repoRoot> [draft.json] [--persona <name>]",
  "         default (no persona): draft <repoRoot>/.security-review/draft.json",
  "         with --persona: draft and outputs live in <repoRoot>/.reviews/<name>/",
  "       node src/cli.ts board <repoRoot> [--trust-gone]   merge findings, replies and arbiter rulings into .reviews/board.md",
  "       node src/cli.ts retro <repoRoot> [--personas <dir>] [--agents <N>]   metrics from the board plus validated prompt-change proposals, and the yield of accepted findings (--agents: how many agents the sprint spawned, a positive integer, for the cost per accepted finding)",
  "       node src/cli.ts snapshot <repoRoot>   record the working tree (HEAD and a hash of every dirty file) before Phase 1; the first one of a sprint also writes .reviews/sprint-start.json, which later snapshots never overwrite",
  "       node src/cli.ts tree <repoRoot> [--files]   compare the tree with the snapshot; exit 1 if it changed (--files lists changed paths only)",
  "       node src/cli.ts crosscheck <repoRoot> [--semgrep-config <cfg>]   run installed static analysers (semgrep, gosec, bandit) and save their hits for `board` to show beside each finding",
  "       node src/cli.ts canary <repoRoot> <finding.json> [--as <persona>]   plant one deliberately wrong finding (default persona maintainability) to test whether refinement and the arbiter catch it",
  "       node src/cli.ts canary-report <repoRoot>   judge the planted canary from the last board run: caught (exit 0), missed, unexamined or missing (exit 1)",
  "       node src/cli.ts tasks <repoRoot>  validate the task flow (ba/tasks.json, arbiter/plan.json, developer/work.json, qa/acceptance.json) into .reviews/tasks.md",
].join("\n");

const DEFAULT_PERSONAS = resolve(import.meta.dirname, "..", "claude-skills", "sprint-review", "personas");

async function retro(repoRoot: string, personasDir: string, agents?: number): Promise<number> {
  const root = resolve(repoRoot);
  const r = await processRetro(join(root, ".reviews"), personasDir, { agents });
  console.log(`${r.metrics.threads} findings, ${Object.keys(r.metrics.personas).length} personas; ${r.accepted.length} proposal(s) accepted, ${r.rejected.length} rejected`);
  for (const x of r.rejected) console.log(`REJECTED proposal #${x.index}:\n  - ${x.errors.join("\n  - ")}`);
  if (r.trend.warning) console.log(`WARNING: ${r.trend.warning}`);
  if (r.metrics.total.unruled > 0) console.log(`${r.metrics.total.unruled} findings ended the sprint with no decision`);
  console.log("Trend:");
  for (const l of r.trend.lines) console.log(`  ${l}`);
  console.log("Yield:");
  for (const l of r.trend.yieldLines) console.log(`  ${l}`);
  console.log(`wrote ${r.metricsPath}\nwrote ${r.mdPath}`);
  return r.rejected.length > 0 ? 1 : 0;
}

async function canary(repoRoot: string, findingPath: string, persona?: string): Promise<number> {
  const root = resolve(repoRoot);
  const rec = await plantCanary(root, resolve(findingPath), persona);
  console.log(`planted canary ${rec.id}`);
  console.log(`wrote .reviews/${rec.persona}/findings.json and .reviews/.canary.json; run \`board\` so the personas and the arbiter see it, then \`canary-report\``);
  return 0;
}

async function canaryReport(repoRoot: string): Promise<number> {
  const r = await reportCanary(join(resolve(repoRoot), ".reviews"));
  console.log(`CANARY ${r.verdict}: ${r.id}`);
  console.log(`  ${r.detail}`);
  console.log(`wrote ${r.resultPath}`);
  return r.verdict === "caught" ? 0 : 1;
}

async function tasks(repoRoot: string): Promise<number> {
  const r = await processTasks(resolve(repoRoot));
  const n = (s: string) => r.tasks.filter((t) => t.state === s).length;
  console.log(`${r.tasks.length} tasks: ${n("planned")} planned, ${n("accepted")} accepted, ${n("built")} built, ${n("partial")} partial, ${n("passed")} passed, ${n("failed")} failed, ${n("deferred")} deferred, ${n("escalated")} escalated`);
  for (const x of r.rejected) console.log(`REJECTED ${x.author} #${x.index}:\n  - ${x.errors.join("\n  - ")}`);
  for (const t of r.tasks.filter((t) => t.state === "failed")) console.log(`FAILED ${t.task.id}`);
  console.log(`wrote ${r.jsonPath}\nwrote ${r.mdPath}`);
  return r.rejected.length > 0 || n("failed") > 0 ? 1 : 0;
}

async function crosscheck(repoRoot: string, semgrepConfig?: string): Promise<number> {
  const root = resolve(repoRoot);
  const r = runTools(root, { semgrepConfig });
  const p = await saveCrosscheck(join(root, ".reviews"), r);
  for (const [t, n] of Object.entries(r.ran)) console.log(`${t}: ${n} issue(s)`);
  for (const [t, why] of Object.entries(r.skipped)) console.log(`${t}: skipped (${why})`);
  if (Object.keys(r.ran).length === 0) console.log("no static analysers ran; the board will show no cross-check");
  console.log(`wrote ${p}`);
  return 0;
}

async function snapshot(repoRoot: string): Promise<number> {
  const root = resolve(repoRoot);
  const reviews = join(root, ".reviews");
  const first = !(await access(sprintStartPath(reviews)).then(() => true, () => false));
  const s = await saveSnapshot(root, reviews);
  console.log(`snapshot of ${s.head.slice(0, 8)} with ${Object.keys(s.files).length} modified or untracked file(s) saved to .reviews/snapshot.json`);
  console.log(first ? "first snapshot of the sprint: also saved to .reviews/sprint-start.json (the baseline for the retro's Yield block; later snapshots leave it alone)" : "sprint-start.json already exists and was left as it is");
  return 0;
}

async function tree(repoRoot: string, filesOnly: boolean): Promise<number> {
  const root = resolve(repoRoot);
  const d = await checkTree(root, join(root, ".reviews"));
  if (!d) {
    console.error("no snapshot: run `snapshot <repoRoot>` before Phase 1");
    return 2;
  }
  if (filesOnly) {
    for (const p of d.all) console.log(p);
    return d.all.length > 0 || d.headChanged ? 1 : 0;
  }
  if (!d.headChanged && d.all.length === 0) {
    console.log("tree unchanged since the snapshot");
    return 0;
  }
  console.log("TREE CHANGED since the snapshot, so findings written before this may be stale:");
  for (const l of describeDiff(d)) console.log(`  ${l}`);
  return 1;
}

const oneLine = (s: string) => s.replace(/\s+/g, " ").trim();

async function board(repoRoot: string, trustGone: boolean): Promise<number> {
  const root0 = resolve(repoRoot);
  const reviews0 = join(root0, ".reviews");
  const treeDiff = await checkTree(root0, reviews0).catch((e: unknown) => {
    console.log(`WARNING: the tree check failed (${oneLine(e instanceof Error ? e.message : String(e))}), so staleness cannot be judged`);
    return undefined;
  });
  // loadSnapshot reads an unparsable snapshot.json as "no snapshot"; a file that exists but yields nothing is a failure, a missing file is normal
  if (!treeDiff && (await access(snapshotPath(reviews0)).then(() => true, () => false)) && !(await loadSnapshot(reviews0))) {
    console.log("WARNING: the tree check failed (snapshot.json exists but is not a readable snapshot), so staleness cannot be judged");
  }
  if (treeDiff && (treeDiff.headChanged || treeDiff.all.length > 0)) {
    console.log("WARNING: the tree changed since the snapshot, so findings may be stale:");
    for (const l of describeDiff(treeDiff)) console.log(`  ${l}`);
  }
  const r = await processBoard(resolve(repoRoot), undefined, { trustGone });
  const n = (s: string) => r.threads.filter((t) => t.state === s).length;
  const pending = needsRuling(r.threads);
  console.log(`${r.threads.length} findings: ${n("agreed")} corroborated, ${n("uncorroborated")} uncorroborated, ${n("ruled")} ruled, ${n("disputed-unruled")} disputed-unruled, ${n("fixed-unverified")} fixed-unverified, ${n("verified")} verified, ${n("reopened")} reopened, ${pending.length} needs-ruling, ${waitingThreads(r.threads).length} waiting`);
  for (const x of r.rejected) console.log(`REJECTED ${x.author} #${x.index}:\n  - ${x.errors.join("\n  - ")}`);
  for (const t of r.threads.filter((t) => t.state === "disputed-unruled")) console.log(`UNRULED ${t.id}`);
  for (const t of pending) console.log(`NEEDS-RULING ${t.id}`);
  console.log(`wrote ${r.jsonPath}\nwrote ${r.mdPath}`);
  for (const t of r.threads.filter((t) => t.state === "reopened")) console.log(`REOPENED ${t.id}`);
  return r.rejected.length > 0 || n("disputed-unruled") > 0 || n("reopened") > 0 || pending.length > 0 ? 1 : 0;
}

async function main(): Promise<number> {
  const args = process.argv.slice(2);
  const pi = args.indexOf("--persona");
  let persona: string | undefined;
  if (pi >= 0) {
    persona = args[pi + 1];
    args.splice(pi, 2);
    if (!persona || !/^[a-z0-9-]+$/.test(persona)) {
      console.error("--persona needs a lowercase name such as qa or reliability");
      return 2;
    }
  }
  try {
    if (args[0] === "canary") {
      const ai = args.indexOf("--as");
      let asPersona: string | undefined;
      if (ai >= 0) {
        asPersona = args[ai + 1];
        args.splice(ai, 2);
        if (!asPersona || !/^[a-z0-9-]+$/.test(asPersona)) {
          console.error("--as needs a lowercase persona name such as maintainability");
          return 2;
        }
      }
      if (!args[1] || !args[2]) {
        console.error(USAGE);
        return 2;
      }
      return await canary(args[1], args[2], asPersona);
    }
    if (args[0] === "canary-report") {
      if (!args[1]) {
        console.error(USAGE);
        return 2;
      }
      return await canaryReport(args[1]);
    }
    if (args[0] === "tasks") {
      if (!args[1]) {
        console.error(USAGE);
        return 2;
      }
      return await tasks(args[1]);
    }
    if (args[0] === "crosscheck") {
      if (!args[1]) {
        console.error(USAGE);
        return 2;
      }
      const ci = args.indexOf("--semgrep-config");
      return await crosscheck(args[1], ci >= 0 ? args[ci + 1] : undefined);
    }
    if (args[0] === "snapshot" || args[0] === "tree") {
      if (!args[1]) {
        console.error(USAGE);
        return 2;
      }
      return args[0] === "snapshot" ? await snapshot(args[1]) : await tree(args[1], args.includes("--files"));
    }
    if (args[0] === "retro") {
      if (!args[1]) {
        console.error(USAGE);
        return 2;
      }
      const di = args.indexOf("--personas");
      const ai = args.indexOf("--agents");
      let agents: number | undefined;
      if (ai >= 0) {
        const raw = args[ai + 1];
        if (raw === undefined || !/^[1-9][0-9]*$/.test(raw) || !Number.isSafeInteger(Number(raw))) {
          console.error(`--agents needs a positive integer (the number of agents the sprint spawned), got ${raw === undefined ? "nothing" : JSON.stringify(raw)}`);
          return 2;
        }
        agents = Number(raw);
      }
      return await retro(args[1], di >= 0 && args[di + 1] ? resolve(args[di + 1]) : DEFAULT_PERSONAS, agents);
    }
    if (args[0] === "board") {
      if (!args[1]) {
        console.error(USAGE);
        return 2;
      }
      return await board(args[1], args.includes("--trust-gone"));
    }
    const [repoArg, draftArg] = args;
    if (!repoArg) {
      console.error(USAGE);
      return 2;
    }
    const repoRoot = resolve(repoArg);
    const outDir = persona ? join(repoRoot, ".reviews", persona) : join(repoRoot, ".security-review");
    const title = persona ? `${persona[0].toUpperCase()}${persona.slice(1)} review` : "Security review";
    const draftPath = resolve(draftArg ?? join(outDir, "draft.json"));
    const r = await processDraft(repoRoot, draftPath, { outDir, title });
    console.log(`accepted ${r.accepted}, duplicates ${r.duplicates}, rejected ${r.rejected.length}`);
    for (const x of r.rejected) {
      console.log(`REJECTED #${x.index} "${x.title}":\n  - ${x.errors.join("\n  - ")}`);
    }
    for (const e of r.previousErrors) console.log(`PREVIOUS: ${e}`);
    for (const u of r.unreconciled) {
      console.log(`UNRECONCILED "${u.title}" (${u.file}:${u.line}): not in the draft and no matching current finding. Add it to "previous" as fixed, still-present or unverifiable.`);
    }
    console.log(`wrote ${r.jsonPath}\nwrote ${r.mdPath}`);
    return r.rejected.length > 0 || r.unreconciled.length > 0 || r.previousErrors.length > 0 ? 1 : 0;
  } catch (e) {
    console.error((e as Error).message);
    return 2;
  }
}

process.exitCode = await main();
