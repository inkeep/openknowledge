import { fileURLToPath } from 'node:url';
import { describe, expect, test } from 'vitest';
import {
  lintOkRulesFixture,
  readEnabledRuleIds,
  readRegisteredRuleNames,
} from '../../../test-support/read-ok-rules-config.test-helper.ts';
import { isInScope } from '../scope.mjs';

const REPO_ROOT = fileURLToPath(new URL('../../..', import.meta.url));
const RULE = 'no-raw-time-parse';
const CODE = `ok(${RULE})`;
const FIXTURE = `lint-plugins/ok-rules/__fixtures__/${RULE}.fixture.tsx`;
const DOCS = `lint-plugins/ok-rules/README.md#${RULE}`;

function fires() {
  return lintOkRulesFixture(FIXTURE).filter((d) => d.code === CODE);
}

describe(`${RULE} oxlint rule`, () => {
  test('fires at exactly its 16 raw time parses and orderings and on no adjacent negative', () => {
    const found = fires();
    expect(found.map((fire) => fire.position)).toEqual([
      '20:19',
      '23:19',
      '26:19',
      '29:19',
      '32:19',
      '35:19',
      '38:19',
      '41:19',
      '44:19',
      '47:20',
      '50:20',
      '53:20',
      '56:20',
      '59:20',
      '62:20',
      '65:20',
    ]);
    for (const fire of found) {
      expect(fire.message).toContain('Raw time parsing or ordering');
      expect(fire.message).toContain('@/lib/time');
      expect(fire.message).toContain('compareTimes');
      expect(fire.message).toMatch(/https?:\/\/[^\s]+/);
      expect(fire.message).toContain(DOCS);
    }
  });

  test('rule is registered and enabled', async () => {
    expect(await readRegisteredRuleNames(REPO_ROOT)).toContain(RULE);
    expect(await readEnabledRuleIds(REPO_ROOT)).toContain(`ok/${RULE}`);
  });

  test('covers the app', () => {
    expect(isInScope(RULE, 'packages/app/src/App.tsx')).toBe(true);
    expect(isInScope(RULE, 'packages/app/src/lib/utils.ts')).toBe(true);
  });
});
