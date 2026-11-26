# Security Analyser Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** A pi package that gives pi a read-only Go security reviewer agent, a `report_finding` tool that validates findings against the real code, and `findings.json` plus `report.md` output.

**Architecture:** Pure TypeScript modules (schema, validator, store, renderer) hold all logic and are unit-tested with `node --test`. A thin pi extension registers `report_finding` over them. A skill prompt and an agent definition carry the review method. Pi-specific API names are unverified in the spec, so Task 1 pins them down before anything depends on them.

**Tech Stack:** TypeScript on Node 24 (runs `.ts` directly, erasable syntax only), `node:test`, pi coding agent (`@mariozechner/pi-coding-agent`, possibly now `@earendil-works/pi-coding-agent`).

**Spec:** `docs/superpowers/specs/2026-11-25-security-analyser-design.md`

## Global Constraints

- Windows 11 host; Go 1.27 and Node 24 installed; `pi` not installed yet.
- No scanner under the agent: no gosec, govulncheck or `go/analysis`.
- Agent is read-only: tools are read, grep, find, ls and `report_finding`. No write or shell tools.
- Findings are written only under `.security-review/` in the scanned repo, never into the code under review.
- `findings.json` is the source of truth; `report.md` is rendered from it.
- A finding is rejected if its file or line does not exist, or its quoted evidence is not on that line.
- JSON schema is plain now; SARIF is out of scope.
- `C:\code\coder` is a git repo (`main`, initialised 2026-11-25). Commit steps are omitted from the tasks; commit only when the user asks. Never add `Co-Authored-By` or "Generated with Claude Code" lines to commits.

## Review Focus

- A `file` containing `..` or an absolute path that escapes the repo root is rejected, never read.
- Go files with CRLF line endings still validate (line numbers and evidence match).
- Evidence differing from the source only in tabs vs spaces or surrounding whitespace still validates.
- The same finding reported twice (same file, line, CWE) appears once in the output.
- A run with zero findings still writes `findings.json` (empty list) and a `report.md` that shows the narrative.

## File Structure

- `package.json`, `tsconfig.json`: package metadata, `test` script, pi package manifest (shape confirmed in Task 1).
- `src/schema.ts`: `Finding` type and its enum values.
- `src/validate.ts`: `validateFinding`.
- `src/store.ts`: `FindingStore` (collect, dedupe, write JSON).
- `src/report.ts`: `renderReport`.
- `src/extension.ts`: pi extension registering `report_finding`.
- `skills/go-security/SKILL.md`: methodology, Go checklist, output rules.
- `agents/go-security-reviewer.md`: agent definition (or whatever Task 1 shows pi needs).
- `test/*.test.ts`: unit tests. `fixtures/`: small Go repos with known issues.
- `docs/pi-notes.md`: verified pi facts from Task 1.

---

### Task 1: Install pi and verify its extension and agent APIs

**Files:**
- Create: `docs/pi-notes.md`, `package.json`, `tsconfig.json`

**Interfaces:**
- Produces: `docs/pi-notes.md` recording the exact (a) npm package name that installs, (b) extension entry-point shape and the call that registers a tool, (c) how a tool's result and errors are returned to the model, (d) how a skill is discovered, (e) whether a subagent example extension loading Markdown agent definitions exists, and the agent file's frontmatter fields, (f) the flag for restricting tools, (g) how to detect session end for writing output. Tasks 5, 6 and 7 must follow these notes over any guess in this plan.

- [ ] **Step 1: Install pi globally.** Try `npm install -g @mariozechner/pi-coding-agent`; if it is deprecated or missing, use `@earendil-works/pi-coding-agent`. Run `pi --version`. Expected: a version prints.
- [ ] **Step 2: Read pi's docs.** Read the installed package's `README.md` and `docs/` (extensions, skills, sdk, packages) in its install directory. Answer (a) to (g) above in `docs/pi-notes.md`, quoting the doc line for each.
- [ ] **Step 3: Prove the tool-registration shape.** Create a throwaway extension in a scratch dir that registers a `ping` tool returning "pong". Run `pi -p "call the ping tool" -e <path>` (adjust per notes). Expected: output contains "pong". Delete the scratch extension.
- [ ] **Step 4: Create `package.json` and `tsconfig.json`.** `package.json` has `"type": "module"`, a `test` script `node --test test/`, and the pi package manifest found in step 2. `tsconfig.json` has `erasableSyntaxOnly`, `strict`, `noEmit`.
- [ ] **Step 5: Run `npm test`.** Expected: passes with zero tests (or "no tests"), proving the runner works.

