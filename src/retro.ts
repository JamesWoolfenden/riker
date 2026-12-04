import { readdir, readFile, writeFile, access, rename, rm, stat } from "node:fs/promises";
import { createHash } from "node:crypto";
import { dirname, join } from "node:path";
import { needsRuling, type Thread } from "./board.ts";
import { canaryVerdict, readCanary, type Verdict } from "./canary.ts";
import { loadSprintStart, runGit, type Snapshot } from "./tree.ts";

export interface PersonaMetrics {
  findings: number;
  bySeverity: Record<string, number>;
  /** what the arbiter did with this persona's findings */
  rulings: Record<string, number>;
  uncontested: number;
  /** replies this persona wrote, by kind */
  repliesWritten: Record<string, number>;
  /** challenges other personas raised against its findings */
  challengesReceived: number;
  /** its findings with a recorded fix and how those fixes ended */
  fixes: Record<string, number>;
  /** posts of this persona the board rejected on its last run */
  rejectedPosts: number;
  /** anchors that had to be relocated because code moved */
  relocatedAnchors: number;
  /** anchors whose evidence was deleted by a later change */
  goneAnchors: number;
  /** earlier baselines kept in history (how many reruns it has had) */
  reruns: number;
}

export interface Metrics {
  threads: number;
  personas: Record<string, PersonaMetrics>;
  total: { relocatedAnchors: number; goneAnchors: number; rejectedPosts: number; ledgerSize: number; reopened: number; unruled: number };
  /** present only when a canary was planted; its persona is left out of everything above */
  canary?: { id: string; persona: string; verdict: Verdict; detail: string };
}

const readJson = async (p: string): Promise<any | undefined> => {
  try {
    return JSON.parse(await readFile(p, "utf8"));
  } catch {
    return undefined;
  }
};
const bump = (o: Record<string, number>, k: string) => (o[k] = (o[k] ?? 0) + 1);
const counts = (): Record<string, number> => Object.create(null);
const blank = (): PersonaMetrics => ({
  findings: 0, bySeverity: counts(), rulings: counts(), uncontested: 0, repliesWritten: counts(), challengesReceived: 0,
  fixes: counts(), rejectedPosts: 0, relocatedAnchors: 0, goneAnchors: 0, reruns: 0,
});

/** Compute sprint metrics from .reviews/board.json (run `board` first). */
export async function computeMetrics(reviewsDir: string): Promise<Metrics> {
  const board = await readJson(join(reviewsDir, "board.json"));
  if (!board?.threads) throw new Error(`no board.json in ${reviewsDir}; run the board command first`);
  const allThreads = board.threads as Thread[];
  // a planted canary is not real work: its persona stays out of the table and the totals
  const planted = await readCanary(reviewsDir);
  const threads = planted ? allThreads.filter((t) => t.persona !== planted.persona) : allThreads;
  // persona names come from directory and author names: no prototype, so "__proto__" and "constructor" are plain keys
  const personas: Record<string, PersonaMetrics> = Object.create(null);
  const get =(p: string) => (personas[p] ??= blank());
  // findings that ended the sprint with neither a ruling nor a fix: no-ruling threads plus disputed ones nobody ruled
  const total = {
    relocatedAnchors: 0, goneAnchors: 0, rejectedPosts: 0, ledgerSize: 0, reopened: 0,
    unruled: needsRuling(threads).length + threads.filter((t) => t.state === "disputed-unruled" && !t.ruling && !t.fix).length,
  };

  const anchors = (t: Thread): { who: string; a: any }[] => [
    ...t.replies.map((r) => ({ who: r.author, a: r.anchor })),
    ...(t.ruling?.anchor ? [{ who: "arbiter", a: t.ruling.anchor }] : []),
    ...(t.fix?.anchor ? [{ who: "developer", a: t.fix.anchor }] : []),
    ...(t.fix?.test ? [{ who: "developer", a: t.fix.test }] : []),
  ];

  for (const t of threads) {
    const m = get(t.persona);
    m.findings++;
    bump(m.bySeverity, t.finding.severity);
    if (t.ruling) bump(m.rulings, t.ruling.ruling);
    if (t.state === "agreed" || t.state === "uncorroborated") m.uncontested++;
    m.challengesReceived += t.replies.filter((r) => r.kind === "challenge").length;
    if (t.fix) bump(m.fixes, t.state === "reopened" ? "reopened" : t.state === "verified" ? "verified" : t.fix.status);
    if (t.state === "reopened") total.reopened++;
    for (const r of t.replies) bump(get(r.author).repliesWritten, r.kind);
    for (const { who, a } of anchors(t)) {
      if (a?.relocatedFrom !== undefined) { get(who).relocatedAnchors++; total.relocatedAnchors++; }
      if (a?.gone) { get(who).goneAnchors++; total.goneAnchors++; }
    }
  }
  for (const r of (board.rejected ?? []) as { author: string }[]) {
    if (planted && r.author === planted.persona) continue;
    get(r.author).rejectedPosts++;
    total.rejectedPosts++;
  }
  total.ledgerSize = ((await readJson(join(reviewsDir, "accepted.json"))) as unknown[] | undefined)?.length ?? 0;
  for (const e of await readdir(reviewsDir, { withFileTypes: true })) {
    if (!e.isDirectory()) continue;
    if (!personas[e.name]) continue; // folders with no board activity (retro, history) are not personas
    try {
      personas[e.name].reruns = (await readdir(join(reviewsDir, e.name, "history"))).length;
    } catch { /* no history yet */ }
  }
  const metrics: Metrics = { threads: threads.length, personas, total };
  if (planted) {
    const { verdict, detail } = canaryVerdict(allThreads.find((t) => t.id === planted.id));
    metrics.canary = { id: planted.id, persona: planted.persona, verdict, detail };
  }
  return metrics;
}

