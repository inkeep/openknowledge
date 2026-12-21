import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, test } from 'vitest';
import {
  lintOkRulesFixture,
  readEnabledRuleIds,
  readRegisteredRuleNames,
  readRuleScope,
} from '../../../test-support/read-ok-rules-config.test-helper.ts';
import { lintAtProductionPaths } from '../../production-path-lint.test-helper.mjs';
import fixtureUrl from '../__fixtures__/no-atomic-temp-prefix.fixture.tsx?url';
import fixtureConfig from '../__fixtures__/oxlint.fixtures.json';

const ROOT = fileURLToPath(new URL('../../..', import.meta.url));
const RULE = 'no-atomic-temp-prefix';
const CODE = `ok(${RULE})`;
const FIXTURE = fixtureUrl.replace(/^\//, '');
const DOCS = `https://github.com/inkeep/open-knowledge/blob/main/lint-plugins/ok-rules/README.md#${RULE}`;

describe(RULE, () => {
  test('flags exactly the target prefixes and points to the complete filename check', () => {
    const fires = lintOkRulesFixture(FIXTURE).filter((fire) => fire.code === CODE);
    expect(fires.map((fire) => fire.position)).toEqual([
      '14:1',
      '15:1',
      '16:1',
      '17:1',
      '18:1',
      '19:1',
      '20:1',
      '21:1',
      '22:1',
      '39:3',
      '63:1',
      '64:1',
      '65:1',
    ]);
    for (const fire of fires) {
      expect(fire.message).toContain('Use isAtomicTempOf(name, target)');
      expect(fire.message.endsWith(`See ${DOCS}`)).toBe(true);
    }
  });

  test('registers at error severity in both configs and includes its fixture', async () => {
    expect(await readRegisteredRuleNames(ROOT)).toContain(RULE);
    expect(await readEnabledRuleIds(ROOT)).toContain(`ok/${RULE}`);
    expect(fixtureConfig.rules).toHaveProperty(`ok/${RULE}`, 'error');
    expect(readRuleScope(ROOT, RULE)).toEqual(
      expect.arrayContaining(['packages/*/src/**/*.ts', '!**/*.test.ts', FIXTURE]),
    );
  });
});

test('production lint rejects the skill writer prefix and leaves its test sibling clean', () => {
  const source = [
    "import { ATOMIC_TEMP_INFIX } from '@inkeep/openknowledge-core/server';",
    'export function sweep(entry: string, target: string) {',
    '  const prefix = target + ATOMIC_TEMP_INFIX;',
    '  return entry.startsWith(prefix);',
    '}',
  ].join('\n');
  const production = 'packages/server/src/content/skills-write.ts';
  const sibling = 'packages/server/src/content/skills-write.test.ts';
  const run = lintAtProductionPaths({ [production]: source, [sibling]: source });
  expect(run.linted).toBe(2);
  expect(run.status).toBe(1);
  expect(run.fires).toMatchObject([
    { code: CODE, file: production, severity: 'error', line: 4, column: 10 },
  ]);
});

test('the diagnostic links to a nonempty section with the canonical rule and examples', () => {
  const markdown = readFileSync(join(ROOT, 'lint-plugins/ok-rules/README.md'), 'utf8');
  const prose = markdown.replace(/^```[^\n]*\n[\s\S]*?^```$/gm, '');
  const section = prose.split(`\n### \`${RULE}\`\n`)[1]?.split('\n##')[0];
  expect(section).toContain('../../AGENTS.md#stop-rules');
  expect(section).toContain(`rules/${RULE}.ts`);
  expect(section).toContain(`__fixtures__/${RULE}.fixture.tsx`);
  expect(section).toContain(`tests/${RULE}.uncached.test.ts`);
});
