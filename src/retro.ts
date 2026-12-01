import { readdir, readFile, writeFile, access, rename, rm } from "node:fs/promises";
import { createHash } from "node:crypto";
import { dirname, join } from "node:path";
import type { Thread } from "./board.ts";
import { canaryVerdict, readCanary, type Verdict } from "./canary.ts";
import { runGit } from "./tree.ts";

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
  total: { relocatedAnchors: number; goneAnchors: number; rejectedPosts: number; ledgerSize: number; reopened: number };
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
  const total = { relocatedAnchors: 0, goneAnchors: 0, rejectedPosts: 0, ledgerSize: 0, reopened: 0 };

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
  findings: number; accept: number; reject: number; defer: number; uncorroborated: number; agreed: number; challenges: number;
  repliesWritten: number; rejectedPosts: number; goneAnchors: number; relocatedAnchors: number; fixesVerified: number; fixesUnverified: number; reopened: number;
}
export interface HistoryEntry { at: string; head: string | null; boardHash: string; totals: TrendTotals; canary: Verdict | null }

const TOTAL_KEYS: (keyof TrendTotals)[] = [
  "findings", "accept", "reject", "defer", "uncorroborated", "agreed", "challenges", "repliesWritten",
  "rejectedPosts", "goneAnchors", "relocatedAnchors", "fixesVerified", "fixesUnverified", "reopened",
];
/** which direction is better, only where it is unambiguous; everything else is reported as n/a */
const BETTER: Partial<Record<keyof TrendTotals, 1 | -1>> = { challenges: 1, uncorroborated: -1, rejectedPosts: -1, fixesVerified: 1 };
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
    const b = cur.totals[k];
    const d = b - a;
    const dir = BETTER[k];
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

/** Append (or, for an unchanged board, replace) this sprint's entry in retro-history.json and describe the change. */
export async function recordTrend(reviewsDir: string, metrics: Metrics, threads: Thread[], boardText: string) {
  const path = join(reviewsDir, "retro-history.json");
  const { history, warning } = await readHistory(path);
  let head: string | null = null;
  try {
    head = runGit(dirname(reviewsDir), ["rev-parse", "HEAD"]).trim() || null;
  } catch { /* not a git repo, or no commits yet */ }
  const entry: HistoryEntry = {
    at: new Date().toISOString(),
    head,
    boardHash: createHash("sha1").update(boardText).digest("hex"),
    totals: trendTotals(metrics, threads),
    canary: metrics.canary?.verdict ?? null,
  };
  if (history.length && history[history.length - 1].boardHash === entry.boardHash) history.pop();
  const previous = history[history.length - 1];
  history.push(entry);
  const tmp = `${path}.tmp-${process.pid}`;
  try {
    await writeFile(tmp, JSON.stringify(history, null, 2) + "\n");
    await rename(tmp, path);
  } catch (e) {
    await rm(tmp, { force: true });
    throw e;
  }
  return { entry, previous, lines: describeTrend(previous, entry), warning };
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

export function renderRetro(metrics: Metrics, proposals: Proposal[], trendLines?: string[]): string {
  const out = ["# Sprint retro", "", `${metrics.threads} findings across ${Object.keys(metrics.personas).length} personas.`, "", "## Metrics", ""];
  out.push("| persona | findings | accept | reject | defer | uncontested | challenged | fixes | rejected posts | relocated | gone |", "|---|---|---|---|---|---|---|---|---|---|---|");
  for (const [name, m] of Object.entries(metrics.personas)) {
    const fx = Object.entries(m.fixes).map(([k, v]) => `${k}:${v}`).join(" ") || "-";
    out.push(`| ${name} | ${m.findings} | ${m.rulings.accept ?? 0} | ${m.rulings.reject ?? 0} | ${m.rulings.defer ?? 0} | ${m.uncontested} | ${m.challengesReceived} | ${fx} | ${m.rejectedPosts} | ${m.relocatedAnchors} | ${m.goneAnchors} |`);
  }
  const t = metrics.total;
  out.push("", `Totals: ${t.rejectedPosts} rejected posts, ${t.relocatedAnchors} relocated anchors, ${t.goneAnchors} anchors whose evidence was fixed away, ${t.reopened} reopened fixes, ledger of ${t.ledgerSize} accepted posts.`, "");
  out.push("## Canary", "");
  out.push(metrics.canary ? `CANARY ${metrics.canary.verdict}: ${one(metrics.canary.id)}. ${one(metrics.canary.detail)}` : "no canary planted", "");
  if (trendLines) {
    out.push("## Trend", "", "Change against the previous recorded sprint (better and worse are only given where one direction is clearly better).", "");
    for (const l of trendLines) out.push(`- ${one(l)}`);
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
export async function processRetro(reviewsDir: string, personasDir: string) {
  const metrics = await computeMetrics(reviewsDir);
  const boardText = await readFile(join(reviewsDir, "board.json"), "utf8");
  const board = JSON.parse(boardText);
  const ids = new Set<string>((board.threads as Thread[]).map((t) => t.id));
  const realThreads = (board.threads as Thread[]).filter((t) => t.persona !== metrics.canary?.persona);
  const raw = await readJson(join(reviewsDir, "retro", "proposals.json"));
  const { accepted, rejected } = raw ? await validateProposals(raw, metrics, ids, personasDir) : { accepted: [], rejected: [] };
  const metricsPath = join(reviewsDir, "retro-metrics.json");
  const mdPath = join(reviewsDir, "retro.md");
  const trend = await recordTrend(reviewsDir, metrics, realThreads, boardText);
  await writeFile(metricsPath, JSON.stringify(metrics, null, 2) + "\n");
  await writeFile(mdPath, renderRetro(metrics, accepted, trend.warning ? [`WARNING: ${trend.warning}`, ...trend.lines] : trend.lines));
  return { metrics, accepted, rejected, metricsPath, mdPath, trend };
}
