# Known reds, quarantines and skips

Run `pnpm known-reds` for pins, quarantines and CI-keyed skips, `--all` for the other skips and gates, or `--json` for [the full feed](#the-listing). It scans test files, so a clean listing says nothing about which tests a job executed.

`scripts/known-reds.mjs` holds the scanner and owner list, `scripts/known-reds-allowlist.json` the temporary CI skips. Exit 1 means a violation and 2 means the scan could not run. The guard `scripts/check-known-reds.test.mjs` applies the same checks.

## A known bug: pin it

Assert the correct behavior inside `expectKnownBug`. Use the observed failure as its signature. Replace the example issue and owner with the ones for this bug.

```ts
import { expectKnownBug } from '../../../test-support/known-bug.vitest.test-helper';

test(
  'hiding a file removes its sidebar row',
  {
    tags: ['known-bug'],
    meta: {
      issue: 'https://github.com/inkeep/openknowledge/issues/123',
      owner: 'known-reds',
    },
  },
  async () => {
    await expectKnownBug(/expected \[ 'notes\.md', 'draft\.md' \] to deeply equal/, async () => {
      expect(await sidebarRowNames()).toEqual(['notes.md']);
    });
  },
);
```

The pin passes only on that failure. If the assertion starts passing, the pin fails with “known bug appears fixed”. Any other error propagates. CI gives a failed pin no second try, because a second run could bring the pinned failure back and hide the change.

**The signature** names the wrong outcome itself: the whole received value, or the Playwright call-log line that shows it. An assertion's name or a timeout alone is not enough, because a broken selector would match it too. The guard refuses a signature without at least 4 literal characters in a row, such as `/./`.

**Before you pin**, run the test several times at the revision you pin and state the count in the PR. Pin only the same wrong outcome on every run. Unskip a passing test. A failure that comes and goes is a [flake](#a-flake-quarantine-it).

**Tracking fields**

- `issue` is a GitHub issue URL in the `inkeep` organization or a Linear issue URL in its `inkeep` workspace.
- `owner` is one of the owners listed in `scripts/known-reds.mjs`.
- `get-main-green` requires `until` for its review queue. For `known-reds` pins and quarantines, omit it unless someone owns a dated review. Revisit undated cases through the linked issue. When present, `until` is a `YYYY-MM-DD` date no more than 90 days away.

Missing required fields, malformed fields and dates beyond that horizon fail the check. Dated pins, quarantines and allowlist entries appear under “Expiring within 14 days”, then “Expired, reported and not failed” and `expired` in the feed. The owner fixes the bug or extends the date and records why on the issue.

**Where the tag and fields go:** in the details at the test's own declaration, written inline, as in the example. For a bug that shows only under a condition, such as on one product variant, write them, still inline, in one branch of a conditional there: `<condition> ? { <the tag, issue, owner and any required until> } : {}`. `pnpm known-reds` reads a pin or a quarantine only there, and refuses a known-bug or quarantine tag it finds in any other object, such as a named object passed to the test or spread into its details (`details-not-inline`).

**Never use** `test.fails`, `{ fails: true }` or Playwright's `test.fail()`. Each accepts any failure, including one that has nothing to do with the bug.

**Playwright pins** differ in four ways:
- they import `test-support/known-bug.test-helper`;
- they use the tag `'@known-bug'`;
- they carry the tracking fields as `annotation` entries, `{ type: 'issue' | 'owner' | 'until', description }`;
- they sit in a describe that calls `test.describe.configure({ retries: 0 })`, or, for a pin written as the true branch of `<condition> ? { tag: '@known-bug', annotation: [<issue, owner and any required until entries>] } : {}`, that runs `if (<condition>) test.describe.configure({ retries: 0 })` with the same condition, so that a retry cannot turn a changed failure into a flaky pass.

**When the bug is fixed,** keep the assertion, remove `expectKnownBug` and the tag, and close the issue.

## A limitation accepted by design

This is not a known red. Assert today's behaviour in an ordinary test whose title says what it is.

## A flake: quarantine it

Declare the test with `.skip`, tag it `quarantine` (`@quarantine` in Playwright), and give it the same tracking fields as a pin. Never pin a flake.

## A test that cannot run here

Use the runner’s conditional skip and say why.
- Vitest supports `test.skipIf(condition)` or `ctx.skip(condition, note)`.
- Playwright uses `test.skip(condition, reason)`.

Leave a system out only when the product behaves differently there, or when something the test needs cannot exist there. A stand-in written as a shell script is neither: give it a Windows form. No check names a test that runs on one system and skips on another, so the reason you write is all a reviewer has to judge by.

Never `return` early from a test body on an environment condition, such as the platform, an environment variable or a missing build: the runner reports that as a pass.

A test intentionally outside the daily full runs can have a never-runs exclusion in the monorepo's `config/ok-never-runs-exclusions.json`. Name the workflow that runs it or explain why it runs outside CI.

Prefer a condition on the missing capability. A CI-keyed skip (`process.env.CI`, `IS_CI` and the like) fails the guard unless `scripts/known-reds-allowlist.json` matches its path and condition and supplies nonblank `issue`, `owner`, `until`, `reason` and `exit` (what removes it). Remove the matching entry with the skip. A stale entry fails. An expired date is reported.

The guard follows a condition through names declared in the same file: a renamed or destructured `process.env`, a destructured `CI`, a constant key, a helper that takes no arguments and whose body is a single return expression, and `isCI` from `ci-info`. Anything else, such as a helper imported from another file, a longer helper body, a rest element or a nested destructuring, is labelled `unknown` and listed under "Gates with a condition the scanner cannot read", where a reviewer has to check it.

## A test not written yet

Use `test.todo('title')`.

## The listing

- `pnpm known-reds` lists the pins, quarantines and CI-keyed skips.
- `--all` expands the counts for skip, fixme and todo, environment gates and conditions the scanner cannot read.
- `--json` prints the full feed (`schemaVersion` 4).

  Beyond the listing, it carries:
  - `expired` and `expiringSoon`: each pin, quarantine and allowlist entry past its `until`, or due within 14 days, with its owner and issue. An expired date is never a `violation`.
  - `atoms` on each CI skip and environment gate: the facts its condition reads, following each name to the declaration visible where the gate sits. Each is `{ kind, name, text }`, and `kind` is `platform`, `arch`, `uid`, `env`, `ci`, `fs`, `import`, `runtime` or `unknown`. `runtime` is a resolved read of `process.versions` or `process.release`, which keeps its full name, or of an `os` function with no narrower kind. `unknown` is anything the scanner cannot resolve, such as a helper imported from another file; the receiver and arguments of an unresolved call are still read, so `isTerminalPlatform(process.platform)` yields `unknown` and `platform`, and `process.env.DIR?.trim()` yields `unknown` and `env`.
  - `titles` on every pin and quarantine, and on each other entry scoped to a test or describe: the enclosing describe titles, ending with the entry's own declaration title, so a describe-scoped gate ends with its describe's title. A title that is not a string literal appears as `{ nonLiteral: <source> }`.
