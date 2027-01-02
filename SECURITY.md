# Security policy

Career Arsenal is a local-first job search command center. It runs a small web
server on your own computer and keeps your job search data in files and a local
SQLite database there. This document explains which versions get fixes, how to
report a vulnerability privately, and how the app protects a single-user machine.

Do not put private data, keys, tokens, real resumes, or real tracker files in an
issue, a pull request, or a commit.

## Supported versions

| Version                              | Reports accepted | Where fixes land |
| ------------------------------------ | ---------------- | ---------------- |
| `main`                               | Yes              | `main`           |
| `v0.3.0` (Early Preview pre-release) | Yes              | `main`           |
| `v0.2.0` (Early Preview pre-release) | Yes              | `main`           |
| `v0.1.0` (Early Preview pre-release) | Yes              | `main`           |

Security fixes land on `main`. There is no separate maintenance branch. When
practical, please check whether the problem still happens on the current `main`
before you report it.

## Reporting a vulnerability

Please report privately. Do not open a public issue for a vulnerability.

1. If the **Security** tab of this repository shows a **Report a vulnerability**
   button, use it. It opens a private report that only you, the maintainer,
   and anyone the maintainer adds to the report can see.
2. If that button is not shown, do not post the details anywhere public.
   Contact the maintainer, @SH0T250, through the GitHub profile linked from
   this repository, and ask for a private way to share the report without
   including any details of the vulnerability.
3. Once you have a private channel, include the steps that show the problem,
   the commit or version you tested, your operating system, and your Node.js
   version. Use the fictional `demo/` workspace instead of real data.

Please keep the report private until a fix is available, unless the maintainer
asks you to share it.

There is no hosted service. Do not send credentials for any third-party account
as part of a report.

## Security model

The main threat the app defends against is a web page open in your browser
trying to read or change your local data through the local server. The controls
below are in the code on `main`, and they are covered by tests in
`tests/` or `e2e/`.

### Loopback only

- The server listens on `127.0.0.1` only. The address is a constant in
  `arsenal/src/server/security.ts` and cannot be configured.
- Every request must carry exactly one `Host` header naming `localhost`,
  `127.0.0.1`, or `[::1]` with the exact port. This refuses DNS rebinding, where
  another site points its own name at `127.0.0.1`.
- The server sets short timeouts for receiving headers and requests, and for
  idle connections, and caps total header size at 16 KiB. The live update
  stream turns off the idle timeout while it is open.

### Write request gates

- `GET` and `HEAD` are exempt from the write gates. Every other method is
  treated as a write. One read endpoint, `GET /api/learn/index`, can refresh a
  local cache.
- A write must carry an `Origin` header that matches this same server, and the
  custom header `X-Dashboard: 1`. A custom header forces a browser preflight,
  and this server never approves cross-origin requests.
- The live update stream (`GET /api/events`) refuses a foreign `Origin` and a
  `Sec-Fetch-Site` value other than `same-origin` or `none`.
- Each route that reads a JSON body sets its own size limit. A body sent with
  `Expect: 100-continue` is invited only after the gates pass.
- Errors raised as HTTP errors use one JSON shape. A malformed JSON body gets a
  fixed message, and an unexpected error gets a generic message, so neither
  echoes the request body or a parser message.

### Strict Content Security Policy

Responses from the application carry these headers: `Content-Security-Policy`,
`Cache-Control: no-store`, `X-Content-Type-Options: nosniff`, and
`Referrer-Policy: no-referrer`.

The policy is `default-src 'self'; style-src 'self'; img-src 'self' data:;
connect-src 'self'; object-src 'none'; base-uri 'self'; form-action 'self';
frame-ancestors 'none'`. Scripts fall under `default-src 'self'`. There is no
`'unsafe-inline'` and no third-party origin.

### DOM-only rendering

- The pages load only external scripts and stylesheets from the app itself.
  There is no inline script, inline event handler, `<style>` block, or
  `style` attribute.
- Browser JavaScript builds the page with DOM APIs such as
  `document.createElement` and `textContent`. `tests/shell-static.test.ts`
  fails if any browser script uses `.style`, `setAttribute("style", ...)`,
  `innerHTML`, `outerHTML`, `insertAdjacentHTML`, `document.write`, `eval`,
  or `new Function`.
- Fonts are served from the app itself, not from a font CDN.

### Path confinement and symlink guards

- Static file paths are decoded once and refused, never repaired, if they try
  to climb out, use encoded tricks, NUL bytes, backslashes, drive letters, or
  Windows stream names.
- Files are served only when their real path, after following symlinks and
  Windows junctions, is still inside the real served folder. The check compares
  device and file numbers when the file system reports them, so a
  case-sensitive Windows folder cannot be fooled by a sibling with the same
  name in different case.
- The SQLite database is never placed inside `engine/`, even through a link.
  Explicitly configured data roots inside a Claude Code plugin install copy
  are refused.
- Opening a packet file or folder from the Documents page resolves the target
  inside the configured mirror folder, allows only files with an extension on
  its allowlist, and runs the operating system opener without passing the
  path through a shell command string.

