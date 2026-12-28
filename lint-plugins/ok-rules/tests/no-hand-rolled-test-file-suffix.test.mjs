import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, test } from 'vitest';
import {
  lintOkRulesFixture,
  readEnabledRuleIds,
  readRegisteredRuleNames,
} from '../../../test-support/read-ok-rules-config.test-helper.ts';

const ROOT = fileURLToPath(new URL('../../..', import.meta.url));
const RULE = 'no-hand-rolled-test-file-suffix';
const FIXTURE = `lint-plugins/ok-rules/__fixtures__/${RULE}.fixture.tsx`;
const README = 'lint-plugins/ok-rules/README.md';

describe('shared test-file predicate enforcement', () => {
  test('fires on all 15 positives and none of the adjacent negatives', () => {
    const fires = lintOkRulesFixture(FIXTURE).filter((fire) => fire.code === `ok(${RULE})`);
    expect(fires.map((fire) => fire.position)).toEqual([
      '6:20',
      '7:21',
      '8:20',
      '9:20',
      '11:20',
      '12:20',
      '13:20',
      '14:20',
      '15:20',
      '16:20',
      '17:20',
      '18:20',
      '19:20',
      '20:20',
      '21:20',
    ]);
    const source = readFileSync(join(ROOT, FIXTURE), 'utf8').split('\n');
    const positiveLines = source.flatMap((line, index) =>
      /^export const p\d+ =/.test(line) ? [index + 1] : [],
    );
    expect(fires.map((fire) => Number(fire.position.split(':')[0]))).toEqual(positiveLines);
    for (const fire of fires) {
      expect(fire.message).toContain('Use isTestOnlySourceFile');
      expect(fire.message).toContain(`${README}#${RULE}`);
    }
  });

  test('rule is registered and enabled', async () => {
    expect(await readRegisteredRuleNames(ROOT)).toContain(RULE);
    expect(await readEnabledRuleIds(ROOT)).toContain(`ok/${RULE}`);
  });
});
