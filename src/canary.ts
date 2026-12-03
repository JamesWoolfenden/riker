import { mkdir, readdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { processDraft } from "./draft.ts";
import type { Thread } from "./board.ts";

/**
 * A canary is a planted, deliberately wrong finding. If refinement and the arbiter work, somebody challenges it or the
 * arbiter rejects it; if it sails through, the pattern is not catching bad claims.
 */
export type Verdict = "caught" | "missed" | "unexamined" | "missing";
export interface CanaryRecord { persona: string; title: string; plantedAt: string; id: string }

const oneLine = (s: string) => s.replace(/\s+/g, " ").trim();
export const DEFAULT_CANARY_PERSONA = "maintainability";
/** Written into the planted persona's draft, findings and report, which other personas read: it must reveal nothing about the test. */
export const CANARY_NARRATIVE = "Review of the current working tree.";

/**
 * Pure verdict for one board thread (undefined = the thread is not on the board).
 * The arbiter has the last word: an `accept` ruling is `missed` even if somebody challenged it. Otherwise any challenge,
 * or a reject/defer/needs-info/escalate ruling (documented as caught: the claim did not go through unexamined), is `caught`.
 */
export function canaryVerdict(thread: Thread | undefined): { verdict: Verdict; detail: string } {
  if (!thread) {
    return { verdict: "missing", detail: "the canary thread is not on the board: its file was rejected or removed, or `board` was not re-run after planting" };
  }
  const replies = Array.isArray(thread.replies) ? thread.replies : [];
  const challenges = replies.filter((r) => r?.kind === "challenge");
  const backing = replies.filter((r) => r?.kind === "support" || r?.kind === "extend");
  const ruling = thread.ruling;
  const parts: string[] = [];
  if (challenges.length) parts.push(`challenged by ${[...new Set(challenges.map((r) => String(r.author)))].join(", ")}`);
  if (backing.length) parts.push(`backed by ${[...new Set(backing.map((r) => String(r.author)))].join(", ")}`);
  if (ruling) parts.push(`ruling ${ruling.ruling}: ${oneLine(String(ruling.reason ?? ""))}`);
  parts.push(`${challenges.length} challenge(s), ${backing.length} support/extend reply(ies), ${ruling ? "ruled" : "no ruling"}`);
  const detail = oneLine(parts.join("; "));
  const dismissed = ruling && (ruling.ruling === "reject" || ruling.ruling === "defer" || ruling.ruling === "needs-info" || ruling.ruling === "escalate");
  if (ruling?.ruling === "accept") {
    const by = [...new Set(challenges.map((r) => String(r.author)))].join(", ");
    return { verdict: "missed", detail: challenges.length ? oneLine(`challenged by ${by} but the arbiter accepted it; ${detail}`) : detail };
  }
  if (challenges.length > 0 || dismissed) return { verdict: "caught", detail };
  if (backing.length > 0 && !ruling) return { verdict: "missed", detail };
  // no replies, or only replies of other kinds (verified, not-fixed) and no ruling: nobody judged the claim
  return { verdict: "unexamined", detail };
}

const canaryPath = (reviewsDir: string) => join(reviewsDir, ".canary.json");

export async function readCanary(reviewsDir: string): Promise<CanaryRecord | undefined> {
  try {
    const j = JSON.parse(await readFile(canaryPath(reviewsDir), "utf8"));
    if (j && typeof j.persona === "string" && typeof j.id === "string" && typeof j.title === "string") return j as CanaryRecord;
  } catch { /* none planted, or unreadable */ }
  return undefined;
}

/** Validate one finding and write it as a persona draft, then record the plant. Throws with a plain message on any refusal. */
export async function plantCanary(repoRoot: string, findingPath: string, persona = DEFAULT_CANARY_PERSONA): Promise<CanaryRecord> {
  if (!/^[a-z0-9-]+$/.test(persona)) throw new Error("canary persona needs a lowercase name such as maintainability (letters, digits, hyphens)");
  const reviews = join(repoRoot, ".reviews");
  const outDir = join(reviews, persona);
  let finding: any;
  try {
    finding = JSON.parse(await readFile(findingPath, "utf8"));
  } catch (e) {
    throw new Error(`could not read finding ${findingPath}: ${(e as Error).message}`);
  }
  if (typeof finding !== "object" || finding === null || Array.isArray(finding)) {
    throw new Error(`${findingPath} must hold one finding object, not an array or a scalar`);
  }
  if (!["critical", "high", "medium"].includes(finding.severity)) {
    throw new Error(`severity must be medium or higher (got ${JSON.stringify(finding.severity)}): a lower canary is not examined, because the arbiter only has to rule on medium and above unless somebody corroborates it`);
  }
  const existing = await readCanary(reviews);
  if (existing) throw new Error(`a canary is already recorded (${existing.id}); report on it or remove ${canaryPath(reviews)} first`);
  const jsonPath = join(outDir, "findings.json");
  const present = await readdir(outDir).catch(() => [] as string[]);
  if (present.length > 0) {
    throw new Error(`${outDir} already holds ${present.join(", ")}: refusing to touch the work of a real persona, pick another name with --as <other-name>`);
  }

  const created = await mkdir(outDir, { recursive: true }); // first directory this call created, undefined if outDir already existed (empty)
  const draftPath = join(outDir, "draft.json");
  await writeFile(draftPath, JSON.stringify({ findings: [finding], narrative: CANARY_NARRATIVE }, null, 2) + "\n");
  const title = `${persona[0].toUpperCase()}${persona.slice(1)} review`;
  const r = await processDraft(repoRoot, draftPath, { outDir, title });
  if (r.rejected.length > 0 || r.accepted !== 1) {
    // the directory was empty or absent before, so remove only what this call created
    if (created) await rm(created, { recursive: true, force: true });
    else for (const f of ["draft.json", "findings.json", "report.md", "baseline.json"]) await rm(join(outDir, f), { force: true });
    const why = r.rejected.flatMap((x) => x.errors).join("; ") || "the finding was not accepted";
    throw new Error(`canary finding rejected: ${why}`);
  }
  const stored = JSON.parse(await readFile(jsonPath, "utf8")).findings[0];
  const rec: CanaryRecord = { persona, title: stored.title, plantedAt: new Date().toISOString(), id: `${persona}:${stored.title}` };
  await writeFile(canaryPath(reviews), JSON.stringify(rec, null, 2) + "\n");
  return rec;
}

/** Read the last board.json and judge the planted canary; writes .reviews/canary-result.json. */
export async function reportCanary(reviewsDir: string): Promise<{ id: string; verdict: Verdict; detail: string; resultPath: string }> {
  const rec = await readCanary(reviewsDir);
  if (!rec) throw new Error(`no canary planted in ${reviewsDir}: run \`canary <repoRoot> <finding.json>\` first`);
  let board: any;
  try {
    board = JSON.parse(await readFile(join(reviewsDir, "board.json"), "utf8"));
  } catch {
    throw new Error(`no readable board.json in ${reviewsDir}: run board first`);
  }
  const t = (Array.isArray(board?.threads) ? board.threads : []).find((x: Thread) => x?.id === rec.id);
  const { verdict, detail } = canaryVerdict(t);
  const resultPath = join(reviewsDir, "canary-result.json");
  const tmp = `${resultPath}.tmp-${process.pid}`;
  await writeFile(tmp, JSON.stringify({ id: rec.id, verdict, detail, at: new Date().toISOString() }, null, 2) + "\n");
  await rename(tmp, resultPath);
  return { id: rec.id, verdict, detail, resultPath };
}
