import { copyFile, mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { PREVIOUS_STATUSES, type Finding, type PreviousOutcome } from "./schema.ts";
import { validateFinding } from "./validate.ts";
import { FindingStore } from "./store.ts";

export interface DraftResult {
  accepted: number;
  duplicates: number;
  rejected: { index: number; title: string; errors: string[] }[];
  /** findings from the last accepted review that the draft did not account for */
  unreconciled: { title: string; file: string; line: number }[];
  /** statuses recorded for findings from the last accepted review */
  previous: PreviousOutcome[];
  /** problems with the draft's own "previous" entries */
  previousErrors: string[];
  jsonPath: string;
  mdPath: string;
}

/** Validate a hand-written draft against the real code and write findings.json + report.md. */
export async function processDraft(repoRoot: string, draftPath: string, opts: { outDir?: string; title?: string } = {}): Promise<DraftResult> {
  const outDir = opts.outDir ?? join(repoRoot, ".security-review");
  let draft: unknown;
  try {
    draft = JSON.parse(await readFile(draftPath, "utf8"));
  } catch (e) {
    throw new Error(`could not read draft ${draftPath}: ${(e as Error).message}`);
  }
  const bad = (why: string) => new Error(`draft ${draftPath}: ${why}`);
  if (typeof draft !== "object" || draft === null) throw bad("top level must be a JSON object or an array of findings");
  let list: unknown[];
  let narrative = "";
  if (Array.isArray(draft)) {
    list = draft;
  } else {
    const d = draft as { findings?: unknown; narrative?: unknown; previous?: unknown };
    if (d.findings !== undefined && !Array.isArray(d.findings)) throw bad('"findings" must be an array');
    if (d.narrative !== undefined && typeof d.narrative !== "string") throw bad('"narrative" must be a string');
    // null is tolerated as "no previous" (a model may emit it on a first review); other non-arrays are an error.
    if (d.previous !== undefined && d.previous !== null && !Array.isArray(d.previous)) throw bad('"previous" must be an array');
    list = d.findings ?? [];
    narrative = d.narrative ?? "";
  }

  const store = new FindingStore(repoRoot, outDir, opts.title);
  store.setNarrative(narrative);
  const rejected: DraftResult["rejected"] = [];
  let duplicates = 0;
  const titles = new Set<string>();
  for (const [index, item] of list.entries()) {
    const v = await validateFinding(item, repoRoot);
    if (!v.ok) {
      const t = (item as { title?: unknown } | null)?.title;
      rejected.push({ index, title: typeof t === "string" ? t : "(untitled)", errors: v.errors });
    } else if (store.findings.some((x) => x.file === v.finding.file && x.line === v.finding.line && x.cwe === v.finding.cwe)) {
      duplicates++;
    } else if (titles.has(v.finding.title.trim())) {
      // Board thread ids are persona:title, so two findings sharing a title would overwrite each other.
      rejected.push({
        index,
        title: v.finding.title,
        errors: [`title: "${v.finding.title.trim()}" is already used by another finding in this draft; titles must be unique, make it specific (name the file or function)`],
      });
    } else {
      store.add(v.finding);
      titles.add(v.finding.title.trim());
    }
  }

  // Reconcile against the last fully accepted review (baseline.json).
  const baseline = await readBaseline(outDir);
  const declared = Array.isArray((draft as { previous?: unknown })?.previous) ? ((draft as { previous: unknown[] }).previous) : [];
  const { previous, unreconciled, errors: previousErrors } = reconcile(baseline, declared, store.findings, join(outDir, "baseline.json"));
  store.setPrevious(previous);

  const jsonPath = await store.writeJson();
  const mdPath = await store.writeReport();

  // A clean run becomes the new baseline; the old one is kept in history/.
  if (rejected.length === 0 && unreconciled.length === 0 && previousErrors.length === 0) {
    const dir = outDir;
    const basePath = join(dir, "baseline.json");
    if (baseline) {
      await mkdir(join(dir, "history"), { recursive: true });
      await copyFile(basePath, join(dir, "history", `baseline-${new Date().toISOString().replace(/[:.]/g, "-")}.json`));
    }
    await copyFile(jsonPath, basePath);
  }
  return { accepted: store.findings.length, duplicates, rejected, unreconciled, previous, previousErrors, jsonPath, mdPath };
}

async function readBaseline(outDir: string): Promise<Finding[] | undefined> {
  try {
    const j = JSON.parse(await readFile(join(outDir, "baseline.json"), "utf8"));
    return Array.isArray(j?.findings) ? (j.findings as Finding[]) : undefined;
  } catch {
    return undefined;
  }
}

const norm = (s: string) => s.replace(/\s+/g, " ").trim();

function reconcile(baseline: Finding[] | undefined, declared: unknown[], current: Finding[], baselinePath: string) {
  const previous: PreviousOutcome[] = [];
  const unreconciled: DraftResult["unreconciled"] = [];
  const errors: string[] = [];
  if (!baseline) {
    if (declared.length) errors.push(`previous: draft lists previous findings but there is no ${baselinePath}`);
    return { previous, unreconciled, errors };
  }
  const byTitle = new Map<string, { status?: unknown; note?: unknown }>();
  for (const x of declared) {
    const o = (x ?? {}) as { title?: unknown; status?: unknown; note?: unknown };
    if (typeof o.title !== "string") { errors.push("previous: each entry needs a title"); continue; }
    if (!PREVIOUS_STATUSES.includes(o.status as never)) { errors.push(`previous "${o.title}": status must be one of ${PREVIOUS_STATUSES.join(", ")}`); continue; }
    if (!baseline.some((b) => b.title === o.title)) errors.push(`previous "${o.title}": not in the last accepted review`);
    byTitle.set(o.title, o);
  }
  for (const b of baseline) {
    const stillThere = current.find((c) => c.file === b.file && c.cwe === b.cwe && norm(c.evidence) === norm(b.evidence));
    const d = byTitle.get(b.title);
    if (d) {
      if (d.status === "fixed" && stillThere) errors.push(`previous "${b.title}": marked fixed but the same evidence is still reported at ${stillThere.file}:${stillThere.line}`);
      previous.push({ title: b.title, file: b.file, line: b.line, cwe: b.cwe, status: d.status as PreviousOutcome["status"], ...(typeof d.note === "string" ? { note: d.note } : {}) });
    } else if (stillThere) {
      previous.push({ title: b.title, file: b.file, line: b.line, cwe: b.cwe, status: "still-present", note: `now at line ${stillThere.line}`, auto: true });
    } else {
      unreconciled.push({ title: b.title, file: b.file, line: b.line });
    }
  }
  return { previous, unreconciled, errors };
}
