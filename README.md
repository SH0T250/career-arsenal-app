<p align="center"><img src="docs/assets/career-arsenal-mark.svg" width="112" alt="Career Arsenal logo"></p>

<h1 align="center">Career Arsenal</h1>

<p align="center">
  <a href="https://github.com/SH0T250/career-arsenal-app/actions/workflows/ci.yml"><img alt="CI" src="https://img.shields.io/github/actions/workflow/status/SH0T250/career-arsenal-app/ci.yml?branch=main&label=CI&style=for-the-badge"></a>
  <a href="https://github.com/SH0T250/career-arsenal-app/releases"><img alt="Release" src="https://img.shields.io/github/v/release/SH0T250/career-arsenal-app?label=Latest%20Release&style=for-the-badge"></a>
</p>

A local-first job search command center. It keeps your tracker, resumes, and notes on your machine, and it gives you one place to see what needs attention.

![Career Arsenal screenshot placeholder](docs/screenshot-slot.svg)

The picture above is a placeholder. A real screenshot, taken from fictional demo data, comes in a later release.

---

## Quick Start

One-line installers come in a later release. Today, clone the repository and run it locally.

You need [Node.js 22](https://nodejs.org/).

```bash
git clone https://github.com/SH0T250/career-arsenal-app.git
cd career-arsenal-app
npm install
npm run check
```

`npm run check` type-checks, lints, checks formatting, runs the tests, and runs the guards.

The imported engine is in `engine/`. `npm run check` reads it, because the demo test uses the engine's parser. When you want to run the engine itself, install its dependencies from that folder and point it at the fictional demo:

```bash
cd engine
npm install --ignore-scripts
CAREER_OPS_ROOT=../demo node stats.mjs
```

Real resumes, trackers, and `.env` files stay out of git. See `.env.example` and `.gitignore`.

### How to try it: the local server

```bash
npm start
```

Open `http://127.0.0.1:7777`. Press Ctrl+C to stop. Set `PORT` to use another port, or set `CAREER_OPS_ROOT` to point at a local workspace folder (such as `../demo`). The server listens on your own computer only, opens its local SQLite database at startup, watches workspace folders for live changes over `GET /api/events`, and shows a `Live (local)` status chip and `Refresh` button in the top bar alongside Overview and Settings. The other dashboard pages arrive in later releases.

### Browser tests

```bash
npx playwright install chromium
npm run test:e2e
```

The first line downloads Chromium. Run it again after a Playwright upgrade, because each version wants its own build. On a fresh Linux machine, use `npx playwright install --with-deps chromium` to add the system libraries too. `npm run test:e2e` starts the app on `127.0.0.1`, runs the real-browser tests in headless Chromium, and stops the app. `npm run check` does not need a browser.

If you cloned before the `.gitattributes` file was added (it keeps line endings as LF), commit or stash any local changes first, then run these two commands after pulling (or clone again):

```bash
git rm --cached -r .
git reset --hard
```

Otherwise a Windows checkout can keep CRLF line endings and `npm run format:check` may fail.

---

## Presets

Profile presets are placeholders in this foundation release. Later pull requests will wire them up. They are not comparable with each other until that work lands.

| Preset     | What it is for                       |
| ---------- | ------------------------------------ |
| Career     | The primary career-track search      |
| Gigs       | Short contracts and gig marketplaces |
| Coord + AI | Coordination roles that use AI tools |

---

## What it is

Career Arsenal is a private workspace for a job search:

- A tracker, a pipeline, and scan notes, stored as plain files.
- An imported local engine that already knows how to read those files.
- Room for our own dashboard, added later, one module at a time, under `arsenal/`.
- A `pro/` folder reserved for future paid modules. It has no license check and no payment code today.

Your data stays on your computer. The foundation for a local SQLite search index is in place under a `.arsenal/` folder. Nothing is indexed or searchable in the app yet. Your files stay the source of truth, and git ignores the index. The repository ships a small fictional dataset in `demo/` so tests and examples never need a real resume.

---

## Build and develop

See [CONTRIBUTING](.github/CONTRIBUTING.md).

The long explanation of this foundation, written for a reader who is new to GitHub, is [docs/ARCHITECT_WALKTHROUGH.md](docs/ARCHITECT_WALKTHROUGH.md).

Repository settings the owner still applies by hand are listed in [docs/REPO_SETTINGS.md](docs/REPO_SETTINGS.md).

---

## Credits

Career Arsenal original work is copyright (c) 2026 SH0T250 and is MIT licensed. See [LICENSE](LICENSE) and [NOTICE](NOTICE).

The `engine/` directory is an unmodified import of an MIT-licensed project. The copyright notice, the source address, and the imported version are in [NOTICE](NOTICE). Career Arsenal is not affiliated with that project.
