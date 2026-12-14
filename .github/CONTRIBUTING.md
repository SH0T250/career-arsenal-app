# Contributing to Career Arsenal

Thanks for looking. The owner reviews every pull request. Please open a pull
request against `main` and wait for that review. Do not merge it yourself, and
do not push to `main`.

## Local check

You need Node.js 22.

```bash
npm install
npm run check
```

That one command type-checks, lints, checks formatting, runs the tests, and
runs the guards.

## What not to change

- Do not edit files under `engine/`. That tree is an imported release. Updates
  arrive through the weekly sync pull request.
- Do not commit anything from `data/`, `reports/`, `output/`, a CV, or `.env`.
  Those are a person's real files. Use `demo/` for fictional examples.
- Do not add personal names, real email addresses, home-directory paths, or
  secrets.
- Do not use an em dash in our Markdown or interface copy. A hyphen is fine.
- Paid experiments, if they ever exist, belong under `pro/`. Do not add a
  license check there unless a later pull request says so.

## Pull requests

Use a branch, describe what changed and how to try it, and keep the diff to
one topic. The pull request template is the checklist.

## Tests

Tests should prove behavior a person can observe: a file parses, a bad file is
refused, a newer release is detected, an up-to-date repository is left alone.
Do not assert private helper details that can change without changing the result.
