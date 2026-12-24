<p align="center"><img src="docs/assets/career-arsenal-mark.svg" width="112" alt="Career Arsenal logo"></p>

<h1 align="center">Career Arsenal</h1>

<p align="center"><b>A local-first job search command center.</b><br>The War Room runs on your own computer and gives you one dashboard to see where every application stands.</p>

<p align="center">
  <a href="https://github.com/SH0T250/career-arsenal-app/actions/workflows/ci.yml"><img alt="CI" src="https://img.shields.io/github/actions/workflow/status/SH0T250/career-arsenal-app/ci.yml?branch=main&label=CI&style=for-the-badge"></a>
  <img alt="Node.js 22.18 to 22.x or 24 and newer" src="https://img.shields.io/badge/Node.js-22.18%20to%2022.x%20%7C%2024%2B-339933?style=for-the-badge&logo=nodedotjs&logoColor=white">
  <a href="LICENSE"><img alt="MIT License" src="https://img.shields.io/badge/License-MIT-blue?style=for-the-badge"></a>
</p>

![Career Arsenal War Room Overview page with pipeline KPIs, a Needs attention queue, a pipeline breakdown, and recent activity, using fictional demo data](docs/assets/war-room-overview.png)

<p align="center"><sub>The Overview page, the first page the War Room opens. Every screenshot in this README uses the fictional data in <code>demo/</code>.</sub></p>

---

## Quick Start