export interface TrendTotals {
  findings: number; accept: number; reject: number; defer: number;
  /** absent in history entries written before 0.6.0 */
  needsInfo: number;
  /** findings that ended the sprint with no ruling and no fix; absent in history entries written before 0.7.0 */
  unruled: number;
  uncorroborated: number; agreed: number; challenges: number;
  repliesWritten: number; rejectedPosts: number; goneAnchors: number; relocatedAnchors: number; fixesVerified: number; fixesUnverified: number; reopened: number;
}
/** What a sprint's accepted findings say about whether more sprints on the same code still pay off. */
export interface YieldStats {
  accepted: number;
  /** accepted findings whose anchor is in code that changed since the previous sprint's head; null when that could not be judged */
  acceptedChurned: number | null;
  /** accepted findings in code untouched since the previous sprint's head; null when that could not be judged */
  acceptedUnchanged: number | null;
  acceptedBySeverity: Record<"critical" | "high" | "medium" | "low" | "info", number>;
  /** `not-fixed` verdicts on real threads */
  notFixedVerdicts: number;
  /** how many agents the sprint spawned (the `--agents` flag), null when not given */
  agents: number | null;
  /** what the churned/unchanged split was measured against; absent in entries written before 0.7.0, which used the current tree */
  baseline?: Baseline;
}
/** `sprint-start`: the tree the reviewers read (.reviews/sprint-start.json); `current-tree`: the working tree now, which includes this sprint's own fix edits. */
export type Baseline = "sprint-start" | "current-tree";
export interface HistoryEntry {
  at: string; head: string | null; boardHash: string; totals: TrendTotals; canary: Verdict | null; yield?: YieldStats;
  /** birth time of the sprint's `.reviews` folder (see `sprintIdFor`); absent in old entries and where the filesystem has none */
  sprintId?: string;
}
export interface RetroOpts {
  agents?: number;
  /** the sprint id lookup, injectable because a test cannot choose a directory's birth time */
  sprintIdOf?: (reviewsDir: string) => Promise<string | null>;
}

/** The entry the last one is compared with: the nearest earlier entry that is not the same sprint (when ids are missing, simply the previous entry). */
export function previousSprint(history: HistoryEntry[]): HistoryEntry | undefined {
  const cur = history[history.length - 1];
  if (!cur) return undefined;
  for (let i = history.length - 2; i >= 0; i--) {
    if (cur.sprintId && history[i].sprintId === cur.sprintId) continue;
    return history[i];
  }
  return undefined;
}

