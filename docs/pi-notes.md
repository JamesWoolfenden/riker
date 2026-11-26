# Verified pi facts (Task 1)

Verified 2026-11-25 against the installed package; docs at
`%APPDATA%\npm\node_modules\@earendil-works\pi-coding-agent\docs\`.

- (a) Package: `@mariozechner/pi-coding-agent` is deprecated ("use @earendil-works/pi-coding-agent").
  `npm install -g @earendil-works/pi-coding-agent` gives `pi --version` = 1.6.1.
- (b) Extension: a `.ts` file whose default export is `function (pi: ExtensionAPI)`.
  Import types from `@earendil-works/pi-coding-agent`, schemas via `import { Type } from "typebox"`
  (host-provided, do not list in dependencies). Register with
  `pi.registerTool({ name, label, description, parameters, async execute(toolCallId, params, signal, onUpdate, ctx) })`
  returning `{ content: [{ type: "text", text }], details: {} }`. (extensions.md "Quick Start", l.90-103)
- (c) Errors: "signaled by throwing or by returning `isError: true`; a thrown error is caught, reported to the LLM
  as an error result" (extensions.md l.3265). Validation errors become tool errors the model sees.
- (d) Skills: a directory with `SKILL.md` (frontmatter `name`, `description`); package manifest
  `pi.skills`; `--skill <path>` for one run; force with `/skill:name`. (skills.md)
- (e) Subagent example exists: `examples/extensions/subagent/` (index.ts, agents.ts). Agent definitions are
  Markdown with frontmatter `name`, `description`, `tools`, `model` (optional) and the body is the system prompt;
  loaded from `~/.pi/agent/agents/*.md` (or `.pi/agents/*.md` with agentScope "project"/"both").
- (f) Tool restriction: `--tools read,grep,find,ls` replaces the whole selection (default is read,bash,edit,write).
  Extension tools are named in the same list (verified: `--tools read,ping -e ping.ts` ran `ping`).
- (g) Session end: `agent_settled` = final idle signal (`agent_end` is not); `session_shutdown` fires on quit.
  Use `session_shutdown` as the safety flush.
- Headless: `pi --print "<prompt>"` (final text on stdout), `--mode json` (JSONL events), `--no-session`,
  `--provider anthropic --model claude-haiku-5-5` works with `ANTHROPIC_API_KEY` set.
- Packages: `package.json` key `pi` with `extensions`/`skills` arrays; try with `-e <path>`.
  Extensions run with full user permissions (security.md); pi has no sandbox.

Plan impacts: handlers live in `src/handlers.ts` so only `src/extension.ts` imports pi packages.
The agent definition is a Markdown file for the subagent extension, and headless runs use
`--tools`/`--skill`/`-e` directly.

## Run notes (Task 6)
- Plain `-p` text mode hung twice under the Bash tool (exit 124) but `--mode json` completed every time; headless runs
  here use `--mode json` and read the last `agent_end` event (`jq -r 'select(.type=="agent_end")'`).
- `--tools read,grep,find,ls,report_finding,finish_review` really is read-only: asked to create a file, the model
  reported it had no write tool and no file appeared.
- pi also lists the user's other skills (`~/.claude/skills`); `--no-skills` plus `--skill <path>` isolates the run.
