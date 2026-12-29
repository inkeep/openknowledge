import { writeFileSync } from 'node:fs';
import { join, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { expect, test } from 'vitest';
import { withTempDir } from './temp-dir.test-helper';
import {
  isTestConfig,
  type ProjectReading,
  readConfigProjects,
  trackedConfigs,
} from './vitest-configs.test-helper';
import { vitestRunEvidence } from './vitest-run-evidence';

const REPO_ROOT = fileURLToPath(new URL('..', import.meta.url));

const BASE_MODULE = fileURLToPath(new URL('./vitest.base.ts', import.meta.url))
  .split(sep)
  .join('/');

const RUN_EVIDENCE_PLUGIN = vitestRunEvidence().name;

async function pluginNames(option: unknown): Promise<string[]> {
  const value = await option;
  if (Array.isArray(value)) return (await Promise.all(value.map(pluginNames))).flat();
  return value ? [String((value as { name?: unknown }).name)] : [];
}

const omitsRunEvidence = (reading: ProjectReading<string>): boolean =>
  reading.kind === 'unresolved' || !reading.values.includes(RUN_EVIDENCE_PLUGIN);

function describeFinding(reading: ProjectReading<string>): string {
  switch (reading.kind) {
    case 'resolved':
      return `${reading.project} resolves plugins [${reading.values.join(', ')}] without ${RUN_EVIDENCE_PLUGIN}; spread okVitestBase.plugins into its plugins.`;
    case 'unresolved':
      return `${reading.project} is resolved from ${reading.reference}, which this check does not follow; declare the project inline.`;
  }
}

async function missingEvidence(root: string, file: string) {
  const projects = await readConfigProjects(root, file, (options) => pluginNames(options.plugins));
  expect(projects.length, file).toBeGreaterThan(0);
  return projects.filter(omitsRunEvidence);
}

test('a plugin overwritten by a project and unresolved references are reported', () =>
  withTempDir('vitest-evidence-', async (root) => {
    const file = 'vitest.projects.config.mjs';
    writeFileSync(
      join(root, file),
      `import { okVitestBase } from ${JSON.stringify(BASE_MODULE)};
      export default async () => ({
        plugins: [false, [Promise.resolve(okVitestBase.plugins)], null],
        test: {
          projects: [
            { test: { name: 'inherits' } },
            { extends: false, plugins: okVitestBase.plugins, test: { name: 'own' } },
            () => ({ extends: false, plugins: [{ name: 'extra' }], test: { name: 'lost' } }),
            './other.config.mjs',
          ],
        },
      });`,
    );
    expect(await missingEvidence(root, file)).toEqual([
      { kind: 'resolved', project: `${file} project lost`, values: ['extra'] },
      { kind: 'unresolved', project: `${file} project 3`, reference: './other.config.mjs' },
    ]);
  }));

test('a standalone config cannot leave the evidence plugin out', () =>
  withTempDir('vitest-evidence-', async (root) => {
    const file = 'vitest.config.mjs';
    writeFileSync(join(root, file), 'export default {};');
    expect(await missingEvidence(root, file)).toEqual([
      { kind: 'resolved', project: file, values: [] },
    ]);
  }));

test('every tracked Vitest config hands the plugin to each project', async () => {
  const configs = trackedConfigs(REPO_ROOT).filter(isTestConfig);
  expect(configs.length).toBeGreaterThan(0);
  const findings = (
    await Promise.all(configs.map((file) => missingEvidence(REPO_ROOT, file)))
  ).flat();
  expect(findings, findings.map(describeFinding).join(' ')).toEqual([]);
});
