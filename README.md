<p align="center"><img src="docs/assets/career-arsenal-mark.svg" width="112" alt="Career Arsenal logo"></p>

<h1 align="center">Career Arsenal</h1>

<p align="center"><b>A local-first job search command center.</b><br>The War Room runs on your own computer and puts every application, interview, lead, and follow-up in one dashboard.</p>

<p align="center">
  <a href="https://github.com/SH0T250/career-arsenal-app/actions/workflows/ci.yml"><img alt="CI" src="https://img.shields.io/github/actions/workflow/status/SH0T250/career-arsenal-app/ci.yml?branch=main&label=CI&style=for-the-badge"></a>
  <img alt="Node.js 22.18 to 22.x or 24 and newer" src="https://img.shields.io/badge/Node.js-22.18%20to%2022.x%20%7C%2024%2B-339933?style=for-the-badge&logo=nodedotjs&logoColor=white">
  <a href="LICENSE"><img alt="MIT License" src="https://img.shields.io/badge/License-MIT-blue?style=for-the-badge"></a>
</p>

![Career Arsenal War Room Overview page with the top bar, the Action Queue, system status lights, KPI sparklines, and pipeline charts, using fictional demo data](docs/assets/war-room-overview-current.png)

<p align="center"><sub>The Overview page, the first page the War Room opens. Every screenshot in this README was captured in Demo Mode with <code>npm run demo</code> and shows fictional data.</sub></p>

---

## Install

