# Security analyser on the pi harness: design

Date: 2026-11-25. Status: approved by the user in conversation.

## Intent

An AI-only security reviewer for Go code, built on the pi coding agent
(`@mariozechner/pi-coding-agent`; the package may be moving to the
`@earendil-works` scope, so confirm on npm before installing). There is no
deterministic scanner underneath. Review quality comes from the prompt and the
agent configuration. The Go code is only the thing being analysed. TypeScript
is acceptable as the pi glue.

## Goals

- A named, read-only reviewer agent plus a skill prompt that finds real
  security problems in a Go repo.
- Findings recorded as structured data through a typed `report_finding` tool.
- Both outputs from one source of truth: `findings.json` and a rendered
  `report.md`.
- Findings that can't be traced to real code are rejected.

## Non-goals and anti-goals

- No gosec, govulncheck or `go/analysis` pass underneath.
- No auto-fix. The agent never edits the code under review.
- No CI integration in v1.
- Anti-goal: a long list of plausible but invented findings. Fewer, verified
  findings beat many unverified ones.

## Approaches considered

1. Interactive pi skill only. Least work, but the output is prose and can't be
   diffed or aggregated.
2. Headless CLI on the pi SDK (`createAgentSession`), one run per package.
   Suited to CI but the most work. Not needed yet.
3. Shared core: skill, agent type and a `report_finding` extension in one pi
   package, usable interactively, in print/JSON mode, or later via the SDK.
   **Chosen** by the user. The structured finding schema is the part that is
   hard to retrofit.

## Design

### Prompt (`SKILL.md`)

- Method: map entry points and trust boundaries, trace untrusted input to
  sinks, report only what can be shown.
- Go checklist: `os/exec`, `database/sql` string building, `net/http` (SSRF,
  timeouts, open redirects, CORS), path traversal (`filepath.Join` and `..`),
  `crypto/*` and `math/rand`, `unsafe` and cgo, `text/template` vs
  `html/template`, goroutine and map races, `InsecureSkipVerify`, hardcoded
  secrets, deserialization, and error-handling and `defer` gaps.
- Every finding is recorded by calling `report_finding`, not written as prose.
- Ends with a short narrative: what was covered and what could not be reached.
- Anti-noise rules: no finding without quoted evidence, no generic advice.

### Agent type

A named reviewer agent defined as a prompt file with a tool allowlist: read,
grep, find, ls, plus `report_finding`. No write or shell tools. First check
whether pi ships an example subagent extension that loads agent definitions
from Markdown. If so, reuse it. If not, write a thin extension that registers
the agent. Confirm pi's exact tool-restriction flags after install.

### Extension (TypeScript)

- Registers `report_finding` with a typed schema: title, severity, confidence,
  CWE, `file`, `line`, quoted evidence, data-flow trace, suggested fix.
- Collects findings during the run. At the end writes `findings.json` (source
  of truth) and renders `report.md` from it, both into `.security-review/` in the
  scanned repo.
- Validation (builder's call, agreed in conversation): reject a finding if
  the file or line does not exist, or if the quoted evidence is not on that
  line. The agent must correct or drop it.

### Output format

Plain JSON schema now. SARIF 2.1.0 for GitHub code scanning can be added later
without changing the prompt.

## Constraints

- Windows 11 host. Go 1.27 and Node 24 are installed. `pi` is not installed yet.
- Findings are written only under `.security-review/`, never into the code under
  review.

## Left to the builder

- Exact pi extension API, agent-definition mechanism and tool-restriction flags
  (verify against the installed version).
- Finding schema field names and enum values.
- Report layout for `report.md`.
- A small set of test Go repos with known issues to check the prompt and the
  validator.

## Addendum 2026-11-26: JavaScript/TypeScript and Python

Approved by the user in conversation ("yes") after the Go version passed its checks.

- One skill and one read-only agent file per language: `skills/js-security` and `skills/python-security`, with
  `agents/js-security-reviewer.md` and `agents/python-security-reviewer.md`. Same tools, same read-only allowlist.
- Reused unchanged: the validator, store, `report_finding`, `finish_review`, `findings.json` schema.
- One small code change: `renderReport` picks the code-fence language from the finding's file extension
  (it hard-coded `go`). The `report_finding` tool description stops saying "Go".
- Fixtures: `vuln-js`, `clean-js`, `vuln-py`, `clean-py`, each checked like the Go ones (recall on seeded issues,
  zero findings on clean, source unchanged).
- Non-goals unchanged. A single auto-detecting skill was considered and rejected: the checklists are long, and
  separate skills keep each prompt focused.

## Addendum 2026-11-26: output folder renamed

The output folder is now `.security-review/` (was `.go-security/`) because the analyser covers Go, JavaScript/TypeScript
and Python. Earlier references in this document and the plan were updated to match. Existing `.go-security/` results
from before the rename are not read by `security-fix`; re-run the review or move the files.