### Safe file writes

- The application tracker writer and Edit mode replace workspace files
  atomically: the new content goes to a temporary file in the same folder, is
  flushed to disk, and is then renamed over the target. Some other writers,
  such as Targeting presets, write a temporary file and rename it without an
  explicit flush.
- Application edits carry a revision of the row (its alias, status, and notes)
  from when the page loaded it. If the row changed since then, the write is
  refused with `409` instead of overwriting it. Tracker writes also take the
  same directory lock the imported engine uses.
- Edit mode refuses a save with `409` when the target changed between the
  server's own snapshot and the write, and keeps history so changes can be
  undone.

### Launcher-owned shutdown

- The desktop launcher starts the server with a random shutdown token and
  records the server instance in a state file written atomically with `0600`
  permissions on POSIX systems.
- `POST /api/desktop/shutdown` compares the instance id and token with
  `timingSafeEqual` and refuses a mismatch.
- Before stopping, the launcher checks that the server on the port is the
  instance it recorded. It never kills a process by a saved process id alone.
  After it sends the shutdown request, it reports success only once the port is
  free and the process has exited.

### Verifying the installer scripts

- The one-line installers (`install.sh` and `install.ps1`) install per-user without `sudo` or administrator privileges, check Node.js prerequisites without silently installing system runtimes, and keep app code separate from your user data folder.
- If you prefer not to pipe a script directly to a shell, download the script first, read it, and run it locally (see the Install section in `README.md`).
- By default the installers resolve the latest published GitHub Release tag and refuse unexpected tag names. You can pin a specific tag with `--version <tag>` or `-Version <tag>`. Installing an unpinned branch requires an explicit `--ref` / `-Ref` flag.
- When a release publishes `career-arsenal-<tag>.tar.gz` (macOS and Linux) or `career-arsenal-<tag>.zip` (Windows), the installer downloads that uploaded archive and requires a matching SHA-256 entry in `SHA256SUMS`, `SHA256SUMS.txt`, or `checksums.txt`. A missing checksum file, malformed manifest, missing entry, duplicate entry, or hash mismatch aborts the install. When the uploaded archive is absent, the installer downloads GitHub's automatic source archive instead. If that release also publishes no checksum file, the installer prints a note and relies on HTTPS from GitHub for that tag. If a checksum file is present, it is still required to match.

### Verifying release downloads

Download the archive and `SHA256SUMS` from the release's **Assets** section into the same folder. Choose `career-arsenal-<tag>.tar.gz` (usually macOS and Linux) or `career-arsenal-<tag>.zip` (usually Windows). The checksums apply only to these uploaded archives, not to GitHub's automatic **Source code** downloads.

On Linux, run this in the download folder to verify both archives:

```bash
sha256sum -c SHA256SUMS
```

Each archive should report `OK`. If you downloaded only one archive, `sha256sum -c --ignore-missing SHA256SUMS` checks the files that are present. On macOS, use `shasum -a 256 -c SHA256SUMS`. To check only one archive on macOS, replace the file names in this command with the archive you downloaded:

```bash
grep ' career-arsenal-v0.3.0.tar.gz$' SHA256SUMS | shasum -a 256 -c
```

On Windows PowerShell, set the first line to the name of the archive you downloaded:

```powershell
$file = 'career-arsenal-v0.3.0.zip'
$suffix = "  $file"
$entries = @(Get-Content -LiteralPath .\SHA256SUMS -ErrorAction Stop | Where-Object { $_.EndsWith($suffix, [System.StringComparison]::Ordinal) })
if ($entries.Count -ne 1) { throw "Expected exactly one checksum entry for $file. Do not use this download." }
$expected = $entries[0].Substring(0, $entries[0].Length - $suffix.Length)
if ($expected -cnotmatch '\A[0-9a-fA-F]{64}\z') { throw "Invalid checksum entry for $file. Do not use this download." }
$actual = (Get-FileHash -LiteralPath ".\$file" -Algorithm SHA256 -ErrorAction Stop).Hash
if ($actual -and $actual -eq $expected) { "Checksum OK: $file" } else { throw "Checksum mismatch: do not use $file" }
```

If the checksum does not match, delete the download and do not extract it. A checksum detects a corrupted or changed download. Because the checksum and the archives are hosted on the same release, you can also verify the signed build provenance with the GitHub CLI:

```bash
gh attestation verify career-arsenal-v0.3.0.zip --repo SH0T250/career-arsenal-app \
  --signer-workflow SH0T250/career-arsenal-app/.github/workflows/release-checksums.yml
```

Replace the file name with the archive you downloaded. This checks the standard build provenance and restricts it to the release workflow. Use `--source-ref` to require the expected branch or tag: `refs/heads/main` for a manual run, or `refs/tags/v0.3.0` for a run started by publishing that release.

### Release source attestation

The standard build provenance identifies the workflow run that built the files. For a manual run, that workflow runs on `main`, which may be a newer commit than the release tag. A second signed attestation records the release tag, the commit whose files were archived, and `toolingCommit`, the commit of the tooling that built and signed the archives.

