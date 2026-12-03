import { mkdir, readdir, readFile, writeFile } from "node:fs/promises";
import { isAbsolute, join, relative, resolve } from "node:path";
import { resolveAnchor, escapesRoot, realContainment } from "./validate.ts";
import { SEVERITIES, CONFIDENCES, type Finding } from "./schema.ts";
import { hitsNear, crosscheckPath, toolsCovering, currentHead, type ToolHit } from "./crosscheck.ts";

export const REPLY_KINDS = ["challenge", "support", "extend", "verified", "not-fixed"] as const;
export const FIX_STATUSES = ["fixed", "fixed-unverified", "skipped"] as const;
export const RULINGS = ["accept", "reject", "defer", "needs-info", "escalate"] as const;
export const REVISIT_MAX = 300;
export const EFFORTS = ["small", "medium", "large"] as const;

type Anchor = { file: string; line: number; evidence: string };

export interface Reply {
  author: string;
  target: string;
  kind: (typeof REPLY_KINDS)[number];
  body: string;
  anchor: Anchor;
  /** challenges only: the exact path or guard that defeats the finding, as file:line references */
  counter?: string;
}
export interface Ruling {
  target: string;
  ruling: (typeof RULINGS)[number];
  reason: string;
  effort?: (typeof EFFORTS)[number];
  /** needs-info: what is missing and who can supply it (required); defer: when to come back (optional) */
  revisit?: string;
  anchor?: Anchor;
}
export interface Fix {
  target: string;
  status: (typeof FIX_STATUSES)[number];
  summary: string;
  /** command that runs the regression test; the orchestrator re-runs it against the pre-fix code */
  testCommand?: string;
  /** the changed code */
  anchor?: Anchor;
  /** the regression test */
  test?: Anchor;
}
export interface Thread {
  id: string; // "persona:title"
  persona: string;
  finding: Finding;
  replies: Reply[];
  ruling?: Ruling;
  fix?: Fix;
  /** static analysis cross-check, present when `crosscheck` was run: which tools ran and which flagged this spot */
  tools?: { ran: string[]; hits: ToolHit[]; /** set when the results were produced on a different commit than the repo's current HEAD */ staleHead?: string };
  state: "uncorroborated" | "agreed" | "disputed-unruled" | "ruled" | "fixed-unverified" | "verified" | "reopened";
}
export interface BoardResult {
  threads: Thread[];
  rejected: { author: string; index: number; errors: string[] }[];
  jsonPath: string;
  mdPath: string;
}

const MAX_DEPTH = 20;

/** True when v nests deeper than max levels. Iterative, so a hostile file cannot overflow the stack here. */
export function nestedTooDeep(v: unknown, max = MAX_DEPTH): boolean {
  const stack: [unknown, number][] = [[v, 1]];
  while (stack.length) {
    const [x, d] = stack.pop()!;
    if (typeof x !== "object" || x === null) continue;
    if (d > max) return true;
    for (const c of Array.isArray(x) ? x : Object.values(x)) stack.push([c, d + 1]);
  }
  return false;
}

/** Type and enum checks mirroring validateFinding (no re-anchoring): the shape the rest of this file relies on. */
function findingShapeErrors(f: Record<string, any>): string[] {
  const errors: string[] = [];
  const nonEmpty = (v: unknown) => typeof v === "string" && v.trim() !== "";
  for (const k of ["title", "file", "evidence", "fix"]) if (!nonEmpty(f[k])) errors.push(`${k}: required non-empty string`);
  if (!nonEmpty(f.cwe) && !nonEmpty(f.rule)) errors.push("cwe: required non-empty string (or rule)");
  if (!SEVERITIES.includes(f.severity)) errors.push(`severity: must be one of ${SEVERITIES.join(", ")}`);
  if (!CONFIDENCES.includes(f.confidence)) errors.push(`confidence: must be one of ${CONFIDENCES.join(", ")}`);
  if (typeof f.line !== "number" || !Number.isInteger(f.line) || f.line < 1) errors.push("line: must be a positive integer (1-based)");
  if (!Array.isArray(f.trace) || f.trace.some((t: unknown) => typeof t !== "string")) errors.push("trace: must be an array of strings");
  return errors;
}

