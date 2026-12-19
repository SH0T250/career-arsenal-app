<p align="center"><img src="docs/assets/career-arsenal-mark.svg" width="112" alt="Career Arsenal logo"></p>

<h1 align="center">Career Arsenal</h1>

<p align="center"><b>A local-first job search command center.</b><br>The War Room runs on your own computer and gives you one dashboard to see where every application stands.</p>

<p align="center">
  <a href="https://github.com/SH0T250/career-arsenal-app/actions/workflows/ci.yml"><img alt="CI" src="https://img.shields.io/github/actions/workflow/status/SH0T250/career-arsenal-app/ci.yml?branch=main&label=CI&style=for-the-badge"></a>
  <img alt="Node.js 22.18 to 22.x or 24 and newer" src="https://img.shields.io/badge/Node.js-22.18%20to%2022.x%20%7C%2024%2B-339933?style=for-the-badge&logo=nodedotjs&logoColor=white">
  <a href="LICENSE"><img alt="MIT License" src="https://img.shields.io/badge/License-MIT-blue?style=for-the-badge"></a>
</p>

![Career Arsenal War Room Applications page with the detail panel open, using fictional demo data](docs/assets/war-room-applications.png)

<p align="center"><sub>The Applications page with a detail panel open. Every screenshot in this README uses the fictional data in <code>demo/</code>.</sub></p>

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
CAREER_OPS_ROOT=../demo npm start
```

**Windows PowerShell**

```powershell
$env:CAREER_OPS_ROOT = "../demo"
npm start
```

Open [http://127.0.0.1:7777](http://127.0.0.1:7777) and choose **Applications** in the left rail. Press Ctrl+C to stop.

To use your own workspace instead, point `CAREER_OPS_ROOT` at the full path of a folder outside this clone. Relative paths resolve from `engine/`, so `../my-jobs` would land inside the clone. Keep real job search files outside the repository, because the git ignore rules for user data do not cover every folder or file name inside it.

On Linux, macOS, and Git Bash, the `CAREER_OPS_ROOT=../demo` prefix applies to that one command only. In PowerShell, `$env:CAREER_OPS_ROOT` stays set for the rest of the session, so run `Remove-Item Env:CAREER_OPS_ROOT` when you want to stop using the demo. To use a port other than 7777, set `PORT` in the shell before you run `npm start`, for example `CAREER_OPS_ROOT=../demo PORT=8080 npm start` on Linux, macOS, and Git Bash, then open `http://127.0.0.1:8080`, or `$env:PORT = "8080"` in PowerShell. Port 80 is not supported. The War Room server reads these settings from the shell and does not read a `.env` file. `.env.example` lists the setting names.

> One-line installers and packaged downloads come with the first tagged release.

---

## What works today

- **Applications page.** Every application in your tracker, read from your files into a local SQLite index. Filter by status or age, search by company, role, location, or notes, and sort by date, score, company, status, or number.
- **Detail panel.** Open any application to see its dates, source, location, notes, status history, and its linked evaluation report when one is available. Each application has its own link, such as `#applications/2`. On a narrow screen the panel opens full width.
- **Live updates.** When a watched workspace file changes on disk, such as the tracker in `data/`, the open tab refreshes the Applications list and the open detail panel in place. The top bar shows a `Live (local)` status chip and a **Refresh** button.
- **Settings.** Pick one of six War Room accent colors: Mint, Ice, Amber, Silver, Red, or Blue. The choice is saved in your browser on this computer.
- **Overview.** The War Room shell is in place. The pipeline summary and next actions arrive in a later pull request.
- **Read-only API.** `GET /api/applications`, `GET /api/applications/detail?id=2`, and `GET /api/applications/states` serve the index, and `GET /api/events` streams live change notices.
- **Checks.** Type checking, linting, formatting, unit tests, repository guards, and real-browser Playwright tests run in CI on Ubuntu, Windows, and macOS.

![Career Arsenal War Room Settings page with six accent colors](docs/assets/war-room-settings.png)

<p align="center"><sub>The Settings page with the six War Room accents.</sub></p>

---

## Why local-first

- **Your computer only.** The server listens on `127.0.0.1`, and that address cannot be changed. Other devices on your network cannot reach it.
- **Your files stay the source of truth.** The tracker stays in plain files. SQLite with FTS5 full-text search is a local index in an `.arsenal/` folder that this repository ignores, and it can always be rebuilt from the files.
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

Career Arsenal is built one small pull request at a time. Next up is the Overview page with a pipeline summary. Later pull requests add profile tabs, interviews, job leads, documents, and more. The open-source app stays free under the MIT license. The `pro/` folder is reserved for possible future paid modules and holds no paid features today.

---

## Credits

Career Arsenal original work is copyright (c) 2026 SH0T250 and is MIT licensed. See [LICENSE](LICENSE) and [NOTICE](NOTICE).

The `engine/` directory is an unmodified import of an MIT-licensed project. The copyright notice, the source address, and the imported version are in [NOTICE](NOTICE). Career Arsenal is not affiliated with that project.
