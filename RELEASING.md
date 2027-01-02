# Releasing Career Arsenal

When a maintainer publishes a GitHub release, including a pre-release, the **Release checksums** workflow builds two source archives from that release's tag and attaches three files to the release:

- `career-arsenal-<tag>.tar.gz`
- `career-arsenal-<tag>.zip`
- `SHA256SUMS`, which lists the SHA-256 checksum of each archive

Each archive contains one top-level folder named `career-arsenal-<tag>/`. The workflow also creates a signed build provenance attestation for the two archives. GitHub's automatic **Source code** downloads are separate files and are not covered by `SHA256SUMS`.

## Publish a new release

1. Make sure the release changes are merged into `main` and CI on `main` is green.
2. Open https://github.com/SH0T250/career-arsenal-app and sign in.
3. On the **Code** tab, click **Releases** on the right side.
4. Click **Draft a new release**.
5. Click **Choose a tag**. Select an existing tag, or type a new version such as `v0.3.0` and click **Create new tag** with `main` as the target. If you select an older tag that does not contain this workflow, use the manual steps below after publishing.
6. Enter the **Release title**, for example `Career Arsenal v0.3.0`, and write the release notes.
7. Do not upload files named `SHA256SUMS`, `SHA256SUMS.txt`, `checksums.txt`, `career-arsenal-<tag>.tar.gz`, or `career-arsenal-<tag>.zip`. The workflow adds those files.
8. If this is an early preview, check **Set as a pre-release**.
9. Click **Publish release** (the button says **Publish pre-release** for a pre-release). Saving a draft does not start the workflow.
10. Open the **Actions** tab and click **Release checksums** in the left sidebar. Wait for the run to show a green check mark.
11. Return to the release and expand **Assets**. Confirm that the two archives and `SHA256SUMS` are listed.
12. Announce the release only after all three files are available. Before the archives are attached, the installer can use GitHub's automatic source archive without a checksum check. If an archive is attached before `SHA256SUMS`, the installer stops.

## Add checksums to an existing release

Use this for releases published before this workflow existed, such as `v0.2.0`, or to retry a failed run.

1. Open https://github.com/SH0T250/career-arsenal-app/actions and sign in.
2. In the left sidebar, click **Release checksums**.
3. Click the **Run workflow** dropdown on the right side of the list.
4. Leave the branch set to **main**.
5. In the **Existing published release tag** field, enter the tag exactly as published, for example `v0.2.0`.
6. Click the green **Run workflow** button.
7. Refresh the page and open the new run. Wait for a green check mark, then check the release's **Assets**.

## If the workflow fails

Open the failed run and read the error in the red step. Fix the cause.

If only the **Upload release assets** job failed and the run is less than seven days old, click **Re-run jobs**, then **Re-run failed jobs**. This uploads the original attested files without rebuilding them.

Otherwise, run the whole workflow manually for the same tag.

- The release must already be published.
- The workflow never replaces an existing file with different content. If a file is already attached and is identical, the workflow keeps it. If it differs, the workflow stops before uploading anything. Compare the files before deciding whether to remove the existing file yourself. Prefer publishing a new release over replacing files that people may already have downloaded.
- If GitHub's immutable releases feature is enabled, GitHub does not allow files to be added after a release is published. This workflow needs to be able to add files to the published release.

## Build the files locally

With a supported Node.js version and Git, from a clone that has the tag:

```bash
node scripts/release-assets.ts --tag v0.2.0 --out ../career-arsenal-release
```

The output directory must be new or empty. Rebuilding the same tag produces the same bytes in clean clones with the same versions of Git and Node.js and no local Git attribute overrides. In a partial upload, a later retry after Git or Node.js changes can stop because the rebuilt archive differs; do not overwrite files that people may already have downloaded. Different compression library versions can change the compressed bytes without changing the extracted files. This command only writes local files; it does not upload anything. To build from the current commit without a tag, use `--current` instead of `--tag v0.2.0`.

See [SECURITY.md](SECURITY.md#verifying-release-downloads) for verification steps.
