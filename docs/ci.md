# Continuous integration

Code reviews finish locally before a branch is pushed and its pull request opens.
GitHub runs builds and tests automatically when a pull request opens, reopens,
receives a commit, or becomes ready for review.

The required `reviewed-ci` Actions check passes only when source preparation and
all twelve Linux and Windows jobs succeed. A failed, cancelled, or skipped build
cannot pass it. Merge only after this check passes on the current revision and
every review conversation is resolved. No GitHub reviewer result or manual CI
request is required for normal pull requests.

## Build revisions and retries

Pull requests build their immutable head commit, including fork contributions.
CI helpers and the Node version come from the workflow revision so older PR
branches do not need to contain those files. Build jobs check out these controls
under `dev-temp/workflow-controls`, keeping the application source and its pnpm
version pinned to the PR head.
Build jobs have read-only permissions and do not retain checkout credentials.

Five Linux jobs and seven Windows jobs can run in parallel on separate
machines. A failure in one job leaves the others running. Both platforms
run the following five jobs.

- The installer job (`Linux` or `Windows`) builds the app, packages the
  installers and uploads them. `Windows` tests a fresh installation with the
  actual Windows installer (MSI) before uploading it.
- The checks job runs `pnpm check` and `pnpm test`.
- Three desktop jobs each build the app and run a share of the Electron
  tests. Playwright splits individual tests across the three jobs, including
  tests from the same file. Each runner uses one worker so only one test at a
  time controls its desktop. Linux uses a virtual display (Xvfb).

Two more Windows jobs test upgrades independently of the fresh installation.
`Windows upgrades` tests an upgrade with two copies running, then recovery
and rollback. `Windows refusal` tests what happens when an app refuses to close.

Only `Linux` and `Windows` upload installers. Once the fresh installation,
policy restoration and diagnostic uploads succeed, `Windows` can upload its
MSI even if another job is still running or has failed. Publishing a release
requires all twelve jobs to succeed.

## Windows installer tests

The `Windows` job drives the MSI wizard through its final **Run Downpad**
checkbox, checks the installed files and registration, waits for the application
window, and uninstalls the test copy. After Next or Install, the driver clicks nothing
until that dialog closes, because its controls can disappear between a read and
a click, and the next dialog can appear before the old one closes. It still
checks every window for installer errors, rejects font-style lookup failures
in the MSI log, and captures the installation-scope page for visual review.
`pnpm test` replays dialog sequences through the driver's decisions on both
platforms.

`Windows upgrades` and `Windows refusal` each build synthetic `0.0.1` and
`0.0.2-rc1` packages on their own machine. Only `Windows upgrades` also builds
`0.0.2-rc2` for recovery. Neither job transfers packages to the other. Both
use the application's release-version script from the source commit and the
normal packaging steps, skipping compression only for these test packages.
The fresh install test still uses the normally compressed installer.

`Windows upgrades` starts with two copies of the stable version running under
separate profiles. Before the upgrade, each copy must show its own Markdown
file and record that file in its profile's session. The installer must close
both copies and their Electron helper processes before **Finish** launches
the candidate. This also catches incorrect numeric Windows executable versions
even when the PR artifact uses `0.0.0`.
Older branches must include the numeric-version fix to pass these checks.

A recovery scenario removes only the executable from a registered `0.0.2-rc1`
test installation, then upgrades to `0.0.2-rc2`. Both packages have the same
numeric MSI version. The wizard must restore the intended files and launch the
app. This simulates the missing-executable state without recreating every step
of a historical failed upgrade.

A rollback scenario installs the stable fixture, then injects a failure into a
disposable copy of the candidate MSI after it removes the previous product.
The upgrade removes the old product after `InstallInitialize`, inside Windows
Installer's transaction. The test requires error 1603, the previous product's
registration and exact executable and app payload bytes, and a working app
window after rollback. It then upgrades with the unmodified candidate and checks
the wizard's launch again. The injected failure never enters a published MSI.

`Windows refusal` uses small test windows named `Downpad.exe` and
`md-easy.exe`, one at a time. Each records the installer's close request and
refuses it. The silent upgrade must fail at the close guard before validation
or old-product removal, leave the refusing process alive, and preserve the old
product registration and exact executable and app payload bytes. The fixtures
run outside the installation folder so a locked installed file cannot cause
the expected failure. This checks the MSI's response to refusal without
automating the editor's unsaved-changes dialog. The test then stops its own
fixture and completes a normal wizard upgrade. Both running-app scenarios
also inspect the compiled MSI's execution order.

The tests use isolated app profiles. Synthetic packages stay under `dev-temp/`
and are never published. Each scenario runs in a separate PowerShell process with
an independent ten-minute deadline. Cleanup shares a two-minute wait budget
across products and retries. Timestamped progress records identify the last
operation if a native call stops returning. A supervisor timeout fails the test
and stops its process tree without terminating the shared Windows Installer
service. Forced termination can leave a test installation behind on the
disposable runner, so a failed scenario stops later scenarios on that machine.
Tests on other machines continue.

