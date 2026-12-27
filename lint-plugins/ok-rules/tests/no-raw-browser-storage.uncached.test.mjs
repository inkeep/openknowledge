import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, test } from 'vitest';
import config, { BROWSER_STORAGE_ACCESSOR_FILES } from '../../../oxlint.config.ts';
import {
  lintOkRulesFixture,
  readEnabledRuleIds,
  readRegisteredRuleNames,
} from '../../../test-support/read-ok-rules-config.test-helper.ts';
import { lintAtProductionPaths } from '../../production-path-lint.test-helper.mjs';
import {
  ACCESSOR,
  COUNT_EVERY_SITE_ENV,
  EXEMPTIONS_FILE,
  NO_REASON_PREFIX,
  RAW_BROWSER_STORAGE,
  UNIQUE_CURSOR_PREFIX,
  UNLISTED_PREFIX,
} from '../browser-storage-forms.mjs';
import { isInScope } from '../scope.mjs';

const ROOT = fileURLToPath(new URL('../../..', import.meta.url));
const RULE = 'no-raw-browser-storage';
const CODE = `ok(${RULE})`;
const FIXTURE = `lint-plugins/ok-rules/__fixtures__/${RULE}.fixture.tsx`;
const README = 'lint-plugins/ok-rules/README.md';
const UNLISTED = 'unlisted';
const NO_REASON = 'no-reason';
const UNIQUE_CURSOR = 'unique-cursor';

function branchOf(message) {
  if (message.startsWith(UNLISTED_PREFIX)) return UNLISTED;
  if (message.startsWith(NO_REASON_PREFIX)) return NO_REASON;
  if (message.startsWith(UNIQUE_CURSOR_PREFIX)) return UNIQUE_CURSOR;
  return 'unknown';
}

function expectLinted(run) {
  expect(typeof run.status).toBe('number');
  expect(run.linted).toBe(run.planted);
}

function firesOf(run) {
  return run.fires
    .filter((fire) => fire.code === CODE)
    .map((fire) => `${fire.file} ${fire.line}:${fire.column} ${branchOf(fire.message)}`);
}

const RAW_READ = "export const read = () => localStorage.getItem('ok-x-v1');\n";

function sitesSource(count) {
  return Array.from(
    { length: count },
    (_, index) => `export const read${index} = () => localStorage.getItem('ok-x-v${index}');\n`,
  ).join('');
}

