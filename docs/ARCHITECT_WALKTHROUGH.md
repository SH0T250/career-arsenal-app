# Architect walkthrough

This document explains Career Arsenal to a reader who is not yet a coder. Section 0 is the foundation. Later sections are empty headings. Each later pull request fills in its own section.

Words in `code style` are names of files, commands, or folders. You can find them in the repository.

## Section 0. Foundation

### Who this is for

You can read this section without knowing how to program. It uses this repository as the example for every word. When a later section says "open a pull request", this section is the place that says what that means.

### The words

**GitHub** is a website that stores a project and shows its history. It is also the place where people propose changes and where robots run checks. This project lives at `https://github.com/SH0T250/career-arsenal-app`. The repository is public, so anyone can see it. It was private at the start of the project and became public on 15 December 2026.

**A repository** (often shortened to "repo") is the project folder plus its history. The folder holds the files. The history holds every saved change, who saved it, and the message they wrote. Cloning the repository copies both the files and the history onto your computer.

**A commit** is one saved change. It has a message, such as "Import engine release v1.41.0", and a long id that never changes. If you need to point at an exact snapshot, you use that id. Commits stack. The newest commit remembers its parent, which remembers its parent, and so on back to the first commit.

**A branch** is a name that points at a commit, and that moves forward when you add commits. `main` is the branch people trust. Work happens on another branch so `main` stays still until a person accepts the work. This foundation is on a branch named `cursor/pr0-foundation-230d`. Nothing in this work was pushed to `main`.

**A pull request** (a PR) is a proposal. It says: here is a branch, please compare it with `main`, and merge it if you agree. Merge means "make `main` include these commits". GitHub shows the difference, the checks, and a place to comment. The owner reviews every pull request in this repository. Robots may open a pull request. They do not merge it.

**CI** means continuous integration. It is the habit of running the same checks on every proposed change, on a clean machine, before anyone merges. If a check fails, the pull request is not ready. "Green" means the checks passed. "Red" means at least one failed.

**A GitHub Action** is a small robot GitHub runs for you. The instructions live in `.github/workflows/`. A workflow is one file of those instructions. This repository has two. `ci.yml` runs the checks on every pull request and on every push to `main`. `upstream-sync.yml` runs once a week, and also when someone starts it by hand.

**A release tag** is a name stuck to a commit, used to mark a version someone chose to publish. The engine tags we follow look like the prefix in `arsenal/upstream.config.json` plus a version, for example the v1.41.0 release recorded in `arsenal/UPSTREAM_VERSION`. A branch name moves every time someone commits. A tag is meant to stay, but a lightweight tag can be moved by the publisher. We also record the commit id (`git-subtree-split` on the import commit), so a moved tag shows up as a different commit. We follow release tags, not the moving tip of the upstream `main` branch, because that tip changes most days.

**Upstream** means the project we import and update from. We did not write it. We keep a copy so Career Arsenal can use it. The copy in this repository is the `engine/` folder. Our copyright is in `LICENSE`, and the imported project's copyright and full license text are in `NOTICE`. The project's name and address are in `NOTICE` and `arsenal/upstream.config.json`. `LICENSE` holds only our copyright line and does not name the project. This walkthrough does not repeat the name, because our own pages are Career Arsenal.

**A fork** is GitHub's "copy this whole repository under my account" button. The fork stays tied to the original. Your files and their files share one root, so your README and their README want the same path. Updating the fork means merging their new commits into that same root. A file you edited in a path they also edit can become a conflict you must resolve by hand.

**An import** copies their files into a folder inside our repository and records which version we took. Their files stay as they published them. Our files live somewhere else. An update replaces that folder from a newer release tag and opens a pull request. We chose an import, not a fork, so our README, our checks, and our application code do not sit on top of their files.

**The weekly sync** is the robot in `upstream-sync.yml`. Every Monday at 14:00 UTC it asks the upstream project whether a newer release tag exists.

- The plan step only looks. It does not fetch, commit, or push. If a newer tag exists, it reports `open-pr` and the version. If there is no release tag at all, the job fails. It does not pretend we are up to date.
- A pull request that already tracks that same version stops a second copy. An older sync pull request is named in the log and does not hide the newer version.
- The apply step imports only the version the plan step chose. It pushes `sync/engine-vX.Y.Z` with `--force-with-lease`, because that branch belongs to the workflow and a retry must be able to recreate it. It never pushes to `main`.
- Test jobs check out that exact commit, not merely the branch name. Each writes a one-line summary that includes the commit id.
- The report step opens a pull request only when all 11 summaries exist, every one says passed, and every one names that same commit. Otherwise it fails and leaves the branch in place. The 11 lines are the three check machines, three Ubuntu engine shards, two macOS engine shards, and three Windows engine shards.
- It never merges.

A pull request that a workflow opens with the default GitHub token does not start other workflows, except `workflow_dispatch`. The sync runs the tests itself, writes them into the pull request, and then starts the normal CI workflow on that same commit so branch protection can see the checks. A person still merges.

You can start the same workflow by hand and ask for a dry run. A dry run prints the decision and opens nothing. The command on your own computer is the same idea:

```bash
node arsenal/scripts/upstream-sync.ts --dry-run
node arsenal/scripts/upstream-sync.ts --dry-run --current 1.40.0
```

The first command should say we are up to date when the recorded version is the newest release. The second pretends we are still on 1.40.0, so it can show what a newer tag looks like, and it still opens nothing.

The scheduled run and the manual button use the workflow file on the default branch. After this pull request is merged, that branch is `main`. Until then, the dry run and the tests in this repository are the proof.

### What Career Arsenal is

Career Arsenal is a local-first job search command center. Local-first means the tracker, the resumes, and the notes stay on your computer. There is no account to sign into for this foundation, and there is no server holding your applications.

The work is split on purpose:

- `engine/` is the imported local engine. It already knows how to read a tracker, scan job boards, and build a PDF resume. We do not edit it.
- `arsenal/` is our code: checks, the demo seed, the sync planner, and later the dashboard.
- `demo/` is a small fictional job search used by tests.
- `pro/` is an empty boundary for future paid modules. The only file there is a README. There is no payment code and no license check.
- `docs/` is explanation, including this file.

Later pull requests add the dashboard one module at a time. This pull request only builds the foundation those modules stand on.

### What pull request 0 built

1. **An import of engine release v1.41.0.** That was the newest engine release on 14 December 2026. A different tag published the same day belongs to a separate web package. The sync ignores it because the tag prefix in `arsenal/upstream.config.json` only matches engine releases. The exact upstream commit is `22a615dd3907d924bbb2995dbe76f64056a73f2e`, recorded by git on the import commit as `git-subtree-split`. The plain version is in `arsenal/UPSTREAM_VERSION`.

2. **A weekly sync** that opens a pull request and never pushes to `main`. It is idempotent: an open sync pull request blocks a second one.

3. **CI on Windows, macOS, and Linux**, all on Node.js 22. Each machine type-checks, lints, checks formatting, runs our tests, runs the guards, and runs the engine's own test suite.

4. **Tooling for our code:** strict TypeScript, ESLint, Prettier, Vitest, and Zod. One local command: `npm run check`. The engine stays plain JavaScript. Nothing compiles it.

5. **Repository hygiene:** this README's companion files. A root `README.md`, `LICENSE`, `NOTICE`, `SECURITY.md`, contributing guide, bug and feature issue forms, a pull request template, `CODEOWNERS`, a funding file with every entry commented out, Dependabot, and a gitignore that keeps real user data out of git. `.env.example` has names and no values.

6. **Fictional demo data** in `demo/`, generated by `npm run seed`, plus a test that reads it with the engine's own parser.

7. **This walkthrough**, with an empty heading for every later pull request.

### Why the engine lives in a folder

The deciding test was: weekly updates must merge cleanly, and the engine's scripts must still find their files where they expect them.

The engine finds its own directory from the location of `engine/path-resolver.mjs`, not from "whichever folder contains `.git`". A data folder is that same directory unless you set `CAREER_OPS_ROOT` or `CAREER_OPS_DATA_DIR`. Those names are the engine's names. We keep them because the engine reads them. Putting the engine in `engine/` does not move the files around inside that folder, so the scripts keep working. From `engine/`, `CAREER_OPS_ROOT=../demo` points at the fictional dataset.

We import with **git subtree**, and we squash each import into one commit. Subtree is a git command that pulls another repository into a folder and remembers the upstream commit id in the commit message (`git-subtree-split`). Squash means "bring the files, but do not copy thousands of their historical commits into our log". The id is still there, so the next update can tell what we had and what they published. The next update is `git subtree pull --prefix=engine --squash`. Because we never edit files inside `engine/`, that merge is not fighting our changes.

Other layouts, and why they lost:

- **Their files at our root.** Their README, their package file, their license, and their automation all want the same paths as ours. Every weekly update would collide with our files. GitHub would also show their README as the front page, and we are not allowed to edit it. Their automation would live in `.github/workflows/` and GitHub would try to run it. A folder avoids all of that. GitHub only runs workflows in the root `.github/workflows/` directory. Theirs stay inside `engine/.github/` and do not run.
- **A fork.** Explained above. One root, constant conflicts, and our product name would not own the front page.
- **A submodule.** A submodule is a pointer to another repository. The files are not really in our history. Updates are a pointer change, and a fresh clone is empty until someone remembers an extra command. That is a worse weekly merge, and it is easier to get wrong.
- **Copying the files without git.** A folder of files with no recorded upstream commit. The next update is a manual copy. There is no merge, so there is no clean way to see what changed.

Subtree in `engine/` is the layout that keeps their paths, our front page, and a real merge once a week.

### Why TypeScript for our code

The engine is plain JavaScript. It runs on Node with no compile step. We leave it that way. Compiling it would mean editing it, and editing it would make every weekly merge worse.

Our code is new. TypeScript is JavaScript plus a checker that reads the shapes of values before the program runs. The settings in `tsconfig.json` are strict on purpose:

- `strict` turns on the large set of checks.
- `noUncheckedIndexedAccess` means "the third item in a list might be missing". The checker forces you to handle that.
- `exactOptionalPropertyTypes` means "leaving a field out" is different from "setting the field to empty". That matters for objects we pass across a boundary.

The other serious option was plain JavaScript with types written as comments, which is what the engine does. It has fewer moving parts. We did not choose it for our code because this repository is also a place to learn, and the strict checker fails the build when a shape is wrong. A comment does not fail the build.

Zod checks data at runtime, where TypeScript cannot see a file on disk. A YAML profile is just text until something reads it. Zod is the list of rules that text must satisfy. We use it for the guard config, the sync config, and the demo profile. It is a dependency because those boundaries are real. The other packages are development tools: TypeScript, ESLint, Prettier, and Vitest. They are not shipped inside the engine.

Node 22 can run our TypeScript directly, so there is no build step for our scripts either. `npm run typecheck` only checks. It does not produce a second copy of the code.

### Why Vitest

The engine's tests use Node's built-in test runner. We do not replace that runner, and CI still runs it.

Vitest runs our TypeScript tests with one command and a clear summary. Node's runner could also execute TypeScript on Node 22. Vitest won because our tests are a separate suite from the engine's, the config file can grow when the dashboard arrives, and `npm test` stays a single, obvious step. We did not add a second way to run the engine's suite.

### Why three operating systems

A small planning job decides the operating systems before any test job starts. GitHub reads a job's condition before it builds the matrix, so the condition cannot name a matrix value. The planning job writes the list, and the test jobs read that list. Every pull request runs the full set: our own checks and the engine suite, on Windows and macOS as well as Ubuntu. The full set also runs when someone starts the workflow by hand and when a commit lands on `main`. A push to a branch that has no pull request yet runs Ubuntu only. The weekly engine update runs its own tests. (Until 15 December 2026, pull requests ran Ubuntu only unless they carried a `full-ci` label. The infra note after PR 1 explains the change.) A newer commit on a pull request stops the run it replaced, so an old commit does not keep spending minutes. A run on `main` is left to finish.

Windows, macOS, and Linux are still all in that full set. A path bug or a line-ending bug on one of them fails before anyone merges to `main`. Linux is also what the automation itself runs on.

The engine suite is large. CI runs it with the engine's own `--quick` flag. macOS is split into two shards. Ubuntu and Windows are split into three. On Ubuntu the suite also runs two discovered tests at a time instead of one per CPU, and each shard gets its own temp directory. The web unit batch runs inside the suite at the same time as other tests, and that is where an intermittent exit 1 showed up. The same files pass when they are started on their own. The suite clips a failed child's log and has no switch for the full text, so the Ubuntu job records that child's complete output and uploads it only when the job fails. The upload is kept for 7 days. `--quick` skips building a Go dashboard that ships inside the engine. That build needs a Go toolchain and is not the job-search data path this foundation is proving. The Node test suite still runs. A full local run of that suite against this import passed: 28178 tests, 0 failures. Warnings in that run are the engine skipping browser checks when Chromium is not installed. CI installs the engine with `--ignore-scripts`, so those skips are expected there too. The Linux engine runner is Ubuntu 24.04, not GitHub's floating Ubuntu image. The same files, the same Node 22, and the same `npm ci` install pass on 24.04 when they are started on their own. On Windows, CI also points temporary files at the runner's fast disk. The default Windows temp path uses a short folder name, and one engine check compares paths by text and fails when the two spellings differ. One narrow exception is allowed. The engine runs every web unit test in a single child process and stops that child after 3 minutes. If the log shows that child was killed for time, and every other recap item is one of the listed environment failures below, the check passes. An ordinary exit from that batch fails the check. Running those same files directly, outside the engine's runner, passed on this engine version: 3802 tests, 0 failures. The exit 1 seen inside the runner on GitHub did not come back in that direct run, so it is not on the exception list.

Two Windows flakes are listed in `arsenal/known-engine-failures.json`. Each entry names one test file, one operating system, and the exact error text. The check passes only when the failure is that text on that system. Any other error in the same file still fails the build. One entry is a temp-directory delete that Windows reports as busy after the test's own checks have passed. The other is a tokenizer case that took longer than the 5 second budget written in the upstream test. It showed up once and then passed. The weekly sync prints this list, so a later engine update is a chance to delete an entry the new engine no longer needs.

### Why the guards exist

A guard is a check that fails the build when a rule is broken. Remembering the rule is not the control. The computer is.

`npm run guard` reads every non-binary file we track, including ledger files whose names end in `.tsv`. A null byte does not hide the rest of the file. It fails if it finds:

