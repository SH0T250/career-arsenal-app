# Changelog

All notable changes to Career Arsenal are listed here. Versions follow [Semantic Versioning](https://semver.org/).

## [Unreleased]

## [0.2.0] - 2026-12-31

The second early preview release of Career Arsenal, prepared as the `v0.2.0` GitHub pre-release.

### Added

- **Demo mode.** `npm run demo` starts the War Room with a fresh throwaway workspace of fictional sample data that fills every page, shows a gold Demo Mode chip in the top bar, and never reads or writes the real workspace. The throwaway workspace is deleted when the demo stops.
- **Application editing.** Edit an application's status and notes from the detail panel. Changes are written back to the workspace tracker files.
- **Profile page.** A read-only view of the workspace profile, CV, narrative, and targeting brief files, in four tabs.
- **Interviews page.** Track interview rounds, outcomes, and follow-ups on a two-week schedule.
- **Job Leads page.** Triage postings, LinkedIn recruiter messages, and on-site roles in a configurable region.
- **Email Sweep page.** Log inbox action items, replies, confirmations, recruiter outreach, and gig platform messages.
- **Action Queue.** A strip shown above the pages for items only the user can unblock.
- **Ready to Send page.** Review prepared packets and record Approve, Skip, or Hold decisions, with Approve All and an Undo for that batch approval. Nothing is sent from this page.
- **Documents page.** Browse packet files mirrored into per-company folders.
- **Answers page.** A local answer bank for application form questions, with a command line helper (`npm run answers`).
- **Learn page.** Skill gaps from evaluated jobs, learning paths, and certifications.
- **Platforms and Websites pages.** Gig platform tracking, and a saved website directory with CSV and Excel downloads.
- **Targeting page.** Inspect, edit, save, and switch targeting presets and files.
- **Scans page.** Daily scan runs, source health, and configured job boards.
- **Tools page.** Status checks for local tools and external connectors.
- **Edit mode.** A drawer for customizing panels, Tools rows, and follow-up dates, with automatic backups and Undo.
- **Interview prep packs.** Local prep briefs compiled from workspace files, with a checklist, notes, and a reader.
- **Top bar and header controls.** Ready to Send pill with live pending count, header profile switcher (loaded from `config/search-profiles.yml` with an `All` fallback) wired to global search filtering, quiet Outfit-numeral status cluster (Date, Last Scan link, Interviews link, Live status), global SQLite FTS5 workspace search (`GET /api/search`, `/` and `Ctrl/Cmd+K`), and a single 6-accent popover button synced with Settings (`GET /api/topbar`).
- **Desktop integration.** Cross-platform desktop launcher (`npm run app`, `app:start`, `app:stop`, `app:toggle`, `app:status`, `app:shortcut`) with Chromium app mode, per-user shortcuts, atomic launcher state, loopback graceful shutdown (`POST /api/desktop/shutdown`), health identity (`GET /api/health`), generated icon assets under `arsenal/assets/icons/`, and Windows/macOS/Linux document openers.
- **Overview parity Part 1.** Welcome header "Welcome back to the War Room" with a reminder line built from real state, a row of four system status lights (Daily Scan, Email Sweep, Ready to Send, Interviews) linking to their pages, a "Needs you now" chip row with a calm all-clear state, and 14-day SVG sparklines on the four KPI cards, all served in the pulse field of GET /api/overview.
- **Overview parity Part 2.** Pipeline Flow chart by score tier and outcome, eight-week Applications per Week chart, Insights, Monthly Costs, Master Resume, Tools and Connectors, a five-column Pipeline Board, and a Next Actions list.
- **Search placeholder fix.** The top bar search placeholder is now "Search", and the desktop search box is wider, so the placeholder is never cut off mid-word.
- **Interviews recurring study blocks.** SQLite-backed recurring weekly study blocks (`013_study_blocks.sql`, `/api/interviews/study-blocks`) displayed as clickable chips on the Interviews two-week calendar with a legend bar (interviews, follow-ups, and study hours), Add/Edit modal with weekday toggles, quick Pause/Resume toggle, and two-step delete.

### Changed

- **Top bar spacing.** On desktop widths the top bar adjusts to its content: it tightens spacing, then hides the date and last-scan text, and finally uses two rows when needed. Profile labels keep their full width, and status controls no longer overlap Search.
- **KPI sparklines.** The four Overview KPI cards now draw line sparklines with a soft area and an end dot instead of dense bar stripes.
- **README.** Refreshed to describe the current War Room, with a feature table of all 16 pages, an architecture and security section, a command reference, a corrected roadmap, and current screenshots captured in Demo Mode with `npm run demo`.

### Security

- **Development dependencies.** Updated the transitive linting packages `minimatch` (11.0.13 to 11.0.31) and `@isaacs/nonrecursive-glob-match` (1.1.0 to 1.1.14) to fix three moderate denial of service advisories ([GHSA-p9q2-3w37-w9wr](https://github.com/advisories/GHSA-p9q2-3w37-w9wr), [GHSA-69rp-mmxg-f33g](https://github.com/advisories/GHSA-69rp-mmxg-f33g), and [GHSA-x3pc-7mcg-p4r2](https://github.com/advisories/GHSA-x3pc-7mcg-p4r2)). Also updated `brace-expansion` (5.1.4 to 5.1.6), as required by the new `minimatch`. `npm audit` now reports no known vulnerabilities.

## [0.1.0] - 2026-12-19

The initial early preview release of Career Arsenal, published as the `v0.1.0` GitHub pre-release.

### Added

- **Local index.** Applications are read from the workspace tracker files into a local SQLite database with FTS5 full-text search. The index lives in an ignored `.arsenal/` folder and can always be rebuilt from the files.
- **Local server.** A Node.js server that listens on `127.0.0.1` only, serves the War Room with a strict Content Security Policy, and needs no accounts or API keys.
- **Live updates.** Watched workspace files are monitored, and open War Room tabs refresh through Server-Sent Events when those files change.
- **Overview page.** Summary cards for active roles, interviews, offers, recent activity, and scores, plus a prioritized Needs attention queue, a pipeline breakdown by status, and a Recent activity feed, with links into the Applications page.
- **Applications page.** A searchable, filterable, sortable list of every application, with a detail panel that shows dates, source, location, notes, status history, and the linked evaluation report when one exists.
- **Settings page.** A choice of six War Room accent colors, saved in the browser on this computer.
- **Read-only API.** `GET /api/overview`, `GET /api/applications`, `GET /api/applications/detail`, `GET /api/applications/states`, and the `GET /api/events` live update stream.
- **Fictional demo workspace.** The `demo/` folder holds a small fictional job search for trying the app and for the README screenshots.
- **Quality checks.** Type checking, linting, formatting, unit tests, repository guards, and Playwright browser tests run in GitHub Actions on Ubuntu, Windows, and macOS.
