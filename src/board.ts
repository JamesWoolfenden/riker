import { mkdir, readdir, readFile, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { resolveAnchor } from "./validate.ts";
import type { Finding } from "./schema.ts";
import { hitsNear, crosscheckPath, type ToolHit } from "./crosscheck.ts";

export const REPLY_KINDS = ["challenge", "support", "extend", "verified", "not-fixed"] as const;
export const FIX_STATUSES = ["fixed", "fixed-unverified", "skipped"] as const;
export const RULINGS = ["accept", "reject", "defer", "escalate"] as const;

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
  tools?: { ran: string[]; hits: ToolHit[] };
  state: "uncorroborated" | "agreed" | "disputed-unruled" | "ruled" | "fixed-unverified" | "verified" | "reopened";
}
export interface BoardResult {
  threads: Thread[];
  rejected: { author: string; index: number; errors: string[] }[];
  jsonPath: string;
  mdPath: string;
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
  for (const persona of personas) {
    const j = await readJson(join(reviewsDir, persona, "findings.json"));
    for (const f of (j?.findings ?? []) as Finding[]) {
      const id = `${persona}:${f.title}`;
      threads.set(id, { id, persona, finding: f, replies: [], state: "agreed" });
    }
  }
  const rejected: BoardResult["rejected"] = [];

  // Posts accepted on an earlier run. When a fix deletes the code a post pointed at (a ruling
  // about a bug, say), that post stays valid; a brand new post still needs real evidence.
  const prev = await readJson(join(reviewsDir, "board.json"));
  const ledgerPath = join(reviewsDir, "accepted.json");
  const known = new Set<string>(((await readJson(ledgerPath)) as string[] | undefined) ?? []);
  for (const t of (prev?.threads ?? []) as Thread[]) {
    if (t.ruling) known.add(`ruling|${t.id}|${t.ruling.reason}`);
    for (const r of t.replies ?? []) known.add(`reply|${r.author}|${t.id}|${r.kind}|${r.body}`);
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

  const rj = await readJson(join(reviewsDir, "arbiter", "rulings.json"));
  for (const [index, r] of ((rj?.rulings ?? []) as any[]).entries()) {
    const errors: string[] = [];
    const t = threads.get(String(r?.target));
    if (!t) errors.push(`target: no finding "${r?.target}"`);
    if (!RULINGS.includes(r?.ruling)) errors.push(`ruling: must be one of ${RULINGS.join(", ")}`);
    if (typeof r?.reason !== "string" || r.reason.trim() === "") errors.push("reason: required");
    if (r?.anchor) errors.push(...(await checkAnchorField(r.anchor, `ruling|${r?.target}|${r?.reason}`)));
    if (errors.length) rejected.push({ author: "arbiter", index, errors });
    else t!.ruling = { target: r.target, ruling: r.ruling, reason: r.reason, ...(r.anchor ? { anchor: r.anchor } : {}) };
  }

  // Fixes recorded by the developer persona. Only arbiter-accepted findings can be fixed,
  // and both the changed code and its regression test must be real.
  const fj = await readJson(join(reviewsDir, "developer", "fixes.json"));
  for (const [index, x] of ((fj?.fixes ?? []) as any[]).entries()) {
    const errors: string[] = [];
    const t = threads.get(String(x?.target));
    if (!t) errors.push(`target: no finding "${x?.target}"`);
    else if (!t.ruling || t.ruling.ruling !== "accept") errors.push("target: only findings the arbiter accepted can be fixed");
    if (!FIX_STATUSES.includes(x?.status)) errors.push(`status: must be one of ${FIX_STATUSES.join(", ")}`);
    if (typeof x?.summary !== "string" || x.summary.trim() === "") errors.push("summary: required");
    if (x?.status === "fixed" && (typeof x?.testCommand !== "string" || x.testCommand.trim() === "")) {
      errors.push("testCommand: a fixed entry needs the command that runs its regression test, so it can be re-run against the pre-fix code");
    }
    if (x?.status !== "skipped") {
      errors.push(...(await checkAnchorField(x?.anchor)).map((e) => "changed code " + e));
      errors.push(...(await checkAnchorField(x?.test)).map((e) => "test " + e));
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
    const j = await readJson(join(reviewsDir, author, "replies.json"));
    for (const [index, r] of ((j?.replies ?? []) as any[]).entries()) {
      const errors: string[] = [];
      const t = threads.get(String(r?.target));
      const verifying = r?.kind === "verified" || r?.kind === "not-fixed";
      if (!t) errors.push(`target: no finding "${r?.target}"`);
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
        for (const m of refs) {
          const lines = await readFile(resolve(repoRoot, m[1]), "utf8").then((s) => s.split(/\r?\n/).length, () => 0);
          if (lines === 0) errors.push(`counter: ${m[1]} does not exist`);
          else if (Number(m[2]) < 1 || Number(m[2]) > lines) errors.push(`counter: ${m[1]}:${m[2]} is outside the file (${lines} lines)`);
        }
      }
      if (errors.length) rejected.push({ author, index, errors });
      else t!.replies.push({ author, target: r.target, kind: r.kind, body: r.body, anchor: r.anchor, ...(r.counter ? { counter: r.counter } : {}) });
    }
  }

  // Independent signal: did a static analysis tool flag the same spot? Informational, never a veto.
  const cc = await readJson(crosscheckPath(reviewsDir));
  if (cc) {
    for (const t of threads.values()) t.tools = { ran: Object.keys(cc.ran ?? {}), hits: hitsNear(cc.hits ?? [], t.finding.file, t.finding.line) };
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

const one = (s: string) => s.replace(/\s+/g, " ").replace(/`/g, "'").trim();

export function renderBoard(threads: Thread[]): string {
  const out = ["# Sprint board", ""];
  const by = (s: Thread["state"]) => threads.filter((t) => t.state === s).length;
  out.push(
    `${threads.length} finding(s): ${by("agreed")} corroborated, ${by("uncorroborated")} uncorroborated (no other persona examined them),${by("ruled")} ruled, ${by("disputed-unruled")} disputed and awaiting a ruling, ${by("fixed-unverified")} fixed awaiting verification, ${by("verified")} verified, ${by("reopened")} reopened.`,
    "",
  );
  for (const t of threads) {
    const f = t.finding;
    out.push(`## [${t.persona}] ${one(f.title)}`, "", `- ${f.severity}/${f.confidence} - ${one(f.file)}:${f.line} - ${one(f.cwe)}`, `- State: ${t.state}`, "");
    if (t.tools && t.tools.ran.length) {
      out.push(t.tools.hits.length ? `- Static tools agree: ${t.tools.hits.map((h) => `${h.tool} ${h.rule} (line ${h.line})`).join(", ")}` : `- Static tools (${t.tools.ran.join(", ")}) did not flag this spot`);
    }
    for (const r of t.replies) {
      out.push(`- **${r.author}** (${r.kind}): ${one(r.body)} - ${one(r.anchor.file)}:${r.anchor.line}`);
      if (r.counter) out.push(`  - counter-trace: ${one(r.counter)}`);
    }
    if (t.fix) {
      const where = t.fix.anchor ? ` - ${one(t.fix.anchor.file)}:${t.fix.anchor.line}` : "";
      const test = t.fix.test ? ` (test ${one(t.fix.test.file)}:${t.fix.test.line})` : "";
      out.push("", `**Fix (${t.fix.status}):** ${one(t.fix.summary)}${where}${test}`);
    }
    if (t.ruling) out.push("", `**Ruling: ${t.ruling.ruling}** - ${one(t.ruling.reason)}`);
    out.push("");
  }
  return out.join("\n");
}