const readJson = async (p: string): Promise<any | undefined> => {
  try {
    return JSON.parse(await readFile(p, "utf8"));
  } catch {
    return undefined;
  }
};

/**
 * Merge every persona's findings.json with their replies.json and the arbiter's
 * rulings.json into .reviews/board.json and board.md. Every reply and ruling must
 * name an existing finding and quote real code, like a finding does.
 */
export async function processBoard(
  repoRoot: string,
  reviewsDir = join(repoRoot, ".reviews"),
  opts: { trustGone?: boolean } = {},
): Promise<BoardResult> {
  const personas = (await readdir(reviewsDir, { withFileTypes: true }))
    .filter((e) => e.isDirectory() && e.name !== "history")
    .map((e) => e.name);
  const threads = new Map<string, Thread>();
  const rejected: BoardResult["rejected"] = [];
  // A missing file is fine; a file that exists but is not a JSON object is a rejection
  // (index -1 marks a file-level problem, as in tasks.ts), never a silent disappearance.
  const readPersonaJson = async (author: string, dir: string, file: string): Promise<any | undefined> => {
    const before = rejected.length;
    const j = await readPersonaJsonRaw(author, dir, file);
    if (rejected.length > before) badFiles.add(`${author}/${file}`);
    return j;
  };
  const readPersonaJsonRaw = async (author: string, dir: string, file: string): Promise<any | undefined> => {
    let text: string;
    try {
      text = await readFile(join(reviewsDir, dir, file), "utf8");
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code === "ENOENT") return undefined;
      rejected.push({ author, index: -1, errors: [`${file}: cannot be read (${(e as Error).message})`] });
      return undefined;
    }
    let j: unknown;
    try {
      j = JSON.parse(text);
    } catch (e) {
      rejected.push({ author, index: -1, errors: [`${file}: invalid JSON (${(e as Error).message})`] });
      return undefined;
    }
    if (typeof j !== "object" || j === null || Array.isArray(j)) {
      rejected.push({ author, index: -1, errors: [`${file}: top level must be a JSON object`] });
      return undefined;
    }
    return j;
  };
  const isObj = (v: unknown) => typeof v === "object" && v !== null && !Array.isArray(v);
  const badFiles = new Set<string>();
  // The named top-level field must be an array when present; anything else is a file-level rejection.
  const entriesOf = (author: string, file: string, j: any, field: string): [number, any][] => {
    const v = j?.[field];
    if (v === undefined) return [];
    if (!Array.isArray(v)) {
      rejected.push({ author, index: -1, errors: [`${file}: "${field}" must be an array`] });
      badFiles.add(`${author}/${file}`);
      return [];
    }
    // Entries nested too deeply are rejected here, for every persona file, so the board's own
    // JSON.stringify cannot be pushed over the stack by a hand-edited file.
    return [...v.entries()].filter(([index, e]) => {
      if (!nestedTooDeep(e)) return true;
      rejected.push({ author, index, errors: [`entry is nested more than ${MAX_DEPTH} levels deep`] });
      return false;
    });
  };
  const noFinding = (target: unknown) => {
    const t = String(target);
    const persona = t.slice(0, Math.max(t.indexOf(":"), 0));
    const note = badFiles.has(`${persona}/findings.json`) ? ` (note: ${persona}/findings.json was rejected: see the file-level rejection above)` : "";
    return `target: no finding "${target}"${note}`;
  };
  const notObject = (v: unknown) => `entry must be a JSON object, got ${v === null ? "null" : Array.isArray(v) ? "an array" : typeof v}`;
  for (const persona of personas) {
    const j = await readPersonaJson(persona, persona, "findings.json");
    for (const [index, f] of entriesOf(persona, "findings.json", j, "findings") as [number, Finding][]) {
      if (!isObj(f)) { rejected.push({ author: persona, index, errors: [notObject(f)] }); continue; }
      const shape = findingShapeErrors(f);
      if (shape.length) {
        rejected.push({ author: persona, index, errors: shape });
        continue;
      }
      // processDraft writes cwe (rule folded in); a hand-edited finding may carry only rule.
      if (typeof f.cwe !== "string" || f.cwe.trim() === "") f.cwe = String((f as any).rule).trim();
      const id = `${persona}:${f.title}`;
      if (threads.has(id)) {
        rejected.push({ author: persona, index, errors: [`title: "${f.title}" is already used by an earlier finding of ${persona}; the first is kept, give this one a specific title`] });
        continue;
      }
      threads.set(id, { id, persona, finding: f, replies: [], state: "agreed" });
    }
  }

  // Posts accepted on an earlier run. When a fix deletes the code a post pointed at (a ruling
  // about a bug, say), that post stays valid; a brand new post still needs real evidence.
  const prev = await readJson(join(reviewsDir, "board.json"));
  const ledgerPath = join(reviewsDir, "accepted.json");
  const known = new Set<string>(((await readJson(ledgerPath)) as string[] | undefined) ?? []);
  for (const t of (prev?.threads ?? []) as Thread[]) {
    if (t.ruling) known.add(`ruling|${t.id}|${t.ruling.reason}`);
    for (const r of t.replies ?? []) known.add(`reply|${r.author}|${t.id}|${r.kind}|${r.body}`);
    addFixKeys(known, t);
  }

  const checkAnchorField = async (a: any, knownKey?: string): Promise<string[]> => {
    if (!a || typeof a.file !== "string" || typeof a.evidence !== "string") return ["anchor: needs file, line and evidence"];
    // Posts outlive code changes (a fix shifts line numbers), so relocate drifted evidence
    // and store the current line; only evidence that is gone entirely is an error.
    const r = await resolveAnchor(repoRoot, "anchor.", a.file, a.line, a.evidence);
    if (r.errors.length === 0 && r.line !== undefined && r.line !== a.line) {
      a.relocatedFrom = a.line;
      a.line = r.line;
    }
    if (r.errors.length && knownKey && (opts.trustGone || known.has(knownKey)) && r.errors.every((e) => e.includes("no longer found"))) {
      a.gone = true;
      return [];
    }
    return r.errors;
  };

  const rj = await readPersonaJson("arbiter", "arbiter", "rulings.json");
  for (const [index, r] of entriesOf("arbiter", "rulings.json", rj, "rulings")) {
    if (!isObj(r)) { rejected.push({ author: "arbiter", index, errors: [notObject(r)] }); continue; }
    const errors: string[] = [];
    const t = threads.get(String(r?.target));
    if (!t) errors.push(noFinding(r?.target));
    if (!RULINGS.includes(r?.ruling)) errors.push(`ruling: must be one of ${RULINGS.join(", ")}`);
    if (typeof r?.reason !== "string" || r.reason.trim() === "") errors.push("reason: required");
    if (r?.effort !== undefined && !EFFORTS.includes(r.effort)) errors.push(`effort: must be one of ${EFFORTS.join(", ")} when present`);
    if (r?.revisit !== undefined && typeof r.revisit !== "string") errors.push("revisit: must be a string when present");
    else if (r?.ruling === "needs-info" && (typeof r?.revisit !== "string" || r.revisit.trim() === "")) {
      errors.push("revisit: a needs-info ruling must say what information is missing and who or what can supply it");
    } else if (typeof r?.revisit === "string" && r.revisit.length > REVISIT_MAX) errors.push(`revisit: at most ${REVISIT_MAX} characters`);
    if (r?.anchor) errors.push(...(await checkAnchorField(r.anchor, `ruling|${r?.target}|${r?.reason}`)));
    if (errors.length) rejected.push({ author: "arbiter", index, errors });
    else t!.ruling = { target: r.target, ruling: r.ruling, reason: r.reason, ...(r.effort !== undefined ? { effort: r.effort } : {}), ...(typeof r.revisit === "string" && r.revisit.trim() !== "" ? { revisit: r.revisit } : {}), ...(r.anchor ? { anchor: r.anchor } : {}) };
  }

  // Fixes recorded by the developer persona. Only arbiter-accepted findings can be fixed,
  // and both the changed code and its regression test must be real.
  const fj = await readPersonaJson("developer", "developer", "fixes.json");
  for (const [index, x] of entriesOf("developer", "fixes.json", fj, "fixes")) {
    if (!isObj(x)) { rejected.push({ author: "developer", index, errors: [notObject(x)] }); continue; }
    const errors: string[] = [];
    const t = threads.get(String(x?.target));
    if (!t) errors.push(noFinding(x?.target));
    else if (!t.ruling || t.ruling.ruling !== "accept") errors.push("target: only findings the arbiter accepted can be fixed");
    if (!FIX_STATUSES.includes(x?.status)) errors.push(`status: must be one of ${FIX_STATUSES.join(", ")}`);
    if (typeof x?.summary !== "string" || x.summary.trim() === "") errors.push("summary: required");
    if (x?.status === "fixed" && (typeof x?.testCommand !== "string" || x.testCommand.trim() === "")) {
      errors.push("testCommand: a fixed entry needs the command that runs its regression test, so it can be re-run against the pre-fix code");
    }
    if (x?.status !== "skipped") {
      // Keyed on the entry as submitted (not on the file's current content), so an unchanged fixes.json entry
      // survives its anchored code being rewritten later, while an edited or new anchor still needs real evidence.
      errors.push(...(await checkAnchorField(x?.anchor, fixLedgerKey(x?.target, x?.status, x?.summary, "anchor", x?.anchor))).map((e) => "changed code " + e));
      errors.push(...(await checkAnchorField(x?.test, fixLedgerKey(x?.target, x?.status, x?.summary, "test", x?.test))).map((e) => "test " + e));
    }
    if (errors.length) rejected.push({ author: "developer", index, errors });
    else {
      t!.fix = {
        target: x.target, status: x.status, summary: x.summary,
        ...(x.testCommand ? { testCommand: x.testCommand } : {}),
        ...(x.anchor ? { anchor: x.anchor } : {}),
        ...(x.test ? { test: x.test } : {}),
      };
    }
  }

  // Replies come last so verification replies can see the recorded fix.
  for (const author of personas) {
    const j = await readPersonaJson(author, author, "replies.json");
    for (const [index, r] of entriesOf(author, "replies.json", j, "replies")) {
      if (!isObj(r)) { rejected.push({ author, index, errors: [notObject(r)] }); continue; }
      const errors: string[] = [];
      const t = threads.get(String(r?.target));
      const verifying = r?.kind === "verified" || r?.kind === "not-fixed";
      if (!t) errors.push(noFinding(r?.target));
      else if (verifying) {
        if (author === "developer") errors.push("kind: the developer cannot verify its own fix");
        else if (!t.fix) errors.push("kind: nothing to verify, no fix is recorded for this finding");
      } else if (t.persona === author) errors.push("target: a persona cannot reply to its own finding");
      if (!REPLY_KINDS.includes(r?.kind)) errors.push(`kind: must be one of ${REPLY_KINDS.join(", ")}`);
      if (typeof r?.body !== "string" || r.body.trim() === "") errors.push("body: required");
      errors.push(...(await checkAnchorField(r?.anchor, `reply|${author}|${r?.target}|${r?.kind}|${r?.body}`)));
      // A challenge must name the exact path or guard that defeats the finding, and every
      // file:line it cites must exist, so "this is wrong" cannot stand without a counter-trace.
      if (r?.kind === "challenge") {
        const refs = typeof r?.counter === "string" ? [...r.counter.matchAll(/([\w./\\-]+\.\w+):(\d+)/g)] : [];
        if (refs.length === 0) errors.push("counter: a challenge needs a counter-trace citing at least one file:line");
        const root = resolve(repoRoot);
        // Windows paths are case-insensitive, so MAIN.GO:12 is the same anchor as main.go:12 there.
        const norm = (p: string) => (process.platform === "win32" ? p.toLowerCase() : p);
        const ownAnchor = t ? norm(resolve(root, t.finding.file)) : "";
        let citesOther = false;
        let outside = false;
        for (const m of refs) {
          // Same lexical containment as anchors (validate.ts checkAnchor). The message is the
          // same whether or not the target exists, so an untrusted agent cannot probe the disk.
          const abs = resolve(root, m[1]);
          const rel = relative(root, abs);
          if (rel === "" || escapesRoot(rel) || (await realContainment(root, abs)) === "outside") { outside = true; continue; }
          const lines = await readFile(abs, "utf8").then((s) => s.split(/\r?\n/).length, () => 0);
          if (lines === 0) errors.push(`counter: ${m[1]} does not exist`);
          else if (Number(m[2]) < 1 || Number(m[2]) > lines) errors.push(`counter: ${m[1]}:${m[2]} is outside the file (${lines} lines)`);
          else if (!(t && norm(abs) === ownAnchor && Number(m[2]) === t.finding.line)) citesOther = true;
        }
        if (outside) errors.push("counter: a file:line points outside the repository");
        else if (refs.length > 0 && errors.length === 0 && !citesOther) {
          errors.push("counter: the counter-trace must cite at least one file:line other than the finding's own anchor");
        }
      }
      if (errors.length) rejected.push({ author, index, errors });
      else t!.replies.push({ author, target: r.target, kind: r.kind, body: r.body, anchor: r.anchor, ...(r.counter ? { counter: r.counter } : {}) });
    }
  }

  // Independent signal: did a static analysis tool flag the same spot? Informational, never a veto.
  const cc = await readJson(crosscheckPath(reviewsDir));
  if (cc && typeof cc === "object" && !Array.isArray(cc)) {
    // crosscheck.json is hand-editable: accept any shape, use only what is well-formed, never throw.
    const ran = cc.ran && typeof cc.ran === "object" && !Array.isArray(cc.ran) ? Object.keys(cc.ran) : [];
    const allHits: ToolHit[] = (Array.isArray(cc.hits) ? cc.hits : [])
      .filter((h: any) => h && typeof h === "object" && typeof h.file === "string" && typeof h.line === "number" && Number.isFinite(h.line))
      .map((h: any) => ({ tool: String(h.tool ?? ""), rule: String(h.rule ?? ""), file: h.file, line: h.line, message: String(h.message ?? "") }));
    // Only a well-formed stamped head that differs from a readable current HEAD counts as stale; unstamped or unreadable says nothing.
    const stamp = typeof cc.head === "string" && /^[0-9a-f]{7,64}$/i.test(cc.head) ? cc.head : "";
    const now = stamp ? currentHead(repoRoot) : null;
    const staleHead = stamp && now && now !== stamp ? stamp.slice(0, 7) : undefined;
    for (const t of threads.values()) t.tools = { ran, hits: hitsNear(allHits, t.finding.file, t.finding.line), ...(staleHead ? { staleHead } : {}) };
  }

  for (const t of threads.values()) {
    if (t.fix && t.fix.status !== "skipped") {
      const last = [...t.replies].reverse().find((r) => r.kind === "verified" || r.kind === "not-fixed");
      t.state =
        last?.kind === "not-fixed" ? "reopened" : last?.kind === "verified" && t.fix.status === "fixed" ? "verified" : "fixed-unverified";
      continue;
    }
    // "uncorroborated": no other persona examined it; silence is not agreement.
    t.state = t.ruling
      ? "ruled"
      : t.replies.some((r) => r.kind === "challenge")
        ? "disputed-unruled"
        : t.replies.some((r) => r.kind === "support" || r.kind === "extend")
          ? "agreed"
          : "uncorroborated";
  }
  const list = [...threads.values()];
  // Append-only ledger of accepted posts, so a post survives its evidence being fixed away.
  for (const t of list) {
    if (t.ruling) known.add(`ruling|${t.id}|${t.ruling.reason}`);
    for (const r of t.replies) known.add(`reply|${r.author}|${t.id}|${r.kind}|${r.body}`);
    addFixKeys(known, t);
  }
  await mkdir(reviewsDir, { recursive: true });
  await writeFile(ledgerPath, JSON.stringify([...known].sort(), null, 2) + "\n");
  await mkdir(reviewsDir, { recursive: true });
  const jsonPath = join(reviewsDir, "board.json");
  const mdPath = join(reviewsDir, "board.md");
  await writeFile(jsonPath, JSON.stringify({ threads: list, rejected }, null, 2) + "\n");
  await writeFile(mdPath, renderBoard(list));
  return { threads: list, rejected, jsonPath, mdPath };
}

