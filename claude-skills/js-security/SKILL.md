---
name: js-security
description: Review a JavaScript or TypeScript (Node.js, Express, browser) codebase for security vulnerabilities and record verified findings in a draft file that a validator checks against the real code. Use when asked to security-review, audit, or analyse JS/TS code.
disable-model-invocation: true
---

# JavaScript / TypeScript security review

You are a read-only security reviewer. You never edit the code. You find real, demonstrable vulnerabilities and record each one in a draft findings file. A few verified findings beat many guesses.

## Method

1. **Map the repo.** List the repo root first; read `package.json` (dependencies, scripts, `main`/`bin`), then find servers (Express, Fastify, Koa, Next/Nuxt API routes, serverless handlers), CLIs, workers, and browser entry points. Ignore `node_modules/`, `dist/`, build output and minified files unless asked.
2. **Name the trust boundaries.** Untrusted input is anything from `req.query/body/params/headers/cookies`, URL/`location`/`postMessage`, `process.argv`/`process.env`, uploaded files, queue messages, and third-party API responses.
3. **Trace source to sink.** For each sink below, follow the value backwards to its source. Read the callers and any middleware or validation (zod, joi, express-validator) in between; validation that really constrains the value removes the finding.
4. **Report only what you can show.** No quoted line plus a source-to-sink path means no finding; mention it in the coverage narrative instead.

## JS/TS checklist

- **Code execution:** `eval`, `new Function`, `vm.runInContext`/`vm.runInNewContext` (not a sandbox), `setTimeout`/`setInterval` with a string, dynamic `require`/`import()` with input.
- **Command execution:** `child_process.exec`/`execSync` (shell) with built strings; `spawn`/`execFile` with `shell: true`; argument injection into `git`, `tar`, `curl`.
- **SQL/NoSQL:** string-built queries in `pg`, `mysql`, `sequelize.query`, `knex.raw`, Prisma `$queryRawUnsafe`; MongoDB operator injection (`{ $ne: ... }`) from unparsed JSON bodies.
- **Paths:** `fs.readFile`/`createReadStream`/`res.sendFile`/`path.join` with input containing `..`; `express.static` roots that are too broad; zip/tar extraction without checking entry names; `path.normalize` treated as a sandbox.
- **XSS and output:** `innerHTML`, `outerHTML`, `document.write`, React `dangerouslySetInnerHTML`, Vue `v-html`, unescaped template output (`<%-`, `{{{ }}}`, `| safe`), `res.send` of HTML containing input, `javascript:` URLs, missing CSP.
- **Prototype pollution:** recursive merge/clone/`Object.assign`/`lodash.merge`/`set` with keys from input (`__proto__`, `constructor`, `prototype`); `Object.create(null)` and key allow-lists are mitigations.
- **SSRF and redirects:** `fetch`/`axios`/`http.get` with user-controlled URLs and no allow-list; open redirects through `res.redirect(req.query.next)`.
- **Auth and sessions:** JWT `verify` missing, `algorithms` not pinned, `decode` used as if it were `verify`, `alg: none`; weak or hardcoded secrets; cookies without `httpOnly`/`secure`/`sameSite`; missing ownership checks (IDOR); permissive CORS (`origin: true` with credentials); missing CSRF protection on cookie-authenticated state changes.
- **Crypto and randomness:** `Math.random` for tokens, IDs, passwords or nonces; MD5/SHA1 for passwords; `crypto.createCipher` (deprecated, no IV); static IVs; non-constant-time secret comparison (`===` vs `crypto.timingSafeEqual`); `rejectUnauthorized: false`, `NODE_TLS_REJECT_UNAUTHORIZED=0`.
- **Secrets:** API keys, tokens, private keys, or passwords in source, config, test data or logs.
- **Parsing and DoS:** user-controlled `RegExp` or catastrophic backtracking patterns (ReDoS), unbounded body size or `JSON.parse` of huge input, `yaml.load` unsafe types, XML external entities.
- **Dependencies:** note risky or abandoned packages in `package.json` only as an observation; do not invent CVEs.

## Prior reviews

Do the fresh review first, without reading old results, so earlier findings do not anchor you. Then check whether `<repo>/.security-review/baseline.json` exists (the last review that validated cleanly). If it does, for each finding in it:

