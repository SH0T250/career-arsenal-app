# Changelog

All notable changes to Career Arsenal are listed here. Versions follow [Semantic Versioning](https://semver.org/).

## [0.1.0] - Unreleased

The initial release of Career Arsenal. It is prepared but not published yet. The release date is added when the `v0.1.0` tag and GitHub Release are published.

### Added

- **Overview parity Part 1.** Welcome header "Welcome back to the War Room" with a reminder line built from real state, a row of four system status lights (Daily Scan, Email Sweep, Ready to Send, Interviews) linking to their pages, a "Needs you now" chip row with a calm all-clear state, and 14-day SVG sparklines on the four KPI cards, all served in the pulse field of GET /api/overview.
- **Search placeholder fix.** The top bar search placeholder is now "Search", and the desktop search box is wider, so the placeholder is never cut off mid-word.
- **Interviews recurring study blocks.** SQLite-backed recurring weekly study blocks (`013_study_blocks.sql`, `/api/interviews/study-blocks`) displayed as clickable chips on the Interviews two-week calendar with a legend bar (interviews, follow-ups, and study hours), Add/Edit modal with weekday toggles, quick Pause/Resume toggle, and two-step delete.
- **Top bar and header controls.** Ready to Send pill with live pending count, header profile switcher (loaded from `config/search-profiles.yml` with an `All` fallback) wired to global search filtering, quiet Outfit-numeral status cluster (Date, Last Scan link, Interviews link, Live status), global SQLite FTS5 workspace search (`GET /api/search`, `/` and `Ctrl/Cmd+K`), and a single 6-accent popover button synced with Settings (`GET /api/topbar`).
- **Desktop integration.** Cross-platform desktop launcher (`npm run app`, `app:start`, `app:stop`, `app:toggle`, `app:status`, `app:shortcut`) with Chromium app mode, per-user shortcuts, atomic launcher state, loopback graceful shutdown (`POST /api/desktop/shutdown`), health identity (`GET /api/health`), generated icon assets under `arsenal/assets/icons/`, and Windows/macOS/Linux document openers.
- **Local index.** Applications are read from the workspace tracker files into a local SQLite database with FTS5 full-text search. The index lives in an ignored `.arsenal/` folder and can always be rebuilt from the files.
- **Local server.** A Node.js server that listens on `127.0.0.1` only, serves the War Room with a strict Content Security Policy, and needs no accounts or API keys.
- **Live updates.** Watched workspace files are monitored, and open War Room tabs refresh through Server-Sent Events when those files change.
- **Overview page.** Summary cards for active roles, interviews, offers, recent activity, and scores, plus a prioritized Needs attention queue, a pipeline breakdown by status, and a Recent activity feed, with links into the Applications page.
- **Applications page.** A searchable, filterable, sortable list of every application, with a detail panel that shows dates, source, location, notes, status history, and the linked evaluation report when one exists.
- **Settings page.** A choice of six War Room accent colors, saved in the browser on this computer.
- **Read-only API.** `GET /api/overview`, `GET /api/applications`, `GET /api/applications/detail`, `GET /api/applications/states`, and the `GET /api/events` live update stream.
- **Fictional demo workspace.** The `demo/` folder holds a small fictional job search for trying the app and for the README screenshots.
- **Quality checks.** Type checking, linting, formatting, unit tests, repository guards, and Playwright browser tests run in GitHub Actions on Ubuntu, Windows, and macOS.
