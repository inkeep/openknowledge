import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { posix } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parse } from 'yaml';

const root = fileURLToPath(new URL('../../', import.meta.url));

function workflowPrograms() {
  const programs = new Set();
  for (const name of readdirSync(posix.join(root, '.github/workflows'))) {
    if (!name.endsWith('.yml')) continue;
    const source = readFileSync(posix.join(root, '.github/workflows', name), 'utf8');
    for (const [path] of source.matchAll(/[\w./-]+\.mjs\b/g)) {
      const file = posix.normalize(path);
      if (/^(?:\.github\/)?scripts\//.test(file) && existsSync(posix.join(root, file)))
        programs.add(file);
    }
  }
  return [...programs].sort();
}

export const ROUND_READS = {
  test: './release-cascade-shape.test.mjs',
  reads:
    'The release workflows, their scripts and imports, including those visited after installation, and the workspace manifests read for package discovery',
  get roots() {
    return workflowPrograms();
  },
  get include() {
    const workspace = parse(readFileSync(posix.join(root, 'pnpm-workspace.yaml'), 'utf8'));
    return [
      '.github/workflows/*.yml',
      '.github/release-line.json',
      '.github/scripts/write-back-policy.json',
      'packages/desktop/playwright.packaged.config.ts',
      ...workspace.packages.map((pattern) => `${pattern}/package.json`),
      'pnpm-workspace.yaml',
      ...workflowPrograms(),
    ];
  },
};
