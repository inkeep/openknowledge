import { describe, expect, test } from 'vitest';
import { lintOkRulesFixture } from '../../../test-support/read-ok-rules-config.test-helper.ts';
import fixtureUrl from '../__fixtures__/settings-nav-button.fixture.tsx?url';

const RULE = 'settings-nav-button';
const FIXTURE = fixtureUrl.replace(/^\//, '');
const DOCS = `lint-plugins/ok-rules/README.md#${RULE}`;

describe(`${RULE} oxlint rule`, () => {
  test('fires at exactly its positive cases, by its own code, and on no negative case', () => {
    const fires = lintOkRulesFixture(FIXTURE).filter((d) => d.code === `ok(${RULE})`);
    expect(fires.map((fire) => fire.position)).toEqual([
      '22:7',
      '25:7',
      '28:7',
      '38:7',
      '39:7',
      '53:7',
      '56:7',
      '57:7',
    ]);
    for (const fire of fires) {
      expect(fire.message).toContain('Use SettingsNavButton');
      expect(fire.message).toMatch(/https?:\/\/[^\s]+/);
      expect(fire.message).toContain(DOCS);
    }
  });
});
