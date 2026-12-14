# Architect walkthrough

This document explains Career Arsenal to a reader who is not yet a coder. Section 0 is the foundation. Later sections are empty headings. Each later pull request fills in its own section.

Words in `code style` are names of files, commands, or folders. You can find them in the repository.

## Section 0. Foundation

### Who this is for

You can read this section without knowing how to program. It uses this repository as the example for every word. When a later section says "open a pull request", this section is the place that says what that means.

### The words

**GitHub** is a website that stores a project and shows its history. It is also the place where people propose changes and where robots run checks. This project lives at `https://github.com/SH0T250/career-arsenal-app`. The repository is private. Private means only the people you invite can see it.

**A repository** (often shortened to "repo") is the project folder plus its history. The folder holds the files. The history holds every saved change, who saved it, and the message they wrote. Cloning the repository copies both the files and the history onto your computer.

**A commit** is one saved change. It has a message, such as "Import engine release v1.41.0", and a long id that never changes. If you need to point at an exact snapshot, you use that id. Commits stack. The newest commit remembers its parent, which remembers its parent, and so on back to the first commit.

**A branch** is a name that points at a commit, and that moves forward when you add commits. `main` is the branch people trust. Work happens on another branch so `main` stays still until a person accepts the work. This foundation is on a branch named `cursor/pr0-foundation-230d`. Nothing in this work was pushed to `main`.

**A pull request** (a PR) is a proposal. It says: here is a branch, please compare it with `main`, and merge it if you agree. Merge means "make `main` include these commits". GitHub shows the difference, the checks, and a place to comment. The owner reviews every pull request in this repository. Robots may open a pull request. They do not merge it.

**CI** means continuous integration. It is the habit of running the same checks on every proposed change, on a clean machine, before anyone merges. If a check fails, the pull request is not ready. "Green" means the checks passed. "Red" means at least one failed.

**A GitHub Action** is a small robot GitHub runs for you. The instructions live in `.github/workflows/`. A workflow is one file of those instructions. This repository has two. `ci.yml` runs the checks on every pull request and on every push to `main`. `upstream-sync.yml` runs once a week, and also when someone starts it by hand.

**A release tag** is a name stuck to one commit, used to mark a version people can rely on. Tags look like `v1.41.0`. They do not move. A branch name moves every time someone commits. A tag stays on the commit it was given. We follow release tags for the imported engine, not the moving tip of its `main` branch, because that tip changes most days and a tag is a version someone chose to publish.

**Upstream** means the project we import and update from. We did not write it. We keep a copy so Career Arsenal can use it. The copy in this repository is the `engine/` folder. The project's name, its address, and its copyright are in `NOTICE` and `LICENSE`. This walkthrough does not repeat the name, because our own pages are Career Arsenal.

**A fork** is GitHub's "copy this whole repository under my account" button. The fork stays tied to the original. Your files and their files share one root, so your README and their README want the same path. Updating the fork means merging their new commits into that same root. Every file you edited in a path they also edit becomes a conflict you must resolve by hand.

**An import** copies their files into a folder inside our repository and records which version we took. Their files stay as they published them. Our files live somewhere else. An update replaces that folder from a newer release tag and opens a pull request. We chose an import, not a fork, so our README, our checks, and our application code do not sit on top of their files.

**The weekly sync** is the robot in `upstream-sync.yml`. Every Monday at 14:00 UTC it asks the upstream project whether a newer release tag exists.

- If we are already on that tag, it stops. It does not open a pull request.
- If a sync pull request is already open, it stops. It does not open a second one.
- If a newer tag exists, it copies that release into `engine/` on a branch named `sync/engine-vX.Y.Z`, runs the tests, and opens a pull request into `main`. The pull request body lists the test results.
- It never merges. It never pushes to `main`.

A pull request that a workflow opens with the default GitHub token does not start other workflows. That is a GitHub safety rule, so a robot cannot accidentally trigger itself forever. Because of that rule, the sync workflow runs the test suite itself and writes the results into the pull request. A person still reads them and decides.

You can start the same workflow by hand and ask for a dry run. A dry run prints the decision and opens nothing. The command on your own computer is the same idea:

```bash
node arsenal/scripts/upstream-sync.ts --dry-run
node arsenal/scripts/upstream-sync.ts --dry-run --current 1.40.0
```

The first command should say we are up to date when the recorded version is the newest release. The second pretends we are still on 1.40.0, so it can show what a newer tag looks like, and it still opens nothing.

The scheduled workflow and the manual button use the copy of the workflow file that is on `main`. They start working after this pull request is merged. Until then, the dry run and the tests in this repository are the proof.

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

CI runs the same checks on Ubuntu (Linux), macOS, and Windows. One operating system would be cheaper and faster. It would also hide bugs that only show up elsewhere: backslashes in paths, different line endings, and tools that exist on Linux and not on Windows.

The person who will use this works on Windows and also has a Mac. Linux is what the automation itself uses. All three are in the matrix so a green pull request means all three, not "green on the machine I happen to have".