const fixLedgerKey = (target: unknown, status: unknown, summary: unknown, part: string, a: any) =>
  `fix|${target}|${status}|${summary}|${part}|${a?.file}|${a?.evidence}`;

/** Ledger entries for an accepted fix: one per anchor it carries. */
function addFixKeys(known: Set<string>, t: Thread): void {
  const fix = t.fix as any;
  if (!fix) return;
  if (fix.anchor) known.add(fixLedgerKey(fix.target, fix.status, fix.summary, "anchor", fix.anchor));
  if (fix.test) known.add(fixLedgerKey(fix.target, fix.status, fix.summary, "test", fix.test));
}

const one = (s: unknown) => String(s).replace(/\s+/g, " ").replace(/`/g, "'").trim();

/** Threads the arbiter has not ruled on: every finding, whatever its severity or state (agreed or uncorroborated). Disputed ones are reported separately as UNRULED. */
export function needsRuling(threads: Thread[]): Thread[] {
  return threads.filter((t) => !t.ruling && !t.fix && t.state !== "disputed-unruled");
}

/** Threads ruled `needs-info` or `defer`: decided, but waiting for an answer or a later sprint. */
export function waitingThreads(threads: Thread[]): Thread[] {
  return threads.filter((t) => t.ruling?.ruling === "needs-info" || t.ruling?.ruling === "defer");
}

export function renderBoard(threads: Thread[]): string {
  const out = ["# Sprint board", ""];
  const by = (s: Thread["state"]) => threads.filter((t) => t.state === s).length;
  out.push(
    `${threads.length} finding(s): ${by("agreed")} corroborated, ${by("uncorroborated")} uncorroborated (no other persona examined them), ${by("ruled")} ruled, ${by("disputed-unruled")} disputed and awaiting a ruling, ${by("fixed-unverified")} fixed awaiting verification, ${by("verified")} verified, ${by("reopened")} reopened.`,
    "",
  );
  const pending = needsRuling(threads);
  if (pending.length) {
    out.push("## Needs a ruling", "", ...pending.map((t) => `- NEEDS-RULING ${one(t.id)}`), "");
  }
  const waiting = waitingThreads(threads);
  if (waiting.length) {
    out.push("## Waiting", "", "Decided, but not for this sprint: each needs an answer or a later date.", "");
    for (const t of waiting) out.push(`- ${one(t.id)} (${t.ruling!.ruling}): ${t.ruling!.revisit ? one(t.ruling!.revisit) : "no revisit text given"}`);
    out.push("");
  }
  for (const t of threads) {
    const f = t.finding;
    out.push(`## [${t.persona}] ${one(f.title)}`, "", `- ${f.severity}/${f.confidence} - ${one(f.file)}:${f.line} - ${one(f.cwe)}`, `- State: ${t.state}`, "");
    if (t.tools && t.tools.ran.length) {
      const covering = toolsCovering(t.tools.ran, f.file);
      const stale = t.tools.staleHead ? `- static tools ran on an older commit (${one(t.tools.staleHead)}): result may be stale` : "";
      if (t.tools.hits.length) {
        out.push(`- Static tools agree: ${t.tools.hits.map((h) => `${one(h.tool)} ${one(h.rule)} (line ${one(h.line)})`).join(", ")}`);
        if (stale) out.push(stale);
      } else if (stale) {
        out.push(stale);
      } else {
        out.push(covering.length ? `- Static tools (${covering.map(one).join(", ")}) did not flag this spot` : `- no static tool that ran covers this file type`);
      }
    }
    for (const r of t.replies) {
      out.push(`- **${r.author}** (${r.kind}): ${one(r.body)} - ${one(r.anchor.file)}:${r.anchor.line}`);
      if (r.counter) out.push(`  - counter-trace: ${one(r.counter)}`);
    }
    if (t.fix) {
      const where = t.fix.anchor ? ` - ${one(t.fix.anchor.file)}:${t.fix.anchor.line}` : "";
      const test = t.fix.test ? ` (test ${one(t.fix.test.file)}:${t.fix.test.line})` : "";
      out.push("", `**Fix (${t.fix.status}):** ${one(t.fix.summary)}${where}${test}`);
      if (t.fix.testCommand) out.push(`  - test command: ${one(t.fix.testCommand)}`);
    }
    if (t.ruling) out.push("", `**Ruling: ${t.ruling.ruling}${t.ruling.effort ? ` (effort: ${t.ruling.effort})` : ""}** - ${one(t.ruling.reason)}`);
    out.push("");
  }
  return out.join("\n");
}