const TOTAL_KEYS: (keyof TrendTotals)[] = [
  "findings", "accept", "reject", "defer", "needsInfo", "unruled", "uncorroborated", "agreed", "challenges", "repliesWritten",
  "rejectedPosts", "goneAnchors", "relocatedAnchors", "fixesVerified", "fixesUnverified", "reopened",
];
/** which direction is better, only where it is unambiguous; everything else is reported as n/a */
const BETTER: Partial<Record<keyof TrendTotals, 1 | -1>> = { challenges: 1, uncorroborated: -1, rejectedPosts: -1, fixesVerified: 1, unruled: -1 };
/**
 * Totals compared as a share of the sprint's findings, because the sprints differ in size: 14 of 30 findings uncorroborated
 * followed by 10 of 18 is a rise (47% to 56%) even though the count fell. Challenges are compared per finding for the same
 * reason (an absolute count would call a sprint with fewer findings worse for having fewer things to challenge).
 */
const SHARE_KEYS: (keyof TrendTotals)[] = ["uncorroborated", "challenges"];
/** totals that only mean something in a sprint that had a fix phase; a sprint without one is not "worse" for having none */
const FIX_KEYS: (keyof TrendTotals)[] = ["fixesVerified", "fixesUnverified", "reopened"];
const hadFixPhase = (t: Partial<TrendTotals> | undefined) => num(t?.fixesVerified) + num(t?.fixesUnverified) + num(t?.reopened) > 0;

/** Sum the per-persona metrics into the sprint totals (the canary persona is already out of `metrics`). */
export function trendTotals(metrics: Metrics, threads: Thread[]): TrendTotals {
  const sum = (f: (p: PersonaMetrics) => number) => Object.values(metrics.personas).reduce((a, p) => a + f(p), 0);
  const state = (s: Thread["state"]) => threads.filter((t) => t.state === s).length;
  return {
    findings: metrics.threads,
    accept: sum((p) => p.rulings.accept ?? 0),
    reject: sum((p) => p.rulings.reject ?? 0),
    defer: sum((p) => p.rulings.defer ?? 0),
    needsInfo: sum((p) => p.rulings["needs-info"] ?? 0),
    unruled: metrics.total.unruled,
    uncorroborated: state("uncorroborated"),
    agreed: state("agreed"),
    challenges: sum((p) => p.challengesReceived),
    repliesWritten: sum((p) => Object.values(p.repliesWritten).reduce((a, n) => a + n, 0)),
    rejectedPosts: metrics.total.rejectedPosts,
    goneAnchors: metrics.total.goneAnchors,
    relocatedAnchors: metrics.total.relocatedAnchors,
    fixesVerified: state("verified"),
    fixesUnverified: state("fixed-unverified"),
    reopened: metrics.total.reopened,
  };
}

const num = (v: unknown) => (typeof v === "number" && Number.isFinite(v) ? v : 0);

