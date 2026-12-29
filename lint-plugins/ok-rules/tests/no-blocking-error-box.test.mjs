import { describe, expect, test } from 'vitest';
import { lintOkRulesFixture } from '../../../test-support/read-ok-rules-config.test-helper.ts';
import { isInScope } from '../scope.mjs';

const RULE = 'no-blocking-error-box';
const CODE = `ok(${RULE})`;
const FIXTURE = `lint-plugins/ok-rules/__fixtures__/${RULE}.fixture.tsx`;
const DOCS = `lint-plugins/ok-rules/README.md#${RULE}`;

describe(`${RULE} oxlint rule`, () => {
  test('fires at exactly its 3 showErrorBox member calls, by its own code, and on no negative case', () => {
    const fires = lintOkRulesFixture(FIXTURE).filter((d) => d.code === CODE);
    expect(fires.map((fire) => fire.position)).toEqual(['12:3', '13:3', '14:3']);
    for (const fire of fires) {
      expect(fire.message).toContain('Blocking error box');
      expect(fire.message).toContain('showErrorDialog');
      expect(fire.message).toMatch(/https?:\/\/[^\s]+/);
      expect(fire.message).toContain(DOCS);
    }
  });

  test('covers the desktop app', () => {
    expect(isInScope(RULE, 'packages/desktop/src/main/index.ts')).toBe(true);
  });
});
