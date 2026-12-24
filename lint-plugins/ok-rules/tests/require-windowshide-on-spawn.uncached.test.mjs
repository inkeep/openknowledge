import { fileURLToPath } from 'node:url';
import { describe, expect, test } from 'vitest';
import {
  lintOkRulesFixture,
  readEnabledRuleIds,
  readRegisteredRuleNames,
} from '../../../test-support/read-ok-rules-config.test-helper.ts';
import { isInScope } from '../scope.mjs';

const REPO_ROOT = fileURLToPath(new URL('../../..', import.meta.url));
const RULE = 'require-windowshide-on-spawn';
const CODE = `ok(${RULE})`;
const FIXTURE = `lint-plugins/ok-rules/__fixtures__/${RULE}.fixture.tsx`;
const DOCS = `lint-plugins/ok-rules/README.md#${RULE}`;

function fires() {
  return lintOkRulesFixture(FIXTURE).filter((d) => d.code === CODE);
}

describe(`${RULE} oxlint rule`, () => {
  test('fires at exactly its 10 spawns that hide neither way, by its own code, and on no negative case', () => {
    const found = fires();
    expect(
      found.map((fire) => [
        fire.position,
        fire.message.includes('to something other than') ? 'value' : 'missing',
      ]),
    ).toEqual([
      ['38:19', 'missing'],
      ['39:19', 'missing'],
      ['40:19', 'missing'],
      ['41:19', 'missing'],
      ['42:19', 'missing'],
      ['43:19', 'missing'],
      ['44:19', 'missing'],
      ['71:19', 'missing'],
      ['72:19', 'missing'],
      ['73:20', 'value'],
    ]);
    for (const fire of found) {
      expect(fire.message).toContain('child_process spawn without a hidden Windows console');
      expect(fire.message).toContain('withHiddenWindowsConsole');
      expect(fire.message).toContain('windowsHide: true');
      expect(fire.message).toMatch(/https?:\/\/[^\s]+/);
      expect(fire.message).toContain(DOCS);
    }
  });

  test('rule is registered and enabled', async () => {
    expect(await readRegisteredRuleNames(REPO_ROOT)).toContain(RULE);
    expect(await readEnabledRuleIds(REPO_ROOT)).toContain(`ok/${RULE}`);
  });

  test('covers the packages that start processes on Windows', () => {
    expect(isInScope(RULE, 'packages/server/src/git-preflight.ts')).toBe(true);
    expect(isInScope(RULE, 'packages/cli/src/cli.ts')).toBe(true);
    expect(isInScope(RULE, 'packages/desktop/src/main/index.ts')).toBe(true);
  });
});
