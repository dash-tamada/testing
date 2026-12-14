# TestPilot

Connect GitHub, pick a repo and the modules to run, and get one report with a 0–100 health score per module and overall. Every finding comes with a ready-to-paste Claude fix prompt.

| Module | What it finds |
|---|---|
| **Secrets and leaks** (Phase 1) | Leaked keys in the code *and the full git history*, secrets exposed to the browser, committed `.env` files, Supabase tables without RLS, open Firebase rules, stack traces in responses |
| **Dependencies** (Phase 2) | Known CVEs (OSV.dev) in npm and Python packages, including transitive ones from the lockfile; deprecated and abandoned packages; copyleft or missing licenses; missing lockfiles; unpinned requirements; imports of packages that aren't declared |
| **Code structure** (Phase 2) | Long files and functions, circular imports, duplicated blocks, unused exports, TODOs and placeholder/mock code, SQL built from strings, write routes with no auth check, no input validation or no error handling, no tests, missing README, env vars missing from `.env.example`. With Claude configured, also a short architecture review |
| **API tests** (Phase 3, live) | Headers and HTTPS (CSP, HSTS, nosniff, framing, cookie flags), CORS that reflects any origin with credentials, write endpoints that work without a login, PII and password hashes in responses, SQL errors and reflected XSS from fuzzed input, crashes and stack traces, slow endpoints. **Auth matrix** with test logins: IDOR between two users, a normal user on admin routes, forged/expired/`alg:none` tokens and tampered cookies accepted, disabled accounts still working, no rate limit on login, empty bodies accepted, duplicate emails accepted. Reads OpenAPI and Postman collections |
| **E2E (Playwright)** (Phase 3, live) | Crawls the app in Chromium: 5xx pages, broken links, uncaught JS errors, failed requests; fills every form with dummy data; logs in with each test login (a *disabled* login that still gets in is a finding); runs Claude-written user flows. Also crawls in mobile Chromium (Pixel 7), and in Firefox and WebKit/iPhone when picked (errors only one browser shows are findings). Saves videos and Playwright traces |
| **UI and a11y** (Phase 3, live) | Screenshots at 375 / 768 / 1440 px; axe-core (WCAG 2.2 AA); sideways scrolling, overlapping controls, broken images, font sprawl, LCP and layout shift; keyboard focus order, invisible focus and focus traps; spacing off the 4 px grid; a11y score per page and annotated screenshots; optional Claude vision review |
| **Load** (live, opt-in) | Profiles: smoke, load, **stress** (ramp 1 → 50 until it breaks), spike (5× then recovery) and soak (degradation over time), with signed-in sessions from test logins; p50/p95/p99, error rate, breaking point, routes that slow down as load grows. Production is capped at 10 users |
| **Missing features** | Detects the app type (SaaS, dashboard, content, e-commerce, internal tool) and checks 17 features it should have: password reset, email verification, roles, pagination, search, empty/loading/error/404 states, audit log, export, backups, analytics, SEO meta, terms/privacy, settings, notifications. Also finds half-built work: buttons with no handler, forms that never save, API routes returning sample data. Each gap gets a **build prompt** |

## Live testing

Live modules test a running app, never the code alone. On the repo page:

1. **Set the target URL**: staging, or a local dev server. Tick *This is production* to block form submissions and write requests and to shrink load stages; load testing is off until you tick *Allow load testing*.
2. **Prove you own it** (ARD guardrail). `localhost` / `127.0.0.1` / `*.localhost` pass at once. Anything else needs either a file at `/.well-known/testpilot-verification.txt` containing the token, or a DNS TXT record `testpilot-verification=<token>` on the host (or `_testpilot.<host>`). Ownership is re-checked at the start of every scan; if it fails, live modules are skipped and the target goes back to unverified.
3. **Add test logins** (optional): dummy accounts on the target, ideally two users, an admin and a disabled one. Login-form logins drive the E2E login test; header logins (e.g. `Authorization: Bearer …`) are used by the API module for logged-in requests.