- An excluded feature name. The names live in `arsenal/guard.config.json`. That file is the only one skipped for this rule, because the list has to be written somewhere. Matching ignores case, repeated spaces, hyphens, and underscores. The check still scans `LICENSE` and `NOTICE` for these names. It skips `engine/`, which we are not allowed to edit.
- The upstream product name, except on the brand allowlist: `LICENSE`, `NOTICE`, the sync config, and the engine dependency lockfile kept under `arsenal/`. Engine variable names such as `CAREER_OPS_ROOT` are removed before that check, because the engine reads them.
- An em dash or an en dash, including numeric forms such as a character reference with leading zeros. A hyphen is fine. This rule is not skipped for `LICENSE` or `NOTICE`.
- Personal-data markers: an email address that is not on an example domain (or GitHub's noreply bot domain), a home-directory path, and any extra marker in the guard config. Do not put a real identifier in the committed config. That would commit the very thing the check exists to catch.

The planning notes mentioned one abbreviation for an excluded feature and did not spell it. It is not in the list. Add it to `bannedPhrases` in the guard config if you want it checked.

The tests do not only check the happy repository. They also build a bad string in memory, using the phrase loaded from the config, and assert that the guard flags it. A clean hyphen, an `example.com` address, and `CAREER_OPS_ROOT` are asserted to pass.

### How data flows

```text
your machine                         this repository
---------------------                ---------------------------
real tracker, CV, .env               demo/  (fictional, committed)
   kept out of git by .gitignore          |
   CAREER_OPS_ROOT points at a folder     v
                                    engine parsers read the files
                                          |
                                          v
                                    our test checks the parsed rows
                                    with Zod and with the engine's
                                    state list and ledger sources
```

1. A real job search never enters git. At the repository root, `.gitignore` ignores `data/`, `reports/`, `output/`, `jds/`, `config/`, `modes/`, `documents/`, `interview-prep/`, `writing-samples/`, `batch/`, `.career-ops-web/`, `cv.md`, `portals.yml`, `applications.md`, `follow-ups.md`, `voice-dna.md`, `article-digest.md`, `.career-ops-data`, `.pii-token-map.json`, PDFs, Word files, databases, backup and temp files, and `.env`. `demo/` is re-included after those rules, so the fictional files stay tracked. The engine has its own ignore rules for the same kinds of files inside `engine/`.
2. `demo/` is the exception on purpose. It is fictional, it is committed, and a test fails if it does not match the contract. The companies are made up. The only email is `quinn.hale@example.com`. Every careers link is on `example.com`, and every demo board is turned off.
3. The engine's default data folder is the engine directory itself. Set `CAREER_OPS_ROOT` to use another folder. A relative value is resolved from the engine directory, which is why the README runs that command from `engine/` with `../demo`.
4. The demo test does not reimplement the tracker. It calls the engine's parser, the engine's pipeline headings, and the engine's scan-history reader. It loads the legal status names from the engine's state template and the legal ledger sources from the engine's source. If the engine's contract changes, this test fails instead of quietly accepting a demo the engine can no longer read.
5. `npm run seed` writes `demo/`. Running it twice writes the same bytes. If any file that would be replaced is already there and is not this demo, including a lone CV or a lone README, the script refuses unless you pass `--force`. It also refuses the repository root and `engine/` without `--force`, and it refuses to write through a symlink.
6. Once a week the sync robot may replace `engine/` from a newer release tag. Your ignored files are not in that diff. The pull request is the place you see what the engine changed before you accept it.

### How to run the checks

From the repository root, with Node.js 22.18 or a later 22.x release, or Node.js 24 or newer (Node 23 is not supported; 22.18 is the first 22.x release that runs TypeScript files directly with no flag, because type stripping is on by default from there):

```bash
npm install
npm run check
```

`npm run check` type-checks, lints, checks formatting, runs the tests, and runs the guards. CI installs from the lockfile with `npm ci`, then runs that same check command. CI also runs the engine suite as a separate job.

Useful single steps:

```bash
npm test
npm run guard
npm run seed
node arsenal/scripts/upstream-sync.ts --dry-run
node arsenal/scripts/upstream-sync.ts --dry-run --current 1.40.0
```

`--apply` will not run unless `APPLY_UPSTREAM_SYNC=1` is set. That flag exists so a normal command cannot push a branch by accident. The weekly workflow sets it. You should not set it on your laptop unless you mean to publish a sync branch.

### Interview talking points

These are for a Forward Deployed Engineer interview. The role is: you work inside a customer's environment, you explain the system to people who do not write code, and you leave the place safer than you found it. This foundation is a small example of that job.

- **You work where the customer works.** The data stays on their machine. You do not stand up a server and ask them to upload a resume. `CAREER_OPS_ROOT` is how the same code reads their folder or the fictional demo.
- **You do not copy their data into the repository.** The ignore rules are the control. The demo is how you prove the product still runs without their files. A test fails if the demo stops matching the contract.
- **You can explain the system without jargon, and then you can put the jargon back in.** Section 0 is that explanation. In an interview, start with "a weekly robot opens a pull request, and a person merges it". Then, if they ask, say "git subtree, squashed, prefix `engine/`, provenance in `git-subtree-split`".
- **Change management is a pull request, not a silent overwrite.** The sync never merges and never pushes to `main`. That is the same instinct as a production change: propose, show the test results, wait for a human.
- **You know why the default token cannot start other workflows,** and you designed around it instead of pretending CI will run. The sync job runs the suite and writes the results into the pull request body.
- **Policy is code.** Guards fail the build when a banned name, a real-looking email, or an em dash shows up. A written rule that nobody re-reads will be broken on a Friday.
- **You test the platforms the customer actually has.** Windows, macOS, and Linux are all in CI because a green Linux check is not a green Windows check.
- **You can say why you rejected the other designs.** Root import, fork, and submodule each failed a concrete test: clean weekly merges, or scripts still finding their files, or our repository still looking like our product.
- **You leave upstream unmodified.** Fixes that must touch upstream files wait for a later, explicit patch process. They do not sneak into the foundation, because a quiet edit becomes a conflict every week.
- **You separate "maybe later" from "shipped".** `pro/` is a boundary with a README, not a billing system. Shipping a license check before anyone asked for a paid module would be the wrong kind of initiative.

### Decisions the owner should know

- The newest engine release on 14 December 2026 was v1.41.0. We imported that tag, not the moving `main` branch.
- The import is a squashed subtree in `engine/`. Full upstream history is not in our log. The upstream commit id is on the import commit.
- Our code is strict TypeScript. The engine is untouched JavaScript.
- CI runs the engine's Node test suite on three operating systems. It does not build the engine's Go dashboard.
- The excluded-feature abbreviation was never spelled in the planning notes, so the guard cannot search for it yet.
- Branch protection is not turned on by this pull request. The checklist is `docs/REPO_SETTINGS.md`. Turn it on after the first green CI run, or GitHub will require a check that has never reported.
- The weekly sync cannot run until this workflow file is on `main`. Merging this pull request is what turns it on. It still will not merge its own future pull requests.
- If the first sync run fails with a permissions error, the Actions setting in `docs/REPO_SETTINGS.md` is the fix. No new secret was added.
- The repository stays private. Nothing was deployed, and nothing was purchased. (Changed on 15 December 2026: the repository is now public. See the infra note after PR 1.)

### The logo

The picture centered above the title in `README.md` is the Career Arsenal logo. The file is `docs/assets/career-arsenal-mark.svg`.

The file is an SVG. An SVG is a picture written as text. It stays sharp at any size. The file is tiny. Git can show what changed, because the picture is lines of text.

The logo is stored in this repository, and the README points at that file. It ships with the code. It keeps working if another website moves. The README does not hot-link the picture from another site.

## Later pull requests

Each heading below is a placeholder. The pull request that builds that module replaces the placeholder with what was built, why that design won, how the data flows, and how to explain it.

## PR 1. Server core and security

### How to try it

```bash
npm start
```

Then open `http://127.0.0.1:7777` in a browser. You see a placeholder page. `http://127.0.0.1:7777/api/health` answers `{"ok":true}`. Press Ctrl+C to stop. To use another port, set `PORT`, for example `PORT=8080 npm start` in a Bash shell.

### The words

**A server** is a program that waits for requests and answers them. A browser asks "give me this page", and the server sends it back.

**HTTP** is the language a browser and a server use for those requests. Each request has a **method** (`GET` means "read", `POST` means "do or save something"), a **path** (`/api/health`), **headers** (labeled notes such as `Host` or `Origin`), and sometimes a **body** (the data being sent).

**A port** is a numbered door on a computer. One program listens behind each door. This server uses door 7777 unless you set `PORT`.

**127.0.0.1** is the address every computer uses to mean "myself". It is also called **loopback**. A program that listens only on loopback cannot be reached from the network, not even from another device on your Wi-Fi.

**An endpoint** is one path the server answers, such as `/api/health`.

**A write** is any request that could change something. Here that means every method except `GET` and `HEAD`.

**A link** in a folder is an entry that points to another place. A **symlink** works on every system. A **junction** is the Windows kind of folder link, and it does not need admin rights. A link can point outside the folder it sits in, which is why the server checks where each file really is.

**JSON** is a plain text format for data, like `{"ok":true}`.

### What was built

All of it lives in `arsenal/src/server/`, plus a start script and one placeholder page.

1. **One config module** (`config.ts`). It is the only file that reads the environment for the server. It checks `PORT` with Zod and turns a bad value into a clear message that names the setting but never repeats the value. `PORT=80` is refused with its own reason: browsers leave `:80` out of the address they send, so the exact-port checks below would refuse every page. It also finds the data root, the folder that holds your tracker and notes, using the same order the engine uses, so the dashboard and the engine read the same folder:
   1. `CAREER_OPS_ROOT`, if set.
   2. Else `CAREER_OPS_DATA_DIR`, if set.
   3. Else the text inside a marker file named `.career-ops-data` in `engine/`. A marker that cannot be read, or holds only blanks, is ignored, as the engine does.
   4. Else the `engine/` folder itself.

   A relative path is resolved from `engine/`, the same as the engine does. These variable names are the engine's own names, explained in Section 0.

   This is a supported subset of the engine's rule, not a full copy. The engine has two more rules. First, it refuses an explicit data root (from either variable or the marker) that points inside a Claude Code plugin install, wherever the engine itself runs from. Second, when the engine runs from a plugin install and nothing names a root, it falls back to a folder in your home directory. This app always runs from a git checkout, so the second rule cannot apply. In PR 1, that first rule was deferred because the server did not use `dataRoot` yet; PR 4 added the refusal when the server began opening SQLite and watching `dataRoot`. The tests cover the four steps above, the unreadable marker, and the plugin-install refusal.

2. **Small check functions** (`security.ts`). Each one answers one yes or no question, such as "is this Host one of ours?". They take plain values and return plain values, so a test can call them without a server.

3. **The server factory** (`app.ts`). A factory is a function that builds something. `startServer` builds the server, runs the checks on every request, and listens on 127.0.0.1 only. The address is written in code, not read from a setting, so no setting can open it to the network. It also sets time limits suited to a local service: 10 seconds to send the headers, 30 seconds to send the whole request, and 60 seconds of silence before a connection is dropped. Node's own defaults allow minutes and never drop a silent connection. Node checks the header and request limits on a timer, every 30 seconds by default, so a limit could fire almost 30 seconds late. The server sets that timer to one second, so each limit fires within about a second of its time. Node also stops reading header lines after 2,000 by default and quietly drops the rest, which could hide a second `Host` or a `Content-Length`. The server removes that count limit and instead caps the total header size at 16 KB, Node's usual size, so a request still cannot send unlimited headers.

4. **A JSON body reader** with a cap in bytes, and **one error shape**. Every error the app itself writes comes back as `{"ok":false,"error":{"code":"...","message":"..."}}`, so the future pages need one way to show a problem. A few replies come from Node itself, not the app: `400` for text that is not valid HTTP or for an HTTP/1.1 request with no `Host` at all, `431` for headers that are too large, `408` for a request that runs past the time limits, and `417` for an `Expect` header Node does not recognize. Those get Node's short plain reply, without the JSON shape or the security headers. None of them carries data. A time limit can also run out after the app has started on a request, for example while it waits for a slow body. Node then answers `408` itself if the app has not answered yet, and closes the connection. A connection that stays silent past the idle limit is closed with no reply at all.

5. **A confined file helper** (`files.ts`). Confined means "kept inside one folder". It serves the placeholder page today, and later pull requests reuse it for resumes and documents.

6. **Graceful shutdown.** Ctrl+C or a stop signal makes the server stop taking new connections, finish the requests already running, and then exit. A new request that arrives on a connection that was already open gets `503 shutting_down`.

7. **`npm start`**, one command to run it.

### How one request moves through the checks

Picture a guard desk with a fixed list of questions. A request must pass each one in order. The first "no" ends it with a JSON error.

1. **Security headers are attached first**, so even a refused request carries them. They are described below.
2. **Which name did you use to reach me?** The browser puts the server name it was asked for in the `Host` header. There must be exactly one, and it must be `localhost`, `127.0.0.1`, or `[::1]`, plus our exact port. Anything else gets `403 host_not_allowed`. (Node keeps only the first of two `Host` lines in its usual header list, so the server counts `Host` lines in the raw list of every header line it received, to catch a second one.)
3. **Is it a write?** A `GET` or `HEAD` skips to step 6.
4. **Which page sent it?** For a write, the browser puts the sending page's address in the `Origin` header. It must be this same server. A page on another site, an empty origin, or no origin at all gets `403 origin_not_allowed`.
5. **Does it carry the dashboard's own header?** A write must send `X-Dashboard: 1`. Without it: `403 missing_dashboard_header`.
6. **Is the server stopping?** Then `503 shutting_down`, and the connection is closed.
7. **Which endpoint?** A known endpoint runs. An endpoint that reads a body calls the JSON reader with its own cap. A declared size over the cap, or too many bytes as they arrive, gets `413 body_too_large`. Text that is not JSON gets `400 bad_json`. An unknown write, or any unknown path under `/api/`, gets `404 not_found` here and never reaches the file lookup.
8. **Otherwise it is a file request.** The path is decoded and checked, then the file's real location is checked. A bad path gets `400 bad_path`. A missing file, a folder, or a file whose real location is outside the folder gets `404 not_found`.

```text
browser request
     |
     v
 attach CSP and no-store headers
     |
 Host is ours? ----no----> 403
     | yes
 is a write? ----no-----------------------+
     | yes                                |
 Origin is this page? --no--> 403         |
     | yes                                |
 X-Dashboard: 1? ------no--> 403          |
     | yes                                |
     +------------------------------------+
     |
 server stopping? --yes--> 503
     | no
 known endpoint? --yes--> run it (body capped in bytes, 413 if over)
     | no
 a write, or under /api/? --yes--> 404
     | no
 safe path? -----no-----> 400
     | yes
 real file inside folder? --no--> 404
     | yes
 stream the file
```

### Why each choice beats the alternatives

**Node's built-in `http` instead of Express or Fastify.** Express and Fastify are popular frameworks, packages that add routing and plugins on top of Node's own server. They are good tools. This app is one user on one computer with a short list of endpoints. A framework would add dozens of packages we did not write and must keep updated, and its defaults would sit between us and the security checks. With the built-in module, every check is in our files, in plain sight, in the order shown above. Routing is a short list compared by method and exact path. No new dependency was added in this pull request.

**Zod at the boundary.** A boundary is where outside data enters the program, here the environment variables. TypeScript checks shapes only while you write the code. Zod checks the real value when the program runs. `PORT=abc` or `PORT=70000` stops the server with a clear message instead of a confusing crash later.

**127.0.0.1 only.** Listening on every network address (`0.0.0.0`) would let anyone on the same Wi-Fi reach your job search. Loopback means the operating system itself refuses those connections. A test asks the operating system which address the server is really bound to and checks it is `127.0.0.1`. A second test connects to the machine's network address and counts only a clear "connection refused" as a pass. If a firewall silently drops the attempt instead, that proves nothing, so the test is skipped rather than passed.

**A Host allow-list against DNS rebinding.** DNS is the internet's phone book: it turns a name like `attacker.example` into an address. In a DNS rebinding attack, a site you visit first points its name at its own server, then quickly changes the phone book entry to `127.0.0.1`. Your browser still thinks it is talking to `attacker.example`, so it lets that page read the answers, but the requests now land on your computer. The one thing the attacker cannot change is the `Host` header: the browser still writes `attacker.example` there. So the server answers only when `Host` is one of the loopback names with our port. Tests send a rebound Host and check for `403`.

**A custom header instead of CSRF tokens.** CSRF (cross-site request forgery) is when another site makes your browser send a write to this server. The classic defense is a CSRF token: a secret value the server hands to its own page, which the page sends back on every write. That needs storage, expiry, and a way to hand the token out. Browsers already offer something simpler. A page on another site cannot add a custom header such as `X-Dashboard` without first asking permission in a preflight, a small "may I?" request the browser sends ahead of time. This server never says yes, so the real write is never sent. The `Origin` check is a second lock on the same door. Both are required.

**Byte caps, not character caps.** One character can be up to four bytes. A cap that counts characters lets through a body up to four times larger than intended. The reader counts bytes as they arrive and stops as soon as the cap is passed. It also refuses early when the declared size (the `Content-Length` header) is already too large, before any body is sent. A test sends 600 accented letters, which is 600 characters but 1,200 bytes, against a 1,024 byte cap and expects `413`. Another declares 5,120 bytes, sends no body, and expects `413` at once. After a `413` the server closes the connection itself, because the rest of the refused body may still be on its way. Tests check that from a client that never asks for the connection to close.

A client can also send `Expect: 100-continue`, which means "may I send the body?". Node normally answers yes by itself before the app sees the request. This server answers instead: it says yes only after the Host, Origin, and `X-Dashboard` checks and the declared-size check pass, so a refused request never gets invited to upload.

**Realpath confinement for files.** Checking the path text is not enough. A link inside the folder can point anywhere, and the text `/escape/secret.txt` looks innocent. `realpath` asks the operating system for the true final location after following every link and junction. The server serves the file only if that true location is still inside the true folder. Before that, the path text itself is refused if it contains `..`, encoded forms such as `%2e%2e`, double encoding such as `%252e`, a backslash, a NUL byte (a hidden character that once tricked file APIs into cutting a name short), a colon (Windows drive letters like `C:` and hidden stream names use one), or a full web address. Refused means refused. The server never tries to "fix" a bad path, because a repair step is where tricks slip through. A file outside the folder gets the same `404` as a file that does not exist, so a probe learns nothing.

**CSP and no-store on every response the app writes.** CSP (Content-Security-Policy) is a header that tells the browser what a page may load: here only files from this same server, plus inline styles and `data:` images for the design shell. (This describes PR 1. It is historical: PR 3a removed the inline-style allowance, see the PR 3a section below.) It also forbids plugins, framing the page inside another site, and sending forms elsewhere. If a bug ever let text from a job posting run as code, the browser would still refuse to load scripts from anywhere else. `Cache-Control: no-store` tells the browser not to keep copies of your job search on disk. `X-Content-Type-Options: nosniff` stops the browser from guessing a file is code. `Referrer-Policy: no-referrer` stops it from telling other sites which page you came from.

**No secret logging.** A log is the text a program prints while it runs. Logs get copied into bug reports and screenshots. The server prints one line when it starts and two when it stops. When something breaks, it prints a fixed label (the endpoint as written in the code, or `static file`) and a system error code such as `ENOENT` when there is one. Only a code on the platform's own list of system codes is printed, because app code can set a code that merely looks like one. It never prints the path the browser asked for, headers, bodies, error names, error messages, or environment values. The requested path is left out because a path segment can hold private text. Error names and messages are left out because code can set them to anything, the JSON parser quotes the body it failed on, and file errors quote full folder paths. Reading an error can itself fail (a broken error object can throw when asked for its code), so that step is guarded, and the browser still gets `500 internal`. For the same reason, a marker file that cannot be read is ignored instead of crashing with its path, and a startup failure other than "port in use" prints only its code. Tests send a fake secret in a header, a cookie, a body, and a requested path, then check that nothing printed contains it.

**Graceful shutdown.** Stopping at once could cut a save in half. `close` stops accepting new connections, closes idle ones, lets running requests finish, and after five seconds closes anything left. A connection that was already open can still deliver one more request during that time. It gets `503 shutting_down` instead of running. Calling `close` twice is safe: both calls get the same result. The start script listens for SIGINT (Ctrl+C) and SIGTERM (the polite "please stop" a system sends). Its listeners stay on during the drain, so pressing Ctrl+C a second time is ignored instead of killing the process halfway. If the shutdown itself fails, it says so and exits with code 1.

**A clear "port in use" message.** If another program already uses the port, the server says so in plain words and exits with code 1, instead of printing a long error.

### How it is tested

The tests start a real server on port 0, which means "any free port", and send real HTTP requests to it. They do not peek inside the code. They check what a browser or an attacker would see: the status code, the headers, and whether a secret ever appears in a response.

- `tests/server-security.test.ts`: one group per security rule. Bound to loopback. Rebound and wrong Host names refused on reads and writes, including a rebound write whose Origin matches its Host, a request with two Host lines, and a second Host line hidden after 2,000 other header lines. A request with a legal header named like a built-in object property (`Constructor`) still gets `200`; on Node 22.18 the shortcut `req.headersDistinct` would crash on it. Cross-origin, other-port, `https`, opaque, and missing Origin refused. Missing or wrong `X-Dashboard` refused. Oversize bodies refused, counted in bytes: chunked, multibyte, an oversize declared size with no body, and an oversize declared size hidden after 2,000 other header lines. After a `413` the server closes a connection the client wanted to keep open. A body of exactly the cap accepted. `100 Continue` sent only after the checks pass. Bad JSON refused without echoing it. All four security headers on pages, missing files, bad paths, API errors, server errors, refused hosts, refused writes, and oversize bodies, with the CSP compared against the full policy written out in the test. Fourteen kinds of path climbing refused with `400 bad_path`. A junction (Windows) or folder symlink (macOS and Linux) that points outside refused with `404`, while one that points inside still works. A file symlink that points outside refused (skipped only on Windows when it lacks the right to create one). A bad status from a route becomes `500`. A route error with a made-up name, a made-up code shaped like a system code, a code that throws when read, or an object that throws on every check still gets `500 internal`, and only the route label is logged. Nothing secret logged. Every error the app writes is checked against the full JSON shape, including replies read from a raw connection, where any `100 Continue` is skipped first.
- `tests/server-config.test.ts`: the data root order, step by step, an unreadable marker (ignored, and nothing printed), and the `PORT` rules, including `PORT=80`.
- `tests/server-lifecycle.test.ts`: shutdown finishes an open request and refuses new connections. A request on an already open connection during shutdown gets `503` with `Connection: close`, and the server then closes that connection itself; the test waits until the server has received that request instead of guessing with a delay. `close` twice. A runtime server error is logged, and the startup error handler is gone by then. The time limits: a silent client is dropped, and with short test limits the header and whole-request limits fire within one check interval even while the client keeps sending. The port-in-use message. The real `npm start` command serves `/api/health` and prints the port-in-use message. Outside Windows, the start script itself (signaled directly, not through npm) drains on SIGTERM, ignores a second SIGTERM, and exits 0: the test first gets an answer to a request whose declared body never arrives, so the drain is known to have an open request however the network splits the bytes, checks that the connection is still open when the second signal is sent, and then waits, with a time limit, for the server to close it. Windows has no catchable SIGTERM, so there that one test is skipped. Every started process is waited for with a time limit and is always ended, even when a check fails, and its output is read only after it has fully closed. Startup and its retries share one time limit, and each test that starts a process allows extra time for ending it, so a slow start fails with a clear message instead of a test timeout. Small tests check that helper itself: it gives up on a start message that never comes, on an exit that never comes, and on retries past the shared limit, and it reports a process that cannot start.

Continuous integration also runs these server tests on Node 22.18.0, the oldest version `package.json` allows, on Linux.

The tests were also checked the other way: with each fix removed on purpose, its test fails. That was done for the realpath check, the shutdown port, the time limit, the Host and `100 Continue` checks, the declared-size check, the log labels, the marker, `close` twice, the runtime error log, the status check, `PORT=80`, the header count limit, the deadline check timer, the guarded error reading, the error-name logging, the `Connection: close` after `413`, the startup handler removal, a looser CSP, the system code list, and reading Host from raw headers (on Node 22.18).

### How to explain it in an interview

- **Start with the threat, not the code.** "It is a local app, so the danger is not strangers on the internet. It is a web page in your own browser talking to your own computer. Every check answers one way that page could try."
- **Name the layers.** Loopback stops the network. The Host allow-list stops DNS rebinding. Origin plus a custom header stops cross-site writes. Byte caps stop oversized bodies. Realpath confinement stops file escapes. CSP limits the damage if something slips past.
- **Explain one trade-off you made.** "I used the built-in HTTP module because the whole security path fits in a few files a reviewer can read top to bottom, and it adds no dependencies to keep patched."
- **Show you test like an attacker.** "The tests run a real server and send the actual attacks: a rebound Host, a forged Origin, an encoded `..`, a junction that points outside. They assert what comes back, not how the code is written."
- **Cloud note.** In a hosted product you would not bind to loopback. You would put the service behind a load balancer, use real authentication, and keep the same ideas: an allow-list of hostnames, strict CORS, body limits at the edge and in the app, a CSP, and logs that never hold secrets.

### Decisions the owner should know

- The data root uses the engine's own variable names and marker file. The guard allows those names, as Section 0 explains. Our copy never uses the product name itself.
- Inline styles are still allowed by the CSP, as in the original app, so the design shell can land. Removing them is a later hardening item.
- Writes must send an `Origin` header, even from tools such as curl. Browsers always send it on writes, so the dashboard is not affected.
- A link that points somewhere inside the served folder is allowed. Only the real final location matters.
- Two known limits, both noted in `files.ts`. Both need a program that can already write to your files, either inside the served folder or in a folder above it, which is outside what this app defends against (a web page in your browser). Such a program could change the served files directly anyway.
  1. The server checks where a file really is, then opens it by name. A program that swaps a file, the folder, or a folder above it for a link in that instant is not caught.
  2. On Windows, the inside-the-folder check ignores upper and lower case. That is correct for normal Windows folders. Windows can switch a folder to case-sensitive mode. In such a parent folder, a sibling could have the served folder's name in different case, for example `Public` next to `public`. A link inside the served folder that points to a file in that sibling would pass the check.
- `PORT=80` is refused. Use any other free port.

## Infra note. Full CI on every pull request

This is a small change to how testing runs, not a numbered module.

### The words

- **CI** (continuous integration) is a robot that runs every check on a clean computer each time code changes. Here it is GitHub Actions, driven by `.github/workflows/ci.yml`.
- A **runner** is the computer GitHub lends for one job. A **matrix** is one job copied across a list, here a list of operating systems.
- A **pull request** (PR) is a proposed change waiting for review before it joins `main`.

### What changed

Before, a pull request tested on Ubuntu Linux only. Windows and macOS ran only after a merge to `main`, on a manual run, or when someone added the `full-ci` label. Now every pull request runs our checks and the engine suite on Ubuntu, Windows and macOS. The `full-ci` label is gone because it no longer adds anything. A newer commit on the same pull request still cancels the run it replaced. The planning job and the known engine failures list work as before.

### Why test on three operating systems

Career Arsenal runs on the user's own computer, and that computer could be any of the three. Each one differs in small ways: Windows uses backslashes in file paths and different line endings, macOS file names often ignore upper and lower case, and temp folders live in different places. A bug that only shows on one system is cheapest to catch before it merges. Testing every pull request on all three keeps `main` green everywhere, not just on Linux.

### Why public makes it free

GitHub gives public repositories unlimited minutes on its standard runners for all three systems. A private repository gets a monthly allowance, and macOS minutes use it up ten times faster than Linux. The owner chose to keep the repository public on 15 December 2026, so full testing on every pull request costs nothing. No secrets, paid runners or larger machines were added.

### How to explain it in an interview

"Every pull request runs the full test suite on Linux, Windows and macOS in parallel, because the app is local first and has to work on whatever machine the user owns. The repository is public, so standard GitHub runners are free, and a newer commit cancels the older run so the queue stays short."

## PR 2. SQLite storage foundation

This pull request was added to the plan ahead of the design shell, so every later heading moved down by one number. The design shell is now PR 3, and the engine patches item is now PR 25.

### How to try it

Nothing new shows in the browser yet. This pull request adds a storage layer that later screens will use. To see it work, run the checks:

```bash
npm run check
```

The new tests are in `tests/db-*.test.ts`. To run only those: `npx vitest run tests/db-`.

### The words

**A database** is a program, or a file, that stores data so it can be found again quickly. Instead of reading every file each time, you ask a question and get the matching rows.

**SQLite** is a database that lives in one ordinary file on your computer. There is no separate database server to install or keep running. Phones, browsers and many desktop apps use it. It speaks **SQL**, the standard language for asking a database questions.

**A table** is like a spreadsheet tab: named columns, one row per item.

**A schema** is the list of tables and their columns. It is the shape of the database.

**A migration** is one numbered step that changes the schema, for example "add a table for job leads". Migrations run in order, each one exactly once. Every copy of the app, on every computer, ends up with the same shape by running the same steps.

**A transaction** is a group of changes that either all happen or none happen. If step 3 of 5 fails, steps 1 and 2 are undone, so the database is never left half changed. Undoing is called a **rollback**.

**A checksum** is a short fingerprint of a file's contents. Change one character and the fingerprint changes completely. This app uses SHA-256, a standard fingerprint method.

**Full-text search** means searching inside the words of documents, the way a search engine does, instead of matching a whole field exactly.

**FTS5** is SQLite's built-in full-text search. You give it documents, and it builds an index, like the index at the back of a book, that says which words appear in which documents.

**bm25** is the standard formula FTS5 uses to rank results. A document scores higher when the search words appear more often in it, when the words are rare across all documents, and when the document is short.

**WAL** (write-ahead log) is a SQLite mode where changes are first written to a side file and folded into the main file later. Readers are not blocked while a write is happening, and the mode is built to keep the file consistent if the program or computer stops halfway. A power cut can still lose the latest few changes, so it makes the file resistant to damage, not immune.

**A pragma** is a SQLite setting, such as "turn on foreign keys".

**A foreign key** is a column that points to a row in another table. With foreign keys turned on, SQLite refuses a pointer to a row that does not exist.

### What was built

All of it lives in `arsenal/src/db/`.

1. **`sqlite.ts`** loads Node's built-in SQLite module. On Node 22 that module prints "SQLite is an experimental feature" when it first loads. The loader hides exactly that one line while the module loads, then puts Node's warning function back. Every other warning still prints. Newer Node releases may print nothing there: Node 24.22.3 printed nothing when checked, and Node 22.18.0 printed the line.
2. **`database.ts`** opens the database file, creating it and its folder if needed. It turns on foreign keys, sets a 5 second wait when another connection holds the lock, and turns on WAL. SQLite ignores the foreign key setting inside a transaction, so it is set once here and a migration cannot switch it off. It refuses a relative path, so the file never lands somewhere unexpected. `:memory:` gives a throwaway database for tests. `closeDatabase` is safe to call twice.
3. **`databasePath`** decides where the file lives: `<data root>/.arsenal/arsenal.db`. When nothing names a data root, the data root is the `engine/` folder itself, and this app never writes inside `engine/`. In that case the file goes in `.arsenal/` at the repository root instead. Git ignores `.arsenal/` everywhere, including inside `demo/`, along with SQLite's side files. A test checks each of those places with git itself. The "is this inside `engine/`" check uses the real location of both folders, so a shortcut (symlink or Windows junction) into `engine/` is still caught, including a shortcut that points at a file or folder that does not exist yet, because creating it would create it inside `engine/`. Only "does not exist" is treated as missing; any other failure, such as a permission error or a loop of links, stops with an error instead of a guess. A link whose target goes through `..` is refused, because the system and the checking code can disagree about where it ends up (a backslash counts as a separator only on Windows). A data root that is a regular file is refused too. The final file path is checked as well. `openDatabase` can also be told a folder to keep out of. It cleans the path once, then uses that same path to check, to make the folder and to open, so nothing can differ between the three. A folder whose name merely starts with two dots, such as `..foo`, is not mistaken for a step up.
4. **`migrate.ts`** is the migration runner. Migration files sit in `arsenal/src/db/migrations/` and are named like `001_init.sql`. The runner:
   - Checks every name with Zod: three digits, an underscore, lowercase words. Numbers must run 001, 002, 003 with no gaps or repeats. A list of migrations built in code gets the same Zod checks as files read from disk, plus a check that each stored checksum really matches its SQL. The whole list is checked first and only the checked copies run, so a bad entry fails cleanly and nothing can change between the check and the run.
   - Refuses a migration that controls the transaction itself. A stray `COMMIT`, `ROLLBACK`, `BEGIN`, `END`, `SAVEPOINT` or `RELEASE` would end the runner's transaction early and break the rollback. The runner reads the SQL first, ignoring comments, quoted text and quoted names, so a note such as `'we COMMIT later'` is fine and so is the `BEGIN ... END` of a trigger body. It also refuses bind parameters (`$name`, `:name`, `@name`, `#name`, `?`), because SQLite reads one as a single token that can swallow a quote mark and fool that scan (a `$` inside a name, such as `a$b`, is fine), and it refuses a NUL character, which would cut the SQL short without an error. Afterwards it also checks it is still inside its transaction.
   - Keeps a table named `schema_migrations` with the number, name, checksum and time of each applied step. Every use names it as `main.schema_migrations`, so a migration that creates a temporary table with the same name cannot hijack the record.
   - Runs each pending step in its own transaction. If a step fails, it is rolled back, the run stops, and the steps before it stay applied. Fix the file and run again, and it continues from there.
   - Does nothing on a second run.
   - Stops with a clear error if an applied file was edited (its checksum no longer matches), or if the database has a step this version of the app does not know, which means a newer version opened it.
   - Takes the write lock before applying each pending step and checks the whole record again inside the lock, so two copies of the app starting at once cannot apply the same step twice, and a newer step added while it waited is noticed. A step that is already applied takes no write lock at all, so a current database never waits on another writer.
   - Ignores Windows versus Unix line endings. The checksum and the SQL that actually runs both use the same text with line endings made uniform, so a Windows checkout neither looks edited nor runs different text.
   - Cannot change the foreign key setting: SQLite ignores that setting inside a transaction. A future change that needs foreign keys off, such as rebuilding a table, has to be planned around that.
5. **`migrations/001_init.sql`** is the first schema. It is deliberately small:
   - `meta`: a key and value table for small settings, such as when the index was last built.
   - `search_index`: one FTS5 table with `doc_type` (what kind of document), `doc_id` (which one), `title` and `body`. Only the title and body are searched. The `unicode61` tokenizer with accent removal means "resume" finds "résumé".
6. **`migrations/002_search_docs.sql`** adds `search_docs`, a small lookup table with a real index on type and id. FTS5 cannot index the `doc_type` and `doc_id` columns of `search_index`, so finding one document there meant reading every row. Each document now has one row in `search_docs`, and its id is the row number it uses in `search_index`. Replacing and removing a document go through that index. A search first finds matches in the full-text index, then looks each one up by its row number in `search_docs`, and applies the type filter there. It was added as a new migration, not by editing 001, because the rule is that an applied migration never changes, and following it from the start is the habit that keeps real installs safe. Documents indexed before this step are copied across, except any whose id holds a NUL character. SQLite hands text back cut at a NUL, so such a row would be shown under a shortened id and a removal could hit a different document. The index is only a copy, so those rows are dropped and come back on the next rebuild. New ids with a NUL are refused.
7. **`search.ts`** is a small typed helper over those tables, with Zod checking every input:
   - `upsertDocument` adds a document or replaces the one with the same type and id. "Upsert" means update or insert. Both tables change together inside one savepoint, so they cannot drift apart. A document id is never trimmed: an id with spaces at either end is refused, because trimming would quietly merge two different documents into one.
   - `removeDocument` deletes one.
   - `search` returns the best matches first, each with a short snippet taken from whichever of title or body matches best, and a score. A match in the title counts five times as much as one in the body. Results can be filtered by type and are capped at 100.
   - `toFtsQuery` makes typed text safe. FTS5 has its own query language where quotes, `AND`, `OR`, `NOT`, `NEAR`, `*`, `^` and `column:` all mean something. Typed text never reaches it raw: each word is wrapped in quotes, with any quote inside doubled, so every character is plain text. Every word must appear. A NUL character (an invisible "end of text" byte) makes FTS5 fail, so it is treated as a space.

In PR 2, nothing was wired into the server yet. PR 4 later wired `openWorkspaceDatabase` into server startup and clean post-drain shutdown.

### Why each choice beats the alternatives

**Node's built-in `node:sqlite` instead of a package.** The popular packages, such as better-sqlite3, ship compiled code that has to match your exact Node version and operating system. Installs then fail on some machines, and the package needs updates. Within the 22 line, Node's built-in SQLite includes FTS5 from 22.16 on (22.13 lacks it; both were read from Node's build files). Node 23.11.1's build file also lacks it, and Node 23 was not tested. So this pull request adds no new dependency, and `package.json` limits `engines` to `>=22.18.0 <23 || >=24`: 22.18 is the supported minimum, Node 23 is excluded, and `npm install --engine-strict` was checked to refuse 23.11.1 and accept 22.18.0. No flag is needed. Opening the database also checks that FTS5 is present and fails with a plain message if it is not. The tests ran on Node 22.18.0, the minimum, and on Node 24.22.3, and CI runs the current Node 22 release. Its one cost is that Node 22 still labels it experimental, which is why the loader hides that single warning.

**SQLite instead of a database server.** A server such as PostgreSQL must be installed, started and kept running. For one person on one computer, a single file is simpler and easy to back up or delete.

**A local index, not a replacement for the files.** The engine stores your tracker, reports and notes as plain files, and it keeps doing that. The search and applications tables only hold a copy built from those files, so search does not have to read every file. If those index tables are ever lost, they can be rebuilt from the files and nothing in them is lost. Starting in PR 8 (Interviews), the same file, `.arsenal/arsenal.db`, also holds app-owned tables such as `interviews`, which are not rebuilt from any file. Back up that file before deleting or replacing it: stop War Room first, so SQLite writes any changes still in its WAL side file into `arsenal.db`. The engine never has to know the database exists.

**Plain numbered SQL files instead of a migration framework.** A framework adds a dependency and its own rules. Ordered SQL files plus a runner of a few hundred lines, much of it safety checks, cover what this app needs, and anyone who reads SQL can review a migration.

**Checksums on applied migrations.** Editing an applied migration is a classic mistake: your database has the old shape, a fresh install gets the new shape, and the two drift apart silently. The checksum turns that into a loud error on the first run.

**FTS5 instead of a search service or AI search.** A search server, or a vector database for AI search, is heavy to run and is not needed for finding words in a few thousand documents. FTS5 is built into SQLite and keeps everything on your computer. No timing has been measured yet, so this pull request makes no speed claim.

**Quoting every word instead of passing the query through.** Raw text such as `"` or `NOT` would either crash the search or change its meaning. Quoting makes the result predictable for every input.

### How it is tested

- `tests/db-migrate.test.ts`: file name rules, including nine bad names. Files load in number order whatever their order on disk. A gap or repeated number is refused. CRLF and LF copies have the same checksum, and both store the same data when run. The shipped migrations apply once, and a second run does nothing. A later migration applies alone. A failing migration is rolled back, the step after it never runs, the earlier step stays, and fixing the file lets the run continue. An edited or renamed applied migration is refused. A database with an unknown, newer step is refused. Twelve forms of `COMMIT`, `ROLLBACK`, `BEGIN`, `END`, `SAVEPOINT` and `RELEASE` are found and refused before anything runs, while the same words inside strings, comments, quoted names and a trigger body (also behind `EXPLAIN`) are accepted. A migration that hides a `COMMIT` behind a bind parameter that swallows a quote mark is refused, as are a NUL character and any bind parameter. A migration that makes a temporary table named like the record table does not hijack it, even after the database is reopened. A `$` inside a name is accepted, and a parameter hidden behind U+FEFF is refused. An `EXPLAIN` before a trigger runs through the real runner. A list of migrations passed in as objects is refused for a bad name, number zero, a list of 1,000 steps with no gaps (the cap at 999), a wrong checksum, a numbering gap, a null entry or a hole, and the run uses the checked copy even if the caller's object changes afterwards. Documents indexed before the `search_docs` step are copied into it, and old rows whose id holds a NUL are dropped, in each of the three SQLite text encodings. A database that is already current is migrated while another connection holds the write lock.
- `tests/db-search.test.ts`: matching and ranking (title matches first), every word required, type filter, limit, case and accents ignored. The snippet comes from the title when the title matches best and from the body otherwise. Eleven inputs full of quotes and operators run without error, `OR` is searched as a word, and a NUL character acts as a space. Blank or punctuation-only text returns nothing. Upsert replaces, remove deletes, and the lookup table stays in step with the index through adds, replaces and removes. A failed replace or remove leaves both tables untouched. A row number beyond 2^53 from before the lookup table works, and a NUL in an id is refused. An old row with a NUL in its id is dropped on upgrade while its neighbour stays. Ids with a lone surrogate half are refused. When the disk is full, the original "full" error comes through instead of a savepoint error. Removing a document works even when another connection commits just before its first write, which fails if removal reads first. A replace that fails halfway keeps the old version. The type filter is checked both ways. A query plan check shows the lookup uses an index and not a full scan. Document ids with spaces at either end are refused, and ids that differ only inside stay separate. Bad input is refused with a specific message before it reaches the database. An upsert inside a caller's transaction rolls back with it.
- `tests/db-database.test.ts`: where the file goes, including that it never goes inside `engine/`, that a `..foo` folder is handled correctly, that a symlink or junction into `engine/` is followed, that a database folder which is itself a link back into `engine/` is refused, and that a dangling link, a chain of links and a link loop are handled (these skip themselves where the system will not allow links). Opening refuses a location that lands in a given folder before it creates anything. A separate test file stands in for a SQLite without FTS5 and checks that opening fails with the plain message and closes the connection. Git ignores the file in every place it can land, `demo/` included. A relative path is refused. Foreign keys are on and enforced, and the busy timeout is set. A real file in a temp folder is created in WAL mode and keeps its data after closing and opening again. An unopenable path fails with SQLite's "unable to open database file". Loading SQLite prints no experimental warning, while other warnings still print.

Continuous integration runs them on Linux, Windows and macOS with the current Node 22 release. They were also run by hand on Node 22.18.0, the oldest version `package.json` allows, and on Node 24. The CI step that runs on Node 22.18.0 (`.github/workflows/ci.yml`) now runs both the server and database tests.

### Review fixes

Two independent reviews of the first version of this pull request found one blocker and several smaller problems. All are fixed, each with a test:

- A migration holding its own `COMMIT` or similar is now refused before it runs.
- Migrations passed in as objects are validated the same way as files.
- The SQL that runs is the same line-ending-normalized text the checksum covers.
- The "is this inside `engine/`" check no longer misreads a `..foo` folder, and it follows symlinks and junctions.
- A NUL character in a search no longer breaks it.
- Snippets come from the best matching column, not always the body.
- Document ids are never trimmed, so two documents cannot merge.
- Replacing and removing a document use an index through migration 002, not a full scan. Removal starts with the delete, so lookup and write are one step.
- After the second round of reviews: bind parameters and NUL are refused in migrations, an object list is checked as a whole and the checked copies run, the database location is checked after the `.arsenal/` folder is added, row numbers are read as 64-bit, removal starts with its write, and opening the database checks for FTS5.
- After the third round of reviews: dangling links are followed and other errors are no longer guessed around, the record table is always `main.schema_migrations`, legacy ids with a NUL are dropped by migration 002, `$` inside a name is allowed, the cap, FTS5 and contention tests were made to fail if their code is removed (checked by removing it), and `engines` now excludes Node 23.
- After the fourth round of reviews: migration 002 finds NUL ids correctly in every SQLite text encoding (UTF-8 and both UTF-16 kinds), the bind parameter scan treats U+FEFF like SQLite does, a link target with `..` is refused, ids with a lone UTF-16 surrogate half are refused, and a failed write keeps its real error when SQLite has already undone the savepoint.
- After the fifth round of reviews: `openDatabase` cleans the path once and uses that same path to check, make the folder and open, so a `..` after a link cannot differ between them. Migration 002 and the search helpers name their tables `main.`, so a temporary table cannot take their place. The migration runner checks the whole record again inside the write lock, so a newer step added while it waited is noticed. The `..` check in link targets treats a backslash as a separator only on Windows. A regular file is refused as a data root. A failed savepoint cleanup no longer leaves the connection inside a transaction. The disk-full test skips itself where the write fits.
- Smaller items: already applied migrations take no write lock, the README and this guide no longer overstate what works today, the Node warning claim was corrected after checking real versions, and the "answers in milliseconds" and "cannot corrupt" claims were removed or softened.

### How to explain it in an interview

- **Start with the why.** "The source of truth for the tracker is plain files the user owns. I added SQLite as a derived index for search and applications, so lookups run over a ready-made index, and losing those index tables never loses tracker data. From the Interviews page on, the same database file also stores interviews entered in the app, so I back it up with the workspace."
- **Explain migrations simply.** "Schema changes are numbered SQL files. Each runs once, inside a transaction, and is recorded with a checksum. A failed step rolls back cleanly, and an edited old step is a hard error, so every install has the same shape."
- **Show you think about safety.** "User text never reaches the full-text query language raw. Each word is quoted, so input like a stray quote or NOT cannot break or change the search."
- **Name a trade-off.** "I used Node's built-in SQLite to avoid compiled dependencies that break across operating systems. The cost is that Node 22 still calls it experimental, so I pinned the minimum version, tested on it, and hide only that one warning."
- **Cloud note.** In a hosted product you would use a managed database such as PostgreSQL with its own full-text search, and a migration tool run once per deploy. The same ideas carry over: ordered migrations, transactions, checksums, and never trusting raw search input.

### Decisions the owner should know

- Done in PR 4: the server now opens and migrates the database at startup via `openWorkspaceDatabase` and enforces the engine's plugin-install refusal for explicit data roots.
- When no data root is named, the database goes in `.arsenal/` at the repository root, not inside `engine/`.
- Done in the cleanup PR: the CI step that runs on the oldest Node now runs both the server and database tests.
- The roadmap headings below moved down by one number to make room for this pull request.
- Search uses AND: every typed word must appear. Prefix search (finding "implement" while typing "impl") is not included yet.

## Docs note. No personal names in the docs

### What changed

Two docs named the owner by first name when recording the decision to make the repository public: the "Why public makes it free" part of the CI note above and `docs/REPO_SETTINGS.md`. Both now say "the owner". No code changed.

### Why

The repository is public, and the docs should describe decisions, not people. This matches the rule that no personal data goes into the repository. The guard already blocks email addresses and home-directory paths. It does not block names: a name list would itself be personal data in a public file, and common first names also appear as ordinary place names in job data.

## PR 3a. War Room design shell and Playwright

PR 3 was split in two so each half stays small enough to review. This half, 3a, builds the frame of the app and the browser tests. The second half, 3b, adds the Settings page and the accent choices.

### How to try it

```bash
npm start
```

Open `http://127.0.0.1:7777`. You land on `#overview`: a dark War Room screen with the logo in the top bar, an icon rail on the left, and an empty Overview card. Make the window 900 CSS pixels wide or narrower and the rail becomes a dock along the bottom. Wider than 900 CSS pixels, it is the rail on the left. Type any other hash, such as `#nothing`, and the app sends you back to `#overview`.

To run the real-browser tests:

```bash
npx playwright install chromium
npm run test:e2e
```

The first line downloads the Chromium browser. It is needed on a new machine, and again after a Playwright upgrade, because each Playwright version wants its own Chromium build. On a fresh Linux machine, use `npx playwright install --with-deps chromium` instead, which also installs the system libraries Chromium needs. CI does the same.

### The words

**A design shell** is the frame every page sits in: the top bar, the menu, and the content area. Pages added later fill the content area and inherit the look.

**A design token** is one named design value, such as `--ground: #0a0f11` for the background color or `--radius-lg: 14px` for a corner. Every color, corner, space and text size lives in one file, `tokens.css`, so the look can change in one place.

**An accent** is the highlight color. Mint is the default. PR 3b adds Ice, Amber, Silver, Red and Blue.

**A hash route** is the part of an address after `#`, such as `#overview`. The browser never sends it to the server, so the app can switch pages without asking the server for a new page.

**Self-hosted fonts** are font files that ship inside the app instead of loading from a font service on the internet.

**Content Security Policy (CSP)** is a header the server sends with every page. It tells the browser which sources it may load styles, scripts and images from. Ours says: scripts, styles, fonts and connections only from this server, and images from this server or inline `data:` images. There are no inline styles or scripts.

**Inline style or script** is code written directly inside the HTML, such as `style="color: red"`. Attackers who manage to inject text into a page often use exactly that, so blocking it closes a whole family of attacks.

**Playwright** is a tool that drives a real browser from a test. It opens the page, clicks, measures, and checks what a person would see.

**Headless** means the browser runs without a window, which is how CI runs it.

### What was built

1. **The page** (`arsenal/public/index.html`). A skip link, a top bar with the logo, the app name, the page title and a "Local only" chip, the menu, and the main content area. It loads three stylesheets and one script, all from this server.
2. **Tokens** (`css/tokens.css`). The War Room ground `#0a0f11`, surfaces, text colors, violet `#8b84ff`, gold `#e4b65a`, radii 22, 18, 14, 12, 10, 6 and 999 pixels, spacing, text sizes, and the rail and dock sizes. The Mint accent is its own small block marked `[data-accent="mint"]`. PR 3b adds one block per accent next to it, without changing anything else.
3. **Layout** (`css/shell.css`). An 84 pixel icon rail on screens wider than 900 CSS pixels, and a 64 pixel bottom dock at 900 CSS pixels or narrower (the 900 pixel width itself gets the dock). The skip link sends keyboard focus to the main area, which shows the accent focus ring when reached by keyboard. Focus rings use the accent color, and motion turns off for people who ask their system for reduced motion.
4. **Fonts** (`arsenal/public/fonts/`). Outfit for text (weights 100 to 900) and JetBrains Mono for small labels (weights 100 to 800), each one variable font file, with its license text next to it.
5. **Menu registry and router** (`js/nav.js`, `js/router.js`). One typed list of pages. Today it holds only Overview, because a menu link should never lead to a page that does not exist yet. The router turns the hash into a page id by exact match against that list. Anything else, including an empty hash, goes to Overview.
6. **The shell script** (`js/app.js`) builds the menu, shows the page, marks the current menu entry for screen readers, and updates the title. It builds every element with the DOM API and `textContent`, never from HTML strings.
7. **The Overview page** (`js/pages/overview.js`) is an empty state for now. It keeps the "Command center" label above the heading, and the empty card reads "War Room standing by", so both names appear. Live data arrives in a later pull request.
8. **A logo route** (`arsenal/src/server/routes.ts`). `GET` and `HEAD /brand/career-arsenal-mark.svg` stream the one logo file from `docs/assets/` through the same confined-file helper the static files use (`HEAD` sends the headers and no body). The file name is fixed in code, never taken from the request, so the route cannot be pointed at any other file. Before serving, the route also checks that the real location of `docs/assets/` is inside the real repository folder, so a link on the way there cannot move it elsewhere. That check compares the actual folders (device and file number), not only their spelling, because Windows ignores letter case in names and a case-sensitive Windows folder could hold two folders whose names differ only by case. If the folder or the file is missing, as in a partial checkout, the answer is `404`. Only a missing file or folder counts as missing: a permission error or any other fault answers `500` and is logged as one fixed line. The same identity check now also guards the static file route. I could not create a case-sensitive Windows folder on the build machine, so that exact case is covered by how the check works, not by a test. The logo is never copied or edited.
9. **A stricter CSP.** PR 1 allowed inline styles on purpose until this shell existed. The shell has none, so `style-src` is now `'self'` only.
10. **The guard** now skips exactly two files: the shipped fonts `outfit-latin-wght-normal.woff2` and `jetbrains-mono-latin-wght-normal.woff2` under `arsenal/public/fonts/`. Random compressed font bytes can happen to spell a dash, so the guard cannot read them as text. Each file is allowed only if its path is on that list and the SHA-256 digest of its bytes matches the digest pinned in `arsenal/src/guard.ts`. A changed byte, a copy under another name, any other `.woff2` file (even one with a valid font header), and a text file renamed to `.woff2` are all checked like any other file. To update a font, replace the file, compute its digest with `sha256sum`, and change the pinned value in the same pull request. A header check alone was tried first and rejected, because a text file could carry a valid-looking header.
11. **Line endings** are pinned by a root `.gitattributes` (`* text=auto eol=lf`, fonts marked binary), so a Windows checkout gives the same file text as CI.

### Why each choice beats the alternatives

- **Plain JavaScript checked by TypeScript, no bundler.** The browser scripts are `.js` files with `// @ts-check` and type comments. A second strict TypeScript config, `tsconfig.browser.json`, checks them against the browser's types and without Node's types, so a script that uses something only Node has fails the check. The alternatives were a bundler such as Vite or esbuild, which means a new tool and a build step before every run, or converting TypeScript as files are served, which is still experimental in Node. This way the file you read is the file the browser runs.
- **Self-hosted fonts.** Loading fonts from a font service tells that service every time the app opens, and the app breaks offline. Both fonts use the SIL Open Font License 1.1, which allows shipping them with software as long as the license travels with them.
- **Hash routes.** The server stays a simple file server with no page routes to secure, and the browser back button works for free.
- **Exact-match routing.** The hash comes from the address bar, so it is treated as untrusted input. It is compared against a fixed list and never used as HTML, a file path or a selector.
- **Only pages that exist in the menu.** No dead links. Each later pull request adds its own entry.
- **No inline anything, so a strict CSP.** If an attacker ever got text into a page, the browser would still refuse to run or style it.

### How it is tested

`npm run check` stays fast and needs no browser. It runs these new Node tests on Linux, Windows and macOS:

- `server-shell`: a real server on a random port serves the page, every stylesheet, script and font the page links to with the right type and the security headers, and the logo byte for byte from `docs/assets`. Writes and path tricks are refused.
- `server-security`: the CSP is written out in full and has no `unsafe-` rule.
- `shell-static`: no inline style, inline script or event handler in the HTML, no HTML strings or style changes in the scripts, every script type-checked, and no address outside this computer.
- `design-tokens`: every War Room value, the radii, Mint as default, and no hex colors written in `shell.css`, so colors come from `tokens.css`.
- `a11y-shell`: language, skip link, landmarks, focus ring, reduced motion, no text under 11.5 pixels, the reduced-motion rules, and a contrast of at least 4.5 to 1, computed with the WCAG formula, for every text and accent color on the three solid grounds, and for the accent ink on the accent. The tinted background of the active menu entry is not in that list.
- `router`: known, empty, unknown, oversized and odd hashes, and exactly one current menu entry.
- `fonts`: each font has the WOFF2 signature and a sane size (a signature check, not a full parse), its license next to it, and a matching `@font-face`.
- `guard`: the two shipped fonts match their pinned digests and are skipped. A changed byte, an extra or shortened byte, the same bytes under another name or folder, an unlisted full-size file with a valid header, and a text file renamed to `.woff2` are all still scanned and flagged.
- `server-brand-route`: the logo route answers `404` for a missing `docs/assets/`, a missing file, and a link that leads outside the repository, and still serves a link that stays inside. On macOS and Linux, a logo, `docs/assets/` or `docs/` that the app is not allowed to read answers `500`, with one fixed line logged and no path in it. The folder-identity helper is tested on every system.

`npm run test:e2e` runs Playwright in headless Chromium. Playwright starts the app with the same script as `npm start`, on `127.0.0.1` and test port 7787 (set `E2E_PORT` to change it; a blank value means the default), and stops it at the end. The tests check that the page lands on `#overview` with the `#0a0f11` ground and Mint accent, the logo loads, both fonts load, every request stays on this computer, there are no console errors, page errors or CSP violations, the rail is 84 pixels wide on a 1280 by 800 screen and a bottom dock on a 390 by 844 phone screen, the switch happens exactly between 900 and 901 pixels, the skip link moves focus to the main area with a visible ring and without changing the address or adding a history entry (the test also proves its own recorders fire, by triggering a blocked inline style and a real hash change), every transition runs at 150 ms normally and all but stops under reduced motion, and the menu holds only Overview while unknown hashes fall back to it.

CI runs both. The `check` job installs Chromium after the Node checks, with its system libraries on Linux, then runs `npm run test:e2e` on all three operating systems. When a browser test fails, the report and screenshots are uploaded for seven days.

### How to explain it in an interview

- "The front end is plain JavaScript with TypeScript checking through JSDoc. No bundler, no build step, and a separate strict config with browser types only."
- "The shell ships zero inline styles or scripts, so the Content Security Policy allows only same-origin styles and scripts. A Playwright test fails on any CSP violation."
- "Fonts are self-hosted with their OFL licenses, and a browser test proves the page makes no request off the machine."
- "Design values live in one tokens file, and a test holds the committed values, including WCAG contrast at 4.5 to 1."
- "Unit tests run in Node on every operating system. Playwright runs the real app in headless Chromium on the same three systems in CI."

### Decisions the owner should know

- War Room is the only look. The second look from the original plan was dropped.
- The menu shows only pages that exist. Today that is Overview.
- `npm run check` does not run the browser tests, so it stays quick and works on a machine without Chromium. Run `npm run test:e2e` for those. CI runs both.
- The CI workflow file changed in this pull request. Pushing it needs an access key with the Workflows permission.

## PR 3b. Settings and accents

### What this adds

The Settings page (`#settings`) and six War Room accent colors: Mint (default `#2ee59d`), Ice (`#66d9f7`), Amber (`#f2b84b`), Silver (`#c4d1d6`), Red (`#ff6b81`), and Blue (`#66aaff`). The chosen accent applies across the app right away, saves in the browser, and loads before the first paint so there is no flash of the default color on reload.

### What was built

1. **Five new accent blocks** (`arsenal/public/css/tokens.css`). Each accent is one `[data-accent="<name>"]` block that sets `--accent`, `--accent-ink`, and `--accent-soft`. Mint remains on `:root` and `[data-accent="mint"]` as the default. Every accent meets at least 4.5 to 1 WCAG contrast on all three War Room grounds (`#0a0f11`, `#11181b`, `#172125`), and every accent ink meets at least 4.5 to 1 on its accent.
2. **Settings model** (`arsenal/public/js/settings-model.js`). Pure JavaScript with `// @ts-check` and no DOM dependency, so Node tests import it directly. It owns the storage key (`career-arsenal.settings`), the 512 character length cap, the frozen list of six accents, and safe `parseSettings`, `serializeSettings`, `loadSettings`, `saveSettings`, and `clearSettings` helpers. Missing, unreadable, oversized, malformed, prototype-polluted, or unknown values always fall back to Mint, and throwing `localStorage` calls never crash the page.
3. **Pre-paint loader** (`arsenal/public/js/boot.js`). A small external classic script loaded synchronously in `<head>` before `app.js`. Because it is an external same-origin file, it runs under the strict `default-src 'self'` Content Security Policy with no inline script and no CSP change. It reads and validates the saved accent before the body renders and sets `data-accent` on `<html>`, preventing a flash of Mint when another accent is saved.
4. **Menu and icon** (`arsenal/public/js/nav.js`, `arsenal/public/js/icons.js`). Settings is added to the typed nav registry and gets a line icon in the rail and bottom dock. The menu still shows only pages that exist: Overview and Settings.
5. **Settings page** (`arsenal/public/js/pages/settings.js`, `arsenal/public/css/settings.css`). Uses a native `<fieldset>`, `<legend>`, and six `<input type="radio" name="accent">` controls inside labels for full keyboard and screen-reader support, a visible 2 px focus ring, a non-color checkmark indicator on the selected card plus Windows High Contrast (`forced-colors`) styling, a 44 px "Reset to default" button, and a polite live status region. It reads the active accent from `<html>` so a session-only choice after a failed storage write stays active across routes. Each swatch dot carries its own `data-accent` attribute so `var(--accent)` resolves to that accent's color with zero inline styles and zero hex colors outside `tokens.css`.
6. **Shell sync** (`arsenal/public/js/app.js`). Wires `settings` into the typed page map, syncs the saved accent on startup, and listens for `localStorage` `storage` events so changes in another tab update the radio selection in place without dropping keyboard focus.

### Why each choice beats the alternatives

- **Browser localStorage instead of SQLite or a server file.** The SQLite search and applications tables are a rebuildable index, not the owner's source of truth (app-owned tables such as `interviews`, added in PR 8, are stored in the same file and need a backup), and storing a display color on disk would require a new write endpoint for no gain. The trade-off is that switching between `localhost` and `127.0.0.1`, or changing the port, starts from Mint.
- **External synchronous `boot.js` instead of an inline `<script>`.** An inline script in `<head>` would force loosening the CSP or adding hashes to every response. A tiny same-origin script in `<head>` is fast on loopback, blocks first paint cleanly, and keeps the strict CSP untouched.
- **Swatch `data-accent` attributes instead of inline styles.** Setting `style="background: ..."` from JavaScript would violate `style-src 'self'` and duplicate color values. Reusing `[data-accent="..."]` from `tokens.css` keeps one source of truth for every color.
- **Native radio inputs instead of custom ARIA buttons.** Native radios give arrow-key navigation, checked state, and screen-reader group announcements for free.

### How it is tested

- `tests/settings-model.test.ts`: accent list, exact validation, round-trip serialization, junk JSON, unknown accents, case mismatches, prototype keys, the 512 character cap, throwing or missing storage, and direct execution of `boot.js` in `node:vm` against the same valid and invalid input matrix.
- `tests/design-tokens.test.ts`, `tests/a11y-shell.test.ts`, `tests/router.test.ts`, `tests/shell-static.test.ts`, `tests/server-shell.test.ts`: updated for all six accents (every contrast ratio >= 4.5 to 1), `settings.css` token purity, Overview and Settings routes, `boot.js` pre-paint placement, and HTTP serving of every new file with security headers.
- `e2e/settings.spec.ts` and `e2e/shell.spec.ts`: Playwright tests in headless Chromium covering switching all six accents, reload persistence, Reset to default, invalid stored data falling back to Mint, `boot.js` applying the saved accent when `app.js` is blocked (paired with the static `<head>` placement check), throwing storage keeping a session-only choice across routes, two-tab sync preserving keyboard focus, Tab and ArrowRight keyboard selection with focus ring, and desktop two-column plus mobile touch layouts with no overflow, and zero console, page, or CSP errors.

### How to explain it in an interview

- "We kept the strict Content Security Policy untouched by using a tiny external synchronous `boot.js` in `<head>` to apply saved `localStorage` preferences before first paint, and static plus Playwright tests verify `boot.js` sits synchronously in `<head>` and applies the saved accent even if `app.js` never runs."
- "Every accent color is verified in CI against all three dark surfaces and its own foreground ink with the WCAG contrast formula, and swatches reuse `data-accent` CSS custom properties so there are zero inline styles."

## Cleanup PR. Follow-ups from PRs 2, 3a, and 3b

A small housekeeping pull request that closes the non-blocking follow-ups documented across PRs #7, #9, and #10 before starting PR 4:

- **SQLite foundation (PR #7):** CI now runs `tests/db-` alongside `tests/server-` on the oldest supported Node (22.18.0); `assertNotAFile` walks up to the nearest existing ancestor so paths under a regular file (like `file.txt/sub`) fail cleanly; search document titles refuse NUL characters like document ids; file-loaded migrations normalize line endings once (matching object-passed migrations on `\r\r\n`); temp-table shadowing tests now cover `search_index`; and small code/comment cleanups in `migrate.ts` and `search.ts`.
- **War Room shell (PR #9):** Fixed README instructions for refreshing Windows CRLF checkouts; added an exact-case short-circuit and mocked-stat unit test to `isInsideByIdentity`; handled a vanished `baseDir` in `confinedRealPath` as 404 instead of 500; let the header wrap cleanly at 320 px with 32 px zoomed text; and added positive controls for the guard skip and Playwright console/page error listeners.
- **Settings and accents (PR #10):** Cross-tab `storage` sync now updates `.settings-status` instead of leaving stale local text; added two-way accent-list parity checks between `boot.js`, `tokens.css`, and `settings-model.js`; added `forced-color-adjust: none` on swatches and a forced-colors border on the active nav link; and tested inherited prototype properties in isolated `node:vm` sandboxes.

## PR 4. Live updates

This pull request builds the real-time local backbone so changes to workspace files on disk automatically notify the open War Room browser tab without a page reload, and wires the local SQLite database into server startup and shutdown ahead of PR 5 (Applications).

### What this adds

1. **Workspace SQLite startup (`arsenal/src/db/workspace.ts`):** One shared helper `openWorkspaceDatabase({ dataRoot, engineDir })` resolves the database location, enforces `keepOutOf: engineDir` so the index never lands inside `engine/`, runs all pending migrations, and closes cleanly on server shutdown. This closes the last deferred follow-up from PR #7.
2. **Plugin-install data-root refusal (`arsenal/src/server/config.ts`):** Now that the server actively uses `dataRoot`, `resolveDataRoot` refuses explicit roots (`CAREER_OPS_ROOT`, `CAREER_OPS_DATA_DIR`, or `.career-ops-data`) that point inside a Claude Code plugin install copy (`cache/`, `marketplaces/`, or `synced/`), matching `engine/path-resolver.mjs`.
3. **Debounced workspace file watchers (`arsenal/src/server/watcher.ts`):** Uses Node's built-in `fs.watch` (zero new npm packages) to watch workspace folders (`data/`, `reports/`, `output/`, `modes/`, plus tracked root files `cv.md` and `CLAUDE.md`). Missing folders are skipped safely, hidden folders like `.arsenal/` are ignored so SQLite writes never trigger refresh loops, and rapid bursts (such as 50 writes at once) collapse into one debounced refresh after 200 ms.
   - **Startup fix after CI on PR #12:** On Windows, listing the contents of a non-empty folder makes the watcher on its parent folder report a change named after that folder. This was reproduced on Windows. The watcher's own startup scan lists folders, so it could hear itself and send one refresh shortly after startup whenever a watched folder was not empty. The macOS CI job failed the same test, but the macOS cause was not reproduced locally. The watcher now skips an event that names a subfolder it was already watching when checking that subfolder adds, removes, or replaces nothing, the folder name keeps the same spelling, and the check itself succeeds. Real edits inside that subfolder are still reported by the subfolder's own watcher, and creating, deleting, replacing, or changing the letter casing of a folder still refreshes. A regression test starts the watcher on nested folders that already hold files and checks for zero refreshes before any change.
4. **Local-only live event stream and status endpoint (`arsenal/src/server/events.ts`, `arsenal/src/server/routes.ts`):**
   - `GET /api/events` streams Server-Sent Events (`text/event-stream; charset=utf-8`, `Cache-Control: no-store`, all security headers, loopback-only `Host` and same-origin/`Sec-Fetch-Site` checks), enforces a 16-client connection cap (`503` when full), sends unref'd `: ping` keep-alives, emits `ready` and `refresh` events, removes closed clients immediately, and drains every open stream on `server.close()` so Ctrl+C and tests exit immediately.
   - `GET /api/status` returns a Zod-validated JSON summary (`{ ok, live, dbReady, watchedCount, lastChangeAt }`) with `Cache-Control: no-store` and zero leaked filesystem paths.
5. **Top-bar live status chip and Refresh button (`arsenal/public/js/live.js`, `index.html`, `shell.css`, `app.js`):** Connects to `/api/events` with capped exponential backoff reconnect, updates the top-bar chip between `Live (local)` and `Reconnecting`, dispatches a `career-arsenal:refresh` custom event on `window` on disk changes or manual clicks, and adds an accessible 44 px Refresh button that wraps cleanly at 320 px with 32 px text while keeping the strict Content-Security-Policy untouched.

### How to explain it in an interview

- "We used standard Server-Sent Events over Node's built-in `http` and `fs.watch` with zero external packages, capping concurrent connections at 16, debouncing filesystem bursts to 200 ms, ignoring `.arsenal/` so SQLite WAL writes never loop, and draining open streams on `server.close()` so graceful shutdown finishes promptly instead of waiting for the full 5-second drain timeout."
- "The browser client keeps the strict `default-src 'self'` CSP intact, uses capped exponential backoff if the local server restarts, and avoids stealing keyboard focus when a background refresh arrives while the user is interacting inside a form."

## PR 5. Applications and selected role

PR 5 is split into two pull requests so each half stays focused and easy to review: **PR 5a** builds the SQLite index, file-first sync, and read-only HTTP API; **PR 5b** adds the War Room Applications page, selected role panel, and in-place live refresh.

### PR 5a. Applications SQLite index, file-first sync, and read-only API

#### What this adds

1. **Migration `003_applications.sql`:** Adds `main.applications` and `main.status_events` tables (both `STRICT`) with indexes on tracker number, canonical status, applied date, and score. Migrations `001` and `002` stay untouched. Everything in `applications` and `status_events` is a rebuildable copy of the files on disk. Starting in PR 8 (Interviews), `.arsenal/arsenal.db` also holds app-owned tables such as `interviews`, so back up `.arsenal/arsenal.db` before deleting or replacing it. Stop War Room before copying the file, so SQLite writes any changes still in its WAL side file into `arsenal.db`.
2. **Engine-backed readers (`arsenal/src/applications/engine.ts`, `readers.ts`):** Reuses `engine/tracker-parse.mjs` read-only for header-aware column mapping, so the `#` column is found by its header name even when it is not the first column. Rows whose number is not a positive safe integer are skipped and counted as issues, including blank, letter, negative, or malformed `#` cells in the applications table. Rows of other markdown tables in the same file are ignored. Valid tracker rows after a blank line or heading are still indexed, like the engine. A dangling `status-log.tsv` link counts as a missing ledger. The sync version tag is `v12-cols`, so older indexes rebuild once. Tracker numbers of any length up to a safe integer (16 digits) can be opened by id. Status values are matched against `engine/templates/states.yml` the same way the engine does.
3. **Stable ids:** Each application id is its tracker number as text, such as `3`. When two rows share a number, each gets `3~` plus a short hash of its rarely changing fields (company, role, date, source, location, link), compared exactly apart from surrounding spaces, so editing status or notes never changes the id, with `~2` added only when two such rows are identical. A unique number keeps its plain id, so `#applications/3` links keep working. Every row also stores that `num~hash` alias, so an old duplicate link still finds its row after the row becomes the only one with its number. A plain number that is now shared is ambiguous and returns 404. Inserting, deleting, or reordering other rows never changes an id, so a detail request keeps pointing at the same application. Rows that share a number cannot be tied to one ledger history, so their detail returns an empty history with `historyAmbiguous: true` and an approximate applied date.
4. **Path safety:** A report is read only when the real `reports/` folder is inside the real data root and the real file is inside the real `reports/` folder. Both checks also compare folder identity (device and file number), so links, junctions, and case tricks cannot lead outside. The file is opened without following a final link and without blocking on a named pipe, then confirmed on the opened handle to be a regular file, the same file that was checked, and still inside the same reports folder. If the filesystem reports no file number, the read is refused on Unix. Reads stop at the size cap even if a file grows while being read. The tracker and its sibling `status-log.tsv` are opened once with the same safe checks as reports, and the ledger is read from the folder the tracker path names, as the engine does. Both are accepted only when both the written path and the real location are inside the data root. A linked `data/` folder is allowed only when it points inside the data root. A `CAREER_OPS_TRACKER` written outside the data root is refused. A missing `reports/` folder or report subfolder simply means no report, and a dangling link is treated as no report, so neither fails the sync. Falling back from `data/applications.md` to a root `applications.md` happens only when the first file is missing; a permission error is a failure, not a missing file, and keeps the last good index. A report larger than 200 KB is cut to 200 KB, and the read itself never goes past that cap. A report that exists but cannot be read, for example because of a permission error, keeps the copy stored by the last sync for the same tracker number and report link target, so a changed link label or an id change does not lose it. A report subfolder that cannot be read is handled the same way, and the rest of the sync still updates. Reads are capped (16 MB for the tracker and ledger, 200 KB per report) and refuse anything that is not a regular file.
5. **File-first sync (`arsenal/src/applications/sync.ts`):** Takes the database write lock first, then reads the files, and rolls back on any error so the lock is never left held, so two server processes can never publish snapshots out of order. Computes a SHA-256 content fingerprint over the tracker, ledger, states file, and each row's own report link and report text, reading each file once, so swapping which row points to which report also re-indexes. Unchanged files skip all SQLite writes. When files change, one transaction replaces the tables, updates FTS5 search documents (`doc_type = "application"`) keyed by the stable id, removes stale entries, saves the state list used, and stores each row's report text so detail never reads the disk. The applied date replays ledger corrections and retractions in file order, then sorts by date like the engine, and takes the latest move into Applied. If a read fails, the last good index stays and the failure is logged with a system code only.
6. **Startup, watcher, and read-only API (`query.ts`, `applications-routes.ts`, `routes.ts`, `serve.ts`, `watcher.ts`):**
   - Starts the watcher first, then builds the index before accepting traffic, and syncs on every watcher change before broadcasting the SSE `refresh`. Root-level `applications.md` and `status-log.tsv` are watched too, as is a linked `data/` folder that points inside the data root and the folder holding a tracker set by `CAREER_OPS_TRACKER`.
   - GET requests never read the workspace files; list, detail, and states all answer from the SQLite snapshot, each inside one read transaction so a response never mixes two syncs. Sorting by status works even before the first successful sync. Query parameters are validated before any database access.
   - `GET /api/applications`: Zod-validated query parameters (`q`, `status`, `age`, `sort`, `dir`, `limit`, `offset`). Unknown, duplicate, or reserved keys such as `__proto__` get `400 bad_query`. Supports FTS5 search, summary counts, and paging.
   - `GET /api/applications/detail?id=`: Returns notes, a posting URL only when it is `http:` or `https:` and without credentials, the report text saved at sync time, status history, and `pdfReady` instead of the raw PDF cell, which can hold a local path.
   - `GET /api/applications/states`: Returns the state list saved with the last sync, and `503` when the index is closed. An unknown `status` filter is rejected with `400` before any other database read.
   - All endpoints enforce loopback `Host` checks, `Cache-Control: no-store` (errors included), security headers, no leaked filesystem paths, and read-only discipline (write methods return `404`).

#### How to explain it in an interview

- "Plain markdown and TSV files remain the source of truth so the user owns their data and CLI tools keep working. The SQLite applications index is derived from those files and rebuilt inside one transaction whenever a SHA-256 content fingerprint changes, and a failed read leaves the last good index untouched."
- "Ids are built from the tracker number, not the row position, so live refreshes after an edit never point a detail view at a different application."
- "Every report read checks two hops, the reports folder inside the data root and the file inside the reports folder, by real path and by folder identity, and reads through the checked handle."
- "Query parameters and responses are validated with Zod at the HTTP boundary, and FTS5 user input is quoted word by word so search operators can never inject queries."

### PR 5b. Applications page and selected role panel

#### What this adds

1. **Navigation and hash routing (`arsenal/public/js/nav.js`, `icons.js`, `router.js`):** Adds **Applications** to the War Room left rail between Overview and Settings. Extends the hash router with `parseRoute` to support `#applications` and `#applications/<id>` (including duplicate-number ids like `3~a1b2c3d4e5f6` with a 12-hex-digit hash), keeping the 64-character hash length cap and exact matching for other pages. A single-segment invalid id up to 40 characters under `#applications/<segment>` stays on the Applications page and renders a clean not-found state inside the detail panel instead of breaking the view; nested or oversized hashes fall back to Overview.
2. **Pure data model and request guards (`arsenal/public/js/applications-model.js`):** Keeps query serialization, score tier mapping, status tones, safe `http:`/`https:` URL checking, safe markdown block parsing, report truncation detection (at the 200 KB cap), and sequence + `AbortController` request guards in a DOM-free module so Node unit tests verify every rule directly.
3. **Applications page and responsive detail panel (`arsenal/public/js/pages/applications.js`, `arsenal/public/css/applications.css`):**
   - **List view:** Powered by `GET /api/applications` and `GET /api/applications/states`. Includes status filter chips with live counts plus an **All** chip, debounced full-text search, applied-date window filter (All time, Last 7 days, Last 30 days), sort field and direction controls, sortable table headers with `aria-sort`, score badges, report markers, pagination (**Show more**), and clean loading, empty, no-tracker, no-matches, and error states. Under 720 px, the table stacks into cards with zero sideways scroll.
   - **Selected role panel:** Opens beside the list on desktop (>= 960 px) and full width on mobile (< 960 px), backed by `GET /api/applications/detail?id=`. Displays role metadata, notes, a safe external job link (`target="_blank" rel="noopener noreferrer"`, `http:` or `https:` only), status history timeline (with a clear notice when duplicate numbers make ledger history ambiguous), and the evaluation report rendered strictly as safe DOM nodes (`h4`, `h5`, `p`, `ul`/`ol`, `pre > code`) via `textContent`, plus a truncation banner when capped at 200 KB.
   - **Strict CSP:** Zero inline scripts, zero inline styles, zero `element.style.*` writes, and zero `innerHTML`.
4. **In-place live updates (`arsenal/public/js/app.js`):** Upgrades the shell router to keep mounted page controllers alive across sub-route changes (`#applications` <-> `#applications/<id>`) and routes `career-arsenal:refresh` events (from SSE file changes or the top-bar Refresh button) to `onRefresh()`. Background refreshes update the list and open detail panel in place, preserving search input, active filters, keyboard focus across rebuilt controls, horizontal scroll positions, and paged lists beyond 200 rows without aborting active foreground loads.

#### How to explain it in an interview

- "We separated the pure state, URL validation, markdown block parser, and `AbortController` request guards into a DOM-free module so business logic is fast to unit test in Node while Playwright tests verify real browser navigation, responsive layouts, and live SSE refreshes."
- "Instead of using `innerHTML` or pulling in a heavy sanitizer library, the report viewer parses headings, paragraphs, lists, and code fences into plain data blocks and builds DOM nodes with `textContent`, which guarantees XSS safety under a strict `default-src 'self'` and `style-src 'self'` CSP."
- "When a file changes on disk, the SSE event refreshes the Applications list and open detail panel in place while keeping the user's search query, active filters, and keyboard focus untouched."

#### Review fixes (Rounds 2 and 3)

- **Request races:** The page remembers the filters that produced the visible rows (`appliedFilters`). **Show more** pages with those filters, so clicking it during the 180 ms search debounce never mixes a new query with the old offset. **Show more** cancels an older in-flight background refresh, and a background refresh that arrives while **Show more** is loading waits and replays afterwards, so paged rows are never shrunk back. A failed refresh or failed **Show more** always resets the button state, and a failed **Show more** shows "Could not load more applications. Try again."
- **Focus:** **Show more** uses `aria-disabled` instead of `disabled`, so keyboard focus stays on it while loading. On the last page, focus moves to the first newly added row. Initial invalid deep links focus the detail title after the page is attached, and if a refresh removes the focused control, focus falls back to the detail title or the page heading.
- **Scroll:** The table's horizontal scroll is saved before the list pane is hidden behind the detail panel (720 to 959 px) and restored when the list reappears, even if a refresh rebuilt the table meanwhile.
- **Contrast:** On selected rows, active status pills use the plain surface background, and terminal pills, low or unscored badges, and "None" report markers use the muted text color, keeping at least 4.5:1 contrast on all six accents.
- **Validation:** List and detail responses are checked field by field before rendering, including rejecting `null` entries inside `states`.

#### Review fixes (Round 4)

- **Paging across tracker changes:** The page remembers the `syncedAt` stamp of the snapshot that produced the visible rows. If **Show more** gets a page with a different `syncedAt`, `total`, or `matched`, a page with overlapping ids, or no new rows while more matches remain, it rebuilds the expanded window from offset 0 instead of appending, so a row inserted between pages is not skipped. Multi-page refreshes reload from offset 0 if `syncedAt`, `total`, or `matched` changes mid-fetch.
- **Mobile Tab order:** Below 720 px, where the table becomes stacked cards and the header is visually hidden, the header sort buttons get `tabindex="-1"`, so keyboard users never land on invisible controls. They return to the Tab order when the window widens.
- **Focus:** Loading, empty, and error screens keep focus inside the list or detail panel, including after list or detail **Retry**, and fall back to the state card, detail title, panel close button, or page heading. **Show more** only restores focus if focus was still on it (or dropped to the page) when the response arrived, so it never pulls focus back from wherever the user moved.
- **Search debounce:** Changing status, age, sort, direction, or clearing filters cancels the pending 180 ms search debounce and applies the trimmed search text, so an old timer never resets a paged list. Typing only leading or trailing spaces does not reload the list, unless a different search is still loading.
- **Announcements:** The result count live region reports "Showing N of M" while the list is paged. The **Show more** error is announced by its own status message.

#### Review fixes (Round 5)

- **Snapshot retries:** A multi-page fetch that sees `syncedAt`, `total`, or `matched` change, or gets a repeated page, reloads from offset 0, with at most 2 retries. If every attempt drifted, the fetch fails and the previous consistent list stays on screen instead of committing a mixed list. The `Last 7 days` and `Last 30 days` cutoffs are computed per request, so a `matched` change across midnight is also treated as drift.
- **Show more rebuilds:** A rebuild from offset 0 also updates `trackerFound`, `issues`, and `states`, so a removed tracker shows the missing-tracker message. On the last page, focus moves to the first row whose id was not visible before, even when a rebuild reordered rows.
- **Search input:** The trimmed text is compared with the applied search and with any foreground list request still in flight. If the text returns to the applied search and no different request is pending, the debounce timer is canceled and paged rows stay. If a different search is still loading, a corrective search is always scheduled, so clearing the box while an earlier search loads cannot leave stale results.
- **Focus:** If a focused status chip disappears after a refresh, focus moves to the **All** chip. If **Clear filters** disables itself while focused, focus moves to the search box.
- **Validation:** The `/api/applications/states` response also rejects `null` entries.

#### Review fixes (Round 6)

- **Show more drift:** **Show more** also treats a changed `matched` or `total` with the same `syncedAt` as drift, for example when the `Last 7 days` cutoff crosses midnight UTC, and rebuilds from offset 0 instead of appending.
- **Search input:** The page tracks the query of the foreground load and of any background refresh in flight, and whether the list shows an error. Typing back to the applied search reloads when the list is in an error state or a background refresh for a different query is in flight, so clearing a failed search recovers. A trailing space while the same trimmed query is loading does not reload or reset paging. A background refresh whose query no longer matches the current search box does not commit its results.
- **Announcements:** The **Show more** error lives in one persistent `role="status"` element in the count bar. It is updated in place and cleared after a successful **Show more** or an unchanged refresh.

## Docs note. GitHub README and screenshots

This pull request polishes how the repository looks on GitHub. It changes no app code.

### What changed

- `README.md` now opens with the logo, a one-line description, and badges for CI, the Node.js version, and the MIT license. The old Latest Release badge was removed because no release has been published yet.
- The placeholder picture is replaced by two real screenshots taken from the fictional `demo/` workspace: `docs/assets/war-room-applications.png` (the Applications page with a detail panel open) and `docs/assets/war-room-settings.png` (the Settings page with the six accents). Both were captured at a 1440x900 desktop size with double pixel density, so they stay sharp on high-resolution screens, and both were compressed to stay small.
- Quick Start now uses `npm ci`, which installs exactly the versions in the lockfile, and shows how to start the app against the demo workspace on Linux, macOS, and Windows PowerShell.
- New short sections list what works today, why the app is local-first, the project layout, and an honest roadmap. Features that are not built yet are described as coming later.
- GitHub repository topics are a repository setting, not a file, so this pull request cannot add them. The planned topics are `job-search`, `local-first`, `sqlite`, `typescript`, `career`, `dashboard`, `nodejs`, `open-source`, and `playwright`. They still need to be applied on GitHub, because the token used for this work is not allowed to change repository settings.

### Why

A visitor should see what the app looks like and be able to run it in under a minute, without reading anything that overstates what is built.

## PR 6. Overview

### What changed

- **Overview API (`GET /api/overview`):** Added `arsenal/src/applications/overview.ts` and registered `GET /api/overview` in `arsenal/src/server/applications-routes.ts`. The endpoint reads strictly from the local SQLite index inside a single read snapshot (`BEGIN` / `COMMIT`), validates its output with Zod (runtime schema validation), sets `Cache-Control: no-store`, and refuses query parameters or write methods.
- **Pipeline data model:** Computes portfolio KPIs (active roles, total roles, interviews, offers, bounded last-7-day activity, average score, top score), canonical status breakdown with percentage shares, a prioritized needs-attention queue (offers, interviews, responses, evaluated roles, 14+ day follow-ups, and recent applications), and a recent activity feed from `status_events` (replaying undo retractions so undone changes do not appear as current history) with safe fallback to tracker rows when no status log exists. Ambiguous duplicate tracker numbers in the status log are flagged instead of guessing a link.
- **War Room Overview page:** Replaced the placeholder in `arsenal/public/js/pages/overview.js` with a full command center backed by `arsenal/public/js/overview-model.js` and `arsenal/public/css/overview.css`. Uses the existing War Room design tokens across all six accents, native `<progress>` bars for pipeline breakdown (zero inline styles, strict CSP preserved), deep links to `#applications/<id>`, empty/loading/error states with retry, stable focus preservation, polite screen-reader status announcements, and live Server-Sent Events (SSE) refresh using `AbortController` (browser request cancellation) plus sequence numbers so out-of-order responses never overwrite newer data.
- **Tests:** Added `tests/overview-query.test.ts`, `tests/overview-ui.test.ts`, and `e2e/overview.spec.ts`, and updated the static shell allowlists and routing assertions.

### Why

Overview is the default landing page of the War Room. Before this PR it was a placeholder card. Now every item in the left navigation rail is a real view: Overview and Applications are live-updating views backed by the local SQLite index, and Settings stores display preferences in the browser.

### How to explain it in an interview

- "We compute the entire Overview payload inside one SQLite read transaction so KPIs, status bars, next actions, and recent activity never mix two workspace syncs."
- "Even the visual breakdown bars keep our strict Content Security Policy intact: we use native `<progress>` elements styled by semantic `data-tone` attributes instead of setting inline widths in JavaScript."

## Docs note. v0.1.0 release prep

This pull request prepares the first tagged release, `v0.1.0`. It changes no app code. It does not create the tag or publish the release. That happens only after the owner approves it.

### What changed

- The root package version in `package.json` and `package-lock.json` moved from `0.0.0` to `0.1.0`, so the files match the planned release number.
- A new screenshot, `docs/assets/war-room-overview.png`, shows the live Overview page from the fictional `demo/` workspace. It was captured at a 1440x900 desktop size with double pixel density, like the Applications and Settings screenshots, and saved without metadata.
- `README.md` now leads with the Overview screenshot. The Overview bullet in "What works today" describes the real page instead of the old placeholder, and `GET /api/overview` is listed under the read-only API. Quick Start now says the War Room opens on Overview, shows the custom port example as two short commands, and says one-line installers and packaged downloads are planned rather than tied to the first release. The credits now say the imported engine version is recorded in `arsenal/UPSTREAM_VERSION`, as `NOTICE` itself explains. The Documentation list links the new changelog.
- The roadmap now says Overview has shipped and that editing application status and notes is next, followed by profile tabs. The numbered plan below still lists Profile tabs as PR 7 and Edit mode as PR 20. On 19 December 2026 the owner chose to build status and notes editing before Profile tabs, so the README follows that newer choice.
- A new `CHANGELOG.md` lists what the `v0.1.0` release includes, in plain English. Its heading says `Unreleased`, because the tag and the GitHub Release are not published yet. The release date is added when they are published.
- The glossary entry for GitHub said the repository is private. It now says the repository is public.
- No Latest Release badge was added, because a badge would show "release not found" until the release is published.

### Why

The front page on GitHub should show the app as it is today, and the first release should come with notes that say exactly what it contains.

## PR 6b. Applications status and notes editing

### What changed

- **File-first writer (`arsenal/src/applications/writer.ts`):** Added a safe, atomic writer for `data/applications.md` and `data/status-log.tsv`. Plain workspace files remain the single source of truth; SQLite is reconciled from those files after each write (with retries and a background fallback if reconciliation returns `sync_failed`).
  - **Atomic writes, intent journal, and line-ending preservation:** Updates stage and `fsync` temp files (with sanitized temp stems) for both `applications.md` and `status-log.tsv` (plus pre-staged rollback bytes and a write-ahead intent journal storing byte digests and the pending ledger row for two-file commits) in the verified parent folder before renaming either target. Every forward commit and rollback verifies workspace confinement, protected paths, parent directory identity (via `/proc/self/fd` on Linux and verified `chdir` on macOS and Windows), configured symlink paths, and exact target file identity and bytes (catching in-place edits with `409 conflict`), with brief retry on Windows transient locks. Only the target row's verified Status and Notes cells change; every other row, column padding, and CRLF or LF line ending round-trips untouched.
  - **Crash recovery and quarantine:** If a process crashes between the tracker rename and the ledger rename, startup recovery (with capped backoff retry on transient errors) and the next locked write scan the tracker folder for pending intent journals (named distinctly from every configured and resolved tracker or ledger file). Recovery uses durable byte digests (full tracker, target line, and closing-pipe-normalized non-notes row core) plus the shared `parseStatusLogText` ledger parser so calendar dates and canonical state aliases match the reader. Verified missing appends are replayed into the same-folder confined `status-log.tsv`; malformed or ambiguous journals are quarantined aside as `.applications-tx.unresolved.<uuid>.json` for manual inspection rather than silently deleted; cleanup verifies creation-time file identity (`dev`/`ino`) and bytes before unlinking, journal unlink errors propagate to the retry coordinator, and staged temp cleanup is best-effort.
  - **Decoupled notes-only saves and ledger reconciliation:** If `status-log.tsv` is temporarily unreadable or a status intent is pending recovery, notes-only edits still save to `applications.md` while preserving pending recovery evidence (via non-notes row digests) and reconciling tracker rows into SQLite without wiping stored `status_events`. Transient ledger read failures still signal `serve.ts` to retry syncing with backoff.
  - **Cell and ledger sanitization:** Strips control characters, flattens newlines to spaces, replaces `|` with `/` in Markdown pipe-table cells, and ensures trailing backslashes never escape a column delimiter. When a non-duplicate row changes canonical status, appends `<num>\t<YYYY-MM-DD>\t<from>\t<to>\tweb\t` to `status-log.tsv` (closing an unterminated last line first, using `-` when the prior status was unrecognized, and rolling back `applications.md` if the ledger write fails).
  - **Concurrency, table parsing, and ambiguity safety:** Serializes HTTP writes through an in-process promise queue and acquires the shared CLI tracker lock protocol (`engine/lib/dir-lock.mjs` using the prefix contract from `engine/tracker-utils.mjs`, without storing workspace paths in `owner.json`). Rejects bare duplicate tracker numbers (including indented rows) and identical-content duplicates with `409 ambiguous_row`, refuses writes inside `engine/`, enforces 16 MB output caps, requires the 24-hex `expectedRevision` token (`409 conflict`), and rejects cross-folder tracker symlinks. In `readers.ts`, GFM tracker headers are validated against the engine's recognized required columns and `Object.hasOwn(HEADER_ALIASES, label)`; headers with escaped pipes, missing required columns, or unknown labels mark their rows read-only, and unrelated GFM tables are skipped.
- **Write API (`PATCH /api/applications/detail`):** Added the PATCH route in `arsenal/src/server/applications-routes.ts` (alongside the existing `GET /api/applications/states` route) and wired it in `arsenal/scripts/serve.ts`. PATCH requests are protected by loopback Host check, same-origin `Origin` check, `X-Dashboard: 1` header check, `Sec-Fetch-Site: same-origin` check, `Content-Type: application/json` enforcement (`415`), 16 KB body cap, and strict Zod validation. After a committed change, the server reconciles SQLite and broadcasts an SSE refresh when the workspace snapshot changes.
- **In-panel editor (`arsenal/public/js/pages/applications.js` and `arsenal/public/css/applications.css`):** Added inline Status selector and Notes textarea inside the Applications detail panel with Save and Reset controls, inline error/feedback banners, focus restoration on capability changes, and draft preservation across live SSE refreshes. Caches mounted state options across list and states responses so identical live refreshes do not close an open Status picker, prompts before leaving with unsaved changes (preserving browser history on Back), and blocks discard/navigation while a PATCH save is still in flight. Uses existing semantic theme tokens with zero inline styles or scripts under strict CSP (`default-src 'self'`, `style-src 'self'`).
- **Round 18 hardening:** Row identity for rows with escaped pipes comes from logical cells, so a duplicate tracker number cannot hide when another column comes before `#`. Header detection uses logical cells only, so a five-column summary with an escaped `Status` label is not pulled into the tracker (`SYNC_LOGIC_VERSION` became `v7-cols` in that commit). Recovery retries 5xx failures, concurrent-change conflicts, and wrapped transient filesystem errors, and never moves an unreadable or oversized non-JSON file aside. A notes save on another row is refused while a legacy journal that records only whole-file hashes is pending. Cached ledger events are reused during a ledger read failure only when they came from the same ledger file. The manual recovery message tells the user to compare only ledger rows after the position recorded in each journal. A refused Back or Forward returns to the earlier history entry with `history.go()` instead of pushing a duplicate entry, and accepting the same-page Applications link asks only once.

- **Round 21 hardening:** A permanent filesystem error such as a symlink loop is no longer retried just because its message mentions a write, while a staged temp file that disappears before rename is retried. A legacy journal without a recorded baseline length never treats an older identical ledger event as proof that its append landed. Duplicate counting follows the CLI and includes fenced tracker-shaped rows and indented rows only when their number cell is all digits. An escaped-pipe row whose logical number is invalid is not listed as an application, and a URL read from logical cells is normalized like the engine does. A normal-size non-JSON file that replaced a journal candidate is left alone. A status request on a duplicate row is refused when it would rewrite the Status cell. After a save whose index sync failed, the next unchanged refresh restores the revision. Reset is disabled when the row identity is lost. A refused Back onto an older entry without a stored index restored the address in place instead of stepping farther back (replaced in Round 22). The sync version tag is `v9-cols`, so older indexes rebuild once.

- **Round 22 hardening:** When the ledger path is refused by the confinement check, its earlier source is dropped, so cached events from a previous ledger are not reused after a retarget. An indented row whose number cell is not all digits, such as `3a` or `7x`, is not counted as a duplicate, and a two-cell escaped-pipe fragment is not listed as an application. The default column map ignores indented pipe lines, so a four-space indented header example after the rows cannot change a headerless tracker's columns. A ledger that disappears or becomes non-regular during a verified read is reported as a retryable concurrent change, and the staged tracker temp file is checked inside the guarded commit, so a vanished temp still removes this save's journal. Journal discovery, recovery reads, and the anchored prefix check open files without blocking and without following links. After a save that reached disk but whose index sync failed, a follow-up draft adopts the refreshed revision when the disk row holds that committed edit. A refused navigation returns to the earlier entry with `history.go()`, using the browser's session history position when available, and entries restored by that undo are stamped. A PATCH `not_found` response or a Reload 404 disables Reset, like a background refresh that finds the row gone. A fenced example table can count as a duplicate of a real row, the same way the CLI counts it, which gives that row a `~hash` id and hides its ledger history.

- **Round 23 hardening:** A ledger that was already a directory or pipe stays a permanent error, so only a real change after the first check is retried. A staged tracker temp that vanishes before the commit is reported as a retryable 409 race. Every journal and staged-temp content comparison reads through a non-blocking, no-follow descriptor. An escaped-pipe fragment shorter than the active table width is not listed as an application. A four-space indented header example is ignored even when it comes before a headerless row. Ledger source keys keep their on-disk spelling on Windows, so case-sensitive folders stay distinct. The exact Notes value the writer stores, including a moved legacy status annotation, decides whether a follow-up draft after `sync_failed` adopts the new revision, and untouched draft fields follow the committed values. History entries are stamped and canonicalized only after a navigation is accepted. A save or Reload that confirmed the row is gone keeps Reset disabled even if a stale background refresh returns the old row. The sync version tag is `v11-cols`, so older indexes rebuild once.

- **Round 24 hardening:** A regular ledger that turns into a symlink before the verified read is treated as a concurrent change. Journal and staged-temp content comparisons check that the opened descriptor is the same file the earlier check inspected. An indented code example never starts an unrelated table, so a headerless row right after it stays indexed, and a leading tab after spaces also counts as code indentation. While a `sync_failed` save waits for its refresh, a stale response cannot restore an old revision, and a follow-up Notes edit that would drop a moved legacy annotation shows a conflict instead of adopting silently. Untouched Notes follow the committed text in the editor itself. A clean draft does not clear a confirmed identity loss from a stale background response.

- **Round 25 hardening:** A ledger that was already a dangling link is refused with a permanent error that asks for the link to be repaired, both for status saves and for recovery of a pending journal. A ledger that was a regular file and then disappears, turns into a link, or resolves outside the workspace or through a symlink loop before the verified read finishes is treated as a retryable concurrent change, including when it disappears before the follow-up check. Journal discovery and recovery reads, and the destination byte check before a rename, confirm that the opened file is the same file the earlier check inspected. An indented code example is ignored whether or not it starts with a pipe, and an indented delimiter example never turns the row before it into a table header. The sync version tag is `v12-cols`, so older indexes rebuild once. After a save that reached disk but whose index sync failed, a stale refresh cannot replace the committed values while the draft is clean. A stale background response for a replacement row cannot clear a confirmed identity loss while the draft is clean. When the browser has no Navigation API and a refused Back or Forward lands on an entry without a stored index, the accepted address is restored on that entry with `replaceState`, so the address and the editor stay together without adding a history entry.

- **Round 26 hardening:** Only a tracker header that appears before the first numbered pipe row sets the default column map, so a later reference table with tracker labels in another order cannot swap the Status and Notes columns of a headerless row. After a confirmed identity loss, a stale background response for a replacement row is ignored before it replaces the displayed detail, so a draft typed afterward still counts as unsaved and leaving asks first.

- **macOS CI fix for the Overview browser tests (`arsenal/src/server/watcher.ts`):** The `check (macos-latest)` job failed two Overview browser tests on PR #18, and `main` failed one of them too. The saved traces show why: about 20 ms after the page opened its live event stream, the server sent a `refresh` event even though the test never changed a file. Overview then reloaded. On the first test the screen reader status changed from "Overview loaded" to "Overview updated". On the second test the reload was the second `/api/overview` call, which the test lets succeed, so the error card disappeared before the test or its Retry click could use it. macOS FSEvents can replay file changes made shortly before `fs.watch` started. These tests copy the demo workspace and open the index right before the watcher starts, so the replay reached the browser as a live refresh. The watcher now takes a content fingerprint of every watched file and folder at startup (SHA-256 of file contents, plus folder identity and name spelling). For 10 seconds after startup, measured on a monotonic clock, it fingerprints again after each debounced burst of events and skips the refresh when nothing changed. Every watched file up to 64 MiB is hashed on each of those bursts, so no timestamp precision can hide an edit. A larger file makes that fingerprint incomplete, so the burst refreshes as before. Files are read through a descriptor that refuses symbolic links on macOS and Linux and is checked to be a regular file, with the read capped just above 64 MiB. Folder names use the exact watched spelling, and a case variant is used only when the exact path resolves to the same folder, so a case-sensitive volume never fingerprints a different folder. If any watched path cannot be read, the burst still refreshes, as before. Because another writer could change a file and restore it within the startup window while the index moved on, the watcher reconciles once when the startup window ends if it dropped any burst. That reconcile uses a separate callback, so the server and the browser test fixtures sync again but tell open pages only when the indexed data actually changed. The server also compares the index generation with the last generation it announced to open pages, so if another server sharing the index synced an edit and a later restore, open pages still refresh. Startup records that generation only after recovery and the first index build finish, and a separate flag says when that happened, so a window end during a slow recovery waits instead of reading a value that does not exist yet. If a generation read fails, the server treats the generation as moved and tells open pages to refresh, rather than recording a generation they never heard about, and it keeps retrying an unreadable read that followed a sync with no change. Each decision reads the generation once, and a loud retry that also covers a waiting quiet reconcile sends one refresh, not two. When a loud retry owns the shared retry timer, or a loud event cancels a queued quiet retry, the quiet generation check is marked pending and runs after the loud retry, so it is not lost. The pending check stays set until the generation can be read, because a refresh sent while database reads fail can reach open pages before they can reload. The quiet retry keeps checking until a read succeeds even when its sync changed the index and already sent a refresh. A dropped replay alone therefore never reloads Overview about 11 seconds after startup. After the window every burst refreshes, as before. Real edits, atomic replacements, new or deleted folders, and folders that become unreadable still refresh. Regression tests check that rewriting identical bytes or only touching a timestamp sends no refresh at startup, that real edits, including changing content back, still do, that an unchanged burst refreshes again after the startup window, and that the exact watched folder is fingerprinted when a case variant folder also exists on a case-sensitive disk. The test that expects no startup window reconcile when nothing happened allows that reconcile on macOS, because FSEvents can replay the test folder creation from just before the watch started, and the dropped replay correctly schedules the quiet reconcile.

### Why

Before this change, Applications was read-only in the browser and users had to switch to a terminal or text editor to move a role forward or jot down notes. Editing directly in the detail panel makes the War Room usable every day while keeping the plain Markdown and TSV files as the single source of truth.

### How to explain it in an interview

- "We never treat SQLite as the system of record for edits. Every PATCH acquires the shared CLI tracker lock behind an in-process write queue, writes atomically to `applications.md` (and appends to `status-log.tsv` whenever the canonical status changes on a non-duplicate row), then reconciles SQLite (with retry fallback on transient errors) and broadcasts an SSE refresh when the snapshot changes."
- "To stop cross-site pages from mutating a localhost server, every PATCH must pass five checks before touching disk: loopback Host, matching Origin, `Sec-Fetch-Site`, a custom `X-Dashboard: 1` header, and `Content-Type: application/json`."
- "Optimistic concurrency via a bounded 24-hex `expectedRevision` token bound to stable row identity, status, and notes plus SSE draft preservation mean an external edit on disk never silently overwrites what the user is typing."

## PR 7. Profile tabs

### What changed

- Added a read-only `GET /api/profile` endpoint (`arsenal/src/profile/schema.ts`, `arsenal/src/profile/reader.ts`, `arsenal/src/server/profile-routes.ts`) that reads the workspace's four profile files (`config/profile.yml`, `cv.md`, `modes/_profile.md`, and `modes/_brief.md`), validates the output with Zod, and supports weak ETag conditional requests (`If-None-Match` returning `304 Not Modified`).
- Supported both the compact demo `config/profile.yml` shape and the nested upstream engine schema (`candidate`, `target_roles.archetypes`, `compensation`, `location`, `narrative.proof_points`) while ignoring any secret or password keys and allowlisting only `http://` and `https://` external links.
- Confined every profile file read to the real workspace root by inode/device identity, opened files with `openForRead(..., true)` and regular-file checks, capped YAML at 256 KB, and bounded markdown reads to 256 KB with a clear truncation badge.
- Added `config` to `WATCHED_DIRS` in `arsenal/src/server/watcher.ts` so edits to `config/profile.yml` trigger live SSE refreshes alongside `cv.md` and `modes/`.
- Built the War Room Profile tabs page (`arsenal/public/js/profile-model.js`, `arsenal/public/js/pages/profile.js`, `arsenal/public/css/profile.css`), added **Profile** to the left sidebar and mobile bottom dock, and added sub-tab hash routing (`#profile`, `#profile/cv`, `#profile/narrative`, `#profile/brief`) with ARIA `tablist` keyboard navigation (ArrowLeft, ArrowRight, Home, End).
- Rendered markdown documents strictly through DOM nodes and `textContent` (zero `innerHTML`, zero inline styles) so the strict Content-Security-Policy holds across all six War Room accents.

### Why

Keeping Profile read-only in its own PR lets you inspect every file that drives Career Arsenal's scoring and CV generation in one place, without mixing risky YAML/markdown file writes into the first release of the page. Computing a weak ETag from the deterministic JSON snapshot means live SSE refreshes triggered by unrelated tracker edits return `304 Not Modified` with zero DOM redraws.

### How to explain it in an interview

- **Boundary validation and defense in depth:** `config/profile.yml` and the markdown files come from disk and may be missing, malformed, huge, or symlinked outside the workspace. The reader confines every path by real directory identity, checks the opened file descriptor is a regular file, caps bytes read, parses markdown into typed blocks validated by Zod, and renders only with `textContent`, eliminating XSS even under untrusted workspace files.
- **Accessible client routing without a framework:** The tab bar implements the WAI-ARIA `tablist` pattern with roving `tabIndex` and keyboard navigation, synced with URL hashes (`#profile/cv`) so browser Back/Forward and reloads preserve the active tab.

## PR 8. Interviews

### What was built

This pull request adds the **Interviews** page (`#interviews`) to the War Room shell, backed by a new local SQLite table and Zod-validated API endpoints:

1. **SQLite migration (`arsenal/src/db/migrations/004_interviews.sql`):** Adds a `STRICT` `main.interviews` table with indexes on date/time, linked application id, and outcome. Each interview stores company, role, round, date, optional time and duration, location, optional `https:`-only calendar and meeting links, outcome (`scheduled`, `awaiting_outcome`, `passed`, `rejected`, `cancelled`), optional follow-up date, notes, and timestamps.
2. **Validation and store (`arsenal/src/interviews/schema.ts`, `arsenal/src/interviews/store.ts`):** Validates every field with Zod, verifies real calendar dates (rejecting dates like February 30), enforces `https:`-only links with no embedded credentials, links interviews to tracker applications without fragile foreign keys that would block tracker re-syncs, computes the 14-day rolling calendar using UTC date math so daylight saving changes never shift a day, orders follow-ups with overdue items first, and enforces required integer-version optimistic concurrency (`expectedVersion`) so two open tabs never silently overwrite each other even within the same millisecond.
3. **API routes (`arsenal/src/server/interviews-routes.ts`):** Adds `GET`, `POST`, `PATCH`, and `DELETE` on `/api/interviews`. All write routes require loopback `Host`, same-origin `Origin`, `X-Dashboard: 1`, `Sec-Fetch-Site: same-origin`, `Content-Type: application/json`, zero query parameters, and a 32 KB body cap, and broadcast an SSE refresh to all open browser tabs after each write.
4. **War Room Interviews UI (`arsenal/public/js/interviews-model.js`, `arsenal/public/js/pages/interviews.js`, `arsenal/public/css/interviews.css`):**
   - **Summary tiles:** Upcoming count, Next 7 days count, Next interview highlight, and Awaiting outcome count.
   - **Two-week schedule:** 14-day rolling grid highlighting Today; click any day header to add an interview on that date or any chip to edit it.
   - **Lists:** Upcoming (soonest first), Follow-ups (overdue first), and Past (newest first), with safe external Calendar and Meeting links (`target="_blank" rel="noopener noreferrer"`), links back to `#applications/<id>`, and accessible inline two-step delete confirmation.
   - **Add/Edit dialog:** Native `<dialog>` modal with linked-application auto-fill, round suggestions, inline validation errors, and strict CSP compliance (zero `innerHTML`, zero inline styles, works across all six War Room accents).

### Why this choice over the alternatives

- **SQLite table instead of a flat JSON file:** Unlike `applications.md` (which is owned by the upstream `engine/` CLI), interviews are owned by Career Arsenal itself. Storing them in SQLite gives atomic writes, strict column typing, indexed sorting, and zero partial-write corruption.
- **Soft link to `applications` instead of a hard SQL foreign key:** Because `applications` is rebuilt whenever `applications.md` changes on disk, a hard foreign key would block tracker syncs if a row were renumbered or deleted. Enriching linked applications at read time keeps both features decoupled and safe.
- **Optimistic concurrency (`version` / `expectedVersion`):** Requiring a monotonically increasing integer version on every update and delete prevents stale tabs from silently overwriting newer edits even when two writes happen in the same millisecond, returning a clear `409 Conflict` instead.

### How to explain it in an interview

- "We modeled Interviews in a `STRICT` SQLite migration with Zod validation at the HTTP boundary, real calendar date checks, and `https:`-only URL validation that rejects embedded credentials."
- "We kept `applications` and `interviews` loosely coupled by enriching linked application metadata at query time rather than using a hard foreign key, because the applications table is a rebuildable projection of `applications.md`."
- "Every mutation enforces same-origin, `Sec-Fetch-Site: same-origin`, and a custom `X-Dashboard: 1` header to block CSRF on localhost, uses optimistic concurrency to prevent lost updates across tabs, and pushes an SSE refresh so open views stay in sync."

## PR 9. Job leads

### What was built

This pull request adds the **Job leads** inbox (`#leads`) to the War Room shell, backed by local SQLite tables, Zod-validated API routes, and a three-tab inbox UI with a configurable on-site region filter:

1. **SQLite migration (`arsenal/src/db/migrations/005_job_leads.sql`):** Adds `STRICT` `main.job_leads` and `main.job_leads_settings` tables in `.arsenal/arsenal.db`. Each lead stores kind (`posting`, `linkedin_message`, or `onsite`), company, role, location, region, source, optional `https:`-only link, status (`new`, `reviewing`, `saved`, `applied`, `dismissed`), lane (`career_track`, `off_target`, `unsorted`), remote flag, LinkedIn unread/InMail flags, sender name, local-only message preview, posted date, notes, integer version, and timestamps. `job_leads_settings` stores the user's configurable on-site region label and comma-separated match terms.
2. **Validation and store (`arsenal/src/leads/schema.ts`, `arsenal/src/leads/store.ts`):** Uses strict Zod schemas (`.strict()`) at every boundary, validates real calendar dates and `https:`-only links without embedded credentials, enforces required integer-version optimistic concurrency (`expectedVersion`) on lead updates, quick triage, deletes, and on-site region settings, and implements configurable region matching that avoids false positives on two-letter state codes (requiring uppercase or comma-preceded tokens for two-letter codes).
3. **API routes (`arsenal/src/server/leads-routes.ts`):** Adds `GET`, `POST`, `PATCH`, and `DELETE` on `/api/leads` plus `PUT` on `/api/leads/region`. Every write route enforces loopback `Host`, same-origin `Origin`, `X-Dashboard: 1`, `Sec-Fetch-Site: same-origin`, `Content-Type: application/json`, zero query parameters, and strict body size limits, and broadcasts an SSE refresh to open tabs after each write.
4. **War Room Job leads UI (`arsenal/public/js/leads-model.js`, `arsenal/public/js/pages/leads.js`, `arsenal/public/css/leads.css`):**
   - **Summary KPI tiles:** Postings, LinkedIn messages (unread count), On-site (matching configured region), and Saved to apply.
   - **Three inbox tabs with hash routes:** Postings (`#leads`), LinkedIn messages (`#leads/messages`), and configurable On-site (`#leads/onsite`).
   - **Search, filters, and quick triage:** Live search across eight text fields (company, role, location, region, source, sender, message preview, and notes), lane chips and remote-only toggle on Postings, All/Unread/InMail chips and local privacy notice on LinkedIn messages, configurable region filter and source chips on On-site, plus one-click Save, Mark applied, Dismiss/Restore, Mark read/unread, Edit, and two-step Delete.
   - **Accessible dialogs:** Native `<dialog>` modals for Add/Edit lead and Configure on-site region, with safe backdrop dismissal (requiring mousedown, mouseup, and click outside the dialog bounds) and focus restoration on close. A save response only closes the dialog that started that save, so it never closes a newer dialog or discards its draft.
   - **Keyboard focus on redraw:** Every lead action, link, and filter chip carries a stable `data-focus-id`, so a background live refresh or the Refresh button keeps keyboard focus on the same control. Inline Delete moves focus to Confirm delete, and Cancel returns focus to that lead's Delete button.
   - **Region matching:** Two-letter state codes match when uppercase, including when followed by lowercase words such as "Seattle, WA metro area" or "Seattle WA, hybrid". An uppercase code right after a work mode word and followed by a lowercase word, such as "Remote OR hybrid" or "Remote, OR hybrid", is treated as the English word "or" and does not match, while place names such as "Sweet Home, OR area" still match. A late save response never changes the tab or address after its dialog was dismissed or the page was left.
   - **Backup note:** Like `interviews`, the `job_leads` and `job_leads_settings` tables are owned by the local SQLite database (`.arsenal/arsenal.db`) rather than rebuilt from markdown files. Stop War Room cleanly before copying `.arsenal/arsenal.db` into your backup folder (and include `.arsenal/arsenal.db-wal` and `.arsenal/arsenal.db-shm` if they exist after an unclean exit).

### Why this choice over the alternatives

- **Configurable on-site region in SQLite instead of a hardcoded state:** Any user can set their own city, state, or region keywords from the War Room UI without editing code or YAML files, and leaving the region blank shows all on-site roles.
- **Local-only message storage:** LinkedIn message previews live strictly in local SQLite and are never sent in any outbound network request.
- **Strict optimistic concurrency on quick triage and edits:** Even rapid clicks across two open tabs cannot silently overwrite a lead's status or notes; stale writes return `409 Conflict` and prompt a fresh read.

### How to explain it in an interview

- "We built Job leads as a three-tab local inbox backed by `STRICT` SQLite tables and Zod `.strict()` boundary validation, supporting postings, local-only recruiter messages, and a user-configurable on-site region filter."
- "Our region matcher handles two-letter state codes carefully by requiring uppercase or comma-preceded tokens, preventing false matches on ordinary words like 'or' and 'in'."
- "All write endpoints require loopback host binding, same-origin headers, `Sec-Fetch-Site: same-origin`, `X-Dashboard: 1`, JSON content type, body size caps, and integer-version optimistic concurrency, then push an SSE refresh to keep every open tab synchronized."

## PR 10. Email sweep

### What was built

- Added SQLite migration `arsenal/src/db/migrations/006_email_sweep.sql` with two app-owned `STRICT` tables:
  - `email_sweep_meta`: singleton row storing the last sweep date (`scanned_at`), optional mailbox label counts (`labels_json`), notes, and an optimistic concurrency `version`.
  - `email_sweep_items`: stores action items, replies, application confirmations (with a partial unique index per `app_num`), recruiter outreach, and gig-platform entries, each with its own `version` counter.
- Added strict Zod schemas (`arsenal/src/mail/schema.ts`), SQLite store (`arsenal/src/mail/store.ts`), and local HTTP routes (`arsenal/src/server/mail-routes.ts`) serving `GET/POST/PATCH/DELETE /api/mail` and `PUT /api/mail/meta`.
- Built the War Room **Email sweep** page (`#mail` and `#mail/<tab>`) in `arsenal/public/js/mail-model.js`, `arsenal/public/js/pages/mail.js`, and `arsenal/public/css/mail.css` with 4 KPI tiles, 5 filter tabs (Needs action, Replies, Confirmations, Recruiters, Gig platforms), live search, grouped due-date rows, live tracker confirmation joins, expandable details, quick triage, accessible modals, live SSE refresh with focus preservation, and stacked mobile rows.

- **Live dashboard shell match (sidebar follow-up).** The left rail, top bar, and phone dock now follow the live War Room dashboard. On desktop the rail is 84 px wide and shows only 46 x 46 px icon buttons under a full-width 72 px top bar. Hovering it, or moving keyboard focus into it, opens it to 232 px with icon and label on one line. The phone dock is a sideways scrolling row of 66 x 54 px icon-over-label buttons, and the current page scrolls into view. The menu labels use the live dashboard casing: **War Room** (the Overview page, still at `#overview`), Applications, Interviews, **Email Sweep**, **Job Leads**, Profile, and Settings. The Email Sweep and Job Leads page headings use the same casing. The War Room menu icon is the house outline from the live dashboard. The logo file is unchanged; CSS draws the rounded badge around it. Inactive rail icons stay borderless until hovered or active, the top bar omits a page breadcrumb, the content column uses the full viewport width, KPI cards use neutral borders with Outfit numerals, inactive tabs sit flat inside a single pill bar, table and group headers use sentence case, and long detail cells fold behind a Show more / Show less toggle.

### Data ownership and backup note

Unlike `applications`, which is a rebuildable index of `data/applications.md`, `email_sweep_meta` and `email_sweep_items` live only inside the workspace SQLite database (`.arsenal/arsenal.db`). Stop the server cleanly (so SQLite checkpoints WAL writes) before copying `.arsenal/arsenal.db` into your backup.

### How to explain it in an interview

"I kept the Email sweep log strictly local-first in SQLite with optimistic concurrency (`expectedVersion` returning `409` on stale writes) and strict Zod schemas at every API boundary. The Confirmations tab joins the live `applications` table against logged confirmations in SQLite so missing confirmations surface automatically without touching the markdown tracker."

## PR 11. Action queue

### What was built

- Added SQLite migration `arsenal/src/db/migrations/007_action_queue.sql` with the app-owned `STRICT` table `main.action_queue_items` storing items only the user can unblock (a key, a yes, a login), including optimistic concurrency (`version >= 1`), safe link storage, optional `auto_rule` (`mail-sweep`), and non-destructive completion fields (`status`, `prev_status`, `done_at`, `checked_by`).
- Because the strip sits on every page, every Playwright test server that renders the shell now mounts the Action Queue routes on its workspace database, the same way `arsenal/scripts/serve.ts` does. Without them the strip's `GET /api/action-queue` answered 404, and the browser logged that as a console error.
- On desktop, a long unbroken Added by label now wraps inside its card instead of pushing Check off out of view, and a finished save no longer pulls keyboard focus back if the user moved it to another control while the save was pending.
- If the user moves keyboard focus to another Action Queue control (such as Show more) while a save or its reload is still finishing, or while a save fails, focus now lands back on that control after the redraw instead of falling to the page body. A browser test holds the save and reload requests open to cover this.
- While a save is still pending, a live refresh that redraws the list now puts focus straight back on the Show more button or title link the user moved to. If the user moves focus away and then clicks blank space, the finished save leaves focus where it is. If focus is inside the Add form while the Add saves, focus returns to + Add after the form closes. If the user then clears focus while the save is still pending, a later live refresh leaves focus cleared instead of pulling it back to the list. If the user leaves the Add form and comes back to it while the Add saves, focus still returns to + Add after the form closes. A second browser test covers these cases.
- Added strict Zod schemas (`arsenal/src/action-queue/schema.ts`), SQLite store (`arsenal/src/action-queue/store.ts`), and local HTTP routes (`arsenal/src/server/action-queue-routes.ts`) serving `GET/POST/PATCH/DELETE /api/action-queue` and `POST /api/action-queue/check`. Partial `PATCH` updates preserve omitted fields, and every update, check-off, restore, and delete requires the caller's `version`, and every write enforces same-origin Origin and `X-Dashboard: 1` (with loopback Host enforced by the shared server).
- Integrated the `mail-sweep` auto-close rule directly with `email_sweep_meta.scanned_at`: at read time, an open item with `autoRule: "mail-sweep"` is temporarily hidden while the latest Email Sweep timestamp is between 0 and 72 hours old, and surfaces again with the last run date once stale (manual Check off is what persists a status change).
- Built the persistent War Room **Action Queue** strip (`arsenal/public/js/action-queue-model.js`, `arsenal/public/js/action-queue.js`, `arsenal/public/css/action-queue.css`) mounted above the active view across every page. It expands by default on War Room desktop (> 900px), collapses to a one-line peek strip on other pages and mobile viewports, keeps `+ Add` reachable even on an empty queue, clamps long details in place behind a Show more / Show less toggle with `aria-controls`, preserves keyboard focus across redraws and live refreshes, and moves checked-off items into a collapsed Completed list with Restore (never deleting them).

### Data ownership and backup note

`action_queue_items` is app-owned state stored inside the workspace SQLite database (`.arsenal/arsenal.db`). Stop the server cleanly before copying `.arsenal/arsenal.db` into a backup.

### How to explain it in an interview

"I built the Action Queue as a persistent, non-destructive strip across the whole War Room shell. Checking off an item transitions its status in SQLite with optimistic concurrency instead of deleting it, so Restore is one click away. The mail-sweep auto-close rule filters at read time against the local Email Sweep timestamp (0 to 72 hours) so stale-sweep reminders clear themselves automatically without mutating user-owned rows."

## Polish. Action Queue, Email Sweep, and Overview

### What was built

- Overview numerals now use Outfit, the same face the live War Room uses for its KPI numbers, instead of the monospace face that drew zeros with a dot. The KPI numbers match the live weight (500), slight negative letter spacing, and tabular digits. The sync line, panel counts, tracker numbers, dates, and breakdown stats on Overview also switch to Outfit, because the live War Room draws all of those in Outfit too.
- Action Queue: if an Add fails after the user clicked Hide while it was saving, the strip status line now shows the error, and reopening + Add shows the same error with the draft still filled in.
- Action Queue focus: after Add, then Refresh, then the read-only Title field, then a click on blank space, a successful Add no longer jumps focus to + Add. Clicking blank space straight from the saving Add form behaves the same. During Check off with the Add form open, moving into the form and then to blank space no longer lets a later refresh pull focus back to an old Show more or Show less button. Focus inside the Add form only counts as part of the Add flow while an Add is saving.
- Action Queue collapse: when the window narrows below desktop width and the strip collapses, or when the user clicks Hide, keyboard focus moves to the visible Show all button instead of dropping to the page body.
- Email Sweep Log sweep: more than 20 mailbox labels, or a label name longer than 60 characters, is now refused with a clear message in the dialog. The server rejects the same input with a 400 response instead of silently dropping labels. The limits themselves are unchanged.
- Email Sweep Confirmations: a confirmation saved for a tracker number shared by two applications now shows on both rows, with Edit and Delete, plus the duplicate tracker number note. Mark found and Mark gap stay hidden on shared numbers.
- Email Sweep delete: deleting a row deep in a long list moves keyboard focus to the Delete button of the next row (or the previous row), so the page no longer jumps focus up to Search off screen.
- Review round 1 follow-ups: the Completed summary also moves focus to Show all when the strip collapses; Email Sweep confirmation Edit and Delete buttons get a unique focus key per row, and deleting one of two rows that share a tracker number moves focus to a surviving neighboring row; a label literally named `__proto__` is refused with a message instead of being dropped; the Confirmed by email KPI counts a saved confirmation shown on shared tracker number rows; switching to another window during a save is not treated as a click on blank space.
- Added Vitest and Playwright coverage for each of these fixes. No database changes.

### How to explain it in an interview

"I cleaned up deferred review findings in a small polish pass: saved errors stay visible, keyboard focus follows what the user actually did, and validation tells the user when input is refused instead of quietly dropping it."

## PR 12: Ready to Send (/ready)

### What was added

- **SQLite migration `008_ready_to_send.sql`**: adds five strict tables (`ready_packets`, `ready_sequence`, `ready_decisions`, `ready_approve_all_undo`, and `ready_career_costs`). `ready_sequence` remembers the next automatic row number, so a deleted row number is never handed out again. Keeping user decisions in `ready_decisions` separate from `ready_packets` ensures packet updates never overwrite saved Approve, Skip, or Hold choices.
- **Strict validation and pure domain rules (`arsenal/src/ready/schema.ts`)**: Zod `.strict()` schemas validate every write payload. File references accept only bare PDF or DOCX names with no path separators or parent traversal. Apply links accept only credential-free `https:` URLs. Missing cover letters are flagged automatically, including recruiter-sourced roles. Reply drafts split fill-in blanks (`[TODO: ...]`, `[FILL: ...]`) into highlighted tokens.
- **SQLite store with selective Undo and read-only file fallback (`arsenal/src/ready/store.ts`)**: supports per-card Approve, Skip, Hold, and Clear decisions (storing an explicit `none` row when clearing a card with a default decision), transactional `Approve All` for undecided ready cards only (leaving Skip and Hold untouched), and selective `Undo` that restores only rows still carrying that run's exact stamp so manual edits made afterward are preserved. When `ready_packets` is empty, optional `data/ready-queue.json`, `data/career-costs.json`, `data/tool-health.json`, and `data/recruiters-waiting.json` files under the data root are read safely without ever mutating them.
- **HTTP routes (`arsenal/src/server/ready-routes.ts`, `arsenal/src/server/routes.ts`)**: adds `GET /ready` and `HEAD /ready` serving the shell with strict CSP headers, plus `GET /api/ready`, `POST /api/ready/decision`, `POST /api/ready/approve-all`, `POST /api/ready/approve-all/undo`, `GET /api/ready/approve-all/state`, `POST/DELETE /api/ready/packet`, and `POST/DELETE /api/ready/cost`. Every write requires same-origin and `X-Dashboard: 1`, rejects query parameters, and broadcasts an SSE refresh.
- **Ready to Send page (`arsenal/public/js/pages/ready.js`, `arsenal/public/js/ready-model.js`, `arsenal/public/css/ready.css`)**: adds `Ready to Send` to the navigation rail and mobile dock, supports direct `/ready` and `#ready` navigation, renders the safety banner, KPI summary strip, inline Add packet composer, packet cards with segmented decision buttons, two-click Approve All confirmation with Escape cancel and Undo, held/skipped collapsible section, reply draft card, Career costs summary table, and optional collapsible side blocks.

### Key safety decisions

- **Decisions belong to the packet you reviewed**: each card carries a signature built from its source, packet id, company, role, posting id, apply link, location, and file names. A decision request sends back the packet id and signature of the card on screen. If the row now holds a different packet, the server answers `409` and saves nothing. If the row no longer holds any packet, it answers `404` and saves nothing. The signature is stored as a fixed-length SHA-256 digest, so long links never break decisions. A saved decision only counts while its signature still matches the packet on that row, so a reused row never inherits an older Approve, Skip, or Hold.
- **Approve All skips incomplete packets**: `Approve All` never approves a packet that still needs a cover letter, including a packet whose named cover letter file is missing from `output/`. A missing cover file also shows the cover letter warning on the card, so the badge and `Approve All` agree. The button counts only packets it would approve, and the status line reports both numbers, for example "Approved 2. Skipped 1 that still needs a cover letter." The page also sends the signature of each packet it showed and which of them could be approved, so a packet replaced or newly completed between the two clicks is not approved. The reviewed row list has no fixed 200 row cap; the request body size limit bounds it, and the update runs in one transaction.
- **New packets never hide file queue packets**: automatic row numbers skip every row used by `data/ready-queue.json`, and adding a packet on a row that a file queue packet already uses is refused with `409`.
- **Review-only by construction**: nothing in the Ready to Send store, routes, or UI sends email, submits external forms, or opens outbound network connections.
- **Selective bulk Undo**: `Approve All` stamps every row it changes with a run timestamp and `bulk_tag = 'approve-all'`. `Undo` checks each row against that exact stamp before reverting it, so any card the user manually adjusted after `Approve All` is never clobbered.
- **Strict CSP and DOM safety**: every element is created through DOM APIs and `textContent` with zero `innerHTML` and zero inline styles, using only design tokens from `tokens.css`.

### How it is tested

- `tests/ready-model.test.ts`: pure formatting, decision toggle, Approve All button state machine, and Undo summary messages.
- `tests/ready-store.test.ts`: safe file-name and URL validation, recruiter cover-letter enforcement, reply draft blank splitting, Career Costs math and soonest renewal, transactional Approve All and selective Undo, read-only file fallback, and optimistic version checks on delete.
- `tests/server-ready.test.ts`: `GET /ready` HTML and CSP headers, `no-store` caching, query-string rejection, same-origin and `X-Dashboard: 1` write gates, Zod strict rejection, and full HTTP lifecycle.
- `e2e/ready.spec.ts`: Playwright tests covering direct `/ready` load, empty state, adding a packet, Approve and clear toggles, two-click Approve All confirmation with Escape cancel and selective Undo, recruiter cover-letter warning, Career Costs rendering, mobile 390px zero horizontal overflow, and zero console, page, CSP, or off-host errors.

## PR 13. Documents and packet mirror

### What this change adds

- **Packet mirror backend** (`arsenal/src/documents/schema.ts`, `arsenal/src/documents/artifacts.ts`, `arsenal/src/documents/mirror.ts`): reads `packet_mirror.dir` and `packet_mirror.staging` (default `Not Yet Applied`) from `config/profile.yml`, resolves per-row packet files (tailored CV PDF, cover letter PDF, cover payload JSON, archived JD, evaluation report, and interview prep doc) from `output/`, `jds/`, `reports/`, `interview-prep/`, and `data/pdf-index.tsv`, and mirrors them into per-company folders.
- **Staging, promotion, and byte-identity sync**: roles in the applied family (`Applied`, `Responded`, `Interview`, `Offer`, `Hired`, `Rejected`) sit in `{dir}/{Company}/`, while evaluated roles not yet applied sit under `{dir}/{staging}/{Company}/`. When a role moves into the applied family, `syncPackets` promotes its packet files automatically (and demotes them back if a role moves out). Copies check both file size and SHA-256 digest before overwriting, and sync never deletes user-created files.
- **Documents HTTP routes** (`arsenal/src/server/documents-routes.ts`):
  - `GET /api/documents`: returns the mirror status, counts, and per-row packet cards, or a clean unconfigured state when `packet_mirror.dir` is unset.
  - `POST /api/documents/sync`: runs an idempotent packet sync (same-origin and `X-Dashboard: 1` protected) and broadcasts an SSE refresh when files change.
  - `GET /packet?f=` and `HEAD /packet?f=`: streams allowlisted packet types (`.pdf`, `.json`, `.txt`, `.md`, `.docx`) strictly confined inside the mirror folder, with `X-Content-Type-Options: nosniff`, strict CSP, and `Content-Disposition: attachment` for `.docx`.
  - `POST /api/open-folder` and `POST /api/open-file`: validates the relative path with Zod `.strict()` and `realpath` identity confinement, returns `501` cleanly on Linux and macOS, and on Windows opens the confined path via `execFile` without any shell interpolation.
- **Documents page UI** (`arsenal/public/js/documents-model.js`, `arsenal/public/js/pages/documents.js`, `arsenal/public/css/documents.css`): adds `Documents` to the left rail and mobile bottom dock, renders filter chips (`All`, `Applied`, `Not yet applied`, `Has interview prep`), search, sort (`Most recent activity`, `Company A to Z`), a responsive 3-column card grid (1 column on mobile) with color-coded file links, `Open folder`, `Sync folder`, `Role details`, `Posting`, `Show more` / `Show less`, and clean unconfigured/empty states.

### Security and design guarantees

- **Symlink and junction confinement**: every read, stream, sync, and Explorer open call resolves `realpath` and verifies device/inode containment (`isInsideByIdentity`) inside the configured mirror root, blocking `..` traversal, absolute paths, NUL bytes, and symlinks or Windows junctions pointing outside the mirror folder.
- **No shell injection**: Windows folder and file opens pass the confined path via argv or an environment variable with `shell: false`, never interpolating paths into a command string.
- **No silent file loss**: `syncPackets` is copy/promote/demote only and never removes files it did not mirror.
- **First-sync safety for existing files**: sync records the SHA-256 of each mirrored file in `.packet-mirror-state.json` beside the data root (git-ignored). If a file already sits in the mirror folder but has no saved hash yet, for example on the first sync after an upgrade or a file placed there by hand, sync adopts it only when it is identical to the engine source. If it differs, sync keeps the local copy, reports `CONFLICT (untracked local file differs from source, kept local)`, and returns HTTP 207 so the user can review it.
- **Strict CSP and DOM safety**: every element is created through DOM APIs and `textContent` with zero `innerHTML` and zero inline styles.

### How it is tested

- `tests/documents-model.test.ts`: filter counts, search matching, recent and A-to-Z sorting, compact file filtering, short dates, stage classes, pagination labels, and safe external URL checks.
- `tests/documents-mirror.test.ts`: mirror config parsing, folder sanitization, `?` employer fallback to `Via`, nested bundle `{NNN}-cv.pdf` collision prevention, SHA-256 byte-identity skip, promote/demote without deleting user files, symlink escape rejection, and sibling-role isolation at the same company.
- `tests/server-documents.test.ts`: unconfigured response, `GET`/`HEAD /packet?f=` MIME allowlist, `attachment` header for `.docx`, traversal and symlink blocking, HTML refusal, same-origin and `X-Dashboard: 1` write gates, Zod `.strict()` rejection, `501` on non-Windows, and mocked Windows opener.
- `e2e/documents.spec.ts`: Playwright tests for unconfigured empty state, desktop 1440px grid, filter chips, search, sort, `Show more`/`Show less`, `Role details` navigation, `/packet?f=` streaming, `501` toast on non-Windows, keyboard focus preservation across SSE refresh, mobile 390px single-column zero overflow, and zero CSP or off-host requests.

## PR 14. Answers

### What this change adds

- **Answer Bank database migration** (`arsenal/src/db/migrations/009_answers.sql`): adds `answer_entries` (for saved answers plus agent-logged `needed` and `review` questions with source and where-seen metadata) and `answer_hidden_keys` (for learned form questions the user chooses to hide).
- **Answer Bank core and report harvester** (`arsenal/src/answers/schema.ts`, `arsenal/src/answers/bank.ts`):
  - Defines 30 ordered question topics (with narrow patterns ahead of broad ones) and a plain-word stopword-stripped key so differently worded questions group together.
  - Reads standing screener defaults from `config/profile.yml` without ever guessing missing fields, and always defaults every EEO self-identification topic to `"Prefer not to answer"`.
  - Harvests `## Application Answers` sections from `reports/*.md` using the unmodified `engine/application-answers.mjs` parser, strips bold/underline formatting, counts repeated answers and blanks, and flags mixed answers.
  - Provides `lookupAnswer` with strict precedence: saved answers win first, then standing profile / EEO defaults, while unapproved `review` entries return only as suggestions (`found: false`).
  - Treats "without ... sponsorship" wordings (for example "without requiring any visa sponsorship" or "without employer sponsorship") as work-authorization questions, keeps onboarding "orientation" questions out of the sexual-orientation EEO topic, finds approved answers to non-Latin or stopword-only questions by exact text, and lets a saved answer keep a long harvested question (up to 4,000 characters) so the learned question is marked covered. It leaves a question for you instead of using a standing default when it asks about work authorization in a non-US country, a current or past salary, or a driver's license number or license history.
  - Validates all inputs and responses with Zod `.strict()` schemas.
- **Agent CLI** (`arsenal/scripts/answers.ts`, `npm run answers`): exposes `lookup`, `need`, `learn`, and `list` subcommands backed by the same local SQLite database as the running server.
- **Answers HTTP routes** (`arsenal/src/server/answers-routes.ts`):
  - `GET /api/answers`: returns rules, standing answers, saved/needed/review entries, and harvested learned questions with `Cache-Control: no-store`.
  - `POST /api/answers`: enforces same-origin, `X-Dashboard: 1`, and `application/json`; accepts only `save`, `delete`, and `hide` actions; broadcasts an SSE refresh on writes.
- **Answers page UI** (`arsenal/public/js/answers-model.js`, `arsenal/public/js/pages/answers.js`, `arsenal/public/css/answers.css`):
  - Adds `Answers` to the left rail and mobile bottom dock with a live count badge for open `Needs your answer` items.
  - Renders the 4-tile KPI strip, `Needs your answer` queue (Save / Approve / Dismiss), two-column `Your answers` CRUD panel + `What the agent can and can't do` rules panel, 6-card `About the EEO questions` plain-English guide, `From your profile` standing table, and `Learned from your applications` table with `No answer yet` / `All` filter, `Save an answer` prefill, and `Hide`.
  - Preserves unsaved form drafts and active input focus across live SSE refreshes.
  - Shows a multi-line answer in a textarea in `Needs your answer` and `Your answers`, so approving or updating it keeps the line breaks. Single-line answers keep the original text input.
  - Uses strict DOM APIs and CSS classes only, with zero `innerHTML` and zero inline styles.

### How it is tested

- `tests/answers-bank.test.ts`: topic grouping, EEO always-decline rule, never-guessing unknown profile fields, report harvesting and blank counting, `need` / `learn` deduplication, `lookupAnswer` precedence, hide/delete, and strict Zod schema checks.
- `tests/answers-model.test.ts`: pure date formatting, seen-where summaries, learned filtering, KPI counts, and static EEO guide data.
- `tests/server-answers.test.ts`: `GET /api/answers`, `POST /api/answers` security gates (same-origin, `X-Dashboard: 1`, `Content-Type`), save/update/delete/hide lifecycle, 404 handling, and SSE refresh broadcasts.
- `e2e/answers.spec.ts`: Playwright browser verification of the full Answers workflow (nav badge, rules, EEO guide, standing answers, Save/Approve in Needs your answer, learned prefill/add/update/delete/hide, `All` toggle, and zero CSP violations).

## PR 15. Learn

### What this change adds

- **Learn database migration** (`arsenal/src/db/migrations/010_learn.sql`): adds `learn_topics` (user learning paths with ordering), `learn_steps` (checkable steps linked to a topic with `https://` URLs, allowed kinds, and completion dates), `learn_cert_statuses` (user status per certification), and `learn_awesome_cache` (weekly cached copy of the `sindresorhus/awesome` index).
- **Learn core modules** (`arsenal/src/learn/schema.ts`, `arsenal/src/learn/gaps.ts`, `arsenal/src/learn/awesome.ts`, `arsenal/src/learn/store.ts`):
  - Validates every API action, file input, and response payload with Zod `.strict()` schemas.
  - Enforces `https://`-only URLs across learning steps, certification links, and awesome-list entries, rejecting `http:`, `javascript:`, `data:`, and `ftp:` links.
  - Extracts skill gaps directly from confined evaluation reports under `reports/*.md` (supporting both Machine Summary YAML blocks and markdown Gaps sections), filters out skills already listed in `cv.md` or `config/profile.yml`, and caches results by file modification times.
  - Reads optional `data/certifications.json` and `data/study-plan.json` safely inside `dataRoot`, and imports legacy `data/learning-path.json` once when the SQLite Learn tables start empty.
  - Caches the `sindresorhus/awesome` README parse in SQLite for 7 days and falls back gracefully to the stale copy or a clear message when offline.
- **Agent CLI** (`arsenal/scripts/learn.ts`, `npm run learn`): exposes `set-path --topic <id> --file <steps.json>` and `list` subcommands backed by the same local SQLite database as the running server.
- **Learn HTTP routes** (`arsenal/src/server/learn-routes.ts`):
  - `GET /api/learn`: returns learning paths, next undone step, skill gaps, certifications with statuses, and optional study block with `Cache-Control: no-store`.
  - `POST /api/learn`: enforces same-origin, `X-Dashboard: 1`, and `application/json`; accepts `addTopic`, `removeTopic`, `toggleStep`, `certStatus`, and `setPath`; broadcasts an SSE refresh on writes.
  - `GET /api/learn/index`: returns the cached or refreshed `sindresorhus/awesome` index.
- **Learn page UI** (`arsenal/public/js/learn-model.js`, `arsenal/public/js/pages/learn.js`, `arsenal/public/css/learn.css`):
  - Adds `Learn` to the left rail and mobile bottom dock right after `Answers`.
  - Renders the `Up next` banner (with optional study window and `Mark done` button), two-column `Learning paths` accordion + `Skill gaps in your postings` panel, `Certifications` shortlist with `All` / `Free and low cost` / `Proctored exams` pill filter and status selectors, and searchable `Awesome lists` grid.
  - Preserves unsaved topic drafts, search queries, open topic state, and active input focus across live SSE refreshes.
  - Uses strict DOM APIs and CSS classes only, with zero `innerHTML` and zero inline styles.

### How it is tested

- `tests/learn-store.test.ts`: awesome markdown parser, `https://` URL sanitizer, step cleaning, topic/step/cert CRUD, legacy JSON import, skill-gap extraction from reports minus CV/profile skills, weekly awesome-index cache and offline fallback.
- `tests/learn-model.test.ts`: pure time/date formatting, certification filtering, awesome-list word search, default open topic selection, and external URL safety checks.
- `tests/server-learn.test.ts`: `GET /api/learn`, `GET /api/learn/index`, `POST /api/learn` security gates (same-origin, `X-Dashboard: 1`, `Content-Type`), full topic/step/cert/setPath lifecycle, error codes, and SSE refresh broadcasts.
- `e2e/learn.spec.ts`: Playwright browser verification of the full Learn workflow (Up next banner, accordion toggle, step checkbox, add/remove topic, Start a path from skill gap, certification filter pills + status save, awesome-list search, empty state, mobile layout, and zero CSP violations).

### Round 3 review fixes

- **Skill gaps from prose reports** (`arsenal/src/learn/gaps.ts`): evaluation reports often write gaps as sentences, for example "LLM serving at scale (vLLM / TGI) is not on the CV", and list Gaps entries as bold lead-in paragraphs. Gap text is now scanned with the unmodified engine skill vocabulary (`engine/skill-extract.mjs`, the same vocabulary the live dashboard gets through the engine upskill analyzer), bold Gaps lead-ins are read, trailing sentence punctuation is stripped, "Interview risk" and "Mitigation" notes are skipped, and semicolon clauses such as "New platform team; charter may shift" are not treated as skills. Short labels that name no vocabulary skill, such as "Primavera P6" or "CSS", are kept as written.
- **Legacy steps without an id** (`arsenal/src/learn/store.ts`): a legacy step with no `id` now looks up its done date by its original position in the legacy array, so an earlier skipped step with an empty title cannot shift another step's completion date onto it.
- Regression tests for both fixes are in `tests/learn-store.test.ts`.

## PR 16. Platforms and websites

Adds the **Platforms** and **Powerful Websites** pages (modules M17 and M18 in the feature inventory). Platforms tracks curated AI-training gig platforms, local and freelance gig sites, personal status per card, rating and filter chips, and recent Craigslist rows from the scan history. Powerful Websites serves a searchable, category-filtered job-search directory with clean JSON, CSV, and Excel (.xlsx) downloads and a zero-dependency TypeScript directory builder.

### What was built

- **Migration `011_platforms.sql`** (`arsenal/src/db/migrations/011_platforms.sql`): adds the `platform_statuses` table (`id`, `status`, `updated_at`) for local SQLite persistence of personal platform statuses.
- **Platforms store and schema** (`arsenal/src/platforms/schema.ts`, `arsenal/src/platforms/store.ts`):
  - Strict Zod (`.strict()`) schemas for platform cards, guide metadata, Craigslist rows, responses, and status updates.
  - Descriptor-verified confined file reads (`realpath` + `O_NOFOLLOW` + `fstat` identity check + byte caps) for `data/gig-platforms.json`, `data/gig-status.json`, and `data/scan-history.tsv`.
  - Pure `craigslistRows()` parser returning recent `https://` `craigslist.org` rows, deduplicated per URL and sorted newest first.
  - One-time legacy import of `data/gig-status.json` into SQLite, plus atomic write-back on status updates.
  - Strict `https://` URL sanitization on every card link, search link, and source link.
- **Websites directory builder and pure-TS Excel writer** (`arsenal/src/websites/schema.ts`, `arsenal/src/websites/builder.ts`, `arsenal/src/websites/xlsx.ts`, `arsenal/scripts/websites-import.ts`):
  - Zero-dependency OpenXML (`.xlsx`) workbook generator using `node:zlib` that writes an anonymous workbook (blank creator and modifier fields) with an `All Websites` sheet plus one sheet per category, styled header row, frozen panes, auto-filter, column widths, wrapped cells, and external `https://` hyperlinks.
  - Pure TypeScript builder (`npm run websites:import`) supporting `--sample`, `--input <rows.json>`, and Google Sheets `--values` + `--links` exports. Strips tracking/affiliate query parameters, drops private owner links (personal Google Docs/Sheets, Dropbox home, employer logins, loopback hosts), applies Chicago-style Title Case, and neutralizes CSV formula prefixes.
- **API and download routes** (`arsenal/src/server/platforms-routes.ts`, `arsenal/src/server/websites-routes.ts`, `arsenal/src/server/routes.ts`, `arsenal/scripts/serve.ts`):
  - `GET /api/platforms` and `POST /api/platforms` (enforcing same-origin, `X-Dashboard: 1`, `Content-Type: application/json`, no query params, strict Zod validation, and SSE refresh broadcast).
  - `GET /api/websites`, `GET /download/websites.csv`, and `GET /download/websites.xlsx` with confined reads, `Cache-Control: no-store`, `X-Content-Type-Options: nosniff`, and `Content-Disposition: attachment` filenames.
- **War Room UI** (`arsenal/public/js/platforms-model.js`, `arsenal/public/js/pages/platforms.js`, `arsenal/public/css/platforms.css`, `arsenal/public/js/websites-model.js`, `arsenal/public/js/pages/websites.js`, `arsenal/public/css/websites.css`, `nav.js`, `icons.js`, `app.js`, `index.html`):
  - Adds **Platforms** and **Websites** to the navigation rail right after **Learn**.
  - Built strictly with DOM APIs and CSS classes (zero `innerHTML`, zero inline styles).
  - Preserves search input focus while filtering websites and restores select/chip focus on platform status or filter changes.

### How it is tested

- `tests/platforms-model.test.ts` and `tests/platforms-store.test.ts`: rating chips, filter chips, Craigslist TSV parsing, status validation, SQLite + file persistence, legacy import, URL sanitization, and symlink confinement.
- `tests/websites-model.test.ts` and `tests/websites-builder.test.ts`: Title Case matrix, tracking-parameter stripping, private-link filtering, CSV formula-prefix neutralization, Google Sheets export importer, and golden `.xlsx` ZIP/OOXML structure checks on the neutral sample.
- `tests/server-platforms.test.ts` and `tests/server-websites.test.ts`: API security gates, status persistence, CSV/XLSX download headers and magic bytes, 404 empty states, and symlink blocking.
- `e2e/platforms.spec.ts` and `e2e/websites.spec.ts`: Playwright desktop and mobile tests covering filter chips, status persistence across reload, Craigslist feed, category chips, search focus preservation, CSV/XLSX downloads, empty states, and zero CSP violations.

### Codex review fixes

- **Legacy status import** (`arsenal/src/platforms/store.ts`): a missing, unreadable, oversized, or malformed `data/gig-status.json` no longer marks the one-time import complete. The marker is written only after a successful parse, or when SQLite already holds statuses, and eligibility is rechecked inside the `BEGIN IMMEDIATE` transaction. While the import is still pending and a legacy file exists, status saves skip the mirror write so the recoverable file is never overwritten.
- **Craigslist rows**: `first_seen` values may be `YYYY-MM-DD` or ISO timestamps, headerless scanner files fall back to the scanner column order, and duplicate URLs keep the newest occurrence.
- **Sheets import** (`arsenal/src/websites/builder.ts`): both export shapes are validated with Zod, rows are paired with link rows by their original index before blank rows are skipped, fallback URLs that already include `https://` are not prefixed again, and an import that produces no rows is rejected. `npm run websites:import` refuses to write an empty directory unless `--allow-empty` is passed.
- **Directory publication**: the JSON, CSV, and XLSX files are staged first, checked against the server size limits (8 MB JSON, 16 MB downloads), and published together. If any rename fails, for example a workbook locked on Windows, the earlier outputs are restored from backups.
- **Status save and focus** (`arsenal/public/js/pages/platforms.js`): a successful save applies the POST response locally before reloading, so a failed reload never leaves a stale or disabled select. Pending saves are tracked per platform id and re-enabled in `finally`. Refreshes restore focus to links as well as selects and filter chips, and a delayed save does not steal focus from a control the user moved to.
- **Websites focus** (`arsenal/public/js/pages/websites.js`): live refreshes restore focus to a result link or the Show More button.
- **Small fixes**: migration `011_platforms.sql` adds `STRICT` and length checks, confinement checks use `path.relative` so drive and UNC roots work, `Unreachable` gets the warning chip, and the Craigslist grid uses `minmax(min(100%, 300px), 1fr)` on narrow screens.

### Second Codex and Claude Code review fixes

- **Legacy status import** (`arsenal/src/platforms/store.ts`): the legacy file is read before anything marks the import complete. While it exists but cannot be read or parsed, the import stays pending and mirroring stays blocked, even after statuses were saved. Once repaired, legacy records merge with `INSERT OR IGNORE`, so newer SQLite statuses win.
- **Sheets import**: a header row (`Category`, `Website`, ...) is skipped, and cells that are not text, numbers, or booleans are rejected.
- **Directory publication**: backups whose restore fails are kept, and the error names those recovery copies.
- **Craigslist rows**: duplicates are compared by the full `first_seen` value, so a later same-day timestamp wins.
- **Duplicate platform ids**: only the first card for each id is shown.
- **Focus**: after a save, the status select is re-enabled and then refocused. Website result links are restored by category, name, and URL instead of row index.
- **Private-link filter**: also drops Dropbox share links and `dropboxusercontent.com`, `drive.google.com/uc`, `docs.google.com/a/<domain>/...`, shared Google Photos albums, single-label local hosts, and `100.64.0.0/10`.
- Migration `011_platforms.sql`: its text at HEAD matches `1bfe867` and the version on PR #32 (`2ecb62a`), which added the status `CHECK`. It differs from the first branch commit `a4876f8` (no status `CHECK`) and from the local preview `be1ce39` (which briefly made it `STRICT` with length checks). It is not `STRICT`. Only a local database created from one of those preview commits would refuse to open, and deleting that local preview database fixes it. PR #32 is not merged, so `main` has no migration 011 yet.

### Sixth review round fixes

- **Private links in every text field** (`arsenal/src/websites/builder.ts`, `arsenal/src/server/websites-routes.ts`): `name`, `category`, `status`, and `checked` are scrubbed the same way as `notes` and `does`, both when the directory is built and when it is read. The category list is rebuilt from the scrubbed rows. Scheme-relative links (`//host/path`) are checked as https links too. Normal names, categories, statuses, and dates are unchanged.
- **Mirror fingerprint first** (`arsenal/src/platforms/store.ts`): while the legacy import is pending, the SHA-256 of the new mirror is saved before the mirror is renamed into place, and the previous fingerprint is kept until the rename succeeds. If the fingerprint cannot be saved, no mirror is written. Whichever generated mirror is on disk is recognized, so it is never imported as legacy input.
- **JSON published last** (`arsenal/src/websites/builder.ts`): CSV and XLSX are renamed into place first and the JSON last. Readers rebuild downloads from the JSON, so they keep seeing the previous directory until the JSON changes, and a failure before that point rolls the downloads back. A regression test fails the JSON rename on purpose and checks the real rollback.
- **Craigslist order** (`arsenal/src/platforms/store.ts`): rows are sorted by full timestamp (or by date when no time is present) before the 30-row cap, so a newer same-day listing is not dropped.

### Fourth review round fixes

- **Legacy envelope** (`arsenal/src/platforms/store.ts`): a legacy status file without a `status` object counts as invalid and is preserved. A missing legacy file no longer completes the import, so a file moved away during a repair and put back later is still merged, without replacing newer SQLite statuses.
- **Links inside text** (`arsenal/src/websites/builder.ts`, `arsenal/src/server/websites-routes.ts`): URLs written inside `notes` and `does` are scrubbed when the directory is built and again when it is read. Private links become `[private link removed]`, and other links are reduced to clean https links.
- **Private-link filter**: also drops `drive.usercontent.google.com`, `drive.google.com/a/<domain>/...`, `docs.google.com/uc` and `/open`, Dropbox Paper, MEGA, and WeTransfer links.
- **Small fixes**: "Not Reachable" gets the warning chip, and platform link focus identity includes the owning element type.
- **Publication** (`arsenal/src/websites/builder.ts`): `writeWebsitesDirectory` holds an exclusive lock file (`.websites-directory.publish.lock`) in the data folder while it publishes, so two imports cannot interleave their renames. A lock left by a crashed import is removed after five minutes, and a waiting import gives up after 30 seconds with a clear error. If rollback cannot delete a newly published file on a first import, the error now says the directory may be partial.
- **Sheets alignment** (`arsenal/src/websites/builder.ts`): when the exports say where they start (the `range` of the values export and `startRow`/`startColumn` of the links export), the import refuses if they start at different cells. A values export with `majorDimension` other than `ROWS` is refused.

### Fifth review round fixes

- **Legacy repair** (`arsenal/src/platforms/store.ts`): when the legacy file is away and a status is saved, the app writes a mirror and records its SHA-256 in `meta`. A mirror that matches that hash is never imported as legacy input, so the import stays pending and the original file is still merged when it is restored. The generated mirror may be refreshed, but a real pending legacy file is still never overwritten.
- **Bare links in text** (`arsenal/src/websites/builder.ts`): private links written without `https://` (such as `docs.google.com/document/d/...`) inside `notes` and `does` are removed too. `docs.google.com/a/<domain>/uc` and `/open` are now private.
- **Downloads** (`arsenal/src/server/websites-routes.ts`): CSV and XLSX downloads are rebuilt from the sanitized directory JSON, so files written by an older build cannot serve private links.
- **Publish lock**: a stale lock that cannot be deleted (for example a Windows sharing violation) no longer spins; the wait still ends at the 30 second deadline.
- **Sheets tabs**: when both exports name their sheet, exports from different sheets are refused.
- **Craigslist**: rows are identified by their validated `craigslist.org` host, so listings whose company column holds the employer name are kept.

### Third review round fixes

- **Legacy entries** (`arsenal/src/platforms/store.ts`): a legacy status file with any malformed entry (wrong shape, invalid id, or unknown status) counts as invalid, so it is preserved instead of being partly imported and later overwritten.
- **Cleared statuses**: clearing a status while the legacy import is pending is remembered in `meta`, so repairing the legacy file later does not bring the cleared status back.
- **Catalog**: a `gig-platforms.json` containing JSON `null` returns an empty catalog instead of throwing.
- **Craigslist duplicates**: compared by parsed instant, and a later line wins ties.
- **Clean links** (`arsenal/src/websites/builder.ts`): URLs with embedded credentials are dropped, and sensitive query parameters such as `token`, `api_key`, `sig`, `auth`, `session`, and `invite` are stripped.
- **Private-link filter**: trailing-dot hosts are normalized, and Dropbox `dl.` links, `docs.google.com/file` and `/drawings`, `share.icloud.com`, `notion.com` non-root paths, IPv6 link-local `fe80::/10`, and `64:ff9b::` are dropped.
- **Focus** (`arsenal/public/js/pages/platforms.js`): only the most recent save may restore focus to its select, and focused links are restored by platform id and link role, preferring visible links.

## PR 17. Targeting

Adds the **Targeting** page (`#targeting`, inventory module M19) so you can inspect, edit, snapshot, switch, and reset the three files that control what the scanner hunts for and how postings are triaged (`modes/_profile.md`, `modes/_brief.md`, and `portals.yml`), plus a read-only view of how postings are graded.

### What it builds

- **Preset store and parameter summary** (`arsenal/src/targeting/presets.ts`, `arsenal/src/targeting/schema.ts`): snapshots the three allow-listed files byte-for-byte into `data/presets/<slug>/` with a `presets.json` manifest and switch history. Switching presets always snapshots the currently active preset first so live edits are never lost. Resetting re-applies the active preset's saved files. Every read and write checks realpath confinement inside `dataRoot`, refuses symlinks on any path segment, serializes mutations per workspace with an async mutex, and writes files atomically via temp file plus rename. Reads the read-only parameter summary (`target_roles`, compensation target, location, enabled search queries, and enabled company boards) from `config/profile.yml` and `portals.yml`.
- **Read-only grading rules** (`arsenal/src/targeting/rules.ts`): parses the active `modes/_brief.md` scoring sections (`Target Archetypes`, `Comp Strategy`, `Location Scoring`, `Hard DQ`, `Quick Scoring Guide`, `Soft Red Flags`, `Priority Override`), extracts search profiles from `config/search-profiles.yml`, and lists the three clean AI sort lanes (`career_track`, `off_target`, `unsorted`). Any excluded section or profile is omitted.
- **HTTP routes** (`arsenal/src/server/targeting-routes.ts`, wired in `arsenal/src/server/routes.ts` and `arsenal/scripts/serve.ts`): `GET /api/presets`, `GET /api/presets/file?name=...`, `POST /api/presets/file` (enforcing the 500 KB UTF-8 cap), `POST /api/presets/save`, `POST /api/presets/switch`, `POST /api/presets/reset`, and `GET /api/targeting-rules`. All POST routes enforce loopback origin, `X-Dashboard: 1`, `Content-Type: application/json`, strict Zod schemas, `Cache-Control: no-store`, and broadcast live SSE refreshes. `portals.yml` is also added to `WATCHED_FILES` in `arsenal/src/server/watcher.ts`.
- **Targeting UI** (`arsenal/public/js/targeting-model.js`, `arsenal/public/js/pages/targeting.js`, `arsenal/public/css/targeting.css`): built with pure DOM APIs and `textContent` (zero `innerHTML`, zero inline styles, strict CSP). Includes the active preset and parameter summary card, presets list with save/switch/reset and switch history, search queries chip panel, a safe parameter file editor backed by `createParamsEditor` (unsaved-edit confirm on file switch and page navigation, plus a failed-load guard that disables Save when a file fails to load), and the read-only grading rules panels.
- **Review hardening (Round 2 and Round 3)**: preset save, switch, and reset write a recovery journal (`data/presets/.targeting-tx.json`) before changing files, roll back in reverse order on failure, and raise `rollback_failed` if rollback cannot finish; any later targeting read or change retries recovery first. An in-process mutex plus a cross-process directory lock in the OS temp folder serialize targeting reads and changes, and `GET /api/profile` shares that lock. Manifests are validated strictly (`manifest_corrupt` on any malformed entry, files list, active reference, or history entry). Recorded `files[]` presence is authoritative on restore, legacy presets without it never delete live files, unknown or inherited slugs such as `constructor` return 404, and switching with no active preset while live files exist returns 409. The editor sends the active preset and file revision it loaded, and a stale save returns 409 `preset_changed` or `file_changed` while keeping the draft. Mutations are refused with 403 `protected_path` when the workspace is the `engine/` folder. Invalid YAML is reported as 422 `yaml_invalid`, and load errors show the server's message.
- **Review hardening (Round 4)**: reset, switch, and overwrite saves from the page send the active preset the page is showing, and the server returns 409 `preset_changed` if it no longer matches, so a stale tab cannot reset or overwrite another preset's files. The editor commits its loaded text and its active-preset and revision baseline together, only for the newest load. Switch, reset, and save capture one live-file baseline and abort with 409 `live_files_changed` if the files change before writing. Recovery journals are validated (canonical base64, size limits, unique allowed paths) and invalid journals are kept with `rollback_failed`. Recovery never writes inside `engine/`. The cross-process lock lives under `~/.arsenal-locks/`, so processes with different temp folders still share it. A manifest without a `presets` map is `manifest_corrupt`. Switch targets must be canonical slugs, and Windows reserved names are rejected. If a summary YAML file is invalid, `GET /api/presets` still returns the preset list with `params: null` and a `paramsError` message, so switch and reset stay available.
- **Review hardening (Round 5)**: the manifest keeps a generation counter that increases on every switch and reset, and editor saves send the generation they loaded, so a stale draft is refused even when two presets hold identical files. Save, switch, and reset requests carry the live-file revision the page showed, captured before any confirmation or awaited save, so reset never discards edits saved from another tab and a stale overwrite cannot snapshot another preset. Recovery journals (version 2) record the revision each transaction intended to leave, are marked committed before removal, and recovery restores a file only when it still holds the transaction output; files edited outside the app are kept and the journal stays with `rollback_failed`. Journal paths are validated as exact component arrays, and every target is checked before recovery writes anything. Summary read errors of any kind return `params: null` with `paramsError`, and italic excluded headings are hidden.
- **Review hardening (Round 6)**: if an outside edit aborts a switch, reset, or save partway, only the paths the transaction wrote or tried to change are rolled back, so the request returns 409 `live_files_changed` and removes its journal instead of locking the workspace. Every destination, including snapshots and the manifest, is re-read right before it changes. Overwrite confirmations send the destination snapshot revision shown when the name collision was reported, and a changed destination returns 409 `preset_changed`. Reset, switch, and save use the live-file revision returned with the editor load or this tab's own file save, not the revision from background refreshes, and a preset save after "Save file first" uses the revision after that save. If the live files cannot be read, `GET /api/presets` still lists presets with `liveRevision: null` and a `paramsError`. A committed journal that cannot be removed no longer blocks later reads. Emphasis stripping for excluded headings no longer changes displayed rule text.
- **Review hardening (Round 7)**: the Targeting page tracks a separate reviewed live-file revision that background SSE refreshes and ordinary file-tab switches never advance, and `POST /api/presets/file` validates all live files before writing and returns `previousLiveRevision` so saving one file never silently adopts another tab's unseen edits to a sibling file as the baseline for Reset, Switch, or Save preset. Preset buttons also lock immediately when a parameter file load begins.
- **Display polish (owner review)**: the Presets list shows `Saved Dec 22` style dates, the save button and the editor helper text read `Save Current as Preset`, Titles and Never chips capitalize lowercase keywords for display only (`formatChipLabel` keeps acronyms and mixed case such as SRE, DevOps, iOS, SaaS), and the AI sort lanes read `Career Track` and `Off Target`. Sizes and spacing now follow the live dashboard Targeting CSS: 32 px page title (26 px on phones), 13.5 px subtitle up to 760 px wide, 11.5 px uppercase sans card labels, 20 px active preset name, 13 px summary rows with right-aligned values, 6 px radius chips, 34 px preset input, accent reset link, and the parameter editor file tabs sit flat and borderless inside one outer pill bar.
- **Copy and capitalization sweep**: the parameter editor file tabs read `Profile`, `Triage Brief`, and `Portals`, with no file names or underscores in the tab labels. The real paths (`modes/_profile.md`, `modes/_brief.md`, `portals.yml`) stay unchanged on disk because the engine reads those exact names, and they still appear in the small monospace footer under the editor. Headings, buttons, and row labels use Title Case (`Parameter Editor`, `How Postings Are Graded`, `Save File`, `Reload File`, `Switch to This`, `Reset Live Files to Active Preset`, `Comp Target`, `Active Search Queries`, `Active Company Boards`), the search queries card reads `ACTIVE SEARCH QUERIES`, the preset name placeholder reads `New preset name`, and editor messages and empty states name files by their friendly labels. Saved dates from full timestamps use the local time zone, while bare dates stay as written. Chip labels keep small connecting words lowercase inside a phrase and format common tech names such as Node.js, GitHub, and CI/CD. Long toast messages wrap on narrow screens.
- **Copy fixes after review (round 11 follow-up)**: search profile empty state no longer points at the Profile file, because search profiles come from the workspace search profile settings. Server messages shown on the page replace file paths with friendly names as whole phrases, so recovery messages still read correctly and still name the recovery file path when the user must inspect it. Chip labels handle "Head of IT", slash pairs with punctuation, comma lists, hyphenated small words, and more acronyms such as NLP, B2B, and .NET. Unnamed search queries show their search text exactly as written.
- **Copy and safety fixes after review (round 13 follow-up)**: server messages now use friendly file names directly, so cleaned messages read as full sentences, and recovery messages call the kept file the recovery file while still showing its path. Chip labels case each slash part on its own, read IT as the acronym in titles such as Senior IT Manager while keeping Ship It, keep thousands separators such as $100,000, lowercase more small words such as from and via, and keep dotted names such as Node.js in profile ids. The overwrite confirmation names the existing preset that would be replaced, failed saves and preset saves also show their error beside the editor or preset form, switch buttons name their preset for screen readers, and long keyword lists and rule sections use Show more and Show less. The grading view is headed Current Triage Brief, joins wrapped paragraph lines, and shows engine template wording without internal identifiers or file paths. Unnamed search queries show their query text exactly as written. On the server, the editor reads content and revisions from one captured baseline, overwrites plan from the snapshot bytes that passed the overwrite check, HTTP overwrites must include the reviewed revision, unlisted snapshot folders can be overwritten after confirmation, replaced files keep their permission bits, and files that are not valid UTF-8 are refused instead of being rewritten.
- **Copy and safety fixes after review (round 14 follow-up)**: overwrite checks, the parsed preset list, and the write plan now use the same captured snapshot and manifest bytes for save, switch, and reset, so an outside edit made after the check is refused instead of overwritten. A name collision returns the destination snapshot revision, including snapshot folders that are not in the preset list, and the page sends that exact revision when the overwrite is confirmed. The editor re-reads the destination file right before replacing it. The preset list is decoded as strict UTF-8. Inline errors clear when a file loads or a preset name is edited, and preset errors clear after a successful switch or reset. Switching presets asks for confirmation that explains the current files are saved to the active preset first. The Active Preset card notes that compensation, location, queries, boards, and roles come from workspace settings and apply across presets. Preset actions stay disabled until the page has loaded the files it reviews. Chip labels handle more acronyms, Title Case connecting words, plus and ampersand separators, and prefixes such as `STEM:`. Grading rules keep every table column, start new rules after nested headings, keep ordinary headings such as Stack requirements, and show the template threshold sentence cleanly. AI sort lanes use the Job Leads vocabulary in Title Case: Career Track, Off-Target, and Not Sorted. Error text uses a red that is distinct from every accent, and warning badges use a lighter yellow than the amber accent. Impossible dates are shown as written.
- **Copy, chip, and overwrite fixes after review (round 15 follow-up)**: the Active Preset card note now says that compensation, location, and target roles come from the workspace profile and stay the same for every preset, while search queries and company boards come from the Portals file, which is saved with each preset. The note sits below the summary rows with a clear gap. The switch confirmation names the active preset that receives the current files, and when no preset is active it says the current files will not be saved and points to `Save Current as Preset`. An unlisted preset folder that holds only non-preset files, such as `notes.txt`, can be replaced after the overwrite is confirmed, because the collision check and the confirmation check now compute the same revision. A failed preset save shows its inline error only while the name field still holds the submitted name, and a `Showing the last loaded version` warning clears once that data loads again. Error toasts start with `Error:` so they stay distinct from success toasts in every accent, and the preset name error has space above it. Chip labels read `REST API`, keep `Stem Cell Scientist` and `Work with Us` as ordinary words, uppercase common acronyms such as PMP, OSHA, HVAC, MEP, BIM, LEED, PhD, MBA, CPA, and RN, restore `GitHub` from `Github`, strip only `word:` and `stem:` matching prefixes so `Remote: Senior PM` keeps its first word, lowercase connecting words inside slash and hyphen compounds, skip chips with no letters or digits, and keep `.NET` in profile ids. Grading rule tables drop a leading row number and read `Platform Engineer: Cloud reliability - ...`, keep ordinary nested headings such as `Remote roles` as their own line, keep escaped pipes inside a cell, and use plain words for template shorthand (`Compensation Strategy`, `Hard Disqualification`, `compensation`, `certification`). A parenthesized threshold reference keeps its closing parenthesis. Lane descriptions use `deal breaker` and plain wording. The Search Profiles helper says the profiles list the titles and companies shown below.

- **Copy and display fixes after review (round 16 follow-up)**: when no preset is active, the switch confirmation says to save any current targeting files first with `Save Current as Preset`, which matches what the server requires. Chip labels read `US` and `STEM` by default (`Remote US`, `US Citizen`, `STEM Education`), use `Us` only after words such as with, join, or contact (`Work with Us`), use `Stem` only before cell or cells, and read `rest` as `REST` only directly before API. Grading tables drop a leading row number only when the table header starts with `#`, so a numeric score such as `5: PASS - Strong fit` stays visible. Shorthand cleanup keeps plurals (`certifications`) and hyphenated terms (`auto-disqualification`).

- **Flow and display fixes after review (round 17 follow-up)**: when no preset is active, the page checks whether any of the three targeting files exist. If any exist, Switch to This shows `No preset is active. Save your current files with Save Current as Preset, then switch.` instead of a confirmation the server would refuse; if none exist, the switch continues. The grading view recognizes the displayed headings `Compensation Strategy` and `Hard Disqualification`, treats the row above the `|---|` delimiter as the table header, removes a numbered table's first column by position even when that cell is blank, and resets numbered-table state at nested headings. Chip labels read `REST APIs`, and `US` stays the country after `for` (`Remote for US`) while `About Us` stays the pronoun.

- **Tests**: unit and integration coverage in `tests/targeting-presets.test.ts`, `tests/targeting-rules.test.ts`, `tests/targeting-model.test.ts`, and `tests/server-targeting.test.ts`, plus end-to-end Playwright coverage in `e2e/targeting.spec.ts` (desktop, mobile overflow, empty state, preset round trip, safe-switch guard, XSS, and CSP).

## PR 18. Scans and source health

Adds the **Scans** page (`#scans`) so you can monitor daily scan runs, per-board source health, configured job boards, the latest scan log lines, and the AI sort summary of active job postings.

### What was built

- **Scans store and schema** (`arsenal/src/scans/schema.ts`, `arsenal/src/scans/store.ts`):
  - Strict Zod (`.strict()`) schemas for scan runs, source health boards, health notes, job board rows, AI sort counts, and the combined `/api/scans` response.
  - Descriptor-verified confined file reads (`realpath`, symlink checks on every path segment before and after open, `O_NOFOLLOW | O_NONBLOCK`, `fstat` identity checks, and strict byte caps with header-preserving tail reads for oversized append-only TSV ledgers) for `data/scan-runs.tsv`, `data/portal-health.tsv`, `data/scheduled-scan.log` (tail read up to 600 KB), `data/source-health-notes.json`, `portals.yml`, and optional `data/handoff.json` schedule metadata.
  - Pure, fixture-testable builders for scan run parsing (strict row-width parity with the engine), portal health streaks (with `asOf`-relative 14-day retirement for removed boards, separate failing and partial streaks, `empty` treated as healthy with zero postings, `sinceFloor` detection, and self-retiring `untrustedThrough` note overrides), `https://`-only URL sanitization on job board links, and SQLite lane counts (`Career Track`, `Off-Target`, `Not Sorted`) from active `job_leads` postings.
- **HTTP route** (`arsenal/src/server/scans-routes.ts`, wired in `arsenal/src/server/routes.ts` and `arsenal/scripts/serve.ts`):
  - `GET /api/scans` with `Cache-Control: no-store`, strict query-parameter rejection (`400`), closed-database guard (`503`), and Zod validation on the outgoing response.
- **Scans UI** (`arsenal/public/js/scans-model.js`, `arsenal/public/js/pages/scans.js`, `arsenal/public/css/scans.css`):
  - Built strictly with DOM APIs and `textContent` (zero `innerHTML`, zero inline styles, strict CSP).
  - Includes a 4-tile KPI strip (`Last Scan`, `New Postings`, `Postings Checked`, `Boards Answering`), the `Recent Runs` table (up to 14 newest runs), the `Source Health` panel with filter pills (`Needs a Look`, `Failing`, `Partly Read`, `All`), search box, pagination, and optional notes, the `Job Boards` panel with filter pills (`Turned On`, `Need Attention`, `Web Search Only`, `Turned Off`, `All`), search box, and pagination, plus the two-column `Latest Scan Log` and `AI Sort of Job Leads` panels.
  - Automatically clears stale error banners on recovery, aligns the bottom two-column cards to equal height on desktop, and preserves filter/search state and keyboard focus across live SSE refreshes.

### How it is tested

- `tests/scans-store.test.ts`: TSV/log/YAML/notes parsing, 14-day retirement, failure streaks, self-retiring note overrides, `https://` URL sanitization, symlink refusal, and SQLite AI sort lane counts.
- `tests/scans-model.test.ts`: scan freshness state, relative age and date formatting, status labels, filter helpers, and external URL safety.
- `tests/server-scans.test.ts`: `GET /api/scans` populated and empty responses, `Cache-Control: no-store`, query-parameter rejection (`400`), and closed-database handling (`503`).
- `e2e/scans.spec.ts`: Playwright browser verification of desktop KPIs, tables, filter pills, search, empty state, mobile 390px layout with zero horizontal overflow, XSS safety, and zero CSP violations.

## PR 19. Tools and connectors

### What was built

- **Tools and connectors store** (`arsenal/src/tools/schema.ts`, `arsenal/src/tools/store.ts`): checks 10 local tools and external connectors (`Node server`, `SQLite workspace`, `Application tracker`, `Daily job scan`, `AI lead sort`, `Targeting rules`, `Playwright`, `Alert channel (ntfy)`, `Email Sweep`, and `Calendar sync`) and assigns each a green, yellow, red, or gray status light with a plain-English reason, optional expandable details, and last-checked timestamp.
  - Every local file read uses descriptor-verified confined readers (tools files use `readConfinedRegularFileDetails` plus post-open path/symlink verification; Daily job scan reads the scan ledger, run log tail, and notes through the shared `readSourceHealthInputs` readers used by the Scans page, which keep the bounded recent tail of large append-only files) and byte caps. The scan row reads source-health inputs directly, so a `job_leads` query failure cannot turn it red.
  - Never triggers outbound network requests, subprocess shells, or paid API calls, and redacts secret-like tokens from diagnostic strings, including full `Authorization` credentials (Bearer, Basic, or Digest; plain headers or JSON-style quoted keys) and JSON-style `password`, `token`, `secret`, and `api_key` fields, bare `Bearer` tokens, JWTs, and AWS access key ids. The `ntfy` check never shows the topic; its success message names only the alert server host.
  - Reads cached check results from `data/tools-connectors.json`, external connector statuses from `data/connector-status.json`, and read-only hidden/note row preferences from `data/tools-panel.json` (written by Edit mode in PR 20). Local green results older than 2 hours downgrade to yellow (`Stale check`), and `Last full check` shows the persisted full-recheck timestamp only (`never` until the first full recheck). The Application tracker row requires a real tracker table (a parsed tracker row, or a tracker header followed by a same-width separator outside fenced and indented code blocks; unrelated Markdown tables do not count) and names the tracker file it actually read; Targeting rules requires `portals.yml` to hold exactly one YAML document whose root is a mapping (sequences, scalars, timestamps, and binary values are not), parsed silently so YAML warnings never print source lines.
  - Writes cache updates atomically with `O_CREAT | O_EXCL | O_NOFOLLOW` temp files, parent directory, temp file identity, and destination verification before every rename attempt, Windows transient `rename` retries, cleanup only of the temp file this writer created while the parent folder is unchanged, and unconditional `engine/` write protection. When the workspace resolves inside `engine/`, a recheck that writes the cache returns `403`.
- **HTTP routes** (`arsenal/src/server/tools-routes.ts`, wired in `arsenal/src/server/routes.ts` and `arsenal/scripts/serve.ts`):
  - `GET /api/tools`: read-only status view with `Cache-Control: no-store`, strict Zod output validation, `400` on unexpected query parameters, and `503` when the database is closed.
  - `POST /api/tools/recheck`: runs local checks for one tool or all tools, updates `data/tools-connectors.json`, returns the completed idle state immediately for local checks (a connector reload rereads `data/connector-status.json` and can also run uncached local checks while rebuilding the view), broadcasts an SSE live refresh, and enforces loopback origin, `X-Dashboard: 1`, `application/json` (`415`), and strict Zod input validation (`400`).
- **Tools UI** (`arsenal/public/js/tools-model.js`, `arsenal/public/js/pages/tools.js`, `arsenal/public/css/tools.css`, registered in `nav.js`, `icons.js`, `app.js`, and `index.html`):
  - Built with pure DOM APIs and `textContent` (no HTML strings, no inline styles, strict CSP) using the War Room tokens and dedicated status light colors independent of the theme accent.
  - Includes the `Tools and connectors` header with `Recheck all`, live status summary counts, flat pill status filter tabs (`All`, `Broken`, `Needs a look`, `Working`, `Not checked`), optional `Show hidden` toggle, severity-sorted status table with expandable details, per-row `Recheck` / `Reload` actions with accessible labels, keyboard focus and disclosure preservation across refreshes (a finished recheck never pulls focus back from where the user moved it, and focus falls back to the active filter pill if its row leaves the filter), rechecks are serialized in the page, GET responses that raced a recheck are discarded so controls re-enable, 30-minute auto-refresh of the displayed status, and labeled stacked mobile cards with zero horizontal overflow at 390px.

### How it is tested

- `tests/tools-store.test.ts`: pure mappers (scan ledger including singular count and diagnostic secret redaction, AI lead sort, full credential redaction, ntfy alert config without secret exposure, tracker table check, YAML mapping check with silent warnings, Daily job scan independence from `job_leads`, Playwright package version), connector status parsing, read-only prefs cleaning, stale-result downgrade, full-check vs single-check timestamp behavior and null timestamp before any full recheck, `engine/` write refusal, and symlink refusal.
- `tests/tools-model.test.ts`: strict payload parsing, severity and hidden-row sorting, status filtering, relative age formatting, pluralization, and summary pills.
- `tests/server-tools.test.ts`: `GET /api/tools`, `POST /api/tools/recheck` (including immediate idle state), `Cache-Control: no-store`, query-parameter rejection (`400`), invalid media type (`415`), invalid body (`400`), and closed-database handling (`503`).
- `e2e/tools.spec.ts`: Playwright browser verification of desktop table, status lights, filter pills, `Recheck all` re-enabling, single-row recheck with keyboard focus preservation, connector reload notice, SSE-disconnected button re-enable, mobile 390px layout with zero horizontal overflow, XSS safety, and zero CSP violations.

## PR 20. Edit mode

Adds the Edit mode drawer so the user can customize War Room panels, update Tools and connectors row notes and visibility, edit application status, notes, and follow-up dates, and undo recent layout, tool, and follow-up edits from automatic backups.

### What was built

- **Edit store and schema** (`arsenal/src/edit/schema.ts`, `arsenal/src/edit/store.ts`):
  - Strict Zod request schemas for every Edit mode write. War Room panel layout (`data/warroom-layout.json`), Tools row preferences (`data/tools-panel.json`, matching the format already read by `arsenal/src/tools/store.ts`), application follow-up dates (`data/row-followups.json`), and backup history (`data/edit-history/`) are validated by request schemas on write and normalized or checked when read back from disk.
  - Confined descriptor-verified reads (`O_NOFOLLOW` where the platform provides it, plus `O_NONBLOCK` so a FIFO cannot stall the server, symlink-segment refusal, size caps, strict UTF-8 decoding that refuses invalid bytes, and a leading byte order mark ignored only for parsing) and atomic temp-file writes (`O_CREAT | O_EXCL | O_NOFOLLOW`, inode-0 fallback, temp identity recorded at open and refreshed before cleanup, Windows transient rename retry, and `engine/` write refusal; the temp identity, inode-0 fallback, and Windows retry paths are implemented but have no dedicated fault-injection tests yet).
  - Serialized in-process write queue so concurrent requests never interleave read-modify-write cycles.
  - Every layout, tool, and follow-up edit reads a single verified snapshot, writes an uncommitted backup under `data/edit-history/` first, atomically writes the target file only if it still matches that snapshot (rechecked on every rename attempt, `409 file_changed` otherwise), and marks the backup committed (pruned to 100 entries). If marking the backup committed fails after the target was written, the edit still reports success, and the next queued write or Undo promotes the record once the target matches its `afterHash`. Reconciliation runs only inside the serialized write queue, so `GET` requests never write to disk. Until that happens, reads and Undo treat an uncommitted record whose target already holds the edit as committed, and a record whose Undo finished but whose undone marker failed as undone, without writing. History pruning counts and deletes only valid backup records whose id matches the file name. `undoLast()` checks the optional expected backup id and verifies the current file hash against `afterHash` (returning `409` if the file changed externally) before restoring prior contents or removing a newly created file, and rechecks that content again right before the restore or removal. Before restoring, Undo writes an `undoing` intent flag on the record. If marking the record undone then fails after the restore, the next queued write or Undo marks it undone once the file matches the recorded before state. Records without that intent flag are never marked undone, so a later edit that returns a file to earlier contents cannot consume an older Undo entry. Backup records that claim the file existed must carry its prior contents. A save that leaves the file byte identical is not recorded. Backup ids start with a sequence number that only goes up, so history order does not depend on the clock. When the newest undoable record is blocked because its file changed outside Edit mode, `Skip blocked change` marks that record undone without touching the file, so older edits can be undone again; it refuses when the record can still be undone. A file replaced by a link, invalid UTF-8, or an oversized file also counts as blocked, and transient read errors still propagate. If an interrupted Undo left its intent flag set while the file still matches the edit, reconciliation clears the flag. `GET /api/edit/state` also returns `nextUndo`, the record the next Undo targets, taken from the full retained history rather than the 25 visible entries. A follow-up request must send a date or an explicit `null`; a missing or blank date is refused with `400` and never clears a saved date. Status and notes saved from the Job row tab go through `PATCH /api/applications/detail` and are not part of drawer Undo. `engine/` protection runs before `mkdirSync` so no folders are created inside `engine/`, and it treats a child folder whose name starts with two dots (such as `..workspace`) as inside `engine/`. Known limit: the confinement checks (symlink and junction refusal, descriptor identity, snapshot comparison) run before each write, rename, or delete, but Node cannot perform directory-relative writes. A directory replaced by a link in the instant between the check and the operation, or an external editor saving between the final snapshot check and the rename, is not fully excluded, so this is not race-free protection. The app is a single-user local server, and full kernel-atomic parent-directory confinement is deferred to pre-`v1.0` hardening, matching the Scans page precedent.
- **HTTP API** (`arsenal/src/server/edit-routes.ts`, mounted in `arsenal/src/server/routes.ts` and `arsenal/scripts/serve.ts`):
  - `GET /api/edit/state` and `GET /api/edit/history` with `Cache-Control: no-store` and query-parameter rejection.
  - `POST /api/edit/layout`, `POST /api/edit/tool`, `POST /api/edit/followup`, and `POST /api/edit/undo` enforcing loopback `Host`, same-origin `Origin`, `X-Dashboard: 1`, JSON `Content-Type` (`415`), strict Zod validation (`400`), and SSE live refresh broadcast.
- **Drawer UI and page hooks** (`arsenal/public/js/edit-model.js`, `arsenal/public/js/edit-mode.js`, `arsenal/public/css/edit-mode.css`, `arsenal/public/index.html`, `arsenal/public/js/app.js`, `arsenal/public/js/pages/overview.js`, `arsenal/public/js/pages/applications.js`):
  - Topbar pencil `Edit` / `Done` toggle button (`#edToggle`) and resizable left slide-out drawer (`#edPanel`) with four tabs: `Panels`, `Tools`, `Job row`, and `Recent edits`, plus a persistent `Undo last change` footer.
  - Drag and keyboard resize handle (`ArrowLeft`/`ArrowRight`, `Shift` for 60 px steps, `Home` or double-click to reset) using discrete `data-ed-w` CSS step rules, with the desktop maximum capped so at least 320 px of page stays visible beside the rail and drawer, and `data-ed-order` ordering classes so zero inline styles are ever written under strict CSP (`style-src 'self'`).
  - Click-to-edit integration on Overview panel headers, Tools rows, and the Applications detail `Edit notes and follow-up` button.
  - The Job row status and notes form stores its row id, revision, and original status and notes on the rendered form, sends only fields that changed, and returns `409` instead of overwriting when another tab saved the row first. A `409` keeps the draft and shows the server message; a `sync_failed` result is reported as saved. Unsaved field values are kept per form across redraws, so saving one form or a delayed load does not discard drafts in other forms. A Job row draft also keeps the row revision it started from, so a restored draft still returns `409` after another tab saved the row. A successful save clears only draft values that match what it submitted. If the user keeps typing in the Job row form while its save is in flight, the newer typing moves to the revision that save produced, but only when the reloaded row still holds exactly what was saved. After a `409`, loading the same row again keeps the draft and the revision it started from. Closing the drawer with Done, the topbar toggle, or Escape asks before discarding unsaved drafts. Choosing an application in the picker is navigation and never counts as an unsaved draft. A choice made in the picker but not loaded yet, including clearing it back to the placeholder, is kept in drawer state and survives a forced redraw, such as the applications list arriving after the Job row tab opens, so Load row still opens the chosen row. If that choice is no longer in the list, the picker follows the loaded row. Loading a row with Load row, opening a row with the Applications Edit notes and follow-up button, or closing the drawer clears that choice, so the picker then shows the loaded row, even when the button opens the row that is already loaded. A row opened from Applications shows in the picker once the list arrives, even if the list was still loading when the picker was built. Older background reads never replace newer edit state. The drawer tabs use a roving tab stop with arrow, Home, and End keys and a labelled tab panel, and Escape in the drawer does not also close an Applications detail. Hidden KPI and header panels keep their own layout while shown faded for editing, and the Overview header keeps its saved visibility while Overview is loading or showing an error. Clicking the Overview header in Edit mode opens the Panels tab, but links and buttons inside a panel, such as All applications, keep their normal action. While the mobile sheet covers the page, the page content and navigation rail are marked `inert` so covered controls leave the tab order. An empty or half-typed follow-up date is refused; only Clear date removes a saved date. Opening the drawer from the keyboard-focused toggle moves focus to its heading, and forced redraws after saves restore focus to the matching control so Escape still closes the drawer.

### Tests

- `tests/edit-store.test.ts`: calendar date validation, War Room layout resolution/compaction/operations, Tools preference operations, multi-step backup and undo (both restore and unlink), `409` refusal of Undo after an external file edit, `409` refusal to overwrite corrupt JSON, promotion of an uncommitted backup whose target holds the edit, an Undo chain that stays intact when a later edit returns a file to earlier contents, reads that never rewrite history, rejection of malformed backups without a snapshot, 100-entry history pruning, symlink refusal, `engine/` write refusal that creates no folder inside `engine/` (including a `..workspace` child folder), no-op saves that record no backup, BOM-prefixed Tools preferences with byte-exact Undo, refusal of files that are not valid UTF-8, history order when the clock steps backwards, skipping a blocked Undo entry, refusing to skip an entry that can still be undone, junction or directory-link refusal for the data and history folders, and concurrent write serialization. The stale backup id `409` is covered in `tests/edit-routes.test.ts`.
- `tests/edit-routes.test.ts`: `Cache-Control: no-store`, query rejection, `403` on missing `X-Dashboard: 1` or cross-origin `Origin`, `415` on non-JSON, `400` on extra fields, invalid dates, or a missing or blank follow-up date, and `400` when `dismissBlocked` is sent without a backup id or nothing is left to undo, SSE broadcast counts, and full layout/tool/follow-up/undo round trip.
- `tests/edit-model.test.ts`: drawer width clamping and 20 px snapping, including viewport caps that are not on a 20 px step, layout fallback on corrupt input, title/note/date validators, and response guards.
- `e2e/edit-mode.spec.ts`: Playwright browser tests covering desktop open/close, keyboard resize with zero inline styles and zero CSP errors, War Room panel rename and undo, XSS rejection, Tools note save and undo, Job row notes save (via `PATCH /api/applications/detail` with `expectedRevision`) and follow-up date save/undo, a Job row draft that keeps its rendered revision and is refused after another tab saves first, focus staying inside the drawer after a save, unsaved drafts in other forms kept after a save, Recent edits list, a discard prompt when Escape would close the drawer with an unsaved draft, Escape key close, choosing an application in the picker without a discard prompt, a picker choice kept when a delayed applications list reload redraws the Job row tab, the picker following the Applications Edit notes and follow-up button while the Job row tab is open, including when that button opens the row already loaded, a row opened from Applications appearing in the picker once a delayed list arrives, a cleared picker staying cleared across a forced redraw, and mobile 390 px zero horizontal overflow.

## PR 21. Interview prep pack

Adds local-first Interview prep packs so the user can compile a structured preparation brief for any application from local workspace data, track checklist progress, save personal prep notes, edit or download the Markdown copy, and read or print the pack in a dedicated graphite reader. No paid API keys, cloud credits, or external network calls are required.

### What was built

- **SQLite migration** (`arsenal/src/db/migrations/012_prep_packs.sql`): adds the `prep_packs` table (`STRICT`) keyed by `application_id` to store the safe filename slug, workspace file path, source list, interactive checklist JSON, personal prep notes, timestamps, and optimistic concurrency `version`.
- **Local prep pack compiler and store** (`arsenal/src/prep/schema.ts`, `arsenal/src/prep/markdown.ts`, `arsenal/src/prep/builder.ts`, `arsenal/src/prep/store.ts`):
  - Compiles a structured Markdown brief at `interview-prep/<slug>.md` (matching the slug convention already discovered by the Documents page) from the application tracker row, scheduled rounds in `interviews`, linked evaluation report text, archived job description in `jds/`, `interview-prep/story-bank.md`, saved entries in `answer_entries`, and non-personal profile highlights from `config/profile.yml`.
  - Redacts email addresses and US phone numbers from free-text excerpts and allows only `http:` and `https:` links.
  - Enforces workspace confinement, refuses `engine/` writes and symbolic links (`O_NOFOLLOW` + `O_NONBLOCK`), validates strict UTF-8 and a 512 KB size cap, serializes writes through an in-process queue, writes atomically via temp file plus rename with Windows retry, and saves automatic backups into `data/prep-backups/` (pruned to the 10 newest per slug) before overwriting on rebuild or direct Markdown edits.
  - Surfaces pre-existing hand-written `interview-prep/<slug>.md` files on disk even before a database row exists.
- **HTTP routes and watcher** (`arsenal/src/server/prep-routes.ts`, wired in `arsenal/src/server/routes.ts`, `arsenal/scripts/serve.ts`, and `arsenal/src/server/watcher.ts`):
  - `GET /prep` and `HEAD /prep` serve the standalone strict-CSP reader shell (`arsenal/public/prep.html`).
  - `GET /api/prep`, `GET /api/prep/pack?applicationId=...`, `POST /api/prep/build`, `PATCH /api/prep/pack`, and `GET /api/prep/download?applicationId=...`.
  - All write routes enforce loopback origin, `X-Dashboard: 1`, `Content-Type: application/json`, strict Zod schemas, optimistic concurrency (`expectedVersion`, returning `409` on stale edits), `Cache-Control: no-store`, and broadcast live SSE refreshes. `interview-prep` is added to `WATCHED_DIRS`.
- **Reader and War Room UI** (`arsenal/public/prep.html`, `arsenal/public/css/prep.css`, `arsenal/public/js/prep-model.js`, `arsenal/public/js/prep-reader.js`, `arsenal/public/js/pages/interviews.js`, `arsenal/public/css/interviews.css`, `arsenal/public/js/pages/applications.js`, `arsenal/public/css/applications.css`):
  - Built with pure DOM APIs and `textContent` (zero `innerHTML`, zero inline styles, strict CSP).
  - Standalone `/prep?id=...` reader matches the graphite reading theme with a sticky top bar (`Back to Interviews`, `Print or save PDF`, `Download Markdown`, `Edit Markdown`, `Rebuild pack`), fixed left Table of Contents on desktop (collapsing cleanly below 1180 px), interactive prep checklist, personal prep notes that carry forward across rebuilds, optional Markdown editor, and print stylesheet.
  - Interviews cards linked to an application show `Build prep pack` or `Open prep pack`, `Rebuild pack`, and a checklist progress chip; the Applications detail panel includes a matching `Interview prep pack` section.

### How it is tested

- `tests/prep-store.test.ts`: Markdown TOC extraction, contact redaction, safe external URL filtering, local-first pack compilation, atomic writes, rebuild backups and note preservation, optimistic concurrency conflict (`409`), pre-existing workspace Markdown discovery, `engine/` and symlink refusal, and closed-database `503` handling.
- `tests/prep-model.test.ts`: URL builders, checklist and timestamp formatting, strict payload parsing, inline token parsing with unsafe link rejection, and block parsing with deduplicated heading anchors.
- `tests/prep-routes.test.ts`: `GET /prep` strict CSP, `Cache-Control: no-store`, query validation, `403` on missing `X-Dashboard: 1`, `415` on non-JSON, `400` on extra fields, build/patch/conflict (`409`) round trip, SSE broadcast counts, and `text/markdown` attachment download with `nosniff`.
- `e2e/prep-pack.spec.ts`: Playwright browser verification across Interviews, Applications detail, and standalone `/prep` reader covering build, checklist persistence, XSS-safe personal notes, rebuild with backup creation, reload persistence, mobile 390 px zero horizontal overflow, and zero CSP or console errors.

### Review hardening

- Checklist and notes sync ignores headings inside backtick or tilde fences of any length, ends section 8 at a hidden `<!-- prep-notes-end -->` marker so content added below the notes survives, restores managed sections that a direct markdown edit removed, and leaves blank lines elsewhere in the document untouched. The reader hides single-line HTML comments.
- Build and save run every step between `BEGIN IMMEDIATE` and `COMMIT` synchronously, so no other request can join the transaction. Backups are written before the transaction, backups are pruned only after a successful commit, and a failed commit puts the previous file back.
- Rebuilding an existing pack requires `expectedVersion` (`409 version_required` when missing). Build and Rebuild buttons on Interviews and Applications send the version they last saw, and Applications reloads prep summaries on live refresh and after a `409`.
- A hand-written `interview-prep/<slug>.md` file is adopted only when exactly one application maps to it.
- The reader no longer shows an empty banner box on first load.
- Source excerpts and notes that end inside an unclosed code fence get a closing fence, restored sections are appended after closing an open fence, and notes cannot contain the notes end marker line, so repeated saves never duplicate sections or drop content below the notes. A hand-written pack stays unclaimed while more than one application could match it, even after one of them gets its own pack. The Applications Build button sends the version of a tracked pack whose file is missing.
- When a linked evaluation report or another source excerpt repeats the `## 8. Personal prep notes` or `## 7. Prep checklist` heading, checklist and notes saves find the managed notes by the last notes heading above the notes end marker, and the managed checklist by the last checklist heading above those notes, so sections 4 to 7 are no longer deleted. The checklist section also always stops at the notes end marker, even when an open code fence hides the notes heading.
- If `interview-prep/` exists but cannot be listed, slug allocation checks each candidate file by path and treats only a missing file as free, so an ambiguous hand-written pack is never overwritten.
- Backups and rollback after a failed commit keep the raw file bytes, including a UTF-8 byte order mark.
- Sections 7 and 8 are wrapped in hidden start markers (`<!-- prep-checklist-start -->` and `<!-- prep-notes-start -->`), and copied report, job description, and story bank excerpts plus saved notes have prep marker lines removed. Checklist and notes saves use those markers as the section boundaries, so a heading or marker repeated in an excerpt or typed into the notes never moves them. Packs built before the start markers fall back to heading detection that picks the first notes heading after the checklist and the last notes end marker, and the next save adds the start markers.

## Polish. MIT license badge

GitHub reads the root `LICENSE` file to show the license badge on the repository page. Our `LICENSE` used to hold two MIT license texts, ours and the imported engine's, so GitHub could not tell which license applied and showed "Other" instead of "MIT license". Now `LICENSE` holds only our MIT license, and the imported engine's attribution and full MIT license text moved to the end of `NOTICE`. Nothing was removed. `engine/LICENSE` is unchanged. The license test in `tests/demo-contract.test.ts` checks that `LICENSE` is exactly our MIT text and that `NOTICE` ends with the engine's MIT text.

## PR 22. Desktop integration

### Why this pull request exists

Running Career Arsenal from a terminal works well during development, but daily use should feel like opening a native desktop app: one click starts the local server if it is off, opens the War Room in a dedicated Chromium app window, and stops cleanly when you are done. This pull request adds cross-platform desktop launcher tooling with zero new runtime dependencies (no Electron, no Tauri), extends document file and folder openers to macOS and Linux with Windows raise-to-front behavior, and ships generated icon assets rasterized from the untouched `docs/assets/career-arsenal-mark.svg`.

### Architecture and security boundaries

- **Strict typed core (`arsenal/src/desktop/`).** All launcher logic lives in strict TypeScript modules with Zod `.strict()` schemas at every boundary: `schema.ts`, `paths.ts`, `health.ts`, `state.ts`, `browser.ts`, `opener.ts`, `shortcut.ts`, `server-control.ts`, `cli.ts`, and centralized copy in `messages.ts`.
- **Health identity and authenticated safe stop (`GET /api/health` and `POST /api/desktop/shutdown`).** `GET /api/health` keeps `ok: true` and adds `app: "career-arsenal"`, `version`, a per-start `instanceId` (public identity, not a secret), and a hashed `workspaceId`. `POST /api/desktop/shutdown` is registered only when the desktop launcher starts the server with a private 256-bit `shutdownToken` (ordinary `npm start` does not expose the route). It passes the same host, same-origin, and `X-Dashboard: 1` write gates plus constant-time verification of both `instanceId` and `shutdownToken`. Both health and shutdown requests set `redirect: "error"` so they never leave loopback. State files are scoped per port (`.arsenal/launcher-state-<port>.json`, written atomically with mode `0600` on POSIX, always outside `engine/`), and `stop` never falls back to blind PID-only killing.
- **Single-instance lock.** A short-lived exclusive lock file (`.arsenal/launcher.lock`) prevents two rapid double-clicks from racing to spawn duplicate servers, with automatic stale-lock recovery when the lock holder PID is no longer alive.
- **No shell interpolation.** Every browser launch, document opener, and Windows PowerShell helper uses `execFile` or `spawn` with `shell: false` and explicit argv arrays. Windows PowerShell helpers receive file paths and URLs through environment variables (`$env:CA_OPEN_TARGET`, `$env:CA_OPEN_URL`, `$env:CA_REPO_ROOT`, `$env:CA_SHORTCUT_DIR`, `$env:CA_ICON_PATH`).
- **Cross-platform document openers.** `POST /api/open-folder` and `POST /api/open-file` preserve all packet mirror confinement and extension allowlist checks while routing through `arsenal/src/desktop/opener.ts`: Windows (`explorer.exe`, `notepad.exe`, `Start-Process`), macOS (`open -a Finder` for folders so `.app` directories are never launched as applications, and `open` for allowlisted files), and Linux (`xdg-open` checked via exit status, returning `501 unsupported_platform` only when `xdg-open` is absent or on unsupported operating systems).
- **Thin OS wrappers and per-user shortcuts.** `arsenal/scripts/launch.ts` exposes `open`, `start`, `stop`, `toggle`, `status`, and `shortcut` (wired to `npm run app`, `app:start`, `app:stop`, `app:toggle`, `app:status`, and `app:shortcut`). Thin wrappers live under `arsenal/desktop/windows/` and `arsenal/desktop/macos/`, and `npm run app:shortcut` generates working per-user shortcuts (Windows `.lnk`, macOS `.command`, Linux `.desktop`) with no admin privileges.
- **Icon assets.** PNG icons (16 px to 512 px) and a multi-resolution Windows `.ico` under `arsenal/assets/icons/` are rasterized directly from the untouched `docs/assets/career-arsenal-mark.svg`.

### Verification

- `tests/desktop-builders.test.ts`: unit tests for browser app-mode command builders, cross-platform document openers, Windows/macOS/Linux shortcut builders and safe quoting, CLI argument parsing, and safe state path resolution.
- `tests/desktop-control.test.ts`: unit tests for health probing, atomic `0600` state files, single-instance lock contention and stale recovery, foreign port refusal, unmanaged server refusal, instance ID mismatch refusal, PID reuse protection, and graceful shutdown flow.
- `tests/desktop-integration.test.ts`: live loopback tests for `GET /api/health`, `POST /api/desktop/shutdown` security gates, real `serve.ts` start/reuse/status/stop lifecycle on a disposable copy of `demo/`, and foreign listener non-interference.
- `tests/server-documents.test.ts`: updated to verify Windows, macOS, and Linux openers plus `501 unsupported_platform` when `xdg-open` is missing or the platform is unsupported.
- `.github/workflows/ci.yml`: cross-OS desktop launcher smoke step running `start`, `status`, `stop`, `shortcut --dry-run`, temp-folder shortcut creation, and OS wrapper checks on Ubuntu, Windows, and macOS.

## Parity 1. Top bar and header controls

### Why this pull request exists

Previously, the War Room top bar held only the brand mark, the live status chip, and Refresh. This pull request brings top bar parity with focused visual polish: a Ready to Send pill with live pending count, a segmented search profile switcher (loaded from `config/search-profiles.yml` with a neutral `All` fallback) that scopes global search results, a quiet Outfit-numeral status cluster (Date, Last Scan link to Scans, upcoming Interviews link to Interviews, and Live status chip), global SQLite FTS5 workspace search with prefix matching and keyboard shortcuts (`/` and `Ctrl+K`/`Cmd+K`), and a single Accent disclosure button opening a compact 6-accent popover synced bidirectionally with `localStorage` and Settings.

### Architecture and intentional polish choices

- **Typed read-only endpoints (`arsenal/src/topbar/`, `arsenal/src/server/topbar-routes.ts`).** `GET /api/topbar` returns Zod-validated counts (`readyCount`, `upcomingInterviewsCount`, `nextInterview`), the latest scan timestamp via `scans/store.ts`, and sanitized search profiles loaded from `config/search-profiles.yml` with a neutral `All` fallback. `GET /api/search` queries SQLite FTS5 (`main.search_index`) for applications plus parameterized escaped `LIKE` queries for interviews and job leads, returning safe same-page hash links with `Cache-Control: no-store`.
- **Single Accent popover button instead of inline swatches.** Rather than crowding the header with four raw swatch circles, one Accent button displays the active color dot and opens a compact popover listing all six War Room accents (Mint, Ice, Amber, Silver, Red, Blue) with active checkmark state, bidirectionally synchronized with `career-arsenal.settings` and the Settings page.
- **Quiet Outfit-numeral status cluster.** Date, Last Scan, Interviews, and Live status render in self-hosted Outfit with `font-variant-numeric: tabular-nums` (avoiding JetBrains Mono dotted zeros on counts and dates), hiding zero-count badges and missing scan tags so the bar stays uncluttered.
- **Responsive layout without overflow.** Desktop (`1440px` and `1280px`) stays on a clean single `72px` row; `1024px` uses a structured two-row header with the left rail offset cleanly below it; `768px` and `390px` wrap cleanly with zero horizontal overflow, including `320px` at `200%` zoomed text.

### Verification

- `tests/topbar-model.test.ts`: unit tests for profile normalization, `localStorage` persistence, count/date/scan/interview formatting, internal hash safety, and API response guards.
- `tests/topbar-routes.test.ts`: integration tests for `GET /api/topbar` and `GET /api/search` covering FTS5 application search, interview/lead search, FTS5 and `LIKE` metacharacter safety, strict query parameter validation, and closed-database `503` handling.
- `e2e/topbar.spec.ts`: real Chromium tests verifying all top bar controls, zero CSP violations, profile-scoped search filtering, delayed-search cancellation on Escape, profile persistence and arrow-key navigation, 6-accent popover and Settings sync, global search `/` shortcut, keyboard navigation, XSS safety, header link routing, and zero horizontal overflow across `1440x900`, `1280x720`, `1024x768`, `768x1024`, `390x844`, and `320x640` at `200%` text.

## Parity 2. Overview Part 1

### Why this pull request exists

The War Room Overview page already showed summary cards, a Needs attention queue, a pipeline breakdown, and recent activity. This pull request adds the first half of Overview parity with the live dashboard: a welcome header with a reminder line, a row of system status lights, a "Needs you now" strip of alert chips, and small sparklines on the KPI cards. It also fixes the top bar search placeholder, which was cut off mid-word on wide desktop screens.

### What changed

- **Welcome header (OV1).** The page title now reads "Welcome back to the War Room", with a smaller lead-in line above "War Room", matching the live dashboard. Under it, a reminder line sums up today's real state: interviews in the next 2 or 7 days (with the next company, day, and time), packets waiting in Ready to Send, and overdue interview follow-ups. When nothing is scheduled or waiting, it says so calmly. No personal name is used.
- **System status lights (OV2).** Four compact lights: Daily Scan, Email Sweep, Ready to Send, and Interviews. Each shows a colored dot, a short label, and a plain-English detail such as "9 hr ago", "No sweep logged yet", or "2 packets waiting". Each light links to the page that inspects or fixes it (`#scans`, `#mail`, `#ready`, `#interviews`). States are `ok`, `warn`, `stale`, and `idle`, and the state is also written as text for screen readers. A feed that has never run reads `idle` instead of pretending to be healthy. The daily scan turns stale after 36 hours, and the email sweep after 72 hours, the same thresholds the live dashboard uses.
- **Needs you now (OV3).** A single calm row of chips built only from real local state: interviews today or tomorrow, overdue or due follow-ups, packets waiting in Ready to Send, open email actions, unread job lead messages, and a stale or unfinished scan or sweep. Each chip links to its page. When nothing needs action, the row shows "All clear. Nothing needs you right now." There is no flashing and no dismiss state to manage.
- **KPI sparklines (OV4).** Each of the four KPI cards gets a 14-day bar sparkline in the top right corner. The server buckets real dates from SQLite: active roles, all roles, and scored roles by their effective date, and interviews by interview date (cancelled interviews are left out). The bars are SVG rectangles created with `document.createElementNS` and styled with CSS classes, so the strict Content Security Policy stays intact. A flat or empty series draws a quiet baseline, and each sparkline has a screen-reader summary.
- **Search placeholder fix.** On single-row desktop widths (1201px and up) the search box was only about 144 to 186px wide, so the long placeholder was cut off mid-word. The placeholder is now "Search", and the desktop search box is widened to 190px so it always fits, including at 320px with 200% text.

### Architecture

- `arsenal/src/overview/pulse.ts` builds the new `pulse` object: status light states, counts for the reminder line and chips, and the four sparkline series. It reads SQLite tables (email sweep, ready packets, interviews, job leads) and the workspace `data/scan-runs.tsv` through a confined read that refuses symlinks pointing outside the workspace.
- `GET /api/overview` now returns `pulse` inside the existing response. The response schema is strict (`.strict()`), the route still rejects query parameters, still sends `Cache-Control: no-store`, and still returns `503` when the index is closed. The route passes the workspace folder from the applications workspace settings, so no new endpoint was needed.
- The browser checks the `pulse` shape before rendering (`arsenal/public/js/overview-model.js`) and builds every element with the DOM API and `textContent`.

### Intentional deviations from the live dashboard

- The live dashboard keeps its system status lights in the left sidebar, where they shrink to dots until the sidebar is hovered. Here they are a readable row on the Overview page, so the state and age are visible without hovering.
- The live "Needs you now" banner is hidden on the Overview page and shown on other pages. Here it is a compact chip row on Overview, and the existing Action Queue strip stays as it is.
- The live reminder line includes a count that is outside this app's scope, so the line uses interviews, Ready to Send packets, and follow-ups instead.
- The live sparklines use inline `style` heights, which the strict CSP forbids. Here they are SVG bars with attributes and CSS classes.
- The live KPI cards are Applied, To review, Interviews, and In inbox. This app keeps its existing four cards (Active Roles, Interviews, Last 7 Days, Average Score) and adds sparklines to them.
- The search placeholder is "Search" instead of "Search roles, companies, or notes", because the long text cannot fit the desktop search box. The input keeps its accessible name "Global workspace search".
- Below 1100px the KPI cards switch to two columns, so the "Average Score" label no longer wraps beside its sparkline.

### Verification

- `tests/overview-pulse.test.ts`: server tests for idle, ok, warn, and stale lights, missing and symlinked scan logs, email sweep freshness, ready packets, interviews today and tomorrow, overdue follow-ups, cancelled interviews, sparkline buckets, strict schema checks, and closed-database `503`.
- `tests/overview-part1-model.test.ts`: browser model tests for pulse validation, reminder line copy, light labels, chip order and links, sparkline geometry for flat, zero, and single-point series, and static CSP checks.
- **Review hardening.** Future timestamps, including times only a minute ahead, and impossible dates are warnings. A newest scan log row that cannot be parsed also warns, instead of leaving an older run looking current. Loose sweep dates such as a spelled-out impossible day are rejected. Interview rows with impossible dates are left out of counts, the next interview, and the sparkline. Ready to Send counts use the same packet rules as the Ready page. A career-cost read failure no longer hides packets, and if packet data itself cannot be read the Ready light says "Could not read packets" with a "Check Ready to Send" chip. Pulse tests use local noon so they pass in every time zone.

- `e2e/overview.spec.ts`: Chromium tests for rendering, links, keyboard navigation, the empty workspace state, zero console and CSP errors, zero horizontal overflow, and an unclipped search placeholder across `1440x900`, `1280x720`, `1024x768`, `768x1024`, `390x844`, and `320x640` at `200%` text.

## Docs note. README showcase refresh

### Why this pull request exists

The README still described the War Room as it looked after the first Overview release. Its "What works today" list named only Overview, Applications, the detail panel, live updates, and Settings, and the roadmap still said "Next up come email sweep, documents", even though both pages, and many more, had shipped. Its three screenshots showed the early three-page layout, before the current top bar, Action Queue, and icon rail.

### What changed

- **Features.** "What works today" became a **Features** table listing all 16 pages in the navigation menu, using the menu labels, followed by a **Shared controls and workflows** list for the top bar, the Action Queue strip, Edit mode, the Applications detail panel, interview prep packs, and live updates. Only features merged on `main` are listed.
- **Architecture and security.** "Why local-first" became **Architecture and security**, keeping the loopback-only, file-first, strict Content Security Policy, privacy, and no-accounts points, and adding short notes on Zod validation at boundaries, numbered migrations, and the checks on write requests.
- **Commands.** The desktop launcher list now includes `npm run app:start`. Together, the launcher list and a new command table cover every script in `package.json`, and each name was checked against that file.
- **Screenshots.** Three new screenshots show the current interface, captured at 1440x900 with double pixel density from a disposable copy of the fictional `demo/` workspace: `docs/assets/war-room-overview-current.png`, `docs/assets/war-room-applications-current.png` (with a detail panel open), and `docs/assets/war-room-profile-current.png`. The earlier screenshots stay in `docs/assets/` unchanged, and the logo file is untouched.
- **Roadmap.** The roadmap now lists what has shipped and names only the remaining planned work: one-line installers, packaged downloads, a demo mode, and more documentation.
- **Links.** Every relative link in the README was checked to resolve to a file in the repository. `CHANGELOG.md` gained an `Unreleased` section for the features merged since the `v0.1.0` early preview, and the `0.1.0` section now carries its publication date, 2026-12-19, instead of "Unreleased".

### How it is tested

- Linux: `npm run format:check`, `npm run guard`, `npm run lint`, `npm run typecheck`, and `npm test`. Windows: `npm run format:check` and `npm run guard`. Every relative README link and every npm script name was checked by script. The diff went through Claude Code and Codex review rounds, and the valid accuracy findings were fixed.

## Interviews recurring study blocks

Adds recurring weekly study blocks directly to the Interviews two-week schedule so interview prep sessions live alongside scheduled rounds and follow-ups in one local SQLite database.

### What changed and why

- **SQLite migration (`013_study_blocks.sql`) and store (`arsenal/src/interviews/study-schema.ts`, `arsenal/src/interviews/study-store.ts`).** Adds a `STRICT` `main.study_blocks` table with optimistic concurrency (`version`), sorted weekday indices (`0` through `6`), 24-hour start time, duration in minutes (`15` to `480`, constrained so sessions finish on the same calendar day by `23:59`), optional effective-from date, optional `https://` calendar link, notes, and an `enabled` flag for pausing without deleting.
- **Same-origin CRUD API (`arsenal/src/server/interviews-routes.ts`).** Exposes `GET`, `POST`, `PATCH`, and `DELETE` on `/api/interviews/study-blocks` with strict Zod validation (`.strict()`), `Sec-Fetch-Site: same-origin`, `X-Dashboard: 1`, `Content-Type: application/json`, `Cache-Control: no-store`, integer `expectedVersion` conflict detection (`409`), and SSE live refresh broadcasts. `GET /api/interviews` expands active study blocks across the 14-day calendar window using DST-safe UTC weekday math and reports total study minutes for the two-week window.
- **Calendar chips, legend, and management panel (`arsenal/public/js/interviews-model.js`, `arsenal/public/js/pages/interviews.js`, `arsenal/public/css/interviews.css`).** Renders violet study block chips inside each matching day cell, adds a scannable legend bar (interviews, follow-ups, and study hours), and adds a `Recurring study blocks` panel with an accessible Add/Edit modal, weekday toggle pills, quick `Pause`/`Resume` actions, and two-step delete confirmation. Built with pure DOM APIs and design tokens only under the strict Content Security Policy.

### Verification

- `tests/interviews-model.test.ts`: unit tests for weekday formatting, time-range and study-hour labels, study block form validation, and strict payload parsing.
- `tests/interviews-study-store.test.ts`: schema validation, partial `PATCH` toggle preserving optional fields, same-day overflow rejection, optimistic concurrency `409` conflicts, delete handling, and 14-day calendar expansion with `startDate` and paused blocks.
- `tests/server-interviews-study.test.ts`: full HTTP round trip on `/api/interviews/study-blocks`, SSE broadcast counts, `400`/`403`/`404`/`409`/`415` error paths, and `GET /api/interviews` calendar integration.
- `e2e/interviews.spec.ts`: Playwright Chromium test covering Add, calendar chip rendering and click-to-edit, legend study-hour totals, Pause/Resume, two-step Delete, and zero CSP, console, or external network errors.

## Overview parity Part 2 (OV5 to OV12)

What this pull request builds on top of Overview parity Part 1 (PR #41):

- **OV5 Pipeline Flow (`arsenal/src/overview/analytics.ts`, `arsenal/public/js/pages/overview.js`):** Groups every sent application by score tier (Strong Fit 4.0+, Good Fit 3.0 to 3.9, Explore below 3.0, Unscored) and connects it with pure SVG ribbons to its current outcome (Waiting, Talking, Offer, Closed). Unsent roles (Evaluated, SKIP, Discarded) are left out.
- **OV6 Applications per Week:** Aggregates the last 8 Monday-to-Sunday weeks from surviving status log events (with a fallback to applied dates when a workspace has no status log), showing sent applications, first replies, and interviews. Clicking a week pill, or focusing it and pressing Enter or Space, updates the live readout above the chart.
- **OV7 Insights:** Surfaces up to 3 plain-language, data-backed cards (applications waiting 14 days or more, this week's pace versus the prior 4-week average, high-scoring evaluated roles not sent yet, upcoming interviews, or ready packets awaiting review). Only real pipeline signals appear here.
- **OV8 Monthly Costs:** Reuses the existing `GET /api/ready` career costs store to display monthly equivalent spend, next upcoming charge, active recurring tools, and a link to manage items on Ready to Send.
- **OV9 Master Resume:** Reuses `GET /api/profile` (`cv.md`) to display section, word, and certification counts, an Open Profile link, and a Read Resume modal built with pure DOM nodes (Escape closes and restores focus).
- **OV10 Tools and Connectors:** Reuses `GET /api/tools` and `POST /api/tools/recheck` to show visible tool health rows, status summary counts, a Full List link, and a working Recheck All button.
- **OV11 Pipeline Board:** Displays active roles across 5 progression columns (Evaluated, Applied, Responded, Interview, Offer) linking directly to each application detail view, plus an archived closed-role summary in the footer. Uses a clean responsive 5-column grid instead of a 2D/3D tilted canvas.
- **OV12 Next Actions:** Merges open Action Queue items from `GET /api/action-queue` ahead of prioritized pipeline next steps (upcoming interviews, due follow-ups, ready packets, email actions, unread leads, stale applications, and top evaluated roles).
- **Round 2 review fixes:** Applications per Week ignores status events for tracker numbers shared by more than one row and counts each sent duplicate row once by its own applied date, ignores dates after today, and resolves configured status labels and aliases to canonical ids. The Pipeline Board places Speculative roles in the Applied column, keeps outstanding Offers in the Offer column, archives Hired roles with closed roles, and reports the same active count as the Part 1 Active KPI (non-terminal roles). The waiting 14 days insight and stale follow-up actions skip roles whose ledger already has a reply. Pipeline Flow lists score tier pills, outcome pills, and tier-to-outcome path counts as readable text, and hides the fixed-size SVG labels at 480px and below. Interview dates and times in Insights and Next Actions read like "Dec 25" and "2:00 PM". The Tools card button reads "Recheck All", each tool row shows a visible status word, and the summary notes when counts include hidden tools. Monthly Costs, Master Resume, and Tools cards are hidden when their module is missing from the `X-Arsenal-Modules` header. The core Overview renders before optional module requests finish, a Tools response from a load that overlapped Recheck All cannot overwrite the fresh result, a failed Action Queue refresh keeps the last loaded items and shows a scoped error, and Action Queue items without a usable link jump to the Action Queue panel. The Read Resume modal also cleans up on the dialog `close` event and renders code blocks and tables.
- **Strict CSP and Tests:** Zero inline styles, zero `.style` assignments in browser JS, zero `innerHTML`, strict Zod `.strict()` schemas at the API boundary, unit and route tests in `tests/overview-part2.test.ts`, and Chromium E2E tests in `e2e/overview.spec.ts` covering interactions, strict CSP, and zero horizontal overflow across `1440x900`, `768x1024`, `390x844`, and `320x640` at `200%` text.

## Overview polish: Title Case headings and deferred fixes

This small follow-up sits on top of Overview parity Part 2 (PR #45). It makes the Overview page read consistently and fixes a few small accessibility and ordering issues left over from PR #41 and PR #45.

- **Matching capitalization:** The Part 1 panel headings and links now use the same Title Case as the Part 2 panels: "Needs Attention", "Pipeline Breakdown", "Recent Activity", "Needs You Now", "All Applications", and "Browse All Applications". The Edit mode drawer uses the same default panel names. Subtitles, helper text, and sentences stay in sentence case.
- **Applications per Week:** The week readout is announced through a polite live region that stays on the page between redraws, so screen readers hear the newly selected week. Each week button is keyed by its week start date instead of its position, so keyboard focus stays on the same week after a Monday rollover.
- **Read Resume modal:** If a refresh removes the Read Resume button while the modal is open, closing the modal moves focus to the Master Resume heading, or the page heading, instead of dropping it to the page body.
- **Pipeline Board:** The "+N more" links now carry stable focus keys like the other Overview controls.
- **Insights:** An upcoming interview stays in the top 3 cards and sits ahead of the pace card. While the current week is still in progress (Monday to Saturday), the pace card compares last week with the four full weeks before it and says the current week is still in progress.
- **Next Actions:** Stale application follow-ups list the oldest applied date first, and ties go to the higher score.
- **Small PR #41 fixes:** The Average Score sparkline label now names the card, and a stored interview time with invalid minutes, such as 13:99, is left out of the welcome line instead of being shown as a clock time.

## PR 23. Engine additions: parsers and sources

Not started. This section will be written when that pull request is built.

## PR 24. Engine additions: urgent alerts

Not started. This section will be written when that pull request is built.

## PR 25. Engine additions: patches

Not started. This section will be written when that pull request is built.

## PR 26. Demo mode, docs, and first release

Not started. This section will be written when that pull request is built.

## Pre-v1.0 hardening. CI reliability and deferred fixes

- `tests/guard.test.ts` gives `accepts the files we wrote` a 20 second timeout, because scanning the whole repository passed the 5 second Vitest default on a slow macOS runner.
- Edit mode keeps the text selection of the focused drawer field across a forced drawer rebuild, and only restores the captured text when it is still an unsaved draft, so a save or a newer stored value is not overwritten. Before, when the opening loads finished while a panel title was selected and about to be replaced, the rebuilt field lost the selection and the new title was appended to the old one (`Needs attentionPriority queue`).
- Global search keeps a search that the user started in the focused search box when a queued hash change arrives, and the Applications detail panel no longer moves focus out of the global search while a search is pending or its results are open. Opening a result with Enter still moves focus to the detail title. Before, either one cancelled the pending search, so the results popover stayed hidden.
- `GET /api/search` returns `400` for a `profile` value that is not `all` or a configured search profile, instead of silently returning unfiltered results.
- Interview prep packs: an empty `checklist: []` in `PATCH /api/prep/pack` stays empty instead of restoring the default checklist. Markerless packs whose notes sit above the checklist and end with the notes end marker update the checklist below the marker instead of duplicating it. Managed headings inside multiline HTML comments are ignored by the sync and left out of the table of contents. The reader hides multiline HTML comments, reads code fences indented under list items, and keeps an escaped pipe inside one table cell.
- Review follow-up: prep pack sync keeps the appendix when the notes contain an unclosed HTML comment or mention `<!--` inline, because only a line that starts with `<!--` opens a comment and a hidden end marker is still used when every end marker is hidden. A checklist heading under an H1 appendix is left alone, and fences indented under list items are tracked by the sync. The reader splits a table cell separator that follows an even run of backslashes.
- Second review follow-up: prep pack sync keeps an H1 appendix that follows a legacy checklist below the notes end marker, ignores a notes end marker example inside a closed code fence, and ignores fence markers and list markers inside HTML comments, so managed sections are not duplicated. Only a comment that starts the line opens a comment. The table of contents does not change list context inside an open code fence.
- Third review follow-up: the checklist boundary scans and the appendix guard skip lines inside HTML comments, so a fence line or heading inside a comment cannot hide the next section. A legacy pack ignores a notes end marker example inside a closed code fence, and an indented managed checklist heading is replaced instead of duplicated.
- Fourth review follow-up: a checklist that contains an HTML comment the user never closed no longer hides the next section from the checklist boundary scans, so sections below it are kept.

## Interviews prep pack. Unique test ids and date-independent browser test

- The Interviews page intentionally shows the same interview in more than one list, for example in both Follow-ups and Past and closed after a scheduled interview has ended. Several interviews can also belong to one application. Each card offers its own prep pack controls, and those controls used to share test ids based only on the application.
- Each prep pack control (build, open, rebuild, and progress) now has a test id made from the application, the list, and the interview. The page looks and works exactly as before.
- The end-to-end browser test had seeded its interview on the fixed date December 29, 2026. The next day that interview became a past interview and appeared twice, which stopped the test. Neither the Overview change nor the hardening change caused this. The test now seeds an upcoming interview five days from the current date.
- A second browser test covers repeated cards across Upcoming, Follow-ups, and Past and closed, and checks that every test id on the page is unique before and after building and rebuilding the prep pack.

## Docs note. Architecture and security documents

### Why this pull request exists

The repository already had a short security policy, but it did not explain how the app protects your data. There was also no single document that showed how the server, storage, dashboard, and desktop launcher fit together. This pull request expands `SECURITY.md` and adds `docs/ARCHITECTURE.md`, so a reviewer can check the design and the security controls against the code.

### What changed

- **`SECURITY.md`.** Keeps the rule to report privately and adds a supported versions table (`main` and the `v0.1.0` early preview), reporting steps, a summary of the security model, and a list of what is out of scope. The summary covers loopback-only binding, the `Host`, `Origin`, and `X-Dashboard` checks on writes, the strict Content Security Policy, DOM-only rendering, path and symlink confinement, atomic writes with conflict checks, launcher-owned shutdown, and network use. It names the one outbound request: the Learn page can download the public Awesome index from GitHub and cache it for 7 days.
- **`docs/ARCHITECTURE.md`.** A new engineering overview with design principles, a Mermaid diagram of the parts and how data moves between them, the repository layout and the untouched `engine/` boundary, the server and its write gates, SQLite with WAL, 12 numbered migrations and FTS5 search, atomic file writes, the plain JavaScript frontend, the desktop launcher and file opener, the checks and the cross-platform CI matrix, and the trade-offs behind leaving out a framework, a bundler, a vector database, and Electron or Tauri.
- **Not changed.** `README.md`, `CHANGELOG.md`, `engine/`, and all app code are untouched.

### How it is tested

- Claims were compared with the code on `main` at `e30aaab`, and every relative link was checked by script to point at a real file.
- Linux: `npm run format:check`, `npm run guard`, `npm run lint`, `npm run typecheck`, and `npx vitest run tests/guard.test.ts tests/shell-static.test.ts`.
- Claude Code and Codex reviewed the diff against the repository files. Their accuracy findings, such as the scope of the search index, per-route body limits, backup steps for the WAL database, and the private reporting steps, were fixed in a follow-up commit.

## Pre-v1.0 hardening follow-up. Deferred edge cases

- Search profile ids: two configured profile ids longer than 32 characters that share their first 32 characters now get separate ids, each with a short hash of the full id, so each profile keeps its own search filter. A long id whose 32 character form ends with a space is shortened without that space, so the top bar and search agree on it. Ids of 32 characters or fewer keep their own id, even when a longer id starts with it, and long ids with a unique prefix keep the same ids as before.
- Global search: `data-search-pending` is removed as soon as results or an error are shown, so it now means only that a search is pending. The Applications detail panel still leaves focus in the search box while a search is pending or while results are open, because it also checks `aria-expanded="true"`.
- Interview prep packs: an excerpt that ends inside an HTML comment, for example because truncation cut the comment, now closes the comment, so later sections stay visible in the reader. A user section with any heading level placed between a marked checklist and the notes start marker is kept. A delimiter indented 4 or more spaces no longer closes a top-level code fence, so a list-like line inside the fence cannot hide a following appendix, and a heading below a fence that is never closed is still treated as a section boundary. An indented checklist heading that ends with closing hashes is replaced instead of left as a duplicate.
- Prep reader and table of contents: the table of contents lists a heading that follows a closing comment marker on the same line, matching the reader. The reader ends list context at a horizontal rule, so a later line indented 4 spaces is not read as a list fence.
- Edit mode: when a drawer rebuild happens after another load changed the text of the focused field, the saved selection offsets are not reused, because they belong to the old text.
- Tests: regression tests were added in `tests/topbar-routes.test.ts`, `tests/prep-store.test.ts`, `tests/prep-model.test.ts`, `e2e/topbar.spec.ts`, and `e2e/edit-mode.spec.ts`. Each new test fails on the previous commit.
- Review follow-up: a fence opened under a list item can still be closed by a closer indented up to 3 spaces more than the opener, matching the reader before this change. Headings inside any fence never start a managed section, so user text inside an unclosed fence that contains sample managed headings is kept. A user heading that follows a closing comment marker on the same line ends the marked checklist and is kept. The excerpt check and the table of contents treat text after a closing comment marker as a new line, so a second comment opened there is tracked. The reader ends list context at a horizontal rule indented up to 3 spaces.

## Dependency security. Patch development dependencies

- `npm audit` checks installed packages against lists of known security problems. It reported two packages with moderate issues. Together they were covered by three published advisories. The three advisories describe excessive processor time or memory use when these packages compile glob patterns or match filenames. One of them can be triggered even when the pattern itself is trusted, if the filenames being matched come from an untrusted source. Both packages are used only by the linting tools (ESLint and typescript-eslint) during development and testing. The app itself does not use them at runtime.
- These packages are transitive dependencies, meaning Career Arsenal does not list them directly. Other packages install them. Running `npm audit fix` updated only `package-lock.json`, the file that records the exact version of every installed package: `minimatch` from 11.0.13 to 11.0.31, `@isaacs/nonrecursive-glob-match` from 1.1.0 to 1.1.14, and `brace-expansion` from 5.1.4 to 5.1.6, which the new `minimatch` requires. All three stayed on the same major version, so no breaking upgrade or custom override was needed.
- After the update, `npm audit` reports zero vulnerabilities. `package.json`, TypeScript, and all app code are unchanged. To repeat the check, run `npm ci` and then `npm audit`.

## Demo mode. One command to explore the War Room with sample data

### Why this pull request exists

The README roadmap listed a demo mode as still planned. Someone who wants to see the app, such as a recruiter, a friend, or a reviewer, had to copy the small `demo/` folder by hand and point the server at it, and that folder only filled a few pages. This pull request adds `npm run demo`, one command that opens the full War Room with realistic sample data in under a minute, without any setup and without touching a real workspace.

### What changed

- **`npm run demo`.** `arsenal/scripts/demo.ts` creates a new folder named `career-arsenal-demo-...` in the operating system temporary folder, fills it with sample data, starts the normal server on `127.0.0.1`, prints the address, and opens the browser. It works the same on Windows, macOS, and Linux. When you press Ctrl+C, the server stops and the temporary folder is deleted, so running the command again always starts clean. `--port <number>` picks a port (the default starts at 7788 and moves up if that port is busy), and `--no-open` skips opening the browser.
- **Sample data.** `arsenal/src/demo-mode.ts` starts from the tracked fictional `demo/` folder, then writes 28 applications across every pipeline stage with scores, spread over the last 8 weeks, plus interviews in the past and coming days, follow-ups, recurring study blocks, job leads, Ready to Send packets, documents and packets, saved answers, learning paths, platform notes, the websites directory, scan history, email sweep items, action queue items, and an interview prep pack for Northwind Labs. Every date is counted from the day the demo starts, so the charts and schedules always look current. All companies and people are fictional, such as Quinn Hale, Northwind Labs, Paper Lantern Studio, and Blue Heron Analytics, and every link uses example.com.
- **Safety guard.** Before writing anything, demo mode works out where the real workspace and its SQLite database are, using the same rules as the normal server. It refuses to continue unless its folder is one it just created in the temp folder, and unless that folder does not overlap the real workspace, the database folder, the repository, or `engine/`. Links are resolved first. The server it starts gets a cleaned environment with every setting that could point at a real workspace removed, and `CAREER_OPS_ROOT` set to the demo folder. The demo folder also gets a marker file. If the server is asked to run in demo mode, it refuses to start before opening any database unless the data folder is a marked demo folder sitting directly inside the temp folder and named with the demo prefix. A copied marker in a real workspace is not enough. Before creating anything, demo mode also checks that the temp folder itself is not inside the real workspace or the repository, and it copies only a fixed list of regular files from `demo/`, never links or stray files.
- **Demo Mode chip.** The server answers `GET /api/demo` with `{ ok: true, demo: true }` only in demo mode. A small gold chip labeled Demo Mode then appears in the top bar and on the prep pack page, styled like the existing gold Interviews chip. It stays hidden in a normal workspace.
- **Writes.** Edits made in demo mode are saved normally, but only inside the throwaway demo workspace and its database. They disappear when the demo stops.
- **Shutdown.** The launcher starts the server with a private message channel between the two processes. If the launcher is closed or killed without a chance to clean up, that channel closes, and the server stops itself and deletes the throwaway folder, so no demo server keeps running in the background. On Windows, ending the launcher from Task Manager or with taskkill also ends the server, so neither can clean up. For that case the launcher marks its new folder and starts a small detached cleanup helper (`arsenal/scripts/demo-watchdog.ts`) before adding sample data. On Windows, a short-lived intermediate process starts that helper so it sits outside the launcher's process tree. The helper waits until both the launcher and the server are gone, then deletes only this run's workspace and its matching browser profile, whose name is derived from the workspace name. Both folders must pass the same safety checks as a normal demo start. If a file is still locked, the helper retries for up to 30 minutes. A power loss, or a terminal that closes and ends every process it owns, can still leave a temporary folder behind. The browser window the demo opens uses its own profile folder beside the demo workspace, so an open window cannot stop the workspace from being deleted on Windows. If the folder still cannot be deleted, the launcher says so and prints its location instead of claiming it was deleted.
- **Lock files.** Profile and Targeting edits normally keep their cross-process lock files in a hidden folder under the home folder. In demo mode the launcher points those locks at a folder inside the throwaway demo workspace, so a demo run leaves nothing behind in the home folder. If that folder is a symbolic link or a Windows junction, or the setting points anywhere else, the edit is refused.
- **Top bar spacing.** With the extra sample search profiles and the Demo Mode chip, the single-row top bar could squeeze the "Career Arsenal" name, clip a profile label, or let status controls overlap Search. The shared top bar now measures the actual controls and the available width on desktop screens (1201 px and wider). When space runs short, it first tightens spacing, then hides the date, then hides the last-scan text. If the controls still do not fit, it switches to two rows and moves the side navigation down to match. If a workspace has more profiles than even the first row can hold, the profile switcher scrolls sideways. The layout updates when the window or the header content changes, using CSS attributes and no inline styles. This applies to every workspace, not only the demo.
- **KPI sparklines.** The four Overview KPI cards drew 14 small bars. With sparse daily counts most bars were either full height or a 2 px baseline, which read as dense vertical stripes. They are now line sparklines with a soft area underneath and a dot on the latest day, drawn as SVG with attributes and CSS classes so the strict Content Security Policy stays intact. Points are spaced evenly across the same fixed width, so any series length stays readable.
- **Action Queue source label.** Demo Action Queue items show "Added Dec 30 · Sample Data" instead of "Demo", so the source reads as a plain label in the same chip style.

### How it is tested

- `tests/demo-mode.test.ts` checks the guard (repository, engine, real workspace, folders outside temp, linked folders, and a temp folder that is the real workspace), the cleaned environment, the marker check, relative dates, that every page has data, that only example.com email addresses appear, that a real workspace is unchanged after a demo run, that a marked folder outside the temp folder is never treated or deleted as a demo, that the real workspace is still found when PORT is invalid, that demo PDFs are valid, that scan log headers parse and no scan time is in the future, and that the server refuses demo mode on an unmarked workspace. It also checks Windows paths on different drives, demo lock folders including linked ones, and that the cleanup helper deletes only its own run's folders.
- `e2e/demo-mode.spec.ts` runs the demo launcher, visits every page plus the prep pack, checks the Demo Mode chip and page content, and checks for zero Content Security Policy violations. It also checks that the normal server reports demo mode as off. A separate browser test checks the top bar at eight screen widths, including with extra search profiles, to make sure the controls never overlap.

## Docs note. v0.2.0 release prep

This pull request prepares the second early preview release, `v0.2.0`. Normal startup and app behavior stay the same. It does not create a tag or publish a GitHub Release (the download page GitHub makes for a tagged version). Publishing happens only after the owner approves it.

- **Version.** The root version in `package.json` and both root version entries in `package-lock.json` moved from `0.1.0` to `0.2.0`. Dependencies were not changed.
- **Changelog.** The `Unreleased` section in `CHANGELOG.md` became `[0.2.0] - 2026-12-31`, and a fresh empty `Unreleased` section was added above it for future changes. The changelog has no compare links to update.
- **README.** The roadmap now names `v0.2.0` as an early preview, lists Demo Mode as available, and keeps one-line installers, packaged downloads, and more documentation as planned. The Overview description and the three README screenshots were replaced with fresh captures from `npm run demo`, taken at 1440x900 with double pixel density. Every screenshot shows fictional data.
- **Out of scope.** The social preview image is uploaded separately in the repository settings on GitHub. It is not used by the README, so it is not committed.
- **Review follow-up.** The changelog now includes the second Overview update (Pipeline Flow, Applications per Week, Insights, and the other dashboard panels), and the README feature table describes the current Overview. The fallback version used only when no app version is available, `DEFAULT_APP_VERSION`, also moved to `0.2.0`. `SECURITY.md` now lists `v0.2.0` alongside `v0.1.0` as a supported version. If publishing happens after 2026-12-31, update the changelog date to the publish date.
- **Plain-English changelog.** The `0.2.0` entries in `CHANGELOG.md` now describe each feature from the user's point of view, with consistent capitalized names and without internal development terms or technical endpoints. The `0.1.0` section is unchanged.

## Tests. Ready to Send result message and test reliability

- **The race.** The Ready to Send page shows a detailed message after Approve All, including how many packets were skipped because they still need a cover letter. Every successful approval also sends a live refresh to open pages. If that refresh rendered after the detailed message, `syncUndoBanner()` in `arsenal/public/js/pages/ready.js` replaced it with the generic "Approve All changed 2." message. This made `e2e/ready.spec.ts` fail occasionally in CI.
- **The fix.** The page now remembers the detailed result and keeps showing it across refreshes, and when the user opens and cancels another confirmation. Each new approval batch gets a unique identifier, stored with the existing Undo data, so no database migration is needed. Older saved batches remain undoable. If the number of approvals that can still be undone changes, or another tab approves a different batch, the page shows the updated generic count. A newly loaded page still shows the generic message from the saved Undo state.
- **Multiple tabs.** After Approve All, the page waits for the latest queue refresh and bases the message and Undo button on the current saved state. When the message sits beside an Undo button, feedback from an Approve All action that changed nothing is replaced by the saved Undo state on the next refresh. Undo sends the identifier of the batch shown on the page, and the server refuses to undo a different batch. Older API clients can still send an empty Undo request, which retains the previous behavior. The page disables Approve All until its request and refresh finish, and a completed Undo shows any newer batch approved elsewhere.
- **Regression tests.** Browser tests check the detailed message after a live refresh, the updated count after one approval changes, and the fallback after reloading. Other tests cover two tabs, a batch that changes before the approval response arrives, a rejected stale Undo, and an action that approves nothing. A unit test checks that two batches saved at the same time have different identifiers and that older Undo records still work.
- **Dates.** A sweep of the unit and browser tests found that the remaining fixed dates are paired with an injected clock, are only stored and displayed values, or represent past events that stay in the past (such as an old scan that is always stale). The full unit suite passed with the clock moved to January 1, January 15, and June 1, 2027, and to March 1, 2030. The full browser suite passed in January and June 2027. No fixture dates were changed, because none of the checks depended on a fixed date staying recent or upcoming.
- **Enlarged text.** The two Overview browser tests that use 200% text now add a constructed stylesheet through `document.adoptedStyleSheets`, which the Content Security Policy allows.
- **Confirmation.** If an Undo finishes while the user is confirming another Approve All, the confirmation message stays in place and Undo remains hidden. The page sends Undo only for a batch it has displayed.

### Follow-up: Action Queue focus and backup history test

- **Action Queue focus.** On macOS CI, the focus check at the end of the Action Queue test failed while the Completed summary had focus and the previous Check off was still being saved. Collapsing the strip during that save hid the summary but did not move focus immediately. The browser dropped focus afterwards, which the app recorded as if the user had clicked blank space, so the finished save did not move focus to **Show all**. In `arsenal/public/js/action-queue.js`, a collapse during a save now moves focus from the Completed summary to **Show all** immediately. A browser test holds the save open and checks this order directly.
- **Backup history.** The retention test in `tests/edit-store.test.ts` created 105 real edits. Each edit makes three atomic writes, and each write flushes to disk, so the test exceeded its 15 second timeout on a busy Windows computer. The test now creates one real backup, copies it to prepare 100 history entries, and performs one more edit. It checks that the oldest entry was removed and that an unrelated file remains. The app still flushes every write to protect saved edits.
- **File watcher startup.** On the next macOS CI run, the atomic replacement test in `tests/server-watcher.test.ts` timed out after 3 seconds, having changed the file immediately after creating the watcher. macOS starts delivering filesystem events asynchronously, so that first change can be missed. The test now changes a separate probe file until the watcher responds, then performs each of the four atomic replacements once. Each replacement requires a native filesystem notification from the watched folder for that file, or an unnamed notification, and an application callback that sees the new content. These notifications may arrive in either order.

## Releases. Release archives, checksums, and provenance

### Why this pull request exists

People who download a release need a way to check that the downloaded archive is the one the project built.

### What changed

- `scripts/release-assets.ts` builds a `.tar.gz` and a `.zip` from a tag with `git archive`, under a single `career-arsenal-<tag>/` folder, and writes `SHA256SUMS`. It uses only committed files and fixed archive settings, including UTC timestamps for ZIP files, so repeated builds of the same tag with the same tools produce the same bytes.
- `.github/workflows/release-checksums.yml` runs when a release is published and can be started manually for an existing tag. It checks out the tooling from the default branch, so it also works for older tags that predate the script. The build job can read the repository and create attestations. Only the upload job has permission to write to the repository. In addition to standard build provenance, a signed attestation records the release tag, the archived commit, and the tooling commit.
- `scripts/release-upload.ts` checks all existing release assets before uploading, keeps identical files, and refuses to replace different ones.

### How it is tested

`tests/release-assets.test.ts` builds archives in a temporary Git repository and tests uploads against a simulated GitHub API. A CI job builds the current commit twice, compares the results, and runs `sha256sum -c`, without uploading anything.

## Installers. One-line installers for Windows, macOS, and Linux

This pull request adds WinUtil-style one-line installers (`install.ps1` and `install.sh`) at the repository root so non-developers can install, upgrade, try Demo Mode, and uninstall Career Arsenal without cloning the repository or using administrator privileges.

- **Per-user layout and data separation.** App files install to `%LOCALAPPDATA%\CareerArsenal` on Windows and `~/.local/share/career-arsenal` on macOS and Linux. User data defaults to `~/CareerArsenal` on all platforms and is kept outside the app folder. Both scripts reject install and data paths that match or nest inside each other.
- **Prerequisite check.** Both installers check for Node.js 22.18+ (22.x) or 24+ (rejecting Node 23 and older versions) before downloading anything. If Node.js is missing or unsupported, the installer prints exact install steps (`winget`, Homebrew, or nodejs.org) and exits without modifying the system.
- **Release download and verification.** By default the installers query the GitHub Releases API, preferring the latest stable release and falling back to the latest published pre-release (currently `v0.2.0`), confirm the resolved tag format, download the uploaded `career-arsenal-<tag>.tar.gz` or `.zip` release asset when it is published and require a matching SHA-256 checksum, and otherwise download GitHub's automatic source archive and verify a SHA-256 checksum asset when one is published. Pinning a tag uses `--version` / `-Version`, unpinned branches require an explicit `--ref` / `-Ref` flag, and CI/local testing uses `--from-dir` / `-FromDir`.
- **Fast production install and staged rollback.** Because Career Arsenal runs TypeScript natively on Node 22.18+ and 24+, the installer runs `npm ci --omit=dev --ignore-scripts` (2 runtime packages) inside a unique staging folder on the install volume, writes `engine/.career-ops-data` pointing to the user data folder, and keeps a backup of the previous `app` folder until metadata and launcher shim publication succeed, restoring it on failure.
- **Launcher and uninstall.** The installers create a `career-arsenal` CLI shim (wrapping `arsenal/scripts/launch.ts`, `serve.ts`, and `demo.ts`) on user PATH (or print shell profile instructions on POSIX) and a per-user Start Menu shortcut on Windows. Passing `--demo` / `-Demo` launches Demo Mode after install. `--uninstall` / `-Uninstall` stops any managed server and removes app code, shim, PATH entry, and shortcut while keeping user data unless `--purge` / `-Purge` is confirmed.
- **Tests and CI.** Added `tests/installers.test.ts`, `shellcheck` and `PSScriptAnalyzer` lint steps, and a cross-platform `installer` CI job (Ubuntu, macOS, Windows) that installs from the pull request checkout, starts the server, checks `http://127.0.0.1:17895/api/health`, upgrades, uninstalls, and purges.
- **Review hardening.** Local installs from a git checkout copy only git-tracked files, so personal files such as `engine/cv.md` or `engine/config/profile.yml` never land in the app folder. Install, upgrade, and uninstall take a per-install lock so two runs cannot collide. Junctions and symbolic links used as the install or data folder are refused, and Windows resolves junctions before checking that app and data folders do not overlap. The user data folder is prepared before the old app is replaced, and a failed install rolls back the app, metadata, and launcher (a failed fresh install removes its partial files). The Windows launcher calls the exact Node.js executable that passed the version check. A Start Menu shortcut is recorded only after it was created, and uninstall removes it only if it points at this installation. After uninstall, purge needs `--data-dir` / `-DataDir` because the saved settings are gone, and the uninstall message prints that exact command. On macOS and Linux the purge confirmation is read from the terminal even when the script was piped in.

## Docs note. v0.3.0 release prep

This pull request prepares the third early preview release, `v0.3.0`. It does not create a tag or publish a GitHub Release. Publishing happens only after the owner approves it.

- **Version.** The root version in `package.json` and both root version entries in `package-lock.json` moved from `0.2.0` to `0.3.0`. Dependencies were not changed. The fallback version `DEFAULT_APP_VERSION` also moved to `0.3.0`, and `SECURITY.md` lists `v0.3.0` as a supported version.
- **Changelog.** The Unreleased section became `[0.3.0] - 2027-01-01`, and a fresh empty Unreleased section was added above it. The bottom of `CHANGELOG.md` now lists links comparing each release with the previous one. If publishing happens after 2027-01-01, update the changelog date to the publish date.
- **README.** The status and roadmap now list one-line installers and release checksums as available. Packaged downloads and more documentation remain planned.
- **Compatibility test.** `tests/release-installer-compat.test.ts` creates a temporary Git repository with an annotated tag, runs `scripts/release-assets.ts` on that tag, and serves the resulting archive and `SHA256SUMS` from a local fixture server. On macOS and Linux it runs `install.sh` with a replacement `curl` command; on Windows it runs `install.ps1` in Windows PowerShell with the API address changed in a temporary copy. Both installers use their normal verification and extraction code. The test checks that the installed files come from the tagged commit and that a changed archive is rejected before installation.
- **Review follow-up.** The README now distinguishes automatic checksum verification from manual build provenance verification. `RELEASING.md` and the release notes tell readers to wait until both archives and `SHA256SUMS` are available before installing a newly published release.

## Docs note. Release source attestation verification

The release workflow originally used a link to a section of `SECURITY.md` as the source attestation's predicate type. GitHub stores that attestation, but its listing API rejects a `predicate_type` filter containing a `#` fragment with HTTP 422. Future workflow runs now use a fragment-free identifier. The existing v0.3.0 attestation is immutable; `SECURITY.md` documents a separate command that retrieves it through the accepted prefix and requires the exact original predicate type in the verified result. The README also tells users to wait for release files, and the installer compatibility test comment now describes only what that test checks.