The engine suite is large. CI runs it with the engine's own `--quick` flag, split into two shards, which is the same shape the engine uses for its own pull requests. `--quick` skips building a Go dashboard that ships inside the engine. That build needs a Go toolchain and is not the job-search data path this foundation is proving. The Node test suite still runs. A full local run of that suite against this import passed: 28178 tests, 0 failures. Warnings in that run are the engine skipping browser checks when Chromium is not installed. CI installs the engine with `--ignore-scripts`, so those skips are expected there too. On Windows, CI also points temporary files at the runner's fast disk. The default Windows temp path uses a short folder name, and one engine check compares paths by text and fails when the two spellings differ. One part of that suite is not required. The engine runs every web unit test in a single child process and stops that child after 3 minutes. On GitHub's Windows runners the child is killed for taking too long. On Linux it often exits without a useful error. CI still runs it. If that batch is the only failure in the shard, the check passes. Any other failure still fails the check.

### Why the guards exist

A guard is a check that fails the build when a rule is broken. Remembering the rule is not the control. The computer is.

`npm run guard` reads every text file we own and fails if it finds:

- An excluded feature name. The names live only in `arsenal/guard.config.json`. The check skips that file, because the list has to be written somewhere. It also skips `engine/`, `LICENSE`, `NOTICE`, and the sync config. The engine is not ours, we are not allowed to edit it, and its tests use ordinary English that overlaps short words. Our pages must not grow those features, including under a new name.
- The upstream product name, except in the license credit, the notice, and the sync config. Engine variable names such as `CAREER_OPS_ROOT` are allowed, because the engine reads them.
- An em dash in our Markdown and interface copy. A hyphen is fine. The engine's own files are full of em dashes. We do not scan them, and we do not edit them to satisfy our rule.
- Personal-data markers: an email address that is not on an example domain (or GitHub's noreply bot domain), a home-directory path, and any extra marker added to the guard config.

The planning notes mentioned one abbreviation for an excluded feature and did not spell it. It is not in the list. Add it to `bannedPhrases` or `extraPersonalTokens` in the guard config if you want it checked. Those lists are the only place the excluded names should appear.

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

1. A real job search never enters git. `.gitignore` ignores `data/`, `reports/`, `output/`, `jds/`, a root `cv.md`, `portals.yml`, and `.env` at the repository root. The engine has its own ignore rules for the same kinds of files inside `engine/`.
2. `demo/` is the exception on purpose. It is fictional, it is committed, and a test fails if it does not match the contract. The companies are made up. The only email is `quinn.hale@example.com`. Every careers link is on `example.com`, and every demo board is turned off.
3. The engine's default data folder is the engine directory itself. Set `CAREER_OPS_ROOT` to use another folder. A relative value is resolved from the engine directory, which is why the README runs that command from `engine/` with `../demo`.
4. The demo test does not reimplement the tracker. It calls the engine's parser, the engine's pipeline headings, and the engine's scan-history reader. It loads the legal status names from the engine's state template and the legal ledger sources from the engine's source. If the engine's contract changes, this test fails instead of quietly accepting a demo the engine can no longer read.
5. `npm run seed` writes `demo/`. Running it twice writes the same bytes. If the target already contains a tracker or a profile that is not this demo, the script refuses unless you pass `--force`. That is so a tired command cannot overwrite a real data folder.
6. Once a week the sync robot may replace `engine/` from a newer release tag. Your ignored files are not in that diff. The pull request is the place you see what the engine changed before you accept it.

### How to run the checks

From the repository root, with Node.js 22:

```bash
npm install
npm run check
```

That is the same sequence CI runs for our code: typecheck, lint, format, test, guard. CI then runs the engine suite as a separate job.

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
- The repository stays private. Nothing was deployed, and nothing was purchased.

## Later pull requests

Each heading below is a placeholder. The pull request that builds that module replaces the placeholder with what was built, why that design won, how the data flows, and how to explain it.

## PR 1. Server core and security

Not started. This section will be written when that pull request is built.

## PR 2. Design shell and Settings

Not started. This section will be written when that pull request is built.

## PR 3. Live updates

Not started. This section will be written when that pull request is built.

## PR 4. Applications and selected role

Not started. This section will be written when that pull request is built.

## PR 5. Overview

Not started. This section will be written when that pull request is built.

## PR 6. Profile tabs

Not started. This section will be written when that pull request is built.

## PR 7. Interviews

Not started. This section will be written when that pull request is built.

## PR 8. Job leads

Not started. This section will be written when that pull request is built.

## PR 9. Email sweep

Not started. This section will be written when that pull request is built.

## PR 10. Action queue

Not started. This section will be written when that pull request is built.

## PR 11. Ready to send

Not started. This section will be written when that pull request is built.

## PR 12. Documents and packet mirror

Not started. This section will be written when that pull request is built.

## PR 13. Answers

Not started. This section will be written when that pull request is built.

## PR 14. Learn

Not started. This section will be written when that pull request is built.

## PR 15. Platforms and websites

Not started. This section will be written when that pull request is built.

## PR 16. Targeting

Not started. This section will be written when that pull request is built.

## PR 17. Scans and source health

Not started. This section will be written when that pull request is built.

## PR 18. Tools and connectors

Not started. This section will be written when that pull request is built.

## PR 19. Edit mode

Not started. This section will be written when that pull request is built.

## PR 20. Interview prep pack

Not started. This section will be written when that pull request is built.

## PR 21. Desktop integration

Not started. This section will be written when that pull request is built.

## PR 22. Engine additions: parsers and sources

Not started. This section will be written when that pull request is built.

## PR 23. Engine additions: urgent alerts

Not started. This section will be written when that pull request is built.

## PR 24. Engine additions: patches

Not started. This section will be written when that pull request is built.

## PR 25. Demo mode, docs, and first release

Not started. This section will be written when that pull request is built.
