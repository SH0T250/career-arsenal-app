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
  strings, and launcher state are validated with Zod, and many API responses
  are checked against Zod schemas before they are sent. Invalid input is
  refused with a clear error instead of being guessed at.
- **Read and write safety.** Reads follow symlinks, then serve a file only if
  its real path is still inside an allowed folder. The tracker and Edit mode
  writers replace files atomically and check for outside changes. The SQLite
  database is never placed inside `engine/`.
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
  server -->|"read and write"| files
  server -->|"index, search, app records"| db
  server -->|"parsers and tracker lock"| engine
  files -.->|"file watcher triggers sync"| server
```

A typical request goes through the same path:

1. The browser asks for a page, a script, or `/api/...`.
2. The server adds security headers, then checks the `Host` header, and for
   writes also the `Origin` header and the `X-Dashboard: 1` header.
3. A route validates its input with Zod, reads or writes files or SQLite, and
   returns JSON, or a file, a download, or an event stream.
4. When a watched workspace file changes, the watcher triggers a sync of the
   applications index, and the server tells open tabs to refresh through
   `GET /api/events`.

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
- **Headers.** Responses from the application get the Content Security Policy,
  `Cache-Control: no-store`, `X-Content-Type-Options: nosniff`, and
  `Referrer-Policy: no-referrer`.
- **Host check.** Every request needs exactly one `Host` header equal to
  `localhost`, `127.0.0.1`, or `[::1]` plus the listening port. This blocks DNS
  rebinding.
- **Write gates.** `GET` and `HEAD` skip the write gates. Any other method is
  treated as a write. A write needs an `Origin` that matches this server and
  `X-Dashboard: 1`. The custom header forces a CORS preflight, which the server
  never approves.
- **Limits.** Headers are capped at 16 KiB. Each route that reads a JSON body passes
  its own size limit to the body reader. Timeouts for receiving headers and requests,
  and for idle connections, are short. The live update stream turns off the
  idle timeout while it is open.
- **Static files.** Request paths are checked by `safeRelativePath`, then
  `streamConfinedFile` serves a file only if its real path stays inside the
  real static folder.
- **Errors.** Errors raised as HTTP errors leave as
  `{ ok: false, error: { code, message } }`, with an optional
  `snapshotRevision` inside `error` for some conflicts. Unexpected errors are logged with
  fixed labels only, never with paths or request content.
- **Shutdown.** On close, the server stops accepting connections, lets
  in-flight requests finish within a grace period, then closes the database.

Routes live in `arsenal/src/server/*-routes.ts`, one file per feature, and are
assembled in `arsenal/src/server/routes.ts`.

## Storage layer

### SQLite

- The database file is `.arsenal/arsenal.db`. It sits under the data root,
  unless the resolved data root is inside `engine/`. In that case it sits in
  `.arsenal/` at the repository root, so it never lands inside `engine/`. Git
  ignores `.arsenal/`.
- On open, the database turns on foreign keys, sets a 5 second busy timeout,
  checks that this Node build has FTS5, and uses WAL journal mode with
  `synchronous = NORMAL`. WAL lets the dashboard read while a sync writes.
- `package.json` requires Node.js `>=22.18.0 <23 || >=24`, because those builds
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
  those applications. These can be rebuilt from the files.
- **App-owned records.** Some features, such as Interviews, Job leads, and
  Email sweep, store their records in SQLite tables. Back up the database,
  from the location described under SQLite above, together with the workspace.
  Stop the War Room cleanly, and let any command line job that uses the
  database finish, before copying it. Include `.arsenal/arsenal.db-wal` and
  `.arsenal/arsenal.db-shm` if they exist after an unclean exit.

### Search

`search_index` is an FTS5 table with the `unicode61 remove_diacritics 2`
tokenizer, so a search for "resume" also finds "résumé". `search_docs` maps
each document type and id to its row in `search_index`, so one document can be
replaced or removed with a direct lookup. The top bar search
(`GET /api/search`) uses this index for applications, and `LIKE` matching for
interviews and job leads.

### File writes and concurrency

- The application tracker writer and Edit mode replace workspace files
  atomically: write a temporary file in the same folder, flush it with `fsync`,
  then rename it over the target. Other writers, such as Targeting presets,
  write a temporary file and rename it without an explicit flush.
- Application edits send a revision of the row (its alias, status, and notes)
  from when the page loaded it. If the row changed, the server answers `409`
  and does not overwrite. Tracker writes take the engine's directory lock so
  the dashboard and engine scripts do not write at once.
- Edit mode takes its own snapshot of the target during the save, compares the
  target with it again right before writing, and refuses the save with `409`
  if it changed. It keeps a history for undo.
- The tracker writer anchors file operations to the verified parent folder, so
  a folder swapped for a symlink cannot redirect a write. On Linux it uses the
  open directory descriptor through `/proc/self/fd`. On macOS and Windows it
  briefly changes into the verified folder and uses relative paths.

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
- Live updates use `GET /api/events`. Tabs share one `EventSource`, coordinated
  with `BroadcastChannel` and `navigator.locks`, and a tab falls back to its
  own connection when sharing is not available.

## Desktop launcher and file opener

- `arsenal/scripts/launch.ts` provides `open`, `start`, `stop`, `toggle`,
  `status`, and `shortcut`, wired to `npm run app` and the `app:*` scripts.
- The launcher starts the server as a child process and waits for
  `GET /api/health` to report the instance id it expects. When it finds a
  server already listening, it reuses it only if the health response names
  the same workspace. For `open`, and for `toggle` when it starts the app,
  the launcher then opens a
  Chromium-based browser in app mode when one is found. Otherwise it opens the
  default browser.
- It records the instance in a state file written atomically, with `0600`
  permissions on POSIX systems, and uses a lock file so two launches do not
  start two servers.
- Stopping sends `POST /api/desktop/shutdown` with the instance id and a random
  shutdown token. The server compares both with `timingSafeEqual`. The launcher
  never kills a process by a saved process id alone. After it sends the
  shutdown request, it reports success only once the port is free and the
  process has exited.
- `npm run app:shortcut` creates a per-user shortcut: a `.lnk` on Windows, a
  `.command` on macOS, or a `.desktop` file on Linux.
- `POST /api/open-file` and `POST /api/open-folder` open packet files and
  folders from the Documents page. The target is resolved inside the configured
  mirror folder, files must have an extension on an allowlist, and the opener
  runs without a shell. On Windows it uses Notepad for `.md`, `.json`, and
  `.txt` files, Explorer for folders, and PowerShell `Start-Process` for other
  allowed files, with the path passed in an environment variable. On macOS it
  uses `open`, and on Linux `xdg-open`.

## Guardrails and testing

| Layer            | Command                | What it checks                                                                                                                                                                                                         |
| ---------------- | ---------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Formatting       | `npm run format:check` | Prettier formatting across the repository                                                                                                                                                                              |
| Repository guard | `npm run guard`        | Tracked and untracked, non-ignored files for personal data patterns, email addresses outside example and noreply domains, excluded feature names, the upstream product name outside its allowlist, and em or en dashes |
| Lint             | `npm run lint`         | ESLint with typescript-eslint                                                                                                                                                                                          |
| Types            | `npm run typecheck`    | Strict TypeScript for server code, browser scripts, and DOM tests                                                                                                                                                      |
| Unit and server  | `npm test`             | Vitest tests in `tests/`                                                                                                                                                                                               |
| Browser          | `npm run test:e2e`     | Playwright tests in Chromium against a temporary workspace                                                                                                                                                             |

`npm run check` runs type checking, linting, formatting, unit tests, and the
guard in one command.

The Playwright tests cover user flows, check for Content Security Policy
violations, and check layout at several viewport sizes, including `1440x900`,
`1280x720`, `1024x768`, `768x1024`, `390x844`, and `320x640` with enlarged text.

### Continuous integration

`.github/workflows/ci.yml` runs on every pull request, every push, and manual
runs.

- **`check`** runs on `ubuntu-latest`, `windows-latest`, and `macos-latest` for
  pull requests, pushes to `main`, and manual runs. A push event on any other
  branch runs on Ubuntu only. It lints workflow files with
  actionlint on Linux, then runs type checking, linting, formatting, Vitest, the
  guard, a desktop launcher smoke check, and the Playwright tests. On Linux it
  also reruns the server and database tests on Node 22.18.0, the oldest
  supported version.
- **`engine`** runs the imported engine's own quick test suite
  (`test-all.mjs --quick`) in shards, on Linux (Ubuntu 24.04), Windows, and macOS
  for full runs, and on Ubuntu 24.04 only for a push event on another
  branch, and judges known failures against
  `arsenal/known-engine-failures.json`.

In `ci.yml`, workflow permissions are read-only, and checkouts do not keep
credentials.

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
  The trade-off is that the app trusts local clients on the same machine, as
  described in [SECURITY.md](../SECURITY.md).