You need [Node.js](https://nodejs.org/) 22.18 or a later 22.x release, or Node.js 24 or newer (Node 23 is not supported). No administrator or `sudo` privileges are required.

If a new release was just published, wait until both archives and `SHA256SUMS` appear under **Assets** on the [latest release](https://github.com/SH0T250/career-arsenal-app/releases) before installing. Before then, the installer may use an archive without a checksum or stop because the checksum is not available yet.

**Windows (PowerShell)**

```powershell
irm https://raw.githubusercontent.com/SH0T250/career-arsenal-app/main/install.ps1 | iex
```

**macOS and Linux**

```bash
curl -fsSL https://raw.githubusercontent.com/SH0T250/career-arsenal-app/main/install.sh | bash
```

The installer downloads the latest Career Arsenal release archive from GitHub, installs production dependencies, creates the `career-arsenal` command (plus a Start Menu shortcut on Windows), and keeps your job search data separate from the app files (`~/CareerArsenal` by default). Re-running the installer upgrades in place without touching your data. For releases that publish `SHA256SUMS` with their archives, starting with v0.3.0, the installer verifies the download before installing it. See [Verifying Release Downloads](SECURITY.md#verifying-release-downloads).

To try Demo Mode right after installing:

```powershell
# Windows PowerShell
& ([scriptblock]::Create((irm https://raw.githubusercontent.com/SH0T250/career-arsenal-app/main/install.ps1))) -Demo
```

```bash
# macOS and Linux
curl -fsSL https://raw.githubusercontent.com/SH0T250/career-arsenal-app/main/install.sh | bash -s -- --demo
```

### Prefer not to pipe to a shell? Download and inspect first

**Windows (PowerShell)**

```powershell
Invoke-WebRequest -UseBasicParsing -Uri https://raw.githubusercontent.com/SH0T250/career-arsenal-app/main/install.ps1 -OutFile install.ps1
notepad install.ps1
powershell -NoProfile -ExecutionPolicy Bypass -File .\install.ps1
```

**macOS and Linux**

```bash
curl -fsSLO https://raw.githubusercontent.com/SH0T250/career-arsenal-app/main/install.sh
less install.sh
bash install.sh
```

You can also replace `main` in the URL above with a specific commit SHA (or a release tag from v0.3.0 onward) to pin the installer script itself. See [SECURITY.md](SECURITY.md) for details on verifying installer scripts, pinning an app release with `--version` / `-Version`, and checksum verification.

### Uninstall

Uninstall removes the app files and launcher command while keeping your data folder intact. Add `--purge` (or `-Purge`) if you also want to permanently delete your data folder after confirmation.

```powershell
# Windows PowerShell
& ([scriptblock]::Create((irm https://raw.githubusercontent.com/SH0T250/career-arsenal-app/main/install.ps1))) -Uninstall
```

```bash
# macOS and Linux
curl -fsSL https://raw.githubusercontent.com/SH0T250/career-arsenal-app/main/install.sh | bash -s -- --uninstall
```

To also delete your data folder, download the installer first and run it with the purge option. It asks you to type YES before deleting your data folder. If you decline, the app and launcher are still removed and your data folder is kept. If you already uninstalled, add the data folder explicitly, because the uninstaller no longer has its saved settings to read it from.

```powershell
# Windows PowerShell
Invoke-WebRequest -UseBasicParsing -Uri https://raw.githubusercontent.com/SH0T250/career-arsenal-app/main/install.ps1 -OutFile install.ps1
powershell -NoProfile -ExecutionPolicy Bypass -File .\install.ps1 -Uninstall -Purge -DataDir "$HOME\CareerArsenal"
```

```bash
# macOS and Linux
curl -fsSLO https://raw.githubusercontent.com/SH0T250/career-arsenal-app/main/install.sh
bash install.sh --uninstall --purge --data-dir "$HOME/CareerArsenal"
```

---

## Quick Start (manual git clone)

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

Open [http://127.0.0.1:7777](http://127.0.0.1:7777). It opens on the Overview page, labeled **War Room** in the menu. Use the navigation menu to switch pages. Press Ctrl+C to stop. The commands above run against a disposable copy of `demo/` in your temporary folder, because saving edits writes back to the active workspace. Each launch makes a new copy, so repeating these steps always starts from the original demo. Delete old copies when you are done.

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

Then open `http://127.0.0.1:8080`. Port 80 is not supported. The War Room server reads these settings from the shell and does not read a `.env` file. [`.env.example`](.env.example) lists the setting names.

### Try the demo

To explore every page with realistic sample data, run one command:

```bash
npm run demo
```

Demo mode creates a fresh, throwaway workspace in your temporary folder, fills it with a fictional job search (applications across every stage, interviews, follow-ups, job leads, Ready to Send packets, documents, answers, email sweep and scan history, and an interview prep pack), starts the War Room on `127.0.0.1`, and opens it in your browser. A gold **Demo Mode** chip in the top bar shows that the data is sample data. Your real workspace and database are never read for data or changed. If the temporary folder would overlap them, demo mode stops with a clear message instead. Changes you make in the demo stay in the throwaway workspace, and it is deleted when you press Ctrl+C. Run the command again to start clean. Use `--port <number>` to pick a port (the default starts at 7788) and `--no-open` to skip opening the browser.

### Open it like an app

Launch the War Room in a dedicated app window (Chrome, Edge, Brave, or Chromium in app mode, or your default browser) and manage the background server with these commands:

```bash
npm run app           # start the server if needed and open the app window
npm run app:start     # start the background server without opening a window
npm run app:status    # check whether Career Arsenal is running
npm run app:stop      # stop a launcher-managed server cleanly
npm run app:toggle    # stop the launcher-managed server, or start and open if the port is free
npm run app:shortcut  # create a per-user Desktop or Applications shortcut
```

> One-line installers (see [Install](#install)) and release archives with checksums and signed build provenance (see [Verifying Release Downloads](SECURITY.md#verifying-release-downloads)) are available now. Packaged downloads are planned for a later release.

---

## Features

The navigation menu lists 16 pages. Each page has its own link, such as `#interviews`.

| Page                    | What it does                                                                                                                                                                                                                                                                   |
| ----------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| **War Room** (Overview) | Summary cards for active roles, interviews and offers, roles updated or applied in the last 7 days, and the average score, plus system status lights, a **Needs you now** strip, Pipeline Flow and Applications per Week charts, Insights, a Pipeline Board, and Next Actions. |
| **Applications**        | Every application in your tracker, read from your files into a local SQLite index. Filter by status or age, search by company, role, location, or notes, and sort by date, score, company, status, or number.                                                                  |
| **Interviews**          | Track interview rounds with dates, outcomes, and follow-ups on a two-week schedule.                                                                                                                                                                                            |
| **Email Sweep**         | Log inbox action items, replies, application confirmations, recruiter outreach, and gig platform messages, and see which applications still have no confirmation.                                                                                                              |
| **Job Leads**           | Triage incoming postings, LinkedIn recruiter messages, and on-site roles in your configured region.                                                                                                                                                                            |
| **Ready to Send**       | Review prepared application packets and mark each one Approve, Skip, or Hold, with Approve All and an Undo for that batch approval. Nothing is sent or submitted from this page.                                                                                               |
| **Documents**           | Browse tailored resumes, cover letters, job descriptions, evaluation reports, and interview prep, mirrored into per-company packet folders.                                                                                                                                    |
| **Answers**             | Keep a local bank of answers to application form questions, including questions that still need your answer.                                                                                                                                                                   |
| **Learn**               | See skill gaps from your evaluated jobs, add learning topics and tick off their steps, and track certifications. Steps are imported with `npm run learn`.                                                                                                                      |
| **Platforms**           | Track AI-training and freelance gig platforms and your status on each one.                                                                                                                                                                                                     |
| **Websites**            | Browse a saved job search website directory by category, and download it as CSV or Excel.                                                                                                                                                                                      |
| **Targeting**           | Inspect, edit, save, and switch the presets and files that control which roles to search for and how postings are triaged.                                                                                                                                                     |
| **Scans**               | Review daily scan runs, the recorded source health of each job board, and the job boards in your portals file.                                                                                                                                                                 |
| **Tools**               | Run local checks on tools and show the reported status of external connectors, with a plain-English reason for each one.                                                                                                                                                       |
| **Profile**             | Read the profile, CV, narrative, and targeting brief files in your workspace, in four tabs.                                                                                                                                                                                    |
| **Settings**            | Pick one of six War Room accent colors: Mint, Ice, Amber, Silver, Red, or Blue. The choice is saved in your browser on this computer.                                                                                                                                          |

### Shared controls and workflows

- **Top bar.** A Ready to Send pill with the pending count, a search profile switcher, the date, the last scan, upcoming interviews, the live status, global search across applications, interviews, and job leads (`/` or `Ctrl+K`, or `Cmd+K` on macOS), and an accent color button.
- **Action Queue.** A strip shown above the pages for the things only you can unblock, such as a key, a yes, or a login.
- **Edit mode.** A drawer for customizing War Room panels, Tools rows, and application follow-up dates, with automatic backups and Undo.
- **Detail panel.** On the Applications page, open any application to see its dates, source, location, notes, status history, and its linked evaluation report when one is available. Edit its status and notes in place. Each application has its own link, such as `#applications/2`.
- **Interview prep packs.** From Applications or Interviews, compile a structured preparation brief for an application from local workspace files, track a checklist, save prep notes, and read, print, or download the pack.
- **Live updates.** When a watched workspace file changes on disk, open tabs refresh in place.

![Career Arsenal War Room Applications page with the detail panel open, using fictional demo data](docs/assets/war-room-applications-current.png)

<p align="center"><sub>The Applications page with a detail panel open.</sub></p>

![Career Arsenal War Room Profile page showing the fictional demo candidate summary](docs/assets/war-room-profile-current.png)

<p align="center"><sub>The Profile page, showing the fictional demo candidate.</sub></p>

---

## Architecture and security

- **Your computer only.** The server listens on `127.0.0.1`, and that address cannot be changed. Other devices on your network cannot reach it.
- **Your files stay the source of truth.** The tracker stays in plain files. SQLite with FTS5 full-text search lives in an `.arsenal/` folder that this repository ignores. The applications index rebuilds automatically from your files, while app-owned records such as interviews, job leads, and email sweep items are stored in `.arsenal/arsenal.db`. Back up that file with your workspace, and stop the War Room cleanly before copying it so recent changes are written into the file (include `.arsenal/arsenal.db-wal` and `.arsenal/arsenal.db-shm` if they exist after an unclean exit).
- **Validated boundaries.** The local API uses [Zod](https://zod.dev/) schemas to validate its inputs and many of its responses, and workspace files are parsed and checked according to their format. Database changes are applied through numbered migrations.
- **Protected writes.** Write requests must pass a loopback `Host` check, a matching `Origin` check, and a dashboard header check, and request bodies have size limits.
- **Strict Content Security Policy.** Pages load scripts and styles only from the app itself. No inline scripts, no inline styles, no third-party CDNs.
- **No accounts and no paid API keys.** The War Room dashboard and its local server need no sign-up. When you open Learn, the server downloads a public list of learning resources from GitHub if its cached copy is missing or older than a week. That download sends no workspace data.
- **Keep it private.** Keep real job search files outside this repository. Git ignores the standard workspace paths and selected file types listed in [`.gitignore`](.gitignore), but not every file name. The tracked `demo/` folder is for fictional data only. If your workspace outside the clone uses Git, set up its own ignore rules. A repository guard scans tracked files for personal data, banned phrases, and dash characters.
- **Local API.** Read endpoints such as `GET /api/overview`, `GET /api/applications`, `GET /api/search`, and `GET /api/interviews` serve the dashboard, write endpoints such as `PATCH /api/applications/detail` save edits, and `GET /api/events` streams live change notices.

---

## Development

```bash
npm run check
```

`npm run check` runs `npm run typecheck`, `npm run lint`, `npm run format:check`, `npm test`, and `npm run guard`, in that order.

| Command                   | What it does                                                                           |
| ------------------------- | -------------------------------------------------------------------------------------- |
| `npm start`               | Start the War Room server                                                              |
| `npm run app`             | Start the server if needed and open the app window                                     |
| `npm run seed`            | Write the fictional demo files to `demo/`                                              |
| `npm run answers`         | Look up answers, record questions that need an answer, save answers, and print counts  |
| `npm run learn`           | Import the steps of a learning topic (`set-path`) or list topics and completion counts |
| `npm run websites:import` | Build the Websites directory files for a workspace                                     |
| `npm run sync`            | Check for a newer release of the imported engine (dry run by default)                  |
| `npm run typecheck`       | Type-check the server, browser scripts, and DOM tests                                  |
| `npm run lint`            | Lint with ESLint                                                                       |
| `npm run format`          | Format files with Prettier                                                             |
| `npm run format:check`    | Check formatting without changing files                                                |
| `npm test`                | Run the Vitest unit and server tests                                                   |
| `npm run test:e2e`        | Run the Playwright browser tests                                                       |
| `npm run guard`           | Scan tracked files for personal data, banned phrases, and dash characters              |
| `npm run check`           | Run type checking, linting, the formatting check, unit tests, and the guard            |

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
- [Releasing](RELEASING.md): how maintainers publish releases with checksums.
- [Architect walkthrough](docs/ARCHITECT_WALKTHROUGH.md): a plain-English tour of every pull request, written for a reader who is new to GitHub.
- [Security policy](SECURITY.md): how to report a vulnerability privately.
- [Contributing](.github/CONTRIBUTING.md): how to build and develop.
- [Repository settings](docs/REPO_SETTINGS.md): GitHub settings the owner applies by hand.
- [Demo data](demo/README.md): the fictional workspace used by tests, examples, and screenshots.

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

**Current version: v0.3.0 (early preview).** Career Arsenal is built one small pull request at a time.

**Available now**

- All 16 pages in the feature table above, the Action Queue, Edit mode, interview prep packs, the desktop launcher, and the top bar controls.
- Demo mode: `npm run demo` opens the War Room with fictional sample data in a throwaway workspace.
- One-line installers for Windows PowerShell (`install.ps1`) and macOS/Linux (`install.sh`), with upgrade and uninstall support.
- Release archives with `SHA256SUMS` checksums, which the installers check before installing, and signed build provenance, which you can [verify yourself](SECURITY.md#verifying-release-downloads).

**Still planned**

- Packaged downloads.
- More documentation.

The open-source app stays free under the MIT license. The `pro/` folder is reserved for possible future paid modules and holds no paid features today.

---

## Credits

Career Arsenal original work is copyright (c) 2026 SH0T250 and is MIT licensed. See [LICENSE](LICENSE) and [NOTICE](NOTICE).

The `engine/` directory is an unmodified import of an MIT-licensed project. The copyright notice and the source address are in [NOTICE](NOTICE), and the imported release number is recorded in [arsenal/UPSTREAM_VERSION](arsenal/UPSTREAM_VERSION). Career Arsenal is not affiliated with that project.