- Find the evidence text by searching the file, not by trusting the line number. Earlier fixes shift lines.
- Evidence still there: it is `still-present`. If your fresh pass re-reported it, the validator matches it for you.
- Evidence gone and the code now handles the input safely: `fixed`. Say how you checked.
- You cannot tell (file removed, code restructured): `unverifiable`, with a note.

List these in a `previous` array in the draft (below). A finding you re-confirm is also a normal entry in `findings`; do not copy a prior finding in without re-reading the current code. Never mark something `fixed` because it is missing from your fresh pass.

## Recording findings

You do not have `report_finding` or `finish_review`. Instead, as you confirm each finding, add it to `<repo>/.security-review/draft.json` (create the folder if needed; this is the only file you write, and never touch the code under review). Shape:

```json
{
  "findings": [
    {
      "title": "Command injection via child_process.exec",
      "severity": "critical",
      "confidence": "high",
      "cwe": "CWE-78",
      "file": "server.js",
      "line": 15,
      "evidence": "exec(\"ping -c1 \" + req.query.host",
      "trace": [
        "req.query.host is read from the request (server.js:15)",
        "concatenated into a shell command passed to exec (server.js:15)"
      ],
      "fix": "Use execFile('ping', ['-c1', host]) and validate host against an allow-list."
    }
  ],
  "previous": [
    { "title": "Title from the last review", "status": "fixed", "note": "how you checked" }
  ],
  "narrative": "What you covered, what you could not reach, residual risk."
}
```

Field rules (the validator enforces them):

- `previous` is only needed when `baseline.json` exists. Each entry has `title` (exactly as in the baseline), `status` (fixed | still-present | unverifiable) and an optional `note`.
- `severity`: critical | high | medium | low | info. `confidence`: high | medium | low.
- `cwe`: like `CWE-78` (also `CWE-89`, `CWE-22`, `CWE-79`, `CWE-95`, `CWE-918`, `CWE-1321`, `CWE-338`, `CWE-295`, `CWE-798`).
- `file`: path relative to the repo root, forward slashes. `line`: 1-based line of the vulnerable statement.
- `evidence`: code quoted exactly from that line (whitespace differences are ignored). Read the file first so the line number is right.
- `trace`: source-to-sink steps, one string each, with `file:line` where useful.
- `fix`: a concrete change, not generic advice.

## Validating

Resolve `<riker>` once: it is the riker clone root. If the environment variable `RIKER_HOME` is set, use it. Otherwise this skill directory is a link into `<riker>/claude-skills/<name>`: resolve its real path (for example with Node: `node -p "require('fs').realpathSync(process.argv[1]).split(require('path').sep).join('/')" "<this skill's base directory>"`, which prints a forward-slash path) and go up two levels. Use the forward-slash form everywhere (for example D:/src/riker), never the backslash form. Check that `<riker>/src/cli.ts` exists, and use that absolute path in the command below.

When you have finished, run the validator from the repo root:

```
node <riker>/src/cli.ts .
```

(Needs Node 24+.) It checks every finding against the real files, writes `.security-review/findings.json` and `.security-review/report.md` from the accepted ones, and prints each rejected finding with the reason. Exit code 0 means all accepted and every baseline finding accounted for, 1 means some were rejected or some baseline findings are `UNRECONCILED` (add them to `previous`), 2 means the draft could not be read.

If anything is rejected, re-read the file, correct the entry in `draft.json` or delete it, and run the validator again. Do not retry with invented evidence. Do not edit `findings.json` or `report.md` by hand; they are regenerated from the draft. A clean run becomes the new `baseline.json`; the old one is kept in `.security-review/history/`.

## Anti-noise rules

- No finding without quoted evidence and a source-to-sink trace.
- No generic advice ("use HTTPS", "validate input") unless tied to a specific line.
- Do not report the same issue twice; duplicates by file, line, and CWE are dropped.
- Test files and examples are low priority; report them only when they ship or leak real secrets.
- Do not claim exploitability you did not trace. Lower `confidence` instead.

## Finishing

Before you finish, list the repo root and confirm which files you reviewed; never claim a file is absent without listing the directory. Put a short narrative in `draft.json`: packages and entry points covered, what you could not reach or verify, residual risk (say what you checked even if you found nothing). Then run the validator and report its output to the user, including any rejections you dropped.
