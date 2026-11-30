import { mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { resolveAnchor } from "./validate.ts";

export const CHECK_KINDS = ["test", "command", "manual"] as const;
export const DECISIONS = ["accept", "defer", "escalate"] as const;
export const RESULTS = ["pass", "fail", "not-run"] as const;

type Anchor = { file: string; line: number; evidence: string };

export interface Criterion {
  id: string;
  text: string;
  /** how it will be checked: an automated test, a command whose output proves it, or by hand */
  check: (typeof CHECK_KINDS)[number];
  /** the test name, command line or manual steps */
  how: string;
}
export interface Task {
  id: string;
  title: string;
  description: string;
  /** where the task came from: an issue reference, a user request, a ticket id */
  source: string;
  criteria: Criterion[];
  /** open questions for the user; an escalate decision is expected while any remain */
  questions: string[];
  depends: string[];
}
export interface Decision {
  task: string;
  decision: (typeof DECISIONS)[number];
  reason: string;
  order?: number;
}
export interface Built {
  task: string;
  summary: string;
  criteria: { id: string; anchor: Anchor; test?: Anchor }[];
}
export interface Result {
  task: string;
  criterion: string;
  result: (typeof RESULTS)[number];
  /** the command that was run and the relevant output, or what was observed */
  evidence: string;
  anchor?: Anchor;
}

export type TaskState = "planned" | "deferred" | "escalated" | "accepted" | "built" | "passed" | "failed" | "partial";

export interface TaskEntry {
  task: Task;
  decision?: Decision;
  built?: Built;
  results: Result[];
  state: TaskState;
}

export interface TasksResult {
  tasks: TaskEntry[];
  rejected: { author: string; index: number; errors: string[] }[];
  jsonPath: string;
  mdPath: string;
}

const SLUG = /^[a-z0-9][a-z0-9-]*$/;
const nonEmpty = (v: unknown): v is string => typeof v === "string" && v.trim() !== "";

const readJson = async (p: string): Promise<any | undefined> => {
  try {
    return JSON.parse(await readFile(p, "utf8"));
  } catch {
    return undefined;
  }
};

/**
 * Validate the task flow files under .reviews/ and write tasks-board.json and tasks.md.
 *   ba/tasks.json         planner: tasks with testable acceptance criteria
 *   arbiter/plan.json     accept, defer or escalate each task
 *   developer/work.json   what was built, with code and test anchors per criterion
 *   qa/acceptance.json    pass/fail per criterion with evidence
 */
export async function processTasks(repoRoot: string, reviewsDir = join(repoRoot, ".reviews")): Promise<TasksResult> {
  const rejected: TasksResult["rejected"] = [];
  const entries = new Map<string, TaskEntry>();

  const anchorErrors = async (label: string, a: any): Promise<{ errors: string[]; anchor?: Anchor }> => {
    if (!a || !nonEmpty(a.file) || !nonEmpty(a.evidence)) return { errors: [`${label}: needs file, line and evidence`] };
    const r = await resolveAnchor(repoRoot, `${label}.`, a.file, a.line, a.evidence);
    if (r.errors.length) return { errors: r.errors };
    return { errors: [], anchor: { file: a.file, line: r.line as number, evidence: a.evidence } };
  };

  // 1. Planner
  const planned = await readJson(join(reviewsDir, "ba", "tasks.json"));
  for (const [index, t] of ((planned?.tasks ?? []) as any[]).entries()) {
    const errors: string[] = [];
    if (!nonEmpty(t?.id) || !SLUG.test(t.id)) errors.push("id: lowercase letters, digits and dashes");
    else if (entries.has(t.id)) errors.push(`id: duplicate task "${t.id}"`);
    if (!nonEmpty(t?.title)) errors.push("title: required");
    if (!nonEmpty(t?.description)) errors.push("description: required");
    if (!nonEmpty(t?.source)) errors.push("source: required (issue, ticket or the user's request)");
    const criteria: Criterion[] = [];
    if (!Array.isArray(t?.criteria) || t.criteria.length === 0) errors.push("criteria: at least one testable criterion is required");
    else {
      const seen = new Set<string>();
      for (const c of t.criteria) {
        if (!nonEmpty(c?.id) || !SLUG.test(c.id)) errors.push("criteria: each needs a slug id");
        else if (seen.has(c.id)) errors.push(`criteria: duplicate id "${c.id}"`);
        else seen.add(c.id);
        if (!nonEmpty(c?.text)) errors.push(`criteria ${c?.id}: text required`);
        if (!CHECK_KINDS.includes(c?.check)) errors.push(`criteria ${c?.id}: check must be one of ${CHECK_KINDS.join(", ")}`);
        if (!nonEmpty(c?.how)) errors.push(`criteria ${c?.id}: "how" is required (test name, command or manual steps)`);
        criteria.push({ id: c?.id, text: c?.text, check: c?.check, how: c?.how });
      }
    }
    const questions = Array.isArray(t?.questions) ? t.questions.filter(nonEmpty) : [];
    const depends = Array.isArray(t?.depends) ? t.depends.filter(nonEmpty) : [];
    if (errors.length) rejected.push({ author: "ba", index, errors });
    else entries.set(t.id, { task: { id: t.id, title: t.title, description: t.description, source: t.source, criteria, questions, depends }, results: [], state: "planned" });
  }
  for (const e of entries.values()) {
    for (const d of e.task.depends) {
      if (!entries.has(d)) rejected.push({ author: "ba", index: -1, errors: [`task "${e.task.id}": depends on unknown task "${d}"`] });
    }
  }

  // 2. Arbiter decisions
  const plan = await readJson(join(reviewsDir, "arbiter", "plan.json"));
  for (const [index, d] of ((plan?.decisions ?? []) as any[]).entries()) {
    const errors: string[] = [];
    const e = entries.get(String(d?.task));
    if (!e) errors.push(`task: no task "${d?.task}"`);
    if (!DECISIONS.includes(d?.decision)) errors.push(`decision: must be one of ${DECISIONS.join(", ")}`);
    if (!nonEmpty(d?.reason)) errors.push("reason: required");
    if (e && d?.decision === "accept" && e.task.questions.length > 0) errors.push("decision: the task still has open questions, so it cannot be accepted until the user answers them");
    if (errors.length) rejected.push({ author: "arbiter", index, errors });
    else e!.decision = { task: d.task, decision: d.decision, reason: d.reason, ...(typeof d.order === "number" ? { order: d.order } : {}) };
  }

  // 3. Developer work
  const work = await readJson(join(reviewsDir, "developer", "work.json"));
  for (const [index, w] of ((work?.work ?? []) as any[]).entries()) {
    const errors: string[] = [];
    const e = entries.get(String(w?.task));
    if (!e) errors.push(`task: no task "${w?.task}"`);
    else if (e.decision?.decision !== "accept") errors.push("task: only tasks the arbiter accepted can be built");
    if (!nonEmpty(w?.summary)) errors.push("summary: required");
    const built: Built["criteria"] = [];
    if (e) {
      const byId = new Map(e.task.criteria.map((c) => [c.id, c]));
      const covered = new Set<string>();
      for (const c of (Array.isArray(w?.criteria) ? w.criteria : []) as any[]) {
        const def = byId.get(String(c?.id));
        if (!def) { errors.push(`criteria: "${c?.id}" is not a criterion of this task`); continue; }
        covered.add(def.id);
        const code = await anchorErrors(`${def.id} code`, c?.anchor);
        errors.push(...code.errors);
        let test: Anchor | undefined;
        if (def.check === "test" || c?.test) {
          const t = await anchorErrors(`${def.id} test`, c?.test);
          errors.push(...t.errors);
          test = t.anchor;
        }
        if (code.anchor) built.push({ id: def.id, anchor: code.anchor, ...(test ? { test } : {}) });
      }
      for (const def of e.task.criteria) if (!covered.has(def.id)) errors.push(`criteria: "${def.id}" is not addressed`);
    }
    if (errors.length) rejected.push({ author: "developer", index, errors });
    else e!.built = { task: w.task, summary: w.summary, criteria: built };
  }

  // 4. QA acceptance
  const acc = await readJson(join(reviewsDir, "qa", "acceptance.json"));
  for (const [index, r] of ((acc?.results ?? []) as any[]).entries()) {
    const errors: string[] = [];
    const e = entries.get(String(r?.task));
    if (!e) errors.push(`task: no task "${r?.task}"`);
    else {
      if (!e.built) errors.push("task: nothing has been built for this task yet");
      if (!e.task.criteria.some((c) => c.id === r?.criterion)) errors.push(`criterion: "${r?.criterion}" is not a criterion of this task`);
    }
    if (!RESULTS.includes(r?.result)) errors.push(`result: must be one of ${RESULTS.join(", ")}`);
    if (!nonEmpty(r?.evidence)) errors.push("evidence: the command run and its output, or what you observed, is required");
    let anchor: Anchor | undefined;
    if (r?.anchor) {
      const a = await anchorErrors("anchor", r.anchor);
      errors.push(...a.errors);
      anchor = a.anchor;
    }
    if (errors.length) rejected.push({ author: "qa", index, errors });
    else e!.results.push({ task: r.task, criterion: r.criterion, result: r.result, evidence: r.evidence, ...(anchor ? { anchor } : {}) });
  }

  // States
  for (const e of entries.values()) {
    if (!e.decision) { e.state = "planned"; continue; }
    if (e.decision.decision === "defer") { e.state = "deferred"; continue; }
    if (e.decision.decision === "escalate") { e.state = "escalated"; continue; }
    if (!e.built) { e.state = "accepted"; continue; }
    // the latest result per criterion counts
    const latest = new Map<string, Result>();
    for (const r of e.results) latest.set(r.criterion, r);
    const all = e.task.criteria.map((c) => latest.get(c.id));
    if (all.some((r) => r?.result === "fail")) e.state = "failed";
    else if (all.every((r) => r?.result === "pass")) e.state = "passed";
    else if (all.some((r) => r)) e.state = "partial";
    else e.state = "built";
  }

  const list = [...entries.values()].sort((a, b) => (a.decision?.order ?? 1e9) - (b.decision?.order ?? 1e9));
  await mkdir(reviewsDir, { recursive: true });
  const jsonPath = join(reviewsDir, "tasks-board.json");
  const mdPath = join(reviewsDir, "tasks.md");
  await writeFile(jsonPath, JSON.stringify({ tasks: list, rejected }, null, 2) + "\n");
  await writeFile(mdPath, renderTasks(list));
  return { tasks: list, rejected, jsonPath, mdPath };
}

const one = (s: string) => s.replace(/\s+/g, " ").replace(/`/g, "'").trim();

export function renderTasks(entries: TaskEntry[]): string {
  const out = ["# Task board", ""];
  const count = (s: TaskState) => entries.filter((e) => e.state === s).length;
  out.push(`${entries.length} task(s): ${count("planned")} planned, ${count("accepted")} accepted, ${count("built")} built, ${count("partial")} partly verified, ${count("passed")} passed, ${count("failed")} failed, ${count("deferred")} deferred, ${count("escalated")} escalated.`, "");
  for (const e of entries) {
    out.push(`## ${one(e.task.title)} (${e.task.id})`, "", `- State: ${e.state}`, `- Source: ${one(e.task.source)}`);
    if (e.task.depends.length) out.push(`- Depends on: ${e.task.depends.join(", ")}`);
    if (e.decision) out.push(`- Arbiter: ${e.decision.decision} - ${one(e.decision.reason)}`);
    if (e.task.questions.length) out.push("- Open questions:", ...e.task.questions.map((q) => `  - ${one(q)}`));
    out.push("", "Acceptance criteria:");
    const latest = new Map(e.results.map((r) => [r.criterion, r]));
    for (const c of e.task.criteria) {
      const r = latest.get(c.id);
      const mark = r ? (r.result === "pass" ? "PASS" : r.result === "fail" ? "FAIL" : "not run") : "unchecked";
      out.push(`- [${mark}] ${one(c.text)} (${c.check}: ${one(c.how)})${r ? ` - ${one(r.evidence).slice(0, 160)}` : ""}`);
    }
    if (e.built) out.push("", `Built: ${one(e.built.summary)}`);
    out.push("");
  }
  return out.join("\n");
}