/** The change against the previous entry, one line per total, labelled better/worse/same where a direction is unambiguous and n/a elsewhere. */
export function describeTrend(prev: HistoryEntry | undefined, cur: HistoryEntry): string[] {
  if (!prev) return ["first recorded sprint: nothing to compare with yet"];
  const lines: string[] = [];
  for (const k of TOTAL_KEYS) {
    const a = num(prev.totals?.[k]);
    const b = num(cur.totals[k]);
    const d = b - a;
    if ((k === "needsInfo" || k === "unruled") && (prev.totals?.[k] === undefined || cur.totals[k] === undefined)) {
      // an entry from before this total existed has nothing to compare with
      lines.push(`${k} ${prev.totals?.[k] === undefined ? "n/a" : a} -> ${cur.totals[k] === undefined ? "n/a" : b} n/a`);
      continue;
    }
    const dir = BETTER[k];
    if (k === "unruled") {
      lines.push(`${k} ${a} -> ${b} ${d === 0 ? "same" : d < 0 ? "better" : "worse"}`);
      continue;
    }
    if (SHARE_KEYS.includes(k)) {
      // an entry from before the field existed has no usable finding count: compare as n/a
      const fa = num(prev.totals?.findings);
      const fb = num(cur.totals.findings);
      const pct = (n: number, f: number) => (f > 0 ? `${n}/${f} (${Math.round((n / f) * 100)}%)` : `${n}/${f}`);
      const cmp = fa > 0 && fb > 0 && dir !== undefined && prev.totals?.[k] !== undefined ? Math.sign(b * fa - a * fb) : undefined;
      const label = cmp === undefined ? "n/a" : cmp === 0 ? "same" : cmp * dir! > 0 ? "better" : "worse";
      lines.push(`${k} ${pct(a, fa)} -> ${pct(b, fb)} ${label}`);
      continue;
    }
    const fixPhases = hadFixPhase(prev.totals) && hadFixPhase(cur.totals);
    if (FIX_KEYS.includes(k) && !fixPhases) {
      lines.push(`${k} ${a} -> ${b} (${d >= 0 ? "+" : ""}${d}) n/a (no fix phase)`);
      continue;
    }
    if (k === "fixesVerified") {
      // of the fixes attempted, how many ended verified: sprints with fewer accepted findings are not "worse" for having fewer fixes
      const attempts = (t: Partial<TrendTotals> | undefined) => num(t?.fixesVerified) + num(t?.fixesUnverified) + num(t?.reopened);
      const na = attempts(prev.totals);
      const nb = attempts(cur.totals);
      const pct = (n: number, f: number) => `${n}/${f} (${Math.round((n / f) * 100)}%)`;
      const cmp = Math.sign(b * na - a * nb);
      lines.push(`${k} ${pct(a, na)} -> ${pct(b, nb)} ${cmp === 0 ? "same" : cmp > 0 ? "better" : "worse"}`);
      continue;
    }
    const label = dir === undefined ? "n/a" : d === 0 ? "same" : d * dir > 0 ? "better" : "worse";
    lines.push(`${k} ${a} -> ${b} (${d >= 0 ? "+" : ""}${d}) ${label}`);
  }
  const pc = prev.canary ?? null;
  const cc = cur.canary;
  if (pc !== null || cc !== null) {
    const label = pc === null || cc === null ? "n/a" : pc === cc ? "same" : cc === "caught" ? "better" : pc === "caught" ? "worse" : "same";
    lines.push(`canary ${pc ?? "none"} -> ${cc ?? "none"} ${label}`);
  }
  return lines;
}

export interface Classification {
  status: "ok" | "no-previous" | "git-unavailable";
  /** ids of accepted threads anchored in code that changed between the previous head and the baseline (or in a file that did not exist then) */
  churned: string[];
  unchanged: string[];
  /** what "changed" was measured against */
  baseline: Baseline;
  /** the sprint-start commit when baseline is `sprint-start` */
  startHead?: string;
}