Guardrails in code:

- Every live HTTP request goes through one client that refuses any origin but the verified one and does not follow redirects off it. In the browser, header logins are attached only to requests to the target. Pages may still load their own third-party assets, as they would for a real user.
- Test logins are encrypted with AES-256-GCM (`data/vault.key`, or `TESTPILOT_VAULT_KEY`), decrypted only inside the scan runner, masked in the UI, scrubbed from findings and errors, and never sent to Claude: Claude-written flows use `{{login.username}}` placeholders that the runner fills in.
- Evidence from live responses has emails, phone numbers and password hashes masked.
- Screenshots, videos and traces live in `data/artifacts/<scan>` and are deleted after 30 days (`TESTPILOT_ARTIFACT_DAYS`).

**Dummy data engine** (`src/lib/live/dummy.ts`): reads zod schemas, SQL `create table`, Prisma models, Drizzle tables, Supabase generated types, Pydantic models and OpenAPI request bodies, then generates valid records with Faker's Indian locale (+91 phones, 6-digit PINs, GST-format strings, `@testpilot.test` emails), plus edge cases (empty, 10k chars, emoji with Telugu and Hindi text, huge and negative numbers, far-future dates) and attack strings (SQL, script, NoSQL operator, path traversal, template injection). Seeded per scan, so a re-scan sends the same data.

**Volume mode** (target settings: 10k / 100k / 1M rows, staging only): seeds rows through the app's own create endpoints, then times the list and search endpoints again. Finds lists with no pagination and lists or search that slow down with data. Capped by `TESTPILOT_VOLUME_MINUTES` (default 30).

**Mail catcher**: set `TESTPILOT_MAILCATCHER_PORT=1025` and point the staging app's SMTP there (host 127.0.0.1, no TLS, any login). Mail is stored and shown under Settings, never delivered.

### Try it on the broken app

```powershell
npm run fixture:app    # http://127.0.0.1:3200, with planted API, E2E, UI and load problems
```

Set `http://127.0.0.1:3200` as the target of `local/broken-repo`, add the logins from `fixtures/broken-app.logins.json`, tick Load, and run a scan. Or from the terminal:

```powershell
npm run scan -- fixtures/broken-repo --all --target http://127.0.0.1:3200 --logins fixtures/broken-app.logins.json --allow-load --expect fixtures/broken-repo.expected.json
```

The CLI tests local addresses only; other hosts must be verified in the dashboard.

## Run it

```powershell
npm install
npm run fixture        # builds fixtures/broken-repo; with the broken app, 88 planted problems across 8 modules
npm run dev            # http://127.0.0.1:3100 (bound to localhost only)
```

Open **Repos**, then under *Local folder* enter `fixtures/broken-repo` and click **Add & scan**.

Other commands:

| Command | What it does |
|---|---|
| `npm test` | 63 unit tests: rules, masking, scoring, prompts, parsers, import graph, dummy data and schema readers, route discovery, vault, guarded HTTP, load profiles, focus and spacing checks, half-built detection, auth-matrix helpers, TOTP, sessions and roles, GitHub Check, mail parsing |
| `npm run scan -- <folder> [--module secrets,dependencies] [--prompts] [--profile spike --peak 20 --volume 10000 --browsers chromium,firefox]` | Scan from the terminal (all modules by default); exits 1 if any Critical is open (usable as a pre-push hook) |
| `npm run scan -- fixtures/broken-repo --expect fixtures/broken-repo.expected.json` | The ARD gate: 0 planted problems missed, no unexpected rules |
| `npm run build` | Production build |

## Security strength (attack-style testing)

