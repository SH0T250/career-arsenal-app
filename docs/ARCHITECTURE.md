# Architecture

Career Arsenal is a local-first job search command center. A small Node.js
server runs on your own computer, serves the War Room dashboard to your
browser, and reads and writes a workspace of plain files plus one local SQLite
database. There is no hosted backend, no account, and no build step for the
browser code.

This document is for engineers and reviewers who want to see how the system is
put together and why. For reporting a vulnerability, see [SECURITY.md](../SECURITY.md).
For a plain-English tour of each pull request, see
[ARCHITECT_WALKTHROUGH.md](ARCHITECT_WALKTHROUGH.md).

## Design principles

- **Local-first.** The server listens on `127.0.0.1` only, and the address is
  not configurable. Your workspace stays on your machine.
- **No heavy infrastructure.** The runtime dependencies are `zod` and `yaml`.
  SQLite comes from Node.js itself (`node:sqlite`), including FTS5 full-text
  search. There is no database server, container, bundler, or cloud service.
- **Strict boundary validation.** Environment settings, request bodies, query
  strings, launcher state, and API responses are validated with Zod. Invalid
  input is refused with a clear error instead of being guessed at.
- **Read and write safety.** Reads follow symlinks only to stay inside allowed
  folders. Writes are atomic, check for outside changes, and never land inside
  `engine/`.
- **Strict Content Security Policy.** Pages load scripts and styles only from
  the app itself, with no inline script or style.
- **Plain files stay readable.** The tracker and workspace files remain normal
  Markdown, YAML, and TSV files that other tools can read.

## High-level view

```mermaid
flowchart LR
  subgraph machine["Your computer"]
    launcher["Desktop launcher<br/>arsenal/scripts/launch.ts"]
    browser["Browser<br/>War Room dashboard<br/>arsenal/public"]
    server["Local server on 127.0.0.1<br/>arsenal/scripts/serve.ts"]
    files["Workspace files<br/>tracker, reports, config"]
    db[("SQLite index and app records<br/>.arsenal/arsenal.db")]
    engine["Imported engine<br/>engine/ (unmodified)"]
  end

  launcher -->|"start, status, stop"| server
  launcher -->|"opens app window"| browser
  browser -->|"static files, JSON API, live events"| server
  server -->|"read and atomic write"| files
  server -->|"index, search, app records"| db
  server -->|"parsers and tracker lock"| engine
  files -.->|"file watcher triggers reindex"| server
```

A typical request goes through the same path:

1. The browser asks for a page, a script, or `/api/...`.
2. The server adds security headers, then checks the `Host` header, and for
   writes also the `Origin` header and the `X-Dashboard: 1` header.
3. A route validates its input with Zod, reads or writes files or SQLite, and
   returns JSON in one consistent shape.
4. When a watched workspace file changes, the watcher reindexes it and the
   server tells open tabs to refresh through `GET /api/events`.

## Repository layout

| Path                     | What it holds                                                                    |
| ------------------------ | -------------------------------------------------------------------------------- |
| `arsenal/src/server/`    | HTTP server, security checks, routes, live events, and the file watcher          |
| `arsenal/src/db/`        | SQLite opening, numbered migrations, and FTS5 search                             |
| `arsenal/src/<feature>/` | One folder per feature, such as `applications`, `interviews`, or `learn`         |
| `arsenal/src/desktop/`   | Launcher control, health checks, state files, browser launch, openers, shortcuts |
| `arsenal/public/`        | The dashboard: HTML, CSS, self-hosted fonts, and browser JavaScript              |
| `arsenal/scripts/`       | Command line entry points: `serve.ts`, `launch.ts`, `guard.ts`, and others       |
| `demo/`                  | A small fictional workspace for trying the app, tests, and screenshots           |
| `tests/`                 | Vitest unit, server, database, and guard tests                                   |
| `e2e/`                   | Playwright browser tests                                                         |
| `engine/`                | The imported engine, kept unmodified                                             |
| `pro/`                   | Reserved for possible future paid modules. Holds only a README today             |

### The `engine/` boundary

`engine/` is an unmodified import of another MIT-licensed project. Its release
is recorded in `arsenal/UPSTREAM_VERSION`, and its attribution is in
[`NOTICE`](../NOTICE). Career Arsenal code imports a few engine modules, such as
the tracker parser and the tracker directory lock, so both sides read and lock
the same files the same way. Updates arrive through the weekly upstream sync
pull request (`.github/workflows/upstream-sync.yml`). Contributors are asked not
to edit `engine/` (see [CONTRIBUTING.md](../.github/CONTRIBUTING.md)).