const posix = (p: string) => p.replace(/\\/g, "/").replace(/^\.\//, "");

/** New-side line ranges of every file in `git diff -U0` output; a hunk with no new lines (a pure deletion) adds no range. */
export function parseChangedRanges(diff: string): Map<string, [number, number][]> {
  const ranges = new Map<string, [number, number][]>();
  let file: string | null = null;
  for (const line of diff.split("\n")) {
    if (line.startsWith("+++ ")) {
      const p = line.slice(4).replace(/\r$/, "");
      file = p === "/dev/null" ? null : p.startsWith("b/") ? posix(p.slice(2)) : null;
      continue;
    }
    const m = /^@@ -\d+(?:,\d+)? \+(\d+)(?:,(\d+))? @@/.exec(line);
    if (!m || file === null) continue;
    const start = Number(m[1]);
    const count = m[2] === undefined ? 1 : Number(m[2]);
    if (count === 0) continue;
    const list = ranges.get(file) ?? [];
    list.push([start, start + count - 1]);
    ranges.set(file, list);
  }
  return ranges;
}

const DIFF_ARGS = ["-c", "core.quotepath=false", "diff", "-U0", "--no-color", "--no-ext-diff", "--no-renames", "--src-prefix=a/", "--dst-prefix=b/"];

/**
 * Split the accepted threads into CHURNED and UNCHANGED: did the code change between the previous sprint and the moment this
 * sprint's reviewers read it? Never throws: no previous head or any git failure classifies nothing.
 *
 * With a sprint-start record (`.reviews/sprint-start.json`, written by the first `snapshot`), a finding is churned when its file
 * did not exist at `prevHead`, or its line is inside a hunk of `git diff -U0 <prevHead> <startHead>` (the anchors are positions
 * in the tree the reviewers read, so they are compared with the new-side line numbers of that diff), or its file was modified
 * or untracked when the sprint started (file level: the contents then were not stored). Edits made after the sprint started,
 * the fix phase above all, do not count.
 *
 * Without one (older sprints, or `snapshot` never run) it falls back to `git diff -U0 <prevHead>` against the current working
 * tree, which does include this sprint's own edits, and the result says so (`baseline: "current-tree"`).
 */
export function classifyAccepted(repoRoot: string, prevHead: string | null | undefined, accepted: Thread[], start?: Pick<Snapshot, "head" | "files">): Classification {
  const baseline: Baseline = start ? "sprint-start" : "current-tree";
  const none = (status: Classification["status"]): Classification => ({ status, churned: [], unchanged: [], baseline, ...(start ? { startHead: start.head } : {}) });
  if (!prevHead) return none("no-previous");
  try {
    const inHead = new Set(runGit(repoRoot, ["ls-tree", "-r", "-z", "--name-only", prevHead]).split("\0").filter(Boolean).map(posix));
    // files that count as churned wholesale: dirty at sprint start, or (fallback) untracked now
    const dirty = start
      ? new Set(Object.keys(start.files).map(posix))
      : new Set(runGit(repoRoot, ["ls-files", "-z", "--others", "--exclude-standard"]).split("\0").filter(Boolean).map(posix));
    const diff = runGit(repoRoot, [...DIFF_ARGS, prevHead, ...(start ? [start.head] : [])]);
    const ranges = parseChangedRanges(diff);
    const result = none("ok");
    for (const t of accepted) {
      const file = posix(String(t.finding.file));
      const line = t.finding.line;
      const churned = !inHead.has(file) || dirty.has(file) || (ranges.get(file) ?? []).some(([a, b]) => line >= a && line <= b);
      (churned ? result.churned : result.unchanged).push(t.id);
    }
    return result;
  } catch {
    return none("git-unavailable");
  }
}

const SEVERITIES = ["critical", "high", "medium", "low", "info"] as const;

/** The yield record for this sprint from the real (non-canary) threads. */
export function computeYield(threads: Thread[], cls: Classification, agents: number | null): YieldStats {
  const accepted = threads.filter((t) => t.ruling?.ruling === "accept");
  const acceptedBySeverity = { critical: 0, high: 0, medium: 0, low: 0, info: 0 };
  for (const t of accepted) if ((SEVERITIES as readonly string[]).includes(t.finding.severity)) acceptedBySeverity[t.finding.severity as (typeof SEVERITIES)[number]]++;
  const ok = cls.status === "ok";
  return {
    accepted: accepted.length,
    acceptedChurned: ok ? cls.churned.length : null,
    acceptedUnchanged: ok ? cls.unchanged.length : null,
    acceptedBySeverity,
    notFixedVerdicts: threads.reduce((n, t) => n + t.replies.filter((r) => r.kind === "not-fixed").length, 0),
    agents,
    baseline: cls.baseline,
  };
}

const countOrNull = (v: unknown): number | null => (typeof v === "number" && Number.isFinite(v) ? v : null);
const yieldOf = (e: HistoryEntry | undefined): YieldStats | undefined => (e?.yield && typeof e.yield === "object" ? e.yield : undefined);
const delta = (a: number | null, b: number | null) => (a === null || b === null ? "n/a" : `${a} -> ${b} (${b - a >= 0 ? "+" : ""}${b - a})`);

/** The Yield block: this sprint's numbers, the change against the previous entry, and the deliberately conservative verdict. */
export function describeYield(history: HistoryEntry[], cls: Classification): string[] {
  const cur = yieldOf(history[history.length - 1]);
  if (!cur) return [];
  const prev = yieldOf(previousSprint(history));
  const out: string[] = [];
  if (cls.status === "ok") {
    out.push(`accepted this sprint: ${cur.accepted} (${cls.churned.length} in churned code, ${cls.unchanged.length} in unchanged code)`);
    out.push(`unchanged-code findings: ${cls.unchanged.length ? cls.unchanged.join(", ") : "none"}`);
    out.push(
      cls.baseline === "sprint-start"
        ? `baseline: the tree when the sprint started (${(cls.startHead ?? "").slice(0, 8)}), so this sprint's own fix edits do not count; a file that was already modified or untracked then counts as churned as a whole file, because its contents at that moment were not stored`
        : "baseline: the current tree (no .reviews/sprint-start.json), so the churned number may include this sprint's own edits",
    );
  } else {
    out.push(`accepted this sprint: ${cur.accepted} (not classified: ${cls.status === "no-previous" ? "no previous sprint to compare" : "git unavailable"})`);
  }
  const s = cur.acceptedBySeverity;
  out.push(`accepted by severity: ${SEVERITIES.map((k) => `${k} ${s[k]}`).join(", ")}`);
  out.push(`not-fixed verdicts: ${cur.notFixedVerdicts}`);
  if (cur.agents !== null) {
    out.push(`agents: ${cur.agents}${cur.accepted > 0 ? `, cost per accepted finding: ${(cur.agents / cur.accepted).toFixed(1)} agents` : ""}`);
  } else {
    out.push("agents: not given (use --agents <N> to see what each accepted finding cost)");
  }
  // an entry without a baseline field was measured against the current tree
  const mixed = prev && (prev.baseline ?? "current-tree") !== (cur.baseline ?? "current-tree");
  out.push(
    prev
      ? `change since the previous sprint: accepted ${delta(countOrNull(prev.accepted), cur.accepted)}, unchanged ${delta(countOrNull(prev.acceptedUnchanged), cur.acceptedUnchanged)}${mixed ? " (the two sprints used different baselines, so the unchanged counts are not directly comparable)" : ""}`
      : "change since the previous sprint: n/a",
  );
  const withYield = history.map(yieldOf).filter((y): y is YieldStats => !!y);
  const [last, latest] = withYield.slice(-2);
  if (withYield.length < 3) {
    out.push(`verdict: not enough sprints yet (need 3 with yield data, have ${withYield.length})`);
  } else if (countOrNull(last.acceptedUnchanged) === 0 && countOrNull(latest.acceptedUnchanged) === 0) {
    out.push(`verdict: diminishing returns on unchanged code: no accepted finding there in the last 2 sprints (new code still yields ${countOrNull(latest.acceptedChurned) ?? 0})`);
  } else if ((countOrNull(latest.acceptedUnchanged) ?? 0) > 0) {
    out.push(`verdict: unchanged code is still yielding (${latest.acceptedUnchanged} accepted)`);
  } else {
    out.push("verdict: no clear signal");
  }
  out.push("caveat: zero findings can also mean a shared blind spot, not exhaustion; check the canary result above, which is the sensitivity check for whether the personas would have caught a planted defect");
  return out;
}

/** Read the history; anything unreadable or not an array counts as empty, with a one-line warning. */
async function readHistory(path: string): Promise<{ history: HistoryEntry[]; warning?: string }> {
  let text: string;
  try {
    text = await readFile(path, "utf8");
  } catch {
    return { history: [] };
  }
  try {
    const j = JSON.parse(text);
    if (Array.isArray(j)) return { history: j.filter((e) => e && typeof e === "object" && typeof e.boardHash === "string") as HistoryEntry[] };
  } catch { /* fall through */ }
  return { history: [], warning: `${path} is not a JSON array, so it is treated as empty and will be rewritten` };
}

/**
 * The id of the sprint this `.reviews` folder belongs to: its birth time in whole milliseconds, as a string. Every sprint starts
 * with a freshly created `.reviews` (the previous one is archived, only retro-history.json is copied forward), so the value is
 * stable for the whole sprint and differs between sprints. null where the filesystem reports none (0, NaN or a failed stat).
 */
export async function sprintIdFor(reviewsDir: string): Promise<string | null> {
  try {
    const ms = (await stat(reviewsDir)).birthtimeMs;
    return Number.isFinite(ms) && ms > 0 ? String(Math.round(ms)) : null;
  } catch {
    return null;
  }
}

/** Append this sprint's entry (or replace it when the last entry is the same sprint) in retro-history.json and describe the change. */
export async function recordTrend(reviewsDir: string, metrics: Metrics, threads: Thread[], boardText: string, opts: RetroOpts = {}) {
  const path = join(reviewsDir, "retro-history.json");
  const { history, warning } = await readHistory(path);
  const repoRoot = dirname(reviewsDir);
  let head: string | null = null;
  try {
    head = runGit(repoRoot, ["rev-parse", "HEAD"]).trim() || null;
  } catch { /* not a git repo, or no commits yet */ }
  const entry: HistoryEntry = {
    at: new Date().toISOString(),
    head,
    boardHash: createHash("sha1").update(boardText).digest("hex"),
    totals: trendTotals(metrics, threads),
    canary: metrics.canary?.verdict ?? null,
  };
  const sprintId = await (opts.sprintIdOf ?? sprintIdFor)(reviewsDir);
  if (sprintId) entry.sprintId = sprintId;
  const last = history[history.length - 1];
  // the same sprint is replaced, not repeated; entries without an id (old ones, or no birth time) fall back to the board hash
  const sameSprint = last && (entry.sprintId && last.sprintId ? last.sprintId === entry.sprintId : last.boardHash === entry.boardHash);
  if (sameSprint) history.pop();
  const previous = previousSprint([...history, entry]);
  const classification = classifyAccepted(repoRoot, previous?.head, threads.filter((t) => t.ruling?.ruling === "accept"), await loadSprintStart(reviewsDir));
  entry.yield = computeYield(threads, classification, opts.agents ?? null);
  history.push(entry);
  const yieldLines = describeYield(history, classification);
  const tmp = `${path}.tmp-${process.pid}`;
  try {
    await writeFile(tmp, JSON.stringify(history, null, 2) + "\n");
    await rename(tmp, path);
  } catch (e) {
    await rm(tmp, { force: true });
    throw e;
  }
  return { entry, previous, lines: describeTrend(previous, entry), yieldLines, warning };
}

export interface Proposal {
  persona: string;
  /** prompt file the change applies to, relative to the personas directory */
  file: string;
  change: string;
  /** thread ids ("persona:title") or metric names ("total.goneAnchors", "qa.rulings") */
  evidence: string[];
}

/** Validate proposals: real persona and prompt file, non-empty change, and every piece of evidence must exist. */
export async function validateProposals(
  input: unknown, metrics: Metrics, threadIds: Set<string>, personasDir: string,
): Promise<{ accepted: Proposal[]; rejected: { index: number; errors: string[] }[] }> {
  const accepted: Proposal[] = [];
  const rejected: { index: number; errors: string[] }[] = [];
  const list = ((input as { proposals?: unknown[] })?.proposals ?? []) as any[];
  const metricOk = (ref: string): boolean => {
    const [head, ...rest] = ref.split(".");
    if (head === "total") return rest.length === 1 && Object.hasOwn(metrics.total, rest[0]);
    const p = Object.hasOwn(metrics.personas, head) ? metrics.personas[head] : undefined;
    return !!p && rest.length >= 1 && Object.hasOwn(p, rest[0]);
  };
  for (const [index, p] of list.entries()) {
    const errors: string[] = [];
    // "common" names the shared rules: it is valid for a change to _common.md and for nothing else
    const isCommon = p?.persona === "common";
    let personaOk = isCommon ? p?.file === "_common.md" : typeof p?.persona === "string" && Object.hasOwn(metrics.personas, p.persona);
    if (!personaOk && !isCommon && typeof p?.persona === "string" && /^[a-z0-9-]+$/.test(p.persona)) {
      // roles that raise no findings (developer, arbiter) still have a prompt that a retro may change
      try { await access(join(personasDir, `${p.persona}.md`)); personaOk = true; } catch { /* not a persona */ }
    }
    if (!personaOk) errors.push(isCommon ? `persona: "common" is only for proposals whose file is _common.md (got "${p?.file}")` : `persona: "${p?.persona}" is neither on the board nor has a prompt file`);
    if (typeof p?.change !== "string" || p.change.trim() === "") errors.push("change: required");
    if (typeof p?.file !== "string" || p.file.includes("..") || p.file.startsWith("/") || /^[a-zA-Z]:/.test(p.file)) {
      errors.push("file: must be a relative path inside the personas directory");
    } else {
      try { await access(join(personasDir, p.file)); } catch { errors.push(`file: ${p.file} not found in ${personasDir}`); }
    }
    if (!Array.isArray(p?.evidence) || p.evidence.length === 0) errors.push("evidence: at least one thread id or metric is required");
    else for (const ev of p.evidence) if (!(typeof ev === "string" && (threadIds.has(ev) || metricOk(ev)))) errors.push(`evidence: "${ev}" is neither a board thread nor a metric`);
    if (errors.length) rejected.push({ index, errors });
    else accepted.push({ persona: p.persona, file: p.file, change: p.change, evidence: p.evidence });
  }
  return { accepted, rejected };
}

const one = (s: string) => s.replace(/\s+/g, " ").replace(/`/g, "'").trim();

export function renderRetro(metrics: Metrics, proposals: Proposal[], trendLines?: string[], yieldLines?: string[]): string {
  const out = ["# Sprint retro", "", `${metrics.threads} findings across ${Object.keys(metrics.personas).length} personas.`, "", "## Metrics", ""];
  out.push("| persona | findings | accept | reject | defer | needs-info | uncontested | challenged | fixes | rejected posts | relocated | gone |", "|---|---|---|---|---|---|---|---|---|---|---|---|");
  for (const [name, m] of Object.entries(metrics.personas)) {
    const fx = Object.entries(m.fixes).map(([k, v]) => `${k}:${v}`).join(" ") || "-";
    out.push(`| ${name} | ${m.findings} | ${m.rulings.accept ?? 0} | ${m.rulings.reject ?? 0} | ${m.rulings.defer ?? 0} | ${m.rulings["needs-info"] ?? 0} | ${m.uncontested} | ${m.challengesReceived} | ${fx} | ${m.rejectedPosts} | ${m.relocatedAnchors} | ${m.goneAnchors} |`);
  }
  const t = metrics.total;
  out.push("", `Totals: ${t.rejectedPosts} rejected posts, ${t.relocatedAnchors} relocated anchors, ${t.goneAnchors} anchors whose evidence was fixed away, ${t.reopened} reopened fixes, ledger of ${t.ledgerSize} accepted posts.`, "");
  if (t.unruled > 0) out.push(`${t.unruled} findings ended the sprint with no decision (no ruling and no fix).`, "");
  out.push("## Canary", "");
  out.push(metrics.canary ? `CANARY ${metrics.canary.verdict}: ${one(metrics.canary.id)}. ${one(metrics.canary.detail)}` : "no canary planted", "");
  if (trendLines) {
    out.push("## Trend", "", "Change against the previous recorded sprint (better and worse are only given where one direction is clearly better).", "");
    for (const l of trendLines) out.push(`- ${one(l)}`);
    out.push("");
  }
  if (yieldLines?.length) {
    out.push("## Yield", "", "Whether more sprints on the same code are still paying off (accepted findings by whether their code changed since the previous sprint).", "");
    for (const l of yieldLines) out.push(`- ${one(l)}`);
    out.push("");
  }
  out.push("## Proposed prompt changes", "", proposals.length ? "Each needs your approval before any prompt file is edited." : "None.", "");
  proposals.forEach((p, i) => {
    out.push(`${i + 1}. **${p.persona}** (${p.file}): ${one(p.change)}`, `   Evidence: ${p.evidence.map(one).join("; ")}`);
  });
  out.push("");
  return out.join("\n");
}

/** Compute metrics, validate .reviews/retro/proposals.json if present, and write retro-metrics.json and retro.md. */
export async function processRetro(reviewsDir: string, personasDir: string, opts: RetroOpts = {}) {
  const metrics = await computeMetrics(reviewsDir);
  const boardText = await readFile(join(reviewsDir, "board.json"), "utf8");
  const board = JSON.parse(boardText);
  const ids = new Set<string>((board.threads as Thread[]).map((t) => t.id));
  const realThreads = (board.threads as Thread[]).filter((t) => t.persona !== metrics.canary?.persona);
  const raw = await readJson(join(reviewsDir, "retro", "proposals.json"));
  const { accepted, rejected } = raw ? await validateProposals(raw, metrics, ids, personasDir) : { accepted: [], rejected: [] };
  const metricsPath = join(reviewsDir, "retro-metrics.json");
  const mdPath = join(reviewsDir, "retro.md");
  const trend = await recordTrend(reviewsDir, metrics, realThreads, boardText, opts);
  await writeFile(metricsPath, JSON.stringify({ ...metrics, yield: trend.entry.yield }, null, 2) + "\n");
  await writeFile(mdPath, renderRetro(metrics, accepted, trend.warning ? [`WARNING: ${trend.warning}`, ...trend.lines] : trend.lines, trend.yieldLines));
  return { metrics, accepted, rejected, metricsPath, mdPath, trend };
}