### Task 2: Finding schema and validator

**Files:**
- Create: `src/schema.ts`, `src/validate.ts`, `test/validate.test.ts`, `fixtures/basic/main.go`, `fixtures/basic/crlf.go`

**Interfaces:**
- Produces in `src/schema.ts`: `type Severity = "critical" | "high" | "medium" | "low" | "info"`; `type Confidence = "high" | "medium" | "low"`; `interface Finding { title: string; severity: Severity; confidence: Confidence; cwe: string; file: string; line: number; evidence: string; trace: string[]; fix: string }`. `cwe` matches `CWE-\d+`. `file` is repo-relative with forward slashes. `line` is 1-based.
- Produces in `src/validate.ts`: `validateFinding(input: unknown, repoRoot: string): Promise<{ ok: true; finding: Finding } | { ok: false; errors: string[] }>`. Errors are human-readable strings the model can act on.

- [ ] **Step 1: Write failing tests in `test/validate.test.ts`.** Each test name states its assertion. Fixture `basic/main.go` has `exec.Command("sh", "-c", userInput)` on line 12. `crlf.go` is the same shape with CRLF endings.
  - accepts a valid finding whose evidence is on the stated line
  - rejects a missing `file`, naming the field in `errors`
  - rejects `cwe: "79"` (must be `CWE-79`)
  - rejects a file that does not exist
  - rejects `line: 999` beyond the file's end
  - rejects evidence not present on the stated line
  - rejects `file: "../outside.go"` and an absolute path outside the repo, without reading it
  - accepts a valid finding in `crlf.go`
  - accepts evidence that differs only in tabs vs spaces or surrounding whitespace
- [ ] **Step 2: Run `npm test`.** Expected: FAIL, modules not found.
- [ ] **Step 3: Implement `src/schema.ts` and `validateFinding`.** Resolve `file` against `repoRoot` and reject if the resolved path is not inside it. Read the file, split on `\r?\n`, compare after collapsing whitespace runs to single spaces and trimming. Collect all errors rather than stopping at the first.
- [ ] **Step 4: Run `npm test`.** Expected: all pass.

### Task 3: Finding store with dedupe and JSON output

**Files:**
- Create: `src/store.ts`, `test/store.test.ts`

**Interfaces:**
- Consumes: `Finding` from `src/schema.ts`.
- Produces: `class FindingStore { constructor(repoRoot: string); add(f: Finding): { added: boolean }; setNarrative(text: string): void; get findings(): Finding[]; get narrative(): string; writeJson(): Promise<string> }`. `writeJson` writes `<repoRoot>/.security-review/findings.json` as `{ "findings": Finding[], "narrative": string }`, creating the directory, and returns the path. Dedupe key is `file + line + cwe`; a duplicate returns `{ added: false }`.

- [ ] **Step 1: Write failing tests** using a temp dir:
  - `add` returns `{ added: true }` then `{ added: false }` for the same file, line and CWE, and `findings` has length 1
  - same file and line with a different CWE is kept
  - `writeJson` creates `.security-review/findings.json` that parses to the stored findings and narrative
  - `writeJson` with no findings writes `{"findings": [], "narrative": ""}`
- [ ] **Step 2: Run `npm test`.** Expected: FAIL.
- [ ] **Step 3: Implement `FindingStore`.** Keep a `Map` keyed by the dedupe key.
- [ ] **Step 4: Run `npm test`.** Expected: all pass.

### Task 4: Markdown report renderer

**Files:**
- Create: `src/report.ts`, `test/report.test.ts`

**Interfaces:**
- Consumes: `Finding`.
- Produces: `renderReport(findings: Finding[], narrative: string): string`. Also `FindingStore.writeReport(): Promise<string>` is added in this task: it writes `<repoRoot>/.security-review/report.md` from `renderReport` and returns the path.

- [ ] **Step 1: Write failing tests:**
  - findings are ordered critical to info, then by file and line
  - each finding shows title, severity, confidence, CWE, `file:line`, a fenced evidence block, numbered trace steps and the fix
  - with zero findings the output contains the narrative and a "No findings reported" line
  - a title containing Markdown characters (`#`, backticks) does not break the heading structure (escaped or fenced)
  - `writeReport` after `writeJson` produces both files in `.security-review/`
- [ ] **Step 2: Run `npm test`.** Expected: FAIL.
- [ ] **Step 3: Implement `renderReport` and `FindingStore.writeReport`** in `src/store.ts`, importing from `src/report.ts`.
- [ ] **Step 4: Run `npm test`.** Expected: all pass.