## Server, security middleware, and write gates

The server uses Node's built-in `node:http`. `arsenal/src/server/app.ts`
builds it, and `arsenal/src/server/security.ts` holds the small pure checks.

- **Binding.** `startServer` listens on `LOOPBACK_HOST`, which is `127.0.0.1`.
  The default port is `7777` and can be changed with `PORT`. Port 80 is refused
  because browsers leave `:80` out of `Host` and `Origin`.
- **Headers.** Every response gets the Content Security Policy,
  `Cache-Control: no-store`, `X-Content-Type-Options: nosniff`, and
  `Referrer-Policy: no-referrer`.
- **Host check.** Every request needs exactly one `Host` header equal to
  `localhost`, `127.0.0.1`, or `[::1]` plus the listening port. This blocks DNS
  rebinding.
- **Write gates.** Any method other than `GET` or `HEAD` is a write. A write
  needs an `Origin` that matches this server and `X-Dashboard: 1`. The custom
  header forces a CORS preflight, which the server never approves.
- **Limits.** Headers are capped at 16 KiB. JSON bodies are capped at 64 KiB by
  default, and routes can set a smaller cap. Header, request, and idle timeouts
  are short.
- **Static files.** Request paths are checked by `safeRelativePath`, then
  `streamConfinedFile` serves a file only if its real path stays inside the
  real static folder.
- **Errors.** Every error leaves as `{ ok: false, error: { code, message } }`.
  Unexpected errors are logged with fixed labels only, never with paths or
  request content.
- **Shutdown.** On close, the server stops accepting connections, lets
  in-flight requests finish within a grace period, then closes the database.

Routes live in `arsenal/src/server/*-routes.ts`, one file per feature, and are
assembled in `arsenal/src/server/routes.ts`.

## Storage layer

### SQLite

- The database file is `.arsenal/arsenal.db`. It sits under the data root, or at
  the repository root when no data root is set, and never inside `engine/`.
  Git ignores `.arsenal/`.
- On open, the database turns on foreign keys, sets a 5 second busy timeout,
  checks that this Node build has FTS5, and uses WAL journal mode with
  `synchronous = NORMAL`. WAL lets the dashboard read while a sync writes.
- Node.js 22.18 or later 22.x, or Node 24, is required because those builds
  include FTS5.

### Migrations

- `arsenal/src/db/migrations/` holds 12 numbered files, from `001_init.sql` to
  `012_prep_packs.sql`.
- Each migration runs once, in order, inside its own transaction, and is
  recorded in `schema_migrations` with a SHA-256 checksum.
- The runner refuses a changed migration, a gap in numbering, or a database
  written by a newer version. It also rejects transaction control statements
  and bind parameters inside migration files.

### Two kinds of data

- **Indexed copies.** Applications are read from the workspace tracker files
  into SQLite, and the FTS5 table `search_index` holds searchable copies of
  documents. These can be rebuilt from the files.
- **App-owned records.** Some features, such as Interviews, Job Leads, and
  Email Sweep, store their records in SQLite tables. Back up
  `.arsenal/arsenal.db` together with the workspace.

### Search

`search_index` is an FTS5 table with the `unicode61 remove_diacritics 2`
tokenizer, so a search for "resume" also finds "résumé". `search_docs` maps
each document type and id to its row in `search_index`, so one document can be
replaced or removed with a direct lookup. The top bar search uses this index
through `GET /api/search`.

### File writes and concurrency

- Workspace files are replaced atomically: write a temporary file in the same
  folder, flush it with `fsync`, then rename it over the target.
- Application edits send the revision the page loaded. If the row changed, the
  server answers `409` and does not overwrite. Tracker writes take the engine's
  directory lock so the dashboard and engine scripts do not write at once.
- Edit mode compares the target with the snapshot the edit was based on and
  refuses the save with `409` if it changed. It keeps a history for undo.
- Where possible, file operations are anchored to an open directory so a folder
  swapped for a symlink cannot redirect a write.

## Frontend architecture

- The dashboard is plain HTML, CSS, and JavaScript in `arsenal/public/`. The
  browser loads `boot.js` as a normal script in `<head>` to apply the saved
  accent before the first paint, then `app.js` as an ES module.
- There is no framework and no bundler. The browser scripts are checked by the
  TypeScript compiler through `// @ts-check` and `tsconfig.browser.json`.
- Pages are addressed by hash, such as `#applications/2`. The router matches
  the hash against a fixed list and never uses it as HTML, a path, or a selector.