The **Security strength** module runs non-destructive, attack-style probes against a target and gives it an **A–F hardening grade** with a per-category breakdown (Transport & TLS, Security headers, Cookie flags, Exposed files, Path traversal, Open redirect, Default credentials). It covers what a penetration tester checks first: downloadable `.env` / `.git` files, missing CSP / clickjacking / nosniff headers, session cookies without Secure/HttpOnly/SameSite, HTTPS and HSTS, path-traversal and open-redirect payloads, and default/weak logins (skipped on production). Overlapping checks already in the API module — CORS, SQL injection, XSS, IDOR, token forgery and sign-in rate limiting — are not repeated here.

It is **opt-in** (off by default, like load testing) and shows a `live` badge in the module picker.

**Authorisation — two modes:**
- **Mode A (default):** probes run only against a target whose ownership you have **verified** (DNS TXT or file token), exactly like the load module. This matches the ARD guardrail that attack-style tests are allowed only on verified hosts.
- **Mode B:** tick *Allow security probes on an unverified URL* next to *Run scan* to let the Security module run against a target that has **not** passed ownership verification. Use this only for a host you own and are authorised to test. In Mode B, every other live module (API, E2E, UI, load) is skipped — only the Security module runs against the unverified host. Pen-testing systems you do not own remains an explicit non-goal.

From the terminal (local targets only): `npm run scan -- --target http://localhost:3000 --module security` (add `--allow-unverified-security` to mark the run as Mode B).

## Watching the tests live

While a scan runs, its page shows a **Live view**: the screen of each browser TestPilot is driving (refreshed about twice a second, with thumbnails when several run at once; click one to pin it) and an activity log of every page opened, form filled, login tried and error seen. Frames are only captured while someone has the page open and are never saved.

Tick **Show browser windows** next to *Run scan* to also open real browser windows on the computer running TestPilot, slowed down so you can follow along (`TESTPILOT_SHOW_SLOWMO`, default 150 ms per action). From the terminal: `npm run scan -- ... --show`.

## Reports, sharing and automation

- **Exports** (scan page): PDF report (rendered by the same Chromium), standalone HTML report, findings CSV (formula injection neutralised), CLAUDE.md task list. Every export is in the audit log.
- **Share links** (repo page): read-only link to the repo's latest report for a client, expiring in 7/30/90 days, revocable. Only a hash of the token is stored. The viewer shows scores, masked findings and missing features; no prompts or code.
- **Alerts** (Settings): on a *new* Critical (not open in the previous scan), Slack (`TESTPILOT_SLACK_WEBHOOK_URL`), email (`TESTPILOT_SMTP_URL`) and WhatsApp via Twilio (`TESTPILOT_TWILIO_*`). Alerts carry titles, locations and a link, never evidence.
- **Nightly scans** per repo at a chosen hour, and a **weekly portfolio email** (worst score first, trend, open Criticals). Runs inside the server process; each job runs at most once a day.
- **GitHub Check** on push and PR scans: score and top findings on the commit. With *Fail the GitHub Check on a new Critical* on, the check fails; make "TestPilot" a required check to block merging.
- **Open fix PR** (opt-in per repo, GitHub repos, needs Claude): Claude edits the affected files (secrets scrubbed first) and TestPilot opens a **draft** PR from a `testpilot/fix-*` branch. Never commits to the default branch; refuses an edit that would write a masked secret back; never touches workflows, lockfiles or `.env`.
- **Detected setup** (repo page): framework, package manager, install and start commands, port, database, env var names and routes, detected on each scan, for you to confirm or edit.
- **Retention**: reports older than 12 months are deleted (`TESTPILOT_REPORT_MONTHS`), keeping each repo's latest; artifacts after 30 days.

## Team sign-in with join codes

Without this, TestPilot is single-user: no sign-in, and only this PC can open it. To share it:

