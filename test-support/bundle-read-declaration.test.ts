import { expect, test } from 'vitest';
import { undeclaredBundleInputs } from './bundle-read-declaration.test-helper.ts';

const DEMO = {
  include: ['packages/demo/src/**', 'packages/demo/lib/contract.ts'],
  exclude: ['packages/demo/**/*.test.ts'],
};

test('a package input the declaration does not select, or one under a namespace not declared inert, is named', () => {
  expect(
    undeclaredBundleInputs(
      [
        'src/entry.ts',
        'lib/contract.ts',
        '../shared/src/index.ts',
        '../../node_modules/.pnpm/yjs@13.6.27/node_modules/yjs/dist/yjs.mjs',
        'node_modules/file-type/core.js',
        'package.json',
        'tsconfig.json',
        'render-stub:cytoscape',
        'lib/other.ts',
        'lib/contract.tsx',
        'src/entry.test.ts',
        'config/package.json',
        'src-legacy/entry.ts',
        'virtual-entry:worker',
      ],
      DEMO,
      { packageDir: 'packages/demo', inputsFromPackage: true, inertNamespaces: ['render-stub'] },
    ),
  ).toEqual([
    'lib/other.ts',
    'lib/contract.tsx',
    'src/entry.test.ts',
    'config/package.json',
    'src-legacy/entry.ts',
    'virtual-entry:worker',
  ]);
});

test('inputs keyed from the workspace root are judged within the package directory given', () => {
  expect(
    undeclaredBundleInputs(
      [
        '<stdin>',
        'packages/cli/src/entry.ts',
        'packages/cli/package.json',
        'packages/cli-tools/src/entry.ts',
        'packages/core/src/index.ts',
        'node_modules/.pnpm/zod@4.4.3/node_modules/zod/index.js',
        'packages/cli/src/entry.test.ts',
        'packages/cli/scripts/bundle.mjs',
        'render-stub:katex',
      ],
      { include: ['packages/cli/src/**'], exclude: ['**/*.test.ts'] },
      { packageDir: 'packages/cli' },
    ),
  ).toEqual([
    'packages/cli/src/entry.test.ts',
    'packages/cli/scripts/bundle.mjs',
    'render-stub:katex',
  ]);
});

test('with a judged directory, the inputs of its other packages have to be declared too', () => {
  expect(
    undeclaredBundleInputs(
      [
        'src/entry.ts',
        'package.json',
        '../shared/src/index.ts',
        '../shared/package.json',
        '../other/src/index.ts',
        '../../scripts/version.mjs',
        '../../node_modules/.pnpm/yjs@13.6.27/node_modules/yjs/dist/yjs.mjs',
      ],
      { include: [...DEMO.include, 'packages/shared/src/**'] },
      { packageDir: 'packages/demo', judgedDir: 'packages', inputsFromPackage: true },
    ),
  ).toEqual(['../shared/package.json', '../other/src/index.ts']);
});

test('a judged directory that does not hold the package is refused', () => {
  const judge = (judgedDir: string) => () =>
    undeclaredBundleInputs(['lib/other.ts'], DEMO, {
      packageDir: 'packages/demo',
      judgedDir,
      inputsFromPackage: true,
    });
  expect(judge('package')).toThrow(/would judge no input/);
  expect(judge('packages')()).toEqual(['lib/other.ts']);
});

test('a glob the check cannot evaluate the way the planner does is refused', () => {
  const judge = (declaration: { include: string[]; exclude?: string[] }) => () =>
    undeclaredBundleInputs(['src/entry.ts'], declaration, {
      packageDir: 'packages/demo',
      inputsFromPackage: true,
    });
  expect(judge({ include: ['packages/demo/src/**/*.{ts,tsx}'] })).toThrow(/cannot evaluate/);
  expect(
    judge({ include: ['packages/demo/src/**'], exclude: ['packages/demo/**/fixtures/**'] }),
  ).toThrow(/cannot evaluate/);
  expect(
    judge({ include: ['packages/demo/src/**'], exclude: ['packages/demo/**/*.test.ts'] }),
  ).not.toThrow();
});
