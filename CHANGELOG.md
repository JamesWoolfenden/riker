# Changelog

All notable changes to riker. The format follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/).

## [0.3.1] - 2026-12-01

### Changed

- Persona prompts, from the six proposals approved in the retro:
  - `developer`: a regression test must fail on an assertion about the behaviour in the finding (not on an import or syntax error) and the failing assertion is quoted; source, test and docs files are edited only with the Edit or Write tools, never heredocs or `sed`, with a control-byte check after every edit; choose anchors on lines later fixes are unlikely to rewrite and re-check earlier entries when editing an anchored file; run `board` as the last action and fix any `REJECTED developer` entry.
  - Common persona rules: validate your own `replies.json` (valid JSON, no `REJECTED <persona>` line) before finishing; reply to `uncorroborated` findings first; a fix verifier must try to defeat the fix with real probes through the real entry point and report them.
- The `sprint-review` skill points the verify step at the new "When asked to verify a fix" section.
- The README now describes the cross-check step, the ruling rules and the `board` exit code, the shape and path checks, and the pi variant's output protections; this changelog was added. The README test now checks the Cross-check bullet for the `--semgrep-config` network and metrics caveat.

### Fixed

- The accepted-posts ledger (`.reviews/accepted.json`) now covers fix entries as well as replies and rulings, so an unchanged `fixes.json` entry keeps its anchors when later work rewrites the anchored line, while an edited or new anchor still needs real evidence.

## [0.3.0] - 2026-12-01

### Added

- The clone can live anywhere. Skills and personas refer to it as `<riker>`, resolved from `RIKER_HOME` or from the real path of the linked skill folder. The `retro` default personas directory is found relative to `cli.ts`.
- Tests for the analyser runner (`runTools`) and the CLI `crosscheck` command, with fake tools; tests that no hard-coded clone path remains in the README or skills.

### Changed

- Anchors, counter-traces and other file references are checked against real paths: symlinks and junctions are followed, so they cannot reach outside the repo, and over-long paths are rejected with the same message as any other outside path.

## [0.2.4] - 2026-12-01

### Fixed

- The pi store refuses to write through a symlink or junction, or outside the repo.
- A draft with the wrong top-level shape (`findings`, `narrative` or `previous`) fails with a clear message.
- `crosscheck` records the commit it ran on; `board` warns when the result is from an older commit and says when no tool that ran covers the file type.
- `retro` no longer resolves prototype keys such as `__proto__` and `constructor` as persona or metric names.
- The security skills cannot be launched by a model on its own (`disable-model-invocation`); the `sprint-task` agent count is stated up front.

## [0.2.3] - 2026-12-01

### Fixed

- The board validates the shape of each finding and rejects entries nested too deeply; rendering tolerates non-string values.
- File names that begin with `..` (such as `..foo.go`) are no longer treated as leaving the repo.
- The own-anchor check for counter-traces is case-insensitive on Windows.
- A disputed high-severity finding is no longer reported twice as needing a ruling.

## [0.2.2] - 2026-12-01

### Added

- `board` exits non-zero while a thread is `NEEDS-RULING` (every high finding and every uncorroborated medium or higher).

### Fixed

- Persona files that cannot be read, are not valid JSON, or are not a JSON object are reported as rejections instead of being dropped.
- Finding titles must be unique per persona, because thread ids are `persona:title`.
- Counter-trace references must stay inside the repo.

## [0.2.1] - 2026-12-01

### Fixed

- Tools and git are invoked safely: found on `PATH` outside the reviewed repo, run by absolute path, with repo-controlled hooks, filters and pagers neutralised.
- A whitespace regex in the baseline comparison that matched the letter `s`.
- A hard-coded path in the README.

## [0.2.0] - 2026-12-01

### Added

- Adversarial rigour: a `challenge` needs a counter-trace of real `file:line` references; a finding no other persona examined is `uncorroborated`, not agreed; a `fixed` entry needs a `testCommand`, which the orchestrator re-runs against the pre-fix code.
- `crosscheck`: runs semgrep, gosec and bandit when installed, and `board` shows beside each finding whether a tool flagged the same spot.

## [0.1.0] - 2026-11-30

### Added

- The validator: findings must quote their line exactly and give a trace; baselines for reruns.
- Skills for Go, JavaScript and Python security review, and `security-fix`.
- `sprint-review`: reliability, QA, business-analyst and security personas, refinement, an arbiter, a fix phase and a retro, merged into `.reviews/board.md`.
- `sprint-task`: planner, arbiter, developer and QA acceptance flow, validated by `tasks`.
- The tree snapshot and check, so findings made on changed code are flagged.
- A variant for the pi coding agent.