1. **Settings → Members → Turn on team sign-in.** Pick a username and password. You become the **owner** and set up an authenticator app (scan the QR code). TestPilot then makes **5 join codes**.
2. Send a teammate a code with **Copy invite**. It copies a link like `http://<this PC>:3100/login#code=TP-XXXXX-XXXXX`. The code sits after `#`, so it never reaches server logs.
3. They open TestPilot, choose **Join with a code** (the invite link fills it in), and pick a username, name and password. They are in, with the code's role: **dev** (scans, reviewing and approving pushes) or **viewer** (read only). After that they sign in with their username and password.
4. **Generate 5 codes** makes more (dev or viewer). Each code works once and expires after 7 days. **Revoke** cancels an unused one, and **Remove** takes a member out.
5. For teammates on other PCs, tick **Let teammates on my network open TestPilot** and restart TestPilot. It then listens on your network address, which Settings shows. Windows may ask to allow Node.js through the firewall; allow it for private networks. Network access is only ever turned on while sign-in is on.

Passwords are hashed with scrypt, codes are stored encrypted, and sign-in attempts are rate limited. Joins, sign-ins, code changes and network changes are in the audit log.

## Reviewing pushes together

When the push gate holds a push, anyone can click **Start review** on it. Everyone else then sees **"Dev One is reviewing this push · started 2 min ago"** on the push, in **Pushes**, and on the repo page, so two people don't check the same push. Each change is also sent to your alert channels, and the person waiting in `git push` sees it in their terminal ("Dev One started reviewing your push"). The reviewer can **Stop reviewing**, and someone else can **Take over**. Approving or blocking a push that someone else is reviewing asks you to confirm first.

## WhatsApp as a linked device

**Settings → WhatsApp → Link WhatsApp** shows a QR code. On your phone: WhatsApp → **Linked devices** → **Link a device**, then scan it. From then on, alerts, push-gate messages and review updates come from your own WhatsApp. They go to the numbers in **WhatsApp alerts to** (several allowed, separated by commas), or to your own "Message yourself" chat if that field is empty. **Send test** checks it, and **Unlink** removes TestPilot from your phone's linked devices.

This uses Baileys, an unofficial WhatsApp Web client. WhatsApp can restrict numbers that send automated messages this way, so a spare number is the safest choice. The link keys are stored encrypted with the vault key in `data/whatsapp/`. Twilio (`TESTPILOT_TWILIO_*`) still works if you prefer the official API; a linked device takes priority.

## Team sign-in with GitHub (optional)

Instead of join codes, a team can sign in with GitHub:

1. Create a GitHub **OAuth App** (Settings → Developer settings → OAuth Apps), callback `http://127.0.0.1:3100/api/auth/callback` (or your host).
2. Set `GITHUB_OAUTH_CLIENT_ID`, `GITHUB_OAUTH_CLIENT_SECRET` and `TESTPILOT_SESSION_SECRET` (32+ random characters) in `.env.local`, then restart.
3. The first person to sign in becomes the **owner** and must set up an authenticator app (TOTP 2FA). Owners add members by GitHub username as **dev** (scans, prompts, finding status) or **viewer** (read only) under Settings → Members.

Sign-in reads only your GitHub identity (`read:user`); the OAuth token is used once and not stored. Sessions are signed cookies valid for 12 hours; a role change applies at the next sign-in.

## Connect your GitHub account

**Settings → GitHub account** (or the GitHub card on **Repos**):

- **Sign in with GitHub** opens a window on this PC running the GitHub CLI's browser sign-in (`gh auth login --web`). Finish it there and the page connects by itself. If you are already signed in to `gh`, TestPilot uses that login straight away.
- **Use a token instead**: paste a personal access token (`repo` scope to read private repos and post commit statuses). It is checked against GitHub, then stored encrypted with the vault key.
- **Disconnect** forgets a pasted token and stops using the CLI login. It never signs you out of the GitHub CLI.

Once connected, **Repos** lists your repos (owner, collaborator and org), and scans clone them with your token. The token goes through git's environment, never into the command line or `.git/config`.

## Push gate: test before every `git push`