describe(`${RULE} oxlint rule`, () => {
  test('fires at every planted way of reaching Web Storage, at every app-wide scope with no reason, and at a cursor direction that Safari 26 refuses, on its own branch', () => {
    const fires = lintOkRulesFixture(FIXTURE).filter((fire) => fire.code === CODE);
    expect(fires.map((fire) => `${fire.position} ${branchOf(fire.message)}`)).toEqual([
      `8:3 ${UNLISTED}`,
      `9:3 ${UNLISTED}`,
      `10:17 ${UNLISTED}`,
      `14:3 ${UNLISTED}`,
      `15:3 ${UNLISTED}`,
      `16:3 ${UNLISTED}`,
      `17:3 ${UNLISTED}`,
      `18:3 ${UNLISTED}`,
      `19:3 ${UNLISTED}`,
      `21:10 ${UNLISTED}`,
      `25:11 ${UNLISTED}`,
      `26:11 ${UNLISTED}`,
      `27:21 ${UNLISTED}`,
      `32:16 ${UNLISTED}`,
      `33:19 ${UNLISTED}`,
      `34:54 ${UNLISTED}`,
      `38:3 ${UNLISTED}`,
      `39:3 ${UNLISTED}`,
      `40:3 ${UNLISTED}`,
      `41:3 ${UNLISTED}`,
      `44:30 ${NO_REASON}`,
      `45:28 ${NO_REASON}`,
      `46:28 ${NO_REASON}`,
      `47:31 ${NO_REASON}`,
      `83:34 ${UNIQUE_CURSOR}`,
      `83:75 ${UNIQUE_CURSOR}`,
    ]);
    for (const fire of fires) {
      expect(fire.message).toMatch(/https?:\/\/[^\s]+/);
      expect(fire.message).toContain(`${README}#${RULE}`);
      if (branchOf(fire.message) === UNLISTED) expect(fire.message).toContain(ACCESSOR);
      if (branchOf(fire.message) === NO_REASON) expect(fire.message).toContain('because:');
      if (branchOf(fire.message) === UNIQUE_CURSOR) expect(fire.message).toContain('Safari 26');
    }
  });

  test('covers Web Storage alone: its globals and its storage event', () => {
    expect(RAW_BROWSER_STORAGE.globals).toEqual(['localStorage', 'sessionStorage']);
    expect(RAW_BROWSER_STORAGE.events).toEqual(['storage']);
  });
  test('rule is registered in the plugin, enabled at error, and enabled for the fixture lint', async () => {
    expect(await readRegisteredRuleNames(ROOT)).toContain(RULE);
    expect(await readEnabledRuleIds(ROOT)).toContain(`ok/${RULE}`);
    const fixtureConfig = JSON.parse(
      readFileSync(join(ROOT, 'lint-plugins/ok-rules/__fixtures__/oxlint.fixtures.json'), 'utf8'),
    );
    expect(fixtureConfig.rules[`ok/${RULE}`]).toBe('error');
  });

  test('reads the production source of the app, and no test-only file and no core or desktop source', () => {
    for (const path of [
      'packages/app/src/lib/a-store-added-later.ts',
      'packages/app/src/components/Panel.tsx',
      'packages/app/src/workers/sync.worker.js',
      FIXTURE,
    ]) {
      expect(isInScope(RULE, path), path).toBe(true);
    }
    for (const path of [
      'packages/app/src/lib/store.test.ts',
      'packages/app/src/components/Panel.browser.test.tsx',
      'packages/app/src/lib/store.test-helper.ts',
      'packages/core/src/names/brands.type-tests.ts',
      'packages/app/tests/stress/sidebar.e2e.ts',
      'packages/app/public/offline-sw.js',
      'packages/core/src/utils/remember.mjs',
      'packages/desktop/src/preload/index.ts',
    ]) {
      expect(isInScope(RULE, path), path).toBe(false);
    }
  });

  test('the accessor file is exempted by name, by an override that turns the rule off, not by a negated glob', () => {
    expect(BROWSER_STORAGE_ACCESSOR_FILES).toEqual([ACCESSOR]);
    const overrides = config.overrides.filter((override) =>
      Object.hasOwn(override.rules ?? {}, `ok/${RULE}`),
    );
    expect(overrides).toEqual([
      { files: BROWSER_STORAGE_ACCESSOR_FILES, rules: { [`ok/${RULE}`]: 'off' } },
    ]);
  });

  test('the exempt list holds positive whole numbers under paths the rule reads', () => {
    const list = JSON.parse(readFileSync(join(ROOT, EXEMPTIONS_FILE), 'utf8'));
    for (const [path, count] of Object.entries(list)) {
      expect(Number.isInteger(count) && count > 0, path).toBe(true);
      expect(isInScope(RULE, path), path).toBe(true);
      expect(BROWSER_STORAGE_ACCESSOR_FILES.includes(path), path).toBe(false);
      expect(path.includes('__fixtures__'), path).toBe(false);
    }
  });

  test('under the real lint configuration: a new file fails, beside the accessor too, the accessor passes, core and desktop are not read, a listed file passes the lint at any count, and a missing reason and a cursor direction that Safari 26 refuses always fail', () => {
    const listed = {
      'packages/app/src/listed-at-its-number.ts': 2,
      'packages/app/src/listed-over-its-number.ts': 2,
      'packages/app/src/listed-under-its-number.ts': 2,
    };
    const fixtures = {
      'packages/app/src/a-feature-added-later/use-thing.ts': RAW_READ,
      [ACCESSOR]: RAW_READ,
      'packages/app/src/lib/browser-storage/next-store.ts': RAW_READ,
      'packages/core/src/utils/remember-core.ts': RAW_READ,
      'packages/desktop/src/main/remember-desktop.ts': RAW_READ,
      'packages/app/src/listed-at-its-number.ts': `${sitesSource(2)}export const scope = { per: 'app' };\nexport const direction = 'prevunique';\n`,
      'packages/app/src/listed-over-its-number.ts': sitesSource(3),
      'packages/app/src/listed-under-its-number.ts': sitesSource(1),
      'packages/app/src/a-feature-added-later/use-thing.test.ts': RAW_READ,
      'packages/server/src/outside-the-rule.ts': RAW_READ,
    };
    const lintInputs = { [EXEMPTIONS_FILE]: `${JSON.stringify(listed, null, 2)}\n` };
    const run = lintAtProductionPaths(fixtures, {
      lintInputs,
      env: { [COUNT_EVERY_SITE_ENV]: '' },
    });
    expectLinted(run);
    expect(run.status).not.toBe(0);
    expect(firesOf(run)).toEqual([
      `packages/app/src/a-feature-added-later/use-thing.ts 1:27 ${UNLISTED}`,
      `packages/app/src/lib/browser-storage/next-store.ts 1:27 ${UNLISTED}`,
      `packages/app/src/listed-at-its-number.ts 3:22 ${NO_REASON}`,
      `packages/app/src/listed-at-its-number.ts 4:26 ${UNIQUE_CURSOR}`,
    ]);

    const counted = lintAtProductionPaths(fixtures, {
      lintInputs,
      env: { [COUNT_EVERY_SITE_ENV]: '1' },
    });
    expectLinted(counted);
    const perFile = {};
    for (const fire of counted.fires) {
      if (fire.code !== CODE || branchOf(fire.message) !== UNLISTED) continue;
      perFile[fire.file] = (perFile[fire.file] ?? 0) + 1;
    }
    expect(perFile).toEqual({
      'packages/app/src/a-feature-added-later/use-thing.ts': 1,
      'packages/app/src/lib/browser-storage/next-store.ts': 1,
      'packages/app/src/listed-at-its-number.ts': 2,
      'packages/app/src/listed-over-its-number.ts': 3,
      'packages/app/src/listed-under-its-number.ts': 1,
    });
  });

  test('a malformed exempt list stops the lint instead of exempting anything', () => {
    expect(() =>
      lintAtProductionPaths(
        { 'packages/app/src/a-feature-added-later/use-thing.ts': RAW_READ },
        {
          lintInputs: {
            [EXEMPTIONS_FILE]: '{ "packages/app/src/a-feature-added-later/use-thing.ts": 0 }\n',
          },
          env: { [COUNT_EVERY_SITE_ENV]: '' },
        },
      ),
    ).toThrow(/positive whole number of sites/);
  });
});
