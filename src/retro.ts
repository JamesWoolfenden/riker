import { readdir, readFile, writeFile, access } from "node:fs/promises";
import { join } from "node:path";
import type { Thread } from "./board.ts";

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
  const threads = board.threads as Thread[];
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
  return { threads: threads.length, personas, total };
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
    let personaOk = typeof p?.persona === "string" && Object.hasOwn(metrics.personas, p.persona);
    if (!personaOk && typeof p?.persona === "string" && /^[a-z0-9-]+$/.test(p.persona)) {
      // roles that raise no findings (developer, arbiter) still have a prompt that a retro may change
      try { await access(join(personasDir, `${p.persona}.md`)); personaOk = true; } catch { /* not a persona */ }
    }
    if (!personaOk) errors.push(`persona: "${p?.persona}" is neither on the board nor has a prompt file`);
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

export function renderRetro(metrics: Metrics, proposals: Proposal[]): string {
  const out = ["# Sprint retro", "", `${metrics.threads} findings across ${Object.keys(metrics.personas).length} personas.`, "", "## Metrics", ""];
  out.push("| persona | findings | accept | reject | defer | uncontested | challenged | fixes | rejected posts | relocated | gone |", "|---|---|---|---|---|---|---|---|---|---|---|");
  for (const [name, m] of Object.entries(metrics.personas)) {
    const fx = Object.entries(m.fixes).map(([k, v]) => `${k}:${v}`).join(" ") || "-";
    out.push(`| ${name} | ${m.findings} | ${m.rulings.accept ?? 0} | ${m.rulings.reject ?? 0} | ${m.rulings.defer ?? 0} | ${m.uncontested} | ${m.challengesReceived} | ${fx} | ${m.rejectedPosts} | ${m.relocatedAnchors} | ${m.goneAnchors} |`);
  }
  const t = metrics.total;
  out.push("", `Totals: ${t.rejectedPosts} rejected posts, ${t.relocatedAnchors} relocated anchors, ${t.goneAnchors} anchors whose evidence was fixed away, ${t.reopened} reopened fixes, ledger of ${t.ledgerSize} accepted posts.`, "");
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
  const board = await readJson(join(reviewsDir, "board.json"));
  const ids = new Set<string>((board.threads as Thread[]).map((t) => t.id));
  const raw = await readJson(join(reviewsDir, "retro", "proposals.json"));
  const { accepted, rejected } = raw ? await validateProposals(raw, metrics, ids, personasDir) : { accepted: [], rejected: [] };
  const metricsPath = join(reviewsDir, "retro-metrics.json");
  const mdPath = join(reviewsDir, "retro.md");
  await writeFile(metricsPath, JSON.stringify(metrics, null, 2) + "\n");
  await writeFile(mdPath, renderRetro(metrics, accepted));
  return { metrics, accepted, rejected, metricsPath, mdPath };
}