On a local repo's page, **Push gate → Install push gate**. From then on, `git push` in that folder:

1. asks TestPilot to test the **exact commit being pushed** (a throwaway clone at that commit, not your uncommitted files);
2. prints a link and live progress in the terminal, and waits;
3. when the test finishes, TestPilot shows a **desktop notification** on this PC and messages your alert channels (Slack, email, WhatsApp from Settings);
4. someone opens the link (or **Pushes** in the nav, which shows a count of waiting pushes), reviews the results, and clicks **Approve push** or **Block push**, with an optional note;
5. approved: the push goes ahead. Blocked: the push is cancelled and the terminal shows who blocked it and why.

Details:

- Pushing the same commit again reuses the decision (approved passes at once, blocked fails at once). A new commit gets a new test.
- No decision within 60 minutes (`TESTPILOT_GATE_TTL_MIN`) cancels the push. Ctrl+C in the terminal cancels it too.
- If TestPilot is not running, the push goes ahead with a warning. Tick **Block pushes while TestPilot is not running** for a strict gate.
- `git push --no-verify` skips the gate once (standard git).
- An existing `pre-push` hook is kept as `pre-push.local` and runs first; **Remove gate** puts it back. Repos whose hooks live in a committed folder (`core.hooksPath`, e.g. Husky) are refused: TestPilot will not write into your tracked files.
- The hook has a per-repo token (only its hash is stored). It can start and watch tests for its own repo, but never approve: approving needs a signed-in TestPilot session in the browser.
- Gate tests use template fix prompts (no per-finding Claude calls), so a push is typically ready to review in under a minute. The architecture and feature reviews still use Claude.
- If GitHub is connected and the remote is on github.com, approval also posts a **TestPilot / push gate** commit status once the commit arrives on GitHub.
- Every install, push request and decision is in the audit log.

## Connect GitHub (GitHub App, for teams)

The GitHub App is optional: use it for webhooks (scan on push and PR) and PR checks. It does not use a personal access token. It stores only the installation id, then mints a 1-hour, read-only token per scan, scoped to that one repo.

1. Go to https://github.com/settings/apps/new (or your org's *Developer settings > GitHub Apps*).
2. Fill in:
   - **Homepage URL**: `http://127.0.0.1:3100`
   - **Setup URL** (under *Post installation*): `http://127.0.0.1:3100/api/github/callback`
   - **Webhook**: active only if you have a public URL (e.g. a tunnel) → `https://<public-host>/api/github/webhook`, with a random secret. Otherwise untick *Active*.
   - **Repository permissions**: *Contents* read-only, *Metadata* read-only. For GitHub Checks add *Checks* read & write; for fix PRs, *Contents* and *Pull requests* read & write. Scans still mint read-only tokens; write tokens are minted per job, scoped to one repo.
   - **Subscribe to events**: *Push*, *Pull request*.
