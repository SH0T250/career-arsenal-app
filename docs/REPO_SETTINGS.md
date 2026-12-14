# Repository settings checklist

These are GitHub settings. They are not code, so this pull request cannot flip them. The owner applies them after reading this list. Leave the repository private.

## Branch protection on main

After the first green CI run, protect `main`:

- Require a pull request before merging.
- Require the CI checks from `.github/workflows/ci.yml`.
- Do not allow direct pushes, including from administrators, once the required checks exist.
- Do not let the weekly sync merge its own pull request.

The check names appear on the first pull request. Copy them into the required-check list after they have run once. Requiring a check that has never run will block every merge.

## Actions permissions

The weekly sync opens a pull request and pushes a `sync/engine-v*` branch. It never pushes to `main`.

In Settings, Actions, General:

- Allow GitHub Actions to create pull requests.
- Give the workflow token read and write permission for contents, or keep the default read-only setting only if the workflow `permissions` block is still allowed to write. If a sync run fails with a 403 on `git push` or `gh pr create`, this setting is the first place to look.

No extra secret is required for the foundation sync. It uses the default workflow token, then runs the tests itself because that token does not start other workflows.

## What not to turn on

- Do not make the repository public until you decide to.
- Do not enable workflows that live under `engine/.github/`. GitHub only runs workflows in the root `.github/workflows/` directory, which is the set this repository owns.
- Do not add a sponsor account to `.github/FUNDING.yml` until one exists. The entries there are comments on purpose.
