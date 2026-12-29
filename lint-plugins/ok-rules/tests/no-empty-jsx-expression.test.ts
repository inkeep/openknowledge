import { describe, expect, test } from 'vitest';
import { lintOkRulesFixture } from '../../../test-support/read-ok-rules-config.test-helper.ts';
import fixtureUrl from '../__fixtures__/no-empty-jsx-expression.fixture.tsx?url';

const RULE = 'no-empty-jsx-expression';
const CODE = `ok(${RULE})`;
const FIXTURE = fixtureUrl.replace(/^\//, '');
const DOCS = `lint-plugins/ok-rules/README.md#${RULE}`;

describe(`${RULE} oxlint rule`, () => {
  test('fires at exactly its 3 comment braces, and on no single directive that has no other place', () => {
    const fires = lintOkRulesFixture(FIXTURE).filter((d) => d.code === CODE);
    expect(fires.map((fire) => fire.position)).toEqual(['43:15', '51:7', '63:7']);
    for (const fire of fires) {
      expect(fire.message).toContain('between an element');
      expect(fire.message).toMatch(/https?:\/\/[^\s]+/);
      expect(fire.message).toContain(DOCS);
    }
  });
});
