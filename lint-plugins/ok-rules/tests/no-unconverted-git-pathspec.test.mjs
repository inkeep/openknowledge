import { fileURLToPath } from 'node:url';
import { describe, expect, test } from 'vitest';
import {
  lintOkRulesFixture,
  readEnabledRuleIds,
  readRegisteredRuleNames,
} from '../../../test-support/read-ok-rules-config.test-helper.ts';
import { NON_PATHSPEC_VERBS } from '../rules/no-unconverted-git-pathspec.mjs';
import { isInScope } from '../scope.mjs';

const REPO_ROOT = fileURLToPath(new URL('../../..', import.meta.url));
const RULE = 'no-unconverted-git-pathspec';
const CODE = `ok(${RULE})`;
const FIXTURE = `lint-plugins/ok-rules/__fixtures__/${RULE}.fixture.tsx`;
const DOCS = `lint-plugins/ok-rules/README.md#${RULE}`;

function fires() {
  return lintOkRulesFixture(FIXTURE).filter((d) => d.code === CODE);
}

describe(`${RULE} oxlint rule`, () => {
  test('fires at exactly its 7 planted positives, by its own code, and on no negative case', () => {
    const found = fires();
    expect(found.map((fire) => fire.position)).toEqual([
      '39:17',
      '40:23',
      '42:9',
      '44:17',
      '46:24',
      '48:17',
      '52:5',
    ]);
    for (const fire of found) {
      expect(fire.message).toContain("Hand-written `'--'` in a git argv");
      expect(fire.message).toContain('pathspecArgs(paths)');
      expect(fire.message).toMatch(/https?:\/\/[^\s]+/);
      expect(fire.message).toContain(DOCS);
    }
  });

  test('rule is registered and enabled', async () => {
    expect(await readRegisteredRuleNames(REPO_ROOT)).toContain(RULE);
    expect(await readEnabledRuleIds(REPO_ROOT)).toContain(`ok/${RULE}`);
  });

  test.each(['core', 'server', 'cli', 'desktop'])(
    'covers the %s package, which runs Git',
    (name) => {
      expect(isInScope(RULE, `packages/${name}/src/index.ts`)).toBe(true);
    },
  );

  test('exempts every verb whose "--" operands are not pathspecs, and nothing else', () => {
    expect([...NON_PATHSPEC_VERBS].sort()).toEqual([
      'clone',
      'hash-object',
      'mv',
      'update-index',
      'worktree',
    ]);
  });
});