- The UI is built with DOM APIs. Tests fail if browser code uses `.style`,
  inline style attributes, `innerHTML`, `outerHTML`, `insertAdjacentHTML`,
  `document.write`, `eval`, or `new Function`.
- `arsenal/public/css/tokens.css` defines the design tokens: colors, spacing,
  radii, and type sizes. Each of the six accents is one `[data-accent]` block.
  Fonts are self-hosted under `arsenal/public/fonts/`.
- Live updates use one shared `EventSource` on `GET /api/events`, coordinated
  across tabs with `BroadcastChannel` and `navigator.locks`.

## Desktop launcher and file opener

- `arsenal/scripts/launch.ts` provides `open`, `start`, `stop`, `toggle`,
  `status`, and `shortcut`, wired to `npm run app` and the `app:*` scripts.
- The launcher starts the server as a child process, waits for
  `GET /api/health` to report the expected instance and workspace, and opens a
  Chromium-based browser in app mode when one is found. Otherwise it opens the
  default browser.
- It records the instance in a state file written atomically, with `0600`
  permissions on POSIX systems, and uses a lock file so two launches do not
  start two servers.
- Stopping sends `POST /api/desktop/shutdown` with the instance id and a random
  shutdown token. The server compares both in constant time. The launcher never
  kills a process by a saved process id alone, and confirms the port is free
  and the process has exited before it reports success.
- `npm run app:shortcut` creates a per-user shortcut: a `.lnk` on Windows, a
  `.command` on macOS, or a `.desktop` file on Linux.
- `POST /api/open-file` and `POST /api/open-folder` open packet files and
  folders from the Documents page. The target is resolved inside the configured
  mirror folder, files must have an allowed type, and the opener runs without a
  shell: Notepad, Explorer, or PowerShell with the path passed in an
  environment variable on Windows, `open` on macOS, and `xdg-open` on Linux.

## Guardrails and testing

| Layer            | Command                | What it checks                                                                                                                                 |
| ---------------- | ---------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------- |
| Formatting       | `npm run format:check` | Prettier formatting across the repository                                                                                                      |
| Repository guard | `npm run guard`        | Tracked files for personal data, email addresses, excluded feature names, the upstream product name outside its allowlist, and em or en dashes |
| Lint             | `npm run lint`         | ESLint with typescript-eslint                                                                                                                  |
| Types            | `npm run typecheck`    | Strict TypeScript for server code, browser scripts, and DOM tests                                                                              |
| Unit and server  | `npm test`             | Vitest tests in `tests/`                                                                                                                       |
| Browser          | `npm run test:e2e`     | Playwright tests in Chromium against a temporary workspace                                                                                     |

`npm run check` runs type checking, linting, formatting, unit tests, and the
guard in one command.

The Playwright tests cover user flows, check for Content Security Policy
violations, and check layout at several viewport sizes, including `1440x900`,
`1280x720`, `1024x768`, `768x1024`, `390x844`, and `320x640` with enlarged text.

### Continuous integration

`.github/workflows/ci.yml` runs on every pull request, every push, and manual
runs.

- **`check`** runs on `ubuntu-latest`, `windows-latest`, and `macos-latest` for
  pull requests, pushes to `main`, and manual runs. A push to another branch
  with no pull request runs on Ubuntu only. It lints workflow files with
  actionlint on Linux, then runs type checking, linting, formatting, Vitest, the
  guard, a desktop launcher smoke check, and the Playwright tests. On Linux it
  also reruns the server and database tests on Node 22.18.0, the oldest
  supported version.
- **`engine`** runs the imported engine's own test suite in shards on Ubuntu
  24.04, Windows, and macOS, and judges known failures against
  `arsenal/known-engine-failures.json`.

Workflow permissions are read-only, and checkouts do not keep credentials.

## Intentional trade-offs

- **No React and no bundler.** Plain ES modules keep the dependency list small,
  remove a build step, and make the strict Content Security Policy easy to
  keep. The cost is more manual DOM code, which shared helpers and tests keep
  consistent.
- **No RAG or vector database.** Search uses SQLite FTS5, which is built into
  Node's SQLite, needs no model or index service, and keeps all data local.
- **No Electron or Tauri.** The launcher opens an installed Chromium-based
  browser in app mode. This avoids shipping a second browser engine and keeps
  installs small, at the cost of depending on a browser already on the machine.
- **Plain files as the source of truth for the tracker.** The SQLite index can
  be rebuilt, and other tools can still read the tracker. The cost is careful
  parsing and conflict checks on every write.
- **Loopback only, no login.** A single-user local app does not need accounts.
  The trade-off is that the app trusts the local operating system account, as
  described in [SECURITY.md](../SECURITY.md).