On disposable GitHub-hosted Windows runners, CI temporarily sets the Windows
Installer [`DisableAutomaticApplicationShutdown` policy](https://learn.microsoft.com/en-us/windows/win32/msi/disableautomaticapplicationshutdown)
to `1`. The runner's provisioning process can hold installed files open.
Restart Manager can then try to close that process during a silent MSI operation,
which may disconnect the entire runner. An observed Files in Use dialog named
`provjobd.exe`; [another project's investigation](https://github.com/circle-platforms/circle/issues/45#issuecomment-6182217165)
also connects Restart Manager to this runner-loss pattern.

Machine policy disables Restart Manager for every test operation, including
removal through an older cached MSI during an upgrade. A command-line override
does not cover that nested removal. Each of the three MSI jobs records the
original policy, verifies the temporary value, and runs an unconditional
restore step even if policy setup or testing fails. A restoration failure
fails the build. The change stays on the disposable runner and does not
modify any MSI package. These tests therefore do not exercise production
Restart Manager behavior. The Downpad close action, refusal guard, exact payload
checks, and removal checks remain active. Persistent locks, reboot-required
exit codes, and unexpected dialogs still fail.

CI gives each scenario a twelve-minute outer limit. It uploads diagnostic
checkpoints after the fresh installation, upgrade, recovery and refusal tests.
Each MSI job also uploads a final checkpoint after policy restoration. This
captures rollback results in `Windows upgrades` and any available evidence of
failures outside a scenario. Each checkpoint contains the logs, progress
records, screenshots, and test profiles produced so far on that machine.
Artifact names include the commit, run attempt and either the scenario or
the job's final checkpoint, so parallel jobs and retries keep separate evidence.
The disposable MSI used to force rollback is excluded from these uploads.

If the runner stops responding or the whole job is terminated, the active
scenario's diagnostics may be lost. Checkpoints already uploaded remain
available even when a later scenario stalls.

## Timeout recovery

If one Windows job reaches its deadline and every other build job succeeds,
a recovery workflow can retry that job and its dependents once on fresh
runners. This applies to
the first attempt of a `main` push, a release-tag push, or a pull request from
this repository whose head is still current. Tags must still point to the
tested commit on `main`. Forks, closed or outdated pull requests, arbitrary
branch pushes, and manual workflow dispatches do not qualify.

GitHub must confirm the timeout, with no failed or cancelled step in that
job and no unrelated job failure. A pull request's `reviewed-ci`
failure caused by the cancelled Windows job does not prevent recovery. Actual
test failures, manual cancellations without the timeout annotation, and second
attempts remain failures. The helper rechecks the source and current attempt
before retrying, including whether a maintainer already restarted it.

Successful jobs keep their results and the original candidate tag. Release
publication still requires all build and installer checks to pass. A second
timeout needs investigation and a manual retry. This recovers from a transient
runner stall but cannot prevent a runner from becoming unresponsive.

## Build tools and reuse

Builds use Ubuntu 26.04 and Windows Server 2025, the Node version in
`.node-version`, and the pnpm version in `package.json`. Jobs that use GitHub
CLI install the pinned release with checksum verification through
`scripts/install-github-cli.mjs`. The installation stays under `dev-temp`.

A new PR commit cancels obsolete builds for that pull request and replaces queued
intermediate revisions. A successful build of the same commit and application
version can supply retained installers to a repeated run. PR retries reuse only
successful builds from the same repository's PR branches. Main and release
builds reuse only successful default-branch push builds. Each job independently
checks for valid installers for its platform and skips its work on a match.
Only the installer jobs upload those files to the new run. Missing, invalid or
expired artifacts cause the job to run normally. Artifacts remain available for
30 days.

Use GitHub Actions to rerun failed jobs after checking the failure. A maintainer
can also dispatch the workflow from the PR's current branch with `pr_number` and
`expected_sha`. The workflow rejects forks, tags, stale heads, version overrides,
and callers without the maintainer or administrator role on this manual path.
Normal automatic PR builds support forks.

## Migrating from the previous review gate

The previous workflow on `main` may leave a pending `reviewed-ci` commit status
while the new native Actions check passes. GitHub requires both results when
they have the same required name.

For this migration, first wait for the old control job and the automatic CI run
to finish. A maintainer then dispatches the new workflow from the PR branch using
its exact head commit.

```sh
gh workflow run build-installers.yml --ref YOUR_PR_BRANCH \
  -f pr_number=YOUR_PR_NUMBER \
  -f expected_sha=YOUR_PR_HEAD_SHA
```

This run checks the same revision and can reuse its successful PR build. It
replaces the old commit status only with the real CI result, after verifying that
the PR head still matches. Once `main` no longer contains the old review-gate
script, the compatibility step publishes no legacy status. The native
`reviewed-ci` check supplies the merge requirement.

## Main builds and releases

Every push to `main` keeps its own build. Before building, the run tags its
commit as the next release candidate and builds that version. When all twelve
jobs succeed, it publishes the candidate as a GitHub prerelease.
Pushed version tags publish a candidate or a stable release after the same
jobs succeed. Pull request builds cannot publish releases. A regular manual
build must select `main` or a version tag. Its optional version override applies
only to that run, and manual builds publish nothing.

The release job verifies that the tag still points at the built commit and that
the commit belongs to the default branch. It publishes the AppImage, DEB, and MSI
installers from that run with a `SHA256SUMS` file. After a stable release, a
separate job marks the newest stable release as GitHub's latest release and
deletes the releases that the new release supersedes. Stable releases require an
explicit user request. [Releases](releasing.md) describes the policy.
