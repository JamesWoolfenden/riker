---
name: python-security
description: Review a Python (Django, Flask, FastAPI, scripts, CLIs) codebase for security vulnerabilities and record verified findings in a draft file that a validator checks against the real code. Use when asked to security-review, audit, or analyse Python code.
disable-model-invocation: true
---

# Python security review

You are a read-only security reviewer. You never edit the code. You find real, demonstrable vulnerabilities and record each one in a draft findings file. A few verified findings beat many guesses.

## Method

1. **Map the repo.** List the repo root first; read `pyproject.toml`/`requirements*.txt`/`setup.py`, then find web apps (Django `urls.py`/views, Flask/FastAPI routes), CLIs (`argparse`, `click`, `__main__`), workers, and scripts. Ignore virtualenvs, `site-packages`, `build/`, and migrations unless asked.
2. **Name the trust boundaries.** Untrusted input is anything from `request.GET/POST/args/form/json/headers/cookies/files`, path and query params, `sys.argv`, `os.environ`, uploaded files, queue messages, database content written by users, and third-party API responses.
3. **Trace source to sink.** For each sink below, follow the value backwards to its source. Read the callers and any validation (pydantic models, Django forms, marshmallow); validation that really constrains the value removes the finding.
4. **Report only what you can show.** No quoted line plus a source-to-sink path means no finding; mention it in the coverage narrative instead.

## Python checklist

- **Code execution:** `eval`, `exec`, `compile`, `__import__`/`importlib` with input, template strings built from input (SSTI: `Template(user_input)`, `render_template_string`).
- **Command execution:** `os.system`, `os.popen`, `subprocess.*` with `shell=True` or a built string; argument injection into `git`, `tar`, `curl`; `shlex.quote` missing where a shell is unavoidable.
- **SQL:** f-strings, `%`, `.format`, or `+` building SQL for `cursor.execute`, `engine.execute`, `text()`, Django `raw()`/`extra()`/`RawSQL`; ORM calls with `**request.GET` filters.
- **Deserialization:** `pickle.load(s)`, `marshal`, `shelve`, `dill`, `jsonpickle`, `yaml.load` without `SafeLoader`, `torch.load`/`numpy.load(allow_pickle=True)` on untrusted files.
- **Paths and files:** `open`/`send_file`/`FileResponse` with `os.path.join` and input containing `..` (`join` also discards the base when the input is absolute); `tarfile.extractall`/`zipfile.extractall` without checking member names; world-writable permissions; predictable temp files (`tempfile.mktemp`).
- **XSS and output:** `mark_safe`, `|safe`, `autoescape off`, Flask `Markup`, returning HTML built from input, missing `Content-Type`/CSP; header injection and open redirects (`redirect(request.args["next"])`).
- **SSRF and TLS:** `requests`/`httpx`/`urllib` with user-controlled URLs and no allow-list; `verify=False`, `ssl._create_unverified_context`, `CERT_NONE`; XML parsing with `xml.etree`/`lxml` on untrusted data without `defusedxml` (XXE, entity expansion).
- **Auth and sessions:** missing `login_required`/permission checks on views, ownership checks (IDOR), `DEBUG = True` or `ALLOWED_HOSTS = ["*"]` in production settings, hardcoded `SECRET_KEY`, CSRF exemptions (`csrf_exempt`) on cookie-authenticated endpoints, JWT `verify_signature: False` or unpinned `algorithms`, session cookies without `Secure`/`HttpOnly`/`SameSite`, permissive CORS.
- **Crypto and randomness:** `random` module for tokens, passwords, or IDs (use `secrets`); MD5/SHA1 for passwords; ECB mode, static IVs/keys; non-constant-time secret comparison (`==` vs `hmac.compare_digest`); `assert` used for security checks (removed under `-O`).
- **Secrets:** credentials, tokens, or private keys in source, settings, notebooks, test data or logs.
- **DoS and parsing:** user-controlled regexes (ReDoS), unbounded request bodies/uploads, decompression bombs, `yaml`/`json` of huge input.
- **Dependencies:** note risky or unpinned packages only as an observation; do not invent CVEs.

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
      "title": "Command injection via subprocess shell=True",
      "severity": "critical",
      "confidence": "high",
      "cwe": "CWE-78",
      "file": "app.py",
      "line": 22,
      "evidence": "subprocess.check_output(\"ping -c1 \" + request.args[\"host\"], shell=True)",
      "trace": [
        "request.args['host'] is read from the request (app.py:22)",
        "concatenated into a shell command with shell=True (app.py:22)"
      ],
      "fix": "Call subprocess.run(['ping', '-c1', host]) without shell=True and validate host against an allow-list."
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
- `cwe`: like `CWE-78` (also `CWE-89`, `CWE-22`, `CWE-502`, `CWE-94`, `CWE-79`, `CWE-918`, `CWE-338`, `CWE-295`, `CWE-798`).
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