3. Create the app, then **Generate a private key** and save the `.pem` *outside* this folder.
4. Copy `.env.example` to `.env.local` and fill in `GITHUB_APP_ID`, `GITHUB_APP_SLUG` (the app's URL name), `GITHUB_APP_PRIVATE_KEY_PATH` and `GITHUB_WEBHOOK_SECRET`.
5. Restart `npm run dev`, open **Repos**, click **Connect GitHub**, and pick the account and repos.

With the webhook set up, a push to the default branch or a same-repo PR triggers a scan automatically.

## Claude fix prompts

Every finding gets a template prompt in the ARD format (What is wrong / What to do / Do not change / Done when / Also do manually). When Claude is available, Critical and High groups are rewritten by Claude using the surrounding code. **No API key is required** — TestPilot auto-detects Claude in this order:

1. **The Claude Code CLI**, if it's installed and signed in on this machine (the same `claude` login you use in the terminal). TestPilot runs it headless (`claude -p`) on your existing login — nothing to configure. The Settings page shows *"Using the Claude Code CLI you are signed in to."*
2. **An API credential**, if one is set: `ANTHROPIC_API_KEY`, `ANTHROPIC_AUTH_TOKEN`, or an `ant auth login` profile with `TESTPILOT_CLAUDE=on`.

If neither is present, prompts fall back to the built-in template. Set `TESTPILOT_CLAUDE=off` to disable Claude entirely, or `TESTPILOT_CLAUDE_CLI=<path>` to point at a specific `claude` binary.

On either path (CLI or API), Claude writes the **fix prompts**, the **architecture review**, the **E2E user flows** and the **feature review**. On the API these use native structured output; on the CLI the same zod schema is sent as JSON Schema and the reply is validated against it (one retry, otherwise the check is skipped). Two things need the Messages API: the **screenshot (vision) review**, which sends images, and **Open fix PR** code generation. They need an API credential (`ANTHROPIC_API_KEY` or `ant auth login`), stay off on a CLI-only machine, and the rest of the scan runs normally.

The model is `claude-sonnet-5-5` (the ARD names Sonnet for prompts), with server-side refusal fallback turned on (`fallbacks: "default"`) on the API path. Security-related text can trip safety classifiers, and if that happens the request is retried on a fallback model instead of failing. Output is capped by `TESTPILOT_CLAUDE_TOKEN_BUDGET` per scan, and the tokens used are shown on the report. Only masked evidence and code snippets with secrets scrubbed are sent; Claude's output is scrubbed again before it is stored.

## What leaves your machine

- **Dependencies** sends package names and versions (never code) to `api.osv.dev`, `registry.npmjs.org` and `pypi.org`. Set `TESTPILOT_OFFLINE=1` to skip these; the module then runs only its local checks.
- **Live modules** send requests only to the verified target.
- **Alerts and the weekly email** go to the channels you configure (Slack, your SMTP server, Twilio), with titles and links only.
- **Fix PRs and Checks** go to GitHub with installation tokens scoped to that one repo.
- **Connected GitHub account**: repo lists, clones and push-gate commit statuses go to `api.github.com` / `github.com` with your token.
- **Push gate** notifications go to this PC's desktop and your alert channels: repo, branch, short commit id, score and counts only.
- **Linked WhatsApp** connects to WhatsApp's servers (as WhatsApp Web does) and sends only the alert text.
- **Claude** (only if configured) gets masked evidence and code with secrets scrubbed (fix prompts, architecture review), page outlines (E2E flows) and screenshots of the target (vision review). All share the per-scan `TESTPILOT_CLAUDE_TOKEN_BUDGET`.

## How it works

```
Dashboard ──start scan──▶ orchestrator (in-process queue, 10 parallel, 2 retries)
                             │ clone with short-lived token into a temp dir (deleted after)
                             ▼
           modules (picked per scan): secrets · dependencies · structure
                             │ masked findings only; one failing module doesn't sink the scan
                             ▼
                 fix prompts (template → Claude) ─▶ SQLite ─▶ score, report, SSE progress
```

| Path | Role |
|---|---|
| `src/lib/scan/secrets/rules.ts` | 22 provider/key rules (Anthropic, OpenAI, Stripe, Razorpay, AWS, Google/YouTube, Supabase, GitHub, Slack, SendGrid, Resend, Twilio, private keys, DB URLs, JWT secrets, generic) |
| `src/lib/scan/secrets/checks.ts` | Structural checks: committed `.env`, `NEXT_PUBLIC_*` secrets, service_role in client code, RLS missing, public buckets, open Firebase rules, stack traces, secrets in logs, CORS `*` with credentials |
| `src/lib/scan/secrets/scanner.ts` | Working-tree and git-history scan |
| `src/lib/scan/dependencies/` | Lockfile parsers (npm, yarn, pnpm, bun, requirements, poetry, uv, Pipfile), OSV and registry lookups |
| `src/lib/scan/structure/` | TypeScript-compiler import graph and function sizes, structure rules, Claude architecture review |
| `src/lib/scan/run-modules.ts` | Runs the chosen modules; shared by the dashboard and the CLI |
| `src/lib/scan/{api,e2e,ui,load}/` | Live modules (`api/authz.ts` auth matrix, `api/volume.ts` volume mode) |
| `src/lib/scan/features/` | App-type checklist, half-built detection |
| `src/lib/report.ts` | CSV / HTML / PDF and share links |
| `src/lib/notify.ts`, `src/lib/schedule.ts` | Alerts, weekly email, nightly scans, retention |
| `src/lib/checks.ts`, `src/lib/fix-pr.ts` | GitHub Check and fix PRs |
| `src/lib/auth/` | Signed sessions, roles, TOTP, members |
| `src/lib/mail/catcher.ts` | Built-in SMTP mail catcher |
| `src/lib/live/` | Guarded HTTP client, dummy data engine, route discovery (Next.js, pages/api, Express, FastAPI/Flask, OpenAPI), browser helpers |
| `src/lib/targets.ts`, `src/lib/vault.ts` | Targets, ownership check, encrypted test logins |
| `scripts/broken-app.mjs` | The deliberately broken live app for the gate |
| `src/lib/scan/orchestrator.ts` | Clone, run, dedupe by fingerprint, carry statuses across scans, score per module |
| `src/lib/prompts.ts` | Grouping, template, Claude rewrite, secret scrubbing, CLAUDE.md export |
| `src/lib/score.ts` | 100 − 25/8/3/1 per C/H/M/L; each rule counts at most 5 times; code-tidiness rules (long files/functions, duplicates, dead code, README/env docs) share one 10-point cap; other modules capped at 60; max 40 while a Critical is open (applied overall and per module) |
| `src/lib/validate.ts` | Zod schemas for every write API |
| `supabase/migrations/0001_testpilot_core.sql` | All 12 ARD tables with RLS, for the move to Supabase |

**Finding lifecycle.** Findings are fingerprinted (rule + hash of the secret + file), so re-scans match them up. *Ignored* and *Prompt copied* carry over. A key removed from the code but still in git history stays Critical until you rotate it and mark it **Fixed / rotated**, which then sticks. Anything else marked fixed that shows up again reopens. Only one scan per repo runs at a time.

**Security of TestPilot itself.** The server binds to 127.0.0.1. All write APIs reject cross-origin requests, and the webhook is HMAC-verified. Tokens go to git through env vars (never argv or `.git/config`) and are stripped from error messages. Raw secret values are never written to the DB or logs.

## Not built (by design or blocked here)

- **Docker sandboxes, BullMQ/Redis and a throwaway Postgres per scan.** Docker isn't installed on this machine, so scans run in-process with the same queue contract. No module executes repo code; live modules and volume mode test an app you already run (use staging).
- **TestPilot building and starting each repo itself** (ARD open decision). The detected start command is shown for confirmation, but not run.
- **Firefox** is installed but does not start on this machine: Windows build 10.0.26300 rejects Playwright's Firefox with a side-by-side error (14001, "mozglue" assembly not found), so the Firefox pass is skipped with a note. WebKit (desktop Safari and iPhone) and mobile Chromium run.
- **The live Supabase RLS two-user test.** The API auth matrix covers IDOR through the app's endpoints; querying Supabase directly as two users needs the project's anon key and test users.
- **Schemathesis, OWASP ZAP, k6, Lighthouse, Gitleaks, TruffleHog, `npm audit`.** Built-in equivalents cover the ARD checks; these can be added as runners later.
- **Orgs / multi-tenant.** One team per install; the Supabase schema has orgs for the hosted version.
- **Claude paths are untested here** (no credentials on this machine): fix-prompt rewrite, architecture review, E2E flows, vision review, the features check and fix PRs fall back or switch off cleanly without Claude.
