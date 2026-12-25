import { copyFileSync, cpSync, mkdirSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const cliRoot = fileURLToPath(new URL('../../', import.meta.url));

export function stageReleaseCli(root: string, version: string, layout: 'npm' | 'desktop') {
  mkdirSync(root, { recursive: true });
  // WARN: scripts/tests-by-name learns from these texts which built programs the copies start, so name each program and not only its folder.
  const programs = ['project/openknowledge.mjs', ...(layout === 'npm' ? ['dist/cli.mjs'] : [])];
  for (const bundleDir of programs.map((program) => dirname(program))) {
    const source = join(cliRoot, bundleDir);
    cpSync(source, join(root, bundleDir), {
      recursive: true,
      filter: (path) => path === source || path.endsWith('.mjs'),
    });
  }
  copyFileSync(join(cliRoot, 'package.json'), join(root, 'package.json'));
  writeFileSync(join(root, 'release.json'), JSON.stringify({ version }));
}
