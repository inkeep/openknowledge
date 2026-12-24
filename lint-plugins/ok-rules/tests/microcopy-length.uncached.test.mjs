import { fileURLToPath } from 'node:url';
import { describe, expect, test } from 'vitest';
import { CLOUD_WEB_UI_FILES } from '../../../oxlint.config.ts';
import {
  lintOkRulesFixture,
  readEnabledRuleIds,
  readRegisteredRuleNames,
  readRuleScope,
} from '../../../test-support/read-ok-rules-config.test-helper.ts';

const REPO_ROOT = fileURLToPath(new URL('../../..', import.meta.url));
const RULE = 'microcopy-length';
const CODE = `ok(${RULE})`;
const FIXTURE = `lint-plugins/ok-rules/__fixtures__/${RULE}.fixture.tsx`;
const DOCS = `lint-plugins/ok-rules/README.md#${RULE}`;

function branchOf(message) {
  const words = /^Field description runs (\d+) words/.exec(message);
  if (words) return `words=${words[1]}`;
  if (message.startsWith('Field description ends with a period')) return 'period';
  const sentences = /^Tooltip runs (\d+) sentences/.exec(message);
  if (sentences) return `sentences=${sentences[1]}`;
  return 'unknown';
}

const FIX = {
  words: 'Shorten it to 10 words or fewer',
  period: 'Drop the closing period',
  sentences: 'Cut it to 2 sentences or fewer',
};

describe(`${RULE} oxlint rule`, () => {
  test('fires at exactly its positive cases, each with its measured breach, and on no negative case', () => {
    const fires = lintOkRulesFixture(FIXTURE).filter((d) => d.code === CODE);
    expect(fires.map((fire) => `${fire.position} ${branchOf(fire.message)}`)).toEqual([
      '43:19 words=11',
      '51:62 period',
      '61:20 period',
      '61:20 words=12',
      '69:65 period',
      '74:70 words=13',
      '84:34 words=11',
      '95:60 period',
      '96:52 period',
      '96:66 period',
      '108:20 period',
      '109:25 period',
      '118:7 words=11',
      '132:20 words=11',
      '141:7 sentences=3',
      '151:7 sentences=3',
      '167:7 sentences=3',
      '179:32 words=14',
      '180:40 period',
      '182:29 period',
      '342:19 period',
      '342:19 words=12',
      '373:22 words=11',
      '377:22 words=11',
      '381:22 words=11',
      '385:22 words=11',
      '389:22 words=11',
      '392:9 words=11',
      '414:29 period',
      '414:29 words=12',
    ]);
    for (const fire of fires) {
      const kind = branchOf(fire.message).split('=')[0];
      expect(fire.message).toContain(FIX[kind]);
      expect(fire.message).toMatch(/https?:\/\/[^\s]+/);
      expect(fire.message).toContain(DOCS);
    }
  });

  test('rule is registered and enabled', async () => {
    expect(await readRegisteredRuleNames(REPO_ROOT)).toContain(RULE);
    expect(await readEnabledRuleIds(REPO_ROOT)).toContain(`ok/${RULE}`);
  });

  test('its scope is the Cloud web UI source the shadcn rules cover, without tests or stories', () => {
    expect(readRuleScope(REPO_ROOT, RULE).sort()).toEqual(
      [
        ...CLOUD_WEB_UI_FILES.map((files) => `${files}/*.tsx`),
        '!**/*.test.tsx',
        '!**/*.test-helper.tsx',
        '!**/*.stories.tsx',
        FIXTURE,
      ].sort(),
    );
  });
});