You need [Node.js](https://nodejs.org/) 22.18 or a later 22.x release, or Node.js 24 or newer. Node 23 is not supported.

```bash
git clone https://github.com/SH0T250/career-arsenal-app.git
cd career-arsenal-app
npm ci
```

Start the War Room against the fictional demo workspace.

**Linux, macOS, and Git Bash**

```bash
DEMO_COPY="$(mktemp -d "${TMPDIR:-/tmp}/career-arsenal-demo.XXXXXX")"
cp -R demo/. "$DEMO_COPY/"
CAREER_OPS_ROOT="$DEMO_COPY" npm start
```

**Windows PowerShell**

```powershell
$demoCopy = Join-Path $env:TEMP ("career-arsenal-demo-" + [guid]::NewGuid().ToString("N").Substring(0, 8))
Copy-Item -Recurse demo $demoCopy
$env:CAREER_OPS_ROOT = $demoCopy
npm start
```

Open [http://127.0.0.1:7777](http://127.0.0.1:7777). The War Room opens on **Overview**. Use the left rail to switch to **Applications** or **Settings**. Press Ctrl+C to stop. The commands above run against a disposable copy of `demo/` in your temporary folder, because saving status or notes edits writes back to the active workspace's `applications.md` and `status-log.tsv`. Each launch makes a new copy, so repeating these steps always starts from the original demo. Delete old copies when you are done.

To use your own workspace instead, point `CAREER_OPS_ROOT` at the full path of a folder outside this clone. Relative paths resolve from `engine/`, so `../my-jobs` would land inside the clone. Keep real job search files outside the repository, because the git ignore rules for user data do not cover every folder or file name inside it.

On Linux, macOS, and Git Bash, the `CAREER_OPS_ROOT=...` prefix applies to that one command only. In PowerShell, `$env:CAREER_OPS_ROOT` stays set for the rest of the session, so run `Remove-Item Env:CAREER_OPS_ROOT` when you want to stop using the demo.

To use a port other than 7777, set `PORT` in the shell before you run `npm start`:

```bash
# Linux, macOS, and Git Bash, reusing the disposable demo copy from the quick start
CAREER_OPS_ROOT="$DEMO_COPY" PORT=8080 npm start
```

```powershell
# Windows PowerShell
$env:PORT = "8080"
npm start
```

Then open `http://127.0.0.1:8080`. Port 80 is not supported. The War Room server reads these settings from the shell and does not read a `.env` file. `.env.example` lists the setting names.

### Open it like an app

Launch the War Room in a dedicated app window (Chrome, Edge, Brave, or Chromium in app mode, or your default browser) and manage the background server from one command:

```bash
npm run app           # start the server if needed and open the app window
npm run app:status    # check whether Career Arsenal is running
npm run app:stop      # stop a launcher-managed server cleanly
npm run app:toggle    # stop if running, otherwise start and open
npm run app:shortcut  # create a per-user Desktop or Applications shortcut
```

> One-line installers and packaged downloads are planned for a later release.

---

## What works today

- **Overview page.** The landing page of the War Room. Summary cards show active roles, interviews and offers, roles updated or applied in the last 7 days, and the average score. Below them sit a prioritized **Needs attention** queue, a pipeline breakdown by status, and a **Recent activity** feed. Every item in the queue links to that application on the Applications page, and so does each activity entry that matches exactly one application, and the page refreshes on its own when watched workspace files change.
- **Applications page.** Every application in your tracker, read from your files into a local SQLite index. Filter by status or age, search by company, role, location, or notes, and sort by date, score, company, status, or number.
- **Detail panel.** Open any application to see its dates, source, location, notes, status history, and its linked evaluation report when one is available. Each application has its own link, such as `#applications/2`. On a narrow screen the panel opens full width.
- **Live updates.** When a watched workspace file changes on disk, such as the tracker in `data/`, the open tab refreshes the Overview page, the Applications list, and the open detail panel in place. The top bar shows a `Live (local)` status chip and a **Refresh** button.
- **Settings.** Pick one of six War Room accent colors: Mint, Ice, Amber, Silver, Red, or Blue. The choice is saved in your browser on this computer.
- **Local API.** `GET /api/overview`, `GET /api/applications`, `GET /api/applications/detail?id=2`, and `GET /api/applications/states` serve the index, `PATCH /api/applications/detail` writes status and notes edits back to your workspace files, and `GET /api/events` streams live change notices.
- **Checks.** Type checking, linting, formatting, unit tests, repository guards, and real-browser Playwright tests run in CI on Ubuntu, Windows, and macOS.

![Career Arsenal War Room Applications page with the detail panel open, using fictional demo data](docs/assets/war-room-applications.png)

<p align="center"><sub>The Applications page with a detail panel open.</sub></p>

![Career Arsenal War Room Settings page with six accent colors](docs/assets/war-room-settings.png)

<p align="center"><sub>The Settings page with the six War Room accents.</sub></p>

---

## Why local-first

- **Your computer only.** The server listens on `127.0.0.1`, and that address cannot be changed. Other devices on your network cannot reach it.
- **Your files stay the source of truth.** The tracker stays in plain files. SQLite with FTS5 full-text search lives in an `.arsenal/` folder that this repository ignores: the applications index rebuilds automatically from your files, while app-owned records like Interviews and Job leads (`interviews`, `job_leads`, `job_leads_settings`, `email_sweep_meta`, and `email_sweep_items`) are stored in `.arsenal/arsenal.db`. Back up that file with your workspace, and stop War Room cleanly before copying it so recent changes are written into the file (include `.arsenal/arsenal.db-wal` and `.arsenal/arsenal.db-shm` if they exist after an unclean exit).
- **Email sweep** (`#mail`): track inbox action items, replies, live application confirmations, recruiter outreach, and gig platforms in SQLite.
- **Strict Content Security Policy.** Pages load scripts and styles only from the app itself. No inline scripts, no inline styles, no third-party CDNs.
- **No accounts and no paid API keys.** The War Room dashboard and its local server need no sign-up, and they send nothing to a hosted service.
- **Keep it private.** Keep real job search files outside this repository. Git ignores the standard workspace paths and selected file types listed in `.gitignore`, but not every file name. The tracked `demo/` folder is for fictional data only. If your workspace outside the clone uses Git, set up its own ignore rules. A repository guard scans tracked files for personal data, banned phrases, and dash characters.

---

## Development

```bash
npm run check
```

`npm run check` type-checks, lints, checks formatting, runs the unit tests, and runs the guards.

Real-browser tests:

```bash
npx playwright install chromium
npm run test:e2e
```

The first line downloads Chromium. On a fresh Linux machine, use `npx playwright install --with-deps chromium` to add the system libraries too.

The imported engine lives in `engine/`. To run it against the fictional demo, then return to the repository root:

```bash
cd engine
npm install --ignore-scripts
CAREER_OPS_ROOT=../demo node stats.mjs
cd ..
```

If you cloned before the `.gitattributes` file was added (it keeps line endings as LF), commit or stash any local changes first, then run these two commands after pulling, or clone again:

```bash
git rm --cached -r .
git reset --hard
```

Otherwise a Windows checkout can keep CRLF line endings and `npm run format:check` may fail.

---

## Documentation

- [Changelog](CHANGELOG.md): what each release includes.
- [Architect walkthrough](docs/ARCHITECT_WALKTHROUGH.md): a plain-English tour of every pull request, written for a reader who is new to GitHub.
- [Security policy](SECURITY.md): how to report a vulnerability privately.
- [Contributing](.github/CONTRIBUTING.md): how to build and develop.
- [Repository settings](docs/REPO_SETTINGS.md): GitHub settings the owner applies by hand.

## Project layout

| Folder     | What it holds                                                                     |
| ---------- | --------------------------------------------------------------------------------- |
| `arsenal/` | The Career Arsenal server, dashboard, and scripts                                 |
| `demo/`    | A small fictional job search used by tests, examples, and screenshots             |
| `docs/`    | The walkthrough, repository settings, and images                                  |
| `e2e/`     | Playwright browser tests                                                          |
| `engine/`  | The imported local engine, kept unmodified                                        |
| `pro/`     | Reserved for possible future paid modules. No license check or payment code today |
| `tests/`   | Unit, server, and guard tests                                                     |

---

## Roadmap

Career Arsenal is built one small pull request at a time. The Overview page, editing application status and notes from the Applications page, the Profile tabs page, the Interviews page, and the Job leads inbox have shipped. Next up come email sweep, documents, and packaged downloads. The open-source app stays free under the MIT license. The `pro/` folder is reserved for possible future paid modules and holds no paid features today.

---

## Credits

Career Arsenal original work is copyright (c) 2026 SH0T250 and is MIT licensed. See [LICENSE](LICENSE) and [NOTICE](NOTICE).

The `engine/` directory is an unmodified import of an MIT-licensed project. The copyright notice and the source address are in [NOTICE](NOTICE), and the imported release number is recorded in [arsenal/UPSTREAM_VERSION](arsenal/UPSTREAM_VERSION). Career Arsenal is not affiliated with that project.
