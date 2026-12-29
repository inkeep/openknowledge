import { describe, expect, test } from 'vitest';
import { lintOkRulesFixture } from '../../../test-support/read-ok-rules-config.test-helper.ts';
import { isInScope } from '../scope.mjs';

const RULE = 'path-conditional-map-driven-origin';
const CODE = `ok(${RULE})`;
const FIXTURE = `lint-plugins/ok-rules/__fixtures__/${RULE}.fixture.tsx`;
const DOCS = `lint-plugins/ok-rules/README.md#${RULE}`;

function fires() {
  return lintOkRulesFixture(FIXTURE).filter((d) => d.code === CODE);
}

describe(`${RULE} oxlint rule`, () => {
  test('fires at exactly its 7 positive cases, by its own code, and on no negative case', () => {
    const found = fires();
    expect(found.map((fire) => fire.position)).toEqual([
      '29:3',
      '34:3',
      '39:3',
      '45:3',
      '52:3',
      '57:3',
      '65:3',
    ]);
    for (const fire of found) {
      expect(fire.message).toContain('Observer-side transact call missing sanctioned origin');
      expect(fire.message).toContain('Pass `OBSERVER_SYNC_ORIGIN` as the second argument');
      expect(fire.message).toMatch(/https?:\/\/[^\s]+/);
      expect(fire.message).toContain(DOCS);
    }
  });

  test('covers the server observers', () => {
    expect(isInScope(RULE, 'packages/server/src/server-observers.ts')).toBe(true);
  });
});
