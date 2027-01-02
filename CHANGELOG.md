# Changelog

All notable changes to Career Arsenal are listed here. Versions follow [Semantic Versioning](https://semver.org/).

## [Unreleased]

### Fixed

- **Release Source Verification.** Corrected the instructions for verifying the signed release source record. The v0.3.0 record can still be verified, and future releases use an identifier that the GitHub CLI can look up directly.

## [0.3.0] - 2027-01-01

The third early preview release of Career Arsenal, prepared as a GitHub pre-release.

### Added

- **One-Line Installers.** Install Career Arsenal with one command on Windows, macOS, or Linux, without administrator privileges. The installer checks that you have a supported version of Node.js, creates the `career-arsenal` command (and a Start Menu shortcut on Windows), and keeps your job search data separate from the app. Run the same command again to upgrade. Use `--demo` on macOS and Linux, or `-Demo` on Windows, to try Demo Mode. Use `--uninstall` or `-Uninstall` to uninstall while keeping your data.
- **Release Checksums and Build Provenance.** New releases include downloadable archives for macOS and Linux (`career-arsenal-<tag>.tar.gz`) and Windows (`career-arsenal-<tag>.zip`), along with a `SHA256SUMS` file and signed records showing how and from which commit the archives were built. See [SECURITY.md](SECURITY.md#verifying-release-downloads) to verify a download.
- **Verified Installation.** When a release provides these archives, the installer checks the downloaded archive against the release's checksum before installing it. It stops if the checksum is missing or does not match. For older releases, such as v0.2.0, the installer downloads GitHub's automatic source archive over a secure connection and prints a note if that release has no checksum.

### Fixed

- **Approve All Result.** The Ready to Send page keeps showing how many application packets were approved and how many were skipped because they need a cover letter, even when the page refreshes automatically. Undo no longer reverses a different set of approvals made in another tab.
- **Action Queue Focus.** If **Completed** has keyboard focus and you narrow the window while a change is still saving, the Action Queue hides and focus moves to **Show all**.

### Changed

- **Test Reliability.** Made automated tests more reliable and faster on Windows. Browser tests that enlarge text on the Overview page now change the page's styles without relying on inline styles, and tests that watch for file changes wait until the app is ready before making a change.

## [0.2.0] - 2026-12-31

The second early preview release of Career Arsenal, prepared as a GitHub pre-release.

### Added

- **Demo Mode.** Run `npm run demo` to explore every page with fictional job search data in a temporary workspace. Demo Mode never reads or changes your real workspace, and the temporary data is deleted when you stop it.
- **Application Editing.** Change an application's status and notes directly in its detail panel. Your edits are saved to the tracker files in your workspace.
- **Profile Page.** View the profile, CV, narrative, and targeting brief files saved in your workspace, each in its own read-only tab.
- **Interviews Page.** Track each interview round, its date, and its outcome on a two-week schedule. Use the same page to keep track of follow-ups.
- **Job Leads Page.** Review new job postings, LinkedIn recruiter messages, and on-site roles in the region you choose. Use this page to decide which leads to pursue.
- **Email Sweep Page.** Log inbox action items, replies, confirmations, recruiter outreach, and messages from gig platforms. See which applications still have no confirmation.
- **Action Queue.** See the items that only you can unblock, such as supplying a key, giving an approval, or signing in. These items appear in a strip above the pages.
- **Ready to Send Page.** Review prepared application packets and mark each one Approve, Skip, or Hold. Approve all complete packets waiting for review at once, or undo that batch approval. Nothing is sent from this page.
- **Documents Page.** Browse your tailored resumes, cover letters, job descriptions, evaluation reports, and interview prep files, organized into folders for each company.
- **Answers Page.** Save and look up answers to application form questions, and see which questions still need a response. You can also look up answers and record unanswered questions from the command line.
- **Learn Page.** See skill gaps identified from your evaluated jobs and follow step-by-step learning paths. Track your certifications on the same page.
- **Platforms and Websites Pages.** Track gig platforms and your status on each one, and browse a saved directory of job search websites. Download the website directory as a CSV or Excel file.
- **Targeting Page.** Review and edit the targeting presets and files in your workspace. Save presets and switch between them to change which roles to search for and how new job postings are screened.
- **Scans Page.** Review your daily job scans, check whether each job board was scanned successfully, and see which job boards are configured.
- **Tools Page.** Run checks on your local tools and see the reported status of external connectors. Each tool and connector shows a plain-English explanation of its status.
- **Edit Mode.** Customize War Room panels, Tools rows, and application follow-up dates from a side panel. Changes are backed up automatically, and you can undo them.
- **Interview Prep Packs.** Build a preparation brief for an application from your local files, with a checklist and space for notes. Read, print, or download the pack from the app.
- **Top Bar and Header Controls.** See how many application packets are waiting for your review, switch search profiles, and check the date, your last scan, and upcoming interviews. Search applications, interviews, and job leads with `/` or `Ctrl+K` (`Cmd+K` on macOS), and choose from six accent colors.
- **Desktop Launcher.** Launch Career Arsenal on Windows, macOS, or Linux in a dedicated app window with a supported browser, or in your default browser otherwise. You can also create a shortcut to launch it. Open supported documents and their folders directly from the app.
- **Overview Status and KPIs.** See current reminders and the status of daily scans, email, ready packets, and interviews. Select any status indicator to open its page. Check **Needs You Now** for items that need your attention, and follow 14 days of trends on the four summary cards.
- **Overview Charts and Boards.** See the outcomes of sent applications by score, your weekly activity over the past eight weeks, and active roles on a five-column board. Use Insights and Next Actions to plan your next steps, and check monthly costs, your resume summary, and tool status on the same page.
- **Recurring Study Blocks.** Add weekly study sessions to the Interviews calendar and choose the days they repeat. Edit, pause, resume, or delete each session as your schedule changes.

### Changed

- **Top Bar Layout.** On desktop screens, the top bar now adjusts to the available width so that its controls no longer overlap. When space is tight, it narrows the spacing, then hides the date and last scan, and finally uses two rows.
- **Search Box.** The search box is now wider on desktop screens. When it is empty, it displays "Search", with no words cut off.
- **KPI Trend Charts.** The four Overview summary cards now show trends as line charts instead of dense bars. Each chart has a shaded area beneath the line and a dot at the end.
- **README.** The rewritten README now describes all 16 pages and covers architecture, security, commands, and the roadmap. New screenshots show the current app in Demo Mode.

### Security

- **Development Dependencies.** Updated development tools to fix three moderate denial-of-service security issues ([GHSA-p9q2-3w37-w9wr](https://github.com/advisories/GHSA-p9q2-3w37-w9wr), [GHSA-69rp-mmxg-f33g](https://github.com/advisories/GHSA-69rp-mmxg-f33g), and [GHSA-x3pc-7mcg-p4r2](https://github.com/advisories/GHSA-x3pc-7mcg-p4r2)) in `minimatch` (now 11.0.31) and `@isaacs/nonrecursive-glob-match` (now 1.1.14). Also updated `brace-expansion` to 5.1.6, which the new `minimatch` requires. `npm audit` now reports no known vulnerabilities.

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

[Unreleased]: https://github.com/SH0T250/career-arsenal-app/compare/v0.3.0...HEAD
[0.3.0]: https://github.com/SH0T250/career-arsenal-app/compare/v0.2.0...v0.3.0
[0.2.0]: https://github.com/SH0T250/career-arsenal-app/compare/v0.1.0...v0.2.0
[0.1.0]: https://github.com/SH0T250/career-arsenal-app/releases/tag/v0.1.0