### Task 5: pi extension registering `report_finding`

**Files:**
- Create: `src/extension.ts`, `test/extension.test.ts`

**Interfaces:**
- Consumes: `validateFinding`, `FindingStore`, and the registration API recorded in `docs/pi-notes.md`.
- Produces: the default-exported pi extension. It registers `report_finding` with the `Finding` fields as its parameter schema, plus a second tool `finish_review(narrative: string)` that sets the narrative and writes both output files. The repo root is the session's working directory. On a failed validation `report_finding` returns the `errors` as an error result so the model can fix or drop the finding. On success it returns "recorded" (or "duplicate, ignored").

- [ ] **Step 1: Write failing tests** around an extracted `handleReportFinding(store, repoRoot, input)` and `handleFinish(store, narrative)` (plain functions the extension wraps), so they run without pi:
  - invalid input returns an error result containing the validator's messages and leaves the store empty
  - valid input is recorded; the same input again returns the duplicate message
  - `handleFinish` writes both files and returns their paths
- [ ] **Step 2: Run `npm test`.** Expected: FAIL.
- [ ] **Step 3: Implement the handlers and the extension wrapper** per `docs/pi-notes.md`. If pi supports a session-end hook, also flush there so a run that forgets `finish_review` still writes output.
- [ ] **Step 4: Run `npm test`.** Expected: all pass.
- [ ] **Step 5: Smoke-test in pi.** Run `pi -p "call report_finding with an invalid finding, then print the error" -e src/extension.ts` (flags per notes) against `fixtures/basic`. Expected: the validator's error text appears.

### Task 6: Skill prompt and agent definition

**Files:**
- Create: `skills/go-security/SKILL.md`, `agents/go-security-reviewer.md` (format per `docs/pi-notes.md`)

**Interfaces:**
- Consumes: the tool names `report_finding` and `finish_review` and the `Finding` field names from Tasks 2 and 5.
- Produces: a skill discoverable by pi and a reviewer agent whose tool allowlist is exactly read, grep, find, ls, `report_finding`, `finish_review`.

- [ ] **Step 1: Write `SKILL.md`** with these sections, using the spec's content: method (map entry points and trust boundaries, trace untrusted input to sinks, report only what can be shown); the Go checklist from the spec; the rule that every finding goes through `report_finding` and a rejected finding must be corrected or dropped; the anti-noise rules (quoted evidence required, no generic advice); and an instruction to finish by calling `finish_review` with a narrative of what was covered and what could not be reached.
- [ ] **Step 2: Write the agent definition** with the allowlist above and a one-paragraph role statement pointing at the skill.
- [ ] **Step 3: Verify discovery and restriction.** Run pi with the package loaded (per notes) and ask it to list its skills and tools. Expected: the skill appears and the agent has no write or shell tool. Ask it to create a file. Expected: refusal or no such tool.

### Task 7: Fixtures and end-to-end check

**Files:**
- Create: `fixtures/vuln-web/` (a small Go module), `fixtures/clean/` (a small Go module with none of the seeded issues), `test/e2e.md` (manual checklist)

**Interfaces:**
- Consumes: the whole package.
- Produces: `fixtures/vuln-web` seeded with at least: SQL built by string concatenation, `exec.Command("sh","-c", r.URL.Query().Get("cmd"))`, a path traversal via `filepath.Join(base, r.URL.Query().Get("f"))`, `InsecureSkipVerify: true`, and `math/rand` for a token. The seeded file and line of each is listed in `test/e2e.md`.

- [ ] **Step 1: Write the two fixture modules.** Confirm both compile: run `go build ./...` in each. Expected: no errors.
- [ ] **Step 2: Run the reviewer on `fixtures/vuln-web`** with the agent and package loaded (command per notes), headless. Expected: `.security-review/findings.json` and `report.md` exist inside `fixtures/vuln-web`.
- [ ] **Step 3: Check recall.** Compare `findings.json` against the seeded list in `test/e2e.md`. Expected: every seeded issue is found with the right file and line. Record any miss and tighten the prompt in `SKILL.md`, then rerun.
- [ ] **Step 4: Check precision.** Run on `fixtures/clean`. Expected: zero findings, and `report.md` shows the narrative and "No findings reported". Any finding here is a false positive to address in the prompt.
- [ ] **Step 5: Confirm read-only.** Verify no file outside `.security-review/` changed in either fixture (compare file hashes before and after). Expected: identical.