For archives attested by the updated release workflow, starting with the next release, replace `career-arsenal-vX.Y.Z.zip` in this command with the archive you downloaded:

```bash
gh attestation verify career-arsenal-vX.Y.Z.zip --repo SH0T250/career-arsenal-app \
  --signer-workflow SH0T250/career-arsenal-app/.github/workflows/release-checksums.yml \
  --predicate-type 'https://github.com/SH0T250/career-arsenal-app/attestations/release-source/v1' \
  --format json \
  --jq '[.[].verificationResult.statement | select(.predicateType == "https://github.com/SH0T250/career-arsenal-app/attestations/release-source/v1") | .predicate] | if length > 0 then .[0] else error("Release source attestation not found") end'
```

#### v0.3.0 source attestation

The original v0.3.0 attestation uses `https://github.com/SH0T250/career-arsenal-app/blob/main/SECURITY.md#release-source-attestation`. GitHub returns HTTP 422 when an online attestation lookup includes `#` in the predicate type. The signed attestation is unchanged and remains valid. To verify and display it, run:

```bash
gh attestation verify career-arsenal-v0.3.0.zip --repo SH0T250/career-arsenal-app \
  --signer-workflow SH0T250/career-arsenal-app/.github/workflows/release-checksums.yml \
  --predicate-type 'https://github.com/SH0T250/career-arsenal-app/blob/main/SECURITY.md' \
  --format json \
  --jq '[.[].verificationResult.statement | select(.predicateType == "https://github.com/SH0T250/career-arsenal-app/blob/main/SECURITY.md#release-source-attestation") | .predicate] | if length > 0 then .[0] else error("Release source attestation not found") end'
```

This command is written for Bash or another Unix-compatible shell, such as Git Bash on Windows, and was tested with GitHub CLI 2.105.0. GitHub matches this shorter filter as a prefix. The GitHub CLI still verifies the signature and the signer workflow, and the `--jq` expression prints the result only if the signed identifier exactly matches the original one.

#### Verifying the source attestation in Windows PowerShell

Windows PowerShell 5.1 removes double quotes from arguments passed to other programs. Use these commands for the original v0.3.0 archives there instead. For archives attested by the updated release workflow, set both `$filter` and `$expected` to `https://github.com/SH0T250/career-arsenal-app/attestations/release-source/v1`. Replace the file name with the archive you downloaded.

```powershell
$file = 'career-arsenal-v0.3.0.zip'
$filter = 'https://github.com/SH0T250/career-arsenal-app/blob/main/SECURITY.md'
$expected = 'https://github.com/SH0T250/career-arsenal-app/blob/main/SECURITY.md#release-source-attestation'
$verified = gh attestation verify $file --repo SH0T250/career-arsenal-app `
  --signer-workflow SH0T250/career-arsenal-app/.github/workflows/release-checksums.yml `
  --predicate-type $filter `
  --format json
if ($LASTEXITCODE -ne 0) { throw 'Verification failed' }
$results = ConvertFrom-Json -InputObject ($verified -join [Environment]::NewLine)
$matching = @($results | ForEach-Object { $_ } | Where-Object { $_.verificationResult.statement.predicateType -ceq $expected })
if ($matching.Count -eq 0) { throw 'Release source attestation not found' }
$matching[0].verificationResult.statement.predicate | ConvertTo-Json -Compress
```

Compare `tag` with the release and `commit` with the commit shown for that tag on GitHub.

See [RELEASING.md](RELEASING.md) for how maintainers publish these files.

### Network use and privacy

- The app has no accounts, no analytics, and no telemetry.
- The one outbound request in the server is on the Learn page:
  `GET /api/learn/index` downloads the public Awesome index README from GitHub
  when its cached copy is missing, has an invalid or future timestamp, or is
  at least 7 days old. The download is capped at 2 MiB. When the download fails, a usable
  cached copy is served instead.
- The weekly upstream sync workflow and `npm run sync` use git to check the
  imported engine for new releases. They are maintainer tools, not part of the
  running dashboard.

## Out of scope and non-goals

- **Single-user trust boundary.** The app assumes one person uses the computer.
  It has no login. The server listens on the machine's loopback address, so any
  local program, including one run by another operating system account on the
  same machine, can reach it unless the operating system restricts that
  access.
- **A malicious program or administrator on the same machine.** A program that
  can already write inside the served folder, the workspace, or the launcher
  state folder can change what the app serves or reads. The code comments in
  `arsenal/src/server/files.ts` record the related check-then-open limitation.
- **The imported engine.** Scripts under `engine/` are an unmodified import of
  another MIT-licensed project. If you run them yourself from a terminal, their
  behavior is outside this server's controls. Please report engine issues to
  that project, unless the problem is in how Career Arsenal calls it.
- **Your own file sharing.** If you copy, sync, or publish your workspace
  yourself, protecting those copies is up to you.
- **Denial of service from the same machine.** A local program can always use
  local resources.

## Related documents

- [Architecture](docs/ARCHITECTURE.md)
- [Contributing](.github/CONTRIBUTING.md)
- [Architect walkthrough](docs/ARCHITECT_WALKTHROUGH.md)
