import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import YAML from 'yaml';
import {
  checkMember,
  checkRoot,
  checkSourceCondition,
  checkTsconfigConditions,
  checkTsrs,
  checkTsrsPinsAgree,
  collectViolations,
  evaluate,
  GATE_LINE,
  memberDirs,
  NESTED_BUILD_OUTPUTS,
  outputDirRules,
  probeMember,
  SHIM_LINE,
  SOURCE_CONDITION,
  sourceConditionSites,
  TSRS_LINE,
  tsconfigConditions,
  tsconfigFiles,
  tsrsSupportsPlatform,
  versionLine,
} from './check-typescript-resolution.mjs';

const OK_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

const writeTree = (prefix, files) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  for (const [relative, body] of Object.entries(files)) {
    const file = path.join(dir, relative);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, typeof body === 'string' ? body : `${JSON.stringify(body, null, 2)}\n`);
  }
  return dir;
};

const withTree = (files, assertions) => {
  const dir = writeTree('ts-resolution-walk-', files);
  try {
    assertions(dir);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
};

const healthyRoot = { binVersion: '7.1.2', shimVersion: '6.0.3', tsserverBytes: 272 };

describe('versionLine', () => {
  it('reduces a full version to its minor line', () => {
    expect(versionLine('7.1.2')).toBe('7.1');
    expect(versionLine('6.0.3')).toBe('6.0');
    expect(versionLine('7.1.0-beta.1')).toBe('7.1');
  });

  it('reports no line for a version it cannot read', () => {
    expect(versionLine(null)).toBeNull();
    expect(versionLine('')).toBeNull();
    expect(versionLine('Version 7')).toBeNull();
  });
});

describe('checkRoot', () => {
  it('accepts the gate compiler on the bin over a language-server shim', () => {
    expect(checkRoot(healthyRoot)).toEqual([]);
  });

  it('rejects a root bin that fell back to the shim compiler', () => {
    const [violation] = checkRoot({ ...healthyRoot, binVersion: '6.0.3' });
    expect(violation).toContain('root `tsc` bin reports 6.0.3');
    expect(violation).toContain(`${GATE_LINE}.x`);
  });

  it('rejects a stale root compiler on the previous minor line', () => {
    expect(checkRoot({ ...healthyRoot, binVersion: '7.0.2' })[0]).toContain('not 7.1.x');
  });

  it('rejects a root bin that is absent entirely', () => {
    expect(checkRoot({ ...healthyRoot, binVersion: null })[0]).toContain('reports nothing');
  });

  it('rejects a root shim bumped onto the gate line, which ships no tsserver', () => {
    const [violation] = checkRoot({ ...healthyRoot, shimVersion: '7.1.2' });
    expect(violation).toContain('root `typescript` package is 7.1.2');
    expect(violation).toContain(`${SHIM_LINE}.x`);
  });

  it('rejects a shim whose tsserver entry point is missing or empty', () => {
    expect(checkRoot({ ...healthyRoot, tsserverBytes: 0 })[0]).toContain(
      'tsserver.js is missing or empty',
    );
  });

  it('reports the wrong-line shim once rather than also reporting its tsserver', () => {
    expect(checkRoot({ ...healthyRoot, shimVersion: '7.1.2', tsserverBytes: 0 })).toHaveLength(1);
  });
});

const tsrsMember = (over = {}) => ({
  name: '@inkeep/openknowledge-core',
  dir: '/ok/packages/core',
  scripts: { typecheck: 'tsrs --noEmit' },
  tsrsDeclared: '7.1.0',
  tsrsResolved: '7.1.0',
  tsrsBinVersion: '7.1.2',
  ...over,
});

describe('checkTsrs', () => {
  it('accepts a package that pins, resolves and runs tsrs on its TypeScript line', () => {
    expect(checkTsrs(tsrsMember())).toEqual([]);
  });

  it('ignores a package whose scripts do not run tsrs', () => {
    expect(
      checkTsrs(tsrsMember({ scripts: { typecheck: 'tsc --noEmit' }, tsrsDeclared: null })),
    ).toEqual([]);
  });

  it('does not match a lookalike that merely starts with tsrs', () => {
    expect(
      checkTsrs(tsrsMember({ scripts: { typecheck: 'tsrs-bench run' }, tsrsDeclared: null })),
    ).toEqual([]);
  });

  it('catches a package that runs tsrs without declaring it', () => {
    const violations = checkTsrs(
      tsrsMember({ scripts: { 'typecheck:x': 'node_modules/.bin/tsrs -p x' }, tsrsDeclared: null }),
    );
    expect(violations).toHaveLength(1);
    expect(violations[0]).toContain('runs `tsrs` in `typecheck:x` without declaring tsrs');
  });

  it('rejects a range once, naming the manifest rather than the install', () => {
    expect(checkTsrs(tsrsMember({ tsrsDeclared: '^0.18.0-ts7.1.0-dev.20260929' }))).toEqual([
      expect.stringContaining('not an exact version'),
    ]);
  });

  it('catches a stale install that resolves another tsrs build than the pin', () => {
    expect(checkTsrs(tsrsMember({ tsrsResolved: '0.17.0-ts7.1.0-dev.20260901' }))).toEqual([
      expect.stringContaining('but resolves 0.17.0-ts7.1.0-dev.20260901'),
    ]);
  });

  it('catches a pin that resolved to nothing at all', () => {
    expect(checkTsrs(tsrsMember({ tsrsResolved: null }))[0]).toContain('resolves nothing');
  });

  it('leaves the binary line unchecked on a platform tsrs ships no binary for', () => {
    expect(checkTsrs(tsrsMember({ tsrsPlatformSupported: false, tsrsBinVersion: null }))).toEqual(
      [],
    );
  });

  it('still checks the pin on a platform tsrs ships no binary for', () => {
    expect(
      checkTsrs(
        tsrsMember({ tsrsPlatformSupported: false, tsrsDeclared: '^0.18.0-ts7.1.0-dev.20260929' }),
      ),
    ).toEqual([expect.stringContaining('not an exact version')]);
  });

  it('catches a bin on another TypeScript line, or one that cannot run here', () => {
    expect(checkTsrs(tsrsMember({ tsrsBinVersion: '7.2.0-dev.1' }))[0]).toContain(
      `not ${TSRS_LINE}.x`,
    );
    expect(checkTsrs(tsrsMember({ tsrsBinVersion: null }))[0]).toContain(
      'reporting TypeScript nothing',
    );
  });
});

describe('checkTsrsPinsAgree', () => {
  it('accepts packages that all pin the same exact build', () => {
    expect(
      checkTsrsPinsAgree([tsrsMember(), tsrsMember({ name: '@inkeep/openknowledge-server' })]),
    ).toEqual([]);
  });

  it('rejects packages that pin different exact builds, naming each', () => {
    const [violation, ...rest] = checkTsrsPinsAgree([
      tsrsMember(),
      tsrsMember({
        name: '@inkeep/openknowledge-server',
        tsrsDeclared: '0.19.0-ts7.1.0-dev.20261020',
      }),
    ]);
    expect(rest).toEqual([]);
    expect(violation).toContain('2 different exact versions');
    expect(violation).toContain('@inkeep/openknowledge-core@7.1.0');
    expect(violation).toContain('@inkeep/openknowledge-server@0.19.0-ts7.1.0-dev.20261020');
  });

  it('leaves a range pin to checkTsrs, and ignores a package that does not run tsrs', () => {
    expect(
      checkTsrsPinsAgree([
        tsrsMember(),
        tsrsMember({ name: 'a', tsrsDeclared: '^0.19.0-ts7.1.0-dev.20261020' }),
        tsrsMember({ name: 'b', tsrsDeclared: '0.19.0', scripts: { typecheck: 'tsc --noEmit' } }),
      ]),
    ).toEqual([]);
  });
});

describe('tsrsSupportsPlatform', () => {
  const published = {
    '@tsrs/darwin-arm64': '0.20.0-ts7.1.0-beta',
    '@tsrs/darwin-x64': '0.20.0-ts7.1.0-beta',
    '@tsrs/linux-arm64-gnu': '0.20.0-ts7.1.0-beta',
    '@tsrs/linux-arm64-musl': '0.20.0-ts7.1.0-beta',
    '@tsrs/linux-x64-gnu': '0.20.0-ts7.1.0-beta',
    '@tsrs/linux-x64-musl': '0.20.0-ts7.1.0-beta',
    '@tsrs/win32-x64': '0.20.0-ts7.1.0-beta',
  };

  it('finds the binary for an exact or libc-suffixed platform name', () => {
    expect(tsrsSupportsPlatform(published, 'darwin', 'arm64')).toBe(true);
    expect(tsrsSupportsPlatform(published, 'linux', 'x64')).toBe(true);
  });

  it('reports no binary for Windows on Arm', () => {
    expect(tsrsSupportsPlatform(published, 'win32', 'arm64')).toBe(false);
  });

  it('does not match a platform that only shares a prefix', () => {
    expect(tsrsSupportsPlatform({ '@tsrs/linux-x64gnu': '0.18.0' }, 'linux', 'x64')).toBe(false);
  });

  it('cannot say when the package lists no tsrs binaries', () => {
    expect(tsrsSupportsPlatform({}, 'linux', 'x64')).toBeNull();
    expect(tsrsSupportsPlatform(undefined, 'linux', 'x64')).toBeNull();
  });
});

const docsMember = (over = {}) =>
  tsrsMember({
    name: '@inkeep/openknowledge-docs',
    dir: '/ok/docs',
    declaredRange: '~7.1.2',
    resolvedVersion: '7.1.2',
    binVersion: '7.1.2',
    scripts: { build: 'next build', typecheck: 'tsrs --noEmit -p tsconfig.typecheck.json' },
    ...over,
  });

describe('checkMember', () => {
  it('accepts a package that declares and resolves the gate compiler', () => {
    expect(checkMember(docsMember())).toEqual([]);
    expect(checkMember(docsMember({ scripts: { typecheck: 'tsc --noEmit' } }))).toEqual([]);
  });

  it('names the package whose resolution silently sits on the shim line', () => {
    const [violation] = checkMember(docsMember({ resolvedVersion: '6.0.3' }));
    expect(violation).toContain('@inkeep/openknowledge-docs');
    expect(violation).toContain('resolves 6.0.3');
  });

  it('catches a declared range that resolved to nothing at all', () => {
    expect(checkMember(docsMember({ resolvedVersion: null }))[0]).toContain('resolves nothing');
  });

  it('catches a package whose bin disagrees with its resolved package', () => {
    const [violation] = checkMember(docsMember({ binVersion: '6.0.3' }));
    expect(violation).toContain('runs a `tsc` reporting 6.0.3');
  });

  it('accepts a package that neither declares typescript nor runs tsc', () => {
    expect(
      checkMember({
        name: '@inkeep/openknowledge-native-config',
        dir: '/ok/packages/native-config',
        declaredRange: null,
        resolvedVersion: null,
        binVersion: null,
        scripts: { build: 'node scripts/build.mjs --release' },
      }),
    ).toEqual([]);
  });

  it('catches a package that runs tsc without declaring the compiler it runs', () => {
    const [violation] = checkMember({
      name: '@inkeep/openknowledge-plugin',
      dir: '/ok/packages/plugin',
      declaredRange: null,
      resolvedVersion: null,
      binVersion: null,
      scripts: { typecheck: 'tsc --noEmit' },
    });
    expect(violation).toContain('@inkeep/openknowledge-plugin');
    expect(violation).toContain('without declaring typescript');
  });

  it('reads a path-qualified tsc, which resolves the same undeclared binary', () => {
    const violations = checkMember({
      name: '@inkeep/example',
      dir: '/ok/packages/example',
      declaredRange: null,
      resolvedVersion: null,
      binVersion: null,
      scripts: { typecheck: 'node_modules/.bin/tsc --noEmit' },
    });
    expect(violations).toHaveLength(1);
    expect(violations[0]).toContain('without declaring typescript');
  });

  it('reads tsgo, the other name the Go compiler ships its binary under', () => {
    const violations = checkMember({
      name: '@inkeep/example',
      dir: '/ok/packages/example',
      declaredRange: null,
      resolvedVersion: null,
      binVersion: null,
      scripts: { typecheck: 'tsgo --noEmit' },
    });
    expect(violations).toHaveLength(1);
    expect(violations[0]).toContain('without declaring typescript');
  });

  it('does not match a lookalike that merely starts with the compiler name', () => {
    expect(
      checkMember({
        name: '@inkeep/example',
        dir: '/ok/packages/example',
        declaredRange: null,
        resolvedVersion: null,
        binVersion: null,
        scripts: { lint: 'tsgo-files --noEmit' },
      }),
    ).toEqual([]);
  });

  it('reads tsc out of a compound script without matching a lookalike command', () => {
    const scripts = {
      typecheck: 'pnpm run typecheck:bash && tsc',
      build: 'tsdown && node scripts/postbuild.mjs',
      lint: 'tsc-files --noEmit',
    };
    const violations = checkMember({
      name: '@inkeep/example',
      dir: '/ok/packages/example',
      declaredRange: null,
      resolvedVersion: null,
      binVersion: null,
      scripts,
    });
    expect(violations).toHaveLength(1);
    expect(violations[0]).toContain('`typecheck` script');
  });
});

const baseSite = ['tsconfig.json', [SOURCE_CONDITION]];

describe('probeMember', () => {
  it('reports a blind reason for a manifest it cannot read, rather than dropping the package', () => {
    const result = probeMember('/ok/packages/broken', () => null);
    expect(result.blind).toContain('/ok/packages/broken');
    expect(result.name).toBeUndefined();
  });

  it('reports a blind reason for a manifest that parses but declares no name', () => {
    expect(probeMember('/ok/packages/nameless', () => ({ type: 'module' })).blind).toBeTruthy();
  });
});

describe('collectViolations', () => {
  const sourceSites = [
    { name: '@inkeep/openknowledge-core', private: true, total: 1, missing: [], present: ['.'] },
  ];

  it('reports nothing for a healthy workspace', () => {
    expect(
      collectViolations(healthyRoot, [tsrsMember(), docsMember()], sourceSites, [baseSite]),
    ).toEqual([]);
  });

  it('reports the root and every offending member together', () => {
    const violations = collectViolations(
      { ...healthyRoot, binVersion: '6.0.3' },
      [tsrsMember(), docsMember({ resolvedVersion: '6.0.3' })],
      sourceSites,
      [baseSite],
    );
    expect(violations).toHaveLength(2);
    expect(violations[0]).toContain('root `tsc` bin');
    expect(violations[1]).toContain('@inkeep/openknowledge-docs');
  });

  it('refuses when the source-condition corpus it was handed is empty', () => {
    const violations = collectViolations(healthyRoot, [docsMember()], [], [baseSite]);
    expect(violations).toHaveLength(1);
    expect(violations[0]).toContain('Refusing to report a pass');
  });
});

describe('memberDirs', () => {
  const root = path.resolve(import.meta.dirname, '..');
  const collect = (yaml, walkRoot = root) => {
    const unparsed = [];
    const empty = [];
    const dirs = memberDirs(
      walkRoot,
      yaml,
      (line) => unparsed.push(line),
      (pattern) => empty.push(pattern),
    );
    return { dirs, unparsed, empty };
  };

  it('enumerates the real workspace, every literal entry and nested member included', () => {
    const yamlText = fs.readFileSync(path.join(root, 'pnpm-workspace.yaml'), 'utf8');
    const { dirs, unparsed, empty } = collect(yamlText);
    expect(unparsed).toEqual([]);
    expect(empty).toEqual([]);
    const names = dirs.map((dir) => path.relative(root, dir));
    const literals = YAML.parse(yamlText).packages.filter((pattern) => !pattern.includes('*'));
    expect(literals).toContain('docs');
    for (const literal of literals) expect(names).toContain(path.join(...literal.split('/')));
    expect(names).toContain(path.join('packages', 'core'));
    expect(dirs.length).toBeGreaterThanOrEqual(8);
  });

  it('keeps enumerating past a comment interleaved in the packages list', () => {
    const withComment = collect(
      "packages:\n  - 'docs'\n  # an interleaved comment\n\n  - 'packages/core'\n",
    );
    const withoutComment = collect("packages:\n  - 'docs'\n  - 'packages/core'\n");
    expect(withComment.dirs).toEqual(withoutComment.dirs);
    expect(withComment.dirs).toHaveLength(2);
  });

  it('stops at the next top-level key instead of swallowing a later list', () => {
    const { dirs } = collect(
      "packages:\n  - 'docs'\n\nminimumReleaseAgeExclude:\n  - '@inkeep/*'\n  - '@visimer/*'\n",
    );
    expect(dirs.map((dir) => path.relative(root, dir))).toEqual(['docs']);
  });

  it('reports a pattern it cannot expand rather than dropping it silently', () => {
    const { unparsed } = collect("packages:\n  - 'docs'\n  - 'packages/*/*'\n");
    expect(unparsed).toEqual(['packages/*/*']);
  });

  it('reports a pattern that matched no package.json', () => {
    const { empty } = collect("packages:\n  - 'docs'\n  - 'no-such-directory'\n");
    expect(empty).toEqual(['no-such-directory']);
  });

  it('reports an empty packages block rather than returning a clean pass', () => {
    const { dirs, empty } = collect('packages:\n\noverrides:\n  react: 19.2.5\n');
    expect(dirs).toEqual([]);
    expect(empty).toEqual(['the packages: block itself']);
  });
});

describe('evaluate wires every probe into the verdict', () => {
  const healthy = {
    root: '/ok',
    rootProbe: healthyRoot,
    members: [tsrsMember(), docsMember()],
    gated: [docsMember()],
    sourceSites: [
      { name: '@inkeep/openknowledge-core', private: true, total: 1, missing: [], present: ['.'] },
    ],
    tsconfigs: {
      files: ['packages/core/tsconfig.json', 'tsconfig.json'],
      sites: [baseSite],
    },
  };

  it('counts the tsconfigs it walked in the OK line', () => {
    expect(evaluate(healthy).out.join(' ')).toContain('of the 2 tsconfig files under the root');
  });

  const rangePinned = {
    name: 'open-knowledge',
    dir: '/ok',
    scripts: { 'typecheck:lint-plugins': 'tsrs --noEmit -p lint-plugins/ok-rules/tsconfig.json' },
    tsrsDeclared: '^0.18.0-ts7.1.0-dev.20260929',
    tsrsResolved: '0.18.0-ts7.1.0-dev.20260929',
    tsrsBinVersion: '7.1.0-dev.20260930.4',
  };

  it('fails a range-pinned tsrs on the root package', () => {
    const result = evaluate({ ...healthy, rootMember: rangePinned });

    expect(result.code).toBe(1);
    expect(result.violations).toEqual([
      expect.stringContaining('open-knowledge (/ok) declares tsrs'),
    ]);
  });

  it('fails a root and a workspace package that pin different tsrs builds', () => {
    const member = {
      ...healthy.members[0],
      ...rangePinned,
      name: '@inkeep/openknowledge-core',
      tsrsDeclared: '0.19.0-ts7.1.0-dev.20261020',
      tsrsResolved: '0.19.0-ts7.1.0-dev.20261020',
    };
    const root = { ...rangePinned, tsrsDeclared: '0.18.0-ts7.1.0-dev.20260929' };
    const result = evaluate({ ...healthy, members: [member], rootMember: root });

    expect(result.code).toBe(1);
    expect(result.violations).toEqual([expect.stringContaining('2 different exact versions')]);
  });

  it('fails a range-pinned tsrs on a workspace package', () => {
    const member = { ...healthy.members[0], ...rangePinned, name: '@inkeep/openknowledge-core' };
    const result = evaluate({ ...healthy, members: [member] });

    expect(result.code).toBe(1);
    expect(result.violations).toEqual([
      expect.stringContaining('@inkeep/openknowledge-core (/ok) declares tsrs'),
    ]);
  });

  it('fails when a leaf tsconfig declares customConditions of its own', () => {
    const result = evaluate({
      ...healthy,
      tsconfigs: {
        files: [...healthy.tsconfigs.files],
        sites: [...healthy.tsconfigs.sites, ['packages/core/tsconfig.json', []]],
      },
    });

    expect(result.code).toBe(1);
    expect(result.violations).toHaveLength(1);
    expect(result.violations[0]).toContain(
      'packages/core/tsconfig.json declares customConditions []',
    );
  });

  it('reports OK when every probe holds', () => {
    const result = evaluate(healthy);

    expect(result.code).toBe(0);
    expect(result.out.join(' ')).toContain('check-typescript-resolution: OK at /ok');
    expect(result.out.join(' ')).toContain('1 packages declare an `exports` field');
  });

  it('names the redirect in the OK line when the root came from the environment', () => {
    const result = evaluate({ ...healthy, rootSource: 'OK_RESOLUTION_ROOT' });

    expect(result.out.join(' ')).toContain('OK at /ok [from OK_RESOLUTION_ROOT]');
  });

  it('fails when a private package omits the source condition on a subpath', () => {
    const result = evaluate({
      ...healthy,
      sourceSites: [
        {
          name: '@inkeep/openknowledge-core',
          private: true,
          total: 1,
          missing: ['.'],
          present: [],
        },
      ],
    });

    expect(result.code).toBe(1);
    expect(result.violations[0]).toContain('is private and 1 of its 1');
  });

  it('fails when the base tsconfig drops the source condition', () => {
    const result = evaluate({
      ...healthy,
      tsconfigs: { files: ['tsconfig.json'], sites: [['tsconfig.json', []]] },
    });

    expect(result.code).toBe(1);
    expect(result.violations[0]).toContain('the base tsconfig declares customConditions');
  });
});

describe('main() refuses rather than passing', () => {
  const run = (root) =>
    spawnSync('node', ['scripts/check-typescript-resolution.mjs'], {
      cwd: OK_ROOT,
      encoding: 'utf8',
      env: { ...process.env, OK_RESOLUTION_ROOT: root },
    });

  it('refuses when there is no workspace file to enumerate from', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ts-resolution-empty-'));
    try {
      const result = run(dir);
      expect(result.status).toBe(1);
      expect(result.stderr).toContain('no pnpm-workspace.yaml');
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('refuses when the workspace enumerates no members', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ts-resolution-partial-'));
    try {
      fs.writeFileSync(path.join(dir, 'pnpm-workspace.yaml'), 'packages:\n  - "nope/*"\n');
      const result = run(dir);
      expect(result.status).toBe(1);
      expect(result.stderr).toContain('cannot enumerate the workspace');
      expect(result.stderr).toContain('matched no package.json');
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  const fixtureRoot = (files) =>
    writeTree('ts-resolution-', { 'package.json': { name: 'root', private: true }, ...files });

  const WORKSPACE = "packages:\n  - 'packages/*'\n";
  const GATED = { typescript: '~7.1.2' };
  const BASE_TSCONFIG = { compilerOptions: { customConditions: [SOURCE_CONDITION] } };

  const refusalCase = (files, expected) => {
    const dir = fixtureRoot(files);
    try {
      const result = run(dir);
      expect(result.status).toBe(1);
      for (const fragment of expected) expect(result.stderr).toContain(fragment);
      return result;
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  };

  it('refuses when a matched package.json parses but cannot be probed', () => {
    refusalCase(
      { 'pnpm-workspace.yaml': WORKSPACE, 'packages/nameless/package.json': { type: 'module' } },
      ['cannot enumerate the workspace', 'declares no name'],
    );
  });

  it('names an unreadable root package.json rather than two missing compilers', () => {
    const result = refusalCase(
      {
        'package.json': '{\n<<<<<<< HEAD\n',
        'pnpm-workspace.yaml': WORKSPACE,
        'packages/a/package.json': { name: 'a', devDependencies: GATED },
      },
      ['cannot enumerate the workspace'],
    );

    expect(result.stderr).toMatch(
      /the package\.json at .*ts-resolution-\w+ cannot be read as JSON or declares no name/,
    );
    expect(result.stderr).not.toContain('root `tsc` bin');
  });

  it('refuses when no enumerated package declares the compiler', () => {
    refusalCase({ 'pnpm-workspace.yaml': WORKSPACE, 'packages/a/package.json': { name: 'a' } }, [
      'no workspace package declares typescript',
      'Refusing to report a pass on an empty corpus',
    ]);
  });

  it('refuses when no enumerated package has any export subpaths', () => {
    refusalCase(
      {
        'pnpm-workspace.yaml': WORKSPACE,
        'packages/a/package.json': {
          name: 'a',
          private: true,
          exports: {},
          devDependencies: GATED,
        },
        'tsconfig.json': BASE_TSCONFIG,
      },
      ['no workspace package declares an `exports` subpath'],
    );
  });

  const PRIVATE_PACKAGE = {
    name: 'a',
    private: true,
    devDependencies: GATED,
    exports: { '.': { '@inkeep/source': './src/index.ts', default: './dist/index.mjs' } },
  };
  const evaluatedTree = (extra) => ({
    'pnpm-workspace.yaml': WORKSPACE,
    'tsconfig.json': BASE_TSCONFIG,
    'packages/a/package.json': PRIVATE_PACKAGE,
    ...extra,
  });

  it('reads a base tsconfig that carries comments rather than calling it condition-less', () => {
    const result = refusalCase(
      evaluatedTree({
        'tsconfig.json':
          '{\n  // the source condition every leaf typecheck resolves through\n  "compilerOptions": { "customConditions": ["@inkeep/source"] },\n}\n',
      }),
      ['root `tsc` bin'],
    );

    expect(result.stderr).not.toContain('the base tsconfig declares customConditions');
  });

  it('names the malformed tsconfig and its cause rather than reporting a content violation', () => {
    const result = refusalCase(
      {
        'pnpm-workspace.yaml': WORKSPACE,
        'packages/a/package.json': { name: 'a', private: true, devDependencies: GATED },
        'tsconfig.json': '{ "compilerOptions": ',
      },
      ['cannot read a tsconfig this gate has to inspect', 'malformed rather than merely commented'],
    );

    expect(result.stderr).toContain('tsconfig.json');
    expect(result.stderr).not.toContain('declares customConditions');
  });

  it('fails on a leaf tsconfig that switches its own program onto dist resolution', () => {
    refusalCase(
      evaluatedTree({ 'packages/a/tsconfig.json': { compilerOptions: { customConditions: [] } } }),
      ['packages/a/tsconfig.json declares customConditions []', 'REPLACES the base array'],
    );
  });

  it('flags a published package that carries the source condition on one arm of a nested group', () => {
    const result = refusalCase(
      evaluatedTree({
        'packages/a/package.json': {
          ...PRIVATE_PACKAGE,
          private: false,
          exports: {
            '.': {
              import: { types: './dist/index.d.mts', default: './dist/index.mjs' },
              require: { '@inkeep/source': './src/index.ts', default: './dist/index.cjs' },
            },
          },
        },
      }),
      ['is published and 1 of its', 'not in the published tarball'],
    );

    expect(result.stderr).not.toContain('is private and');
  });

  it('says nothing about a leaf tsconfig that leaves the base resolution alone', () => {
    const result = refusalCase(
      evaluatedTree({ 'packages/a/tsconfig.json': { extends: '../../tsconfig.json' } }),
      ['root `tsc` bin'],
    );

    expect(result.stderr).not.toContain('packages/a/tsconfig.json declares customConditions');
  });
});

describe('sourceConditionSites', () => {
  it('ignores a manifest with no exports field', () => {
    expect(sourceConditionSites({ name: 'x' })).toBe(null);
  });

  it('ignores an exports map with no subpaths at all', () => {
    expect(sourceConditionSites({ name: 'x', private: true, exports: {} })).toBe(null);
  });

  it('splits subpaths by whether they carry the source condition', () => {
    const site = sourceConditionSites({
      name: 'x',
      private: true,
      exports: {
        '.': { '@inkeep/source': './src/index.ts', default: './dist/index.mjs' },
        './b': { default: './dist/b.mjs' },
      },
    });

    expect(site).toMatchObject({ private: true, total: 2, present: ['.'], missing: ['./b'] });
  });

  it('reads a conditions-only exports map as the one "." subpath it is sugar for', () => {
    const site = sourceConditionSites({
      name: 'x',
      private: false,
      exports: { '@inkeep/source': './src/index.ts', default: './dist/index.mjs' },
    });

    expect(site).toMatchObject({ private: false, total: 1, present: ['.'], missing: [] });
  });

  it('reads a top-level fallback array and a bare string as the one "." subpath', () => {
    const array = sourceConditionSites({
      name: 'x',
      private: true,
      exports: [{ '@inkeep/source': './src/index.ts' }, './dist/index.mjs'],
    });
    expect(array).toMatchObject({ total: 1, present: ['.'], missing: ['.'] });

    const string = sourceConditionSites({ name: 'x', private: true, exports: './dist/index.mjs' });
    expect(string).toMatchObject({ total: 1, present: [], missing: ['.'] });

    expect(sourceConditionSites({ name: 'x', private: true, exports: [] })).toBe(null);
  });

  it('sees the source condition inside a nested condition group or a fallback array', () => {
    const site = sourceConditionSites({
      name: 'x',
      private: false,
      exports: {
        './nested': {
          import: { default: './dist/n.mjs' },
          require: { '@inkeep/source': './src/n.ts', default: './dist/n.cjs' },
        },
        './array': [{ '@inkeep/source': './src/a.ts' }, './dist/a.mjs'],
        './flat': { types: './dist/f.d.mts', default: './dist/f.mjs' },
      },
    });

    expect(site).toMatchObject({ private: false, total: 3, present: ['./nested', './array'] });
    expect(site.missing).toEqual(['./nested', './array', './flat']);
  });

  it('counts a subpath that orders another condition ahead of the source one as missing', () => {
    const site = sourceConditionSites({
      name: 'x',
      private: true,
      exports: {
        '.': {
          types: './dist/index.d.mts',
          '@inkeep/source': './src/index.ts',
          default: './dist/index.mjs',
        },
      },
    });

    expect(site.missing).toEqual(['.']);
    expect(site.present).toEqual(['.']);
  });

  it('keeps a string-valued subpath in the corpus, where it can never carry a condition', () => {
    const site = sourceConditionSites({
      name: 'x',
      private: true,
      exports: {
        '.': { '@inkeep/source': './src/index.ts', default: './dist/index.mjs' },
        './b': './dist/b.mjs',
      },
    });

    expect(site.total).toBe(2);
    expect(site.missing).toEqual(['./b']);
    expect(site.present).toEqual(['.']);
  });

  it('refuses to classify a package that declares an exports map and no private field', () => {
    const site = sourceConditionSites({
      name: 'x',
      exports: { '.': { '@inkeep/source': './src/index.ts' } },
    });

    expect(site).toMatchObject({ unclassified: true, total: 1 });
    expect(site.private).toBeUndefined();
  });

  it('reads private: false as published rather than folding it in with an absent field', () => {
    const site = sourceConditionSites({
      name: 'x',
      private: false,
      exports: { '.': './dist/i.mjs' },
    });

    expect(site.private).toBe(false);
    expect(site.unclassified).toBeUndefined();
  });

  it('classifies every real workspace package that declares an exports field', () => {
    const onDisk = memberDirs(
      OK_ROOT,
      fs.readFileSync(path.join(OK_ROOT, 'pnpm-workspace.yaml'), 'utf8'),
      () => {},
      () => {},
    );
    const sites = onDisk
      .map((dir) =>
        sourceConditionSites(JSON.parse(fs.readFileSync(path.join(dir, 'package.json'), 'utf8'))),
      )
      .filter((site) => site !== null);

    expect(sites.length).toBeGreaterThanOrEqual(3);
    expect(sites.every((site) => site.unclassified === undefined)).toBe(true);
    expect(checkSourceCondition(sites)).toEqual([]);
  });
});

describe('checkSourceCondition', () => {
  const privateComplete = {
    name: 'core',
    private: true,
    total: 2,
    missing: [],
    present: ['.', './b'],
  };
  const publishedClean = { name: 'cli', private: false, total: 1, missing: ['.'], present: [] };

  it('accepts a private package that carries the condition on every subpath', () => {
    expect(checkSourceCondition([privateComplete, publishedClean])).toEqual([]);
  });

  it('refuses an empty corpus rather than passing against nothing', () => {
    const [violation] = checkSourceCondition([]);
    expect(violation).toContain('Refusing to report a pass');
  });

  it('rejects a private package that omits the condition on a subpath', () => {
    const [violation] = checkSourceCondition([
      { ...privateComplete, missing: ['./b'], present: ['.'] },
    ]);
    expect(violation).toContain('is private and 1 of its 2');
    expect(violation).toContain('can pass against a stale dist');
  });

  it('rejects a published package that declares the condition', () => {
    const [violation] = checkSourceCondition([{ ...publishedClean, missing: [], present: ['.'] }]);
    expect(violation).toContain('is published and 1 of its');
    expect(violation).toContain('not in the published tarball');
  });

  it('refuses a package it could not classify instead of guessing a direction', () => {
    const violations = checkSourceCondition([
      { name: 'newcomer', unclassified: true, total: 3, missing: [], present: [] },
    ]);

    expect(violations).toHaveLength(1);
    expect(violations[0]).toContain('newcomer declares an `exports` field with 3 subpaths');
    expect(violations[0]).toContain('no explicit `private` field');
  });

  it('names ordering as a cause alongside omission, since the two need different edits', () => {
    const [violation] = checkSourceCondition([
      { ...privateComplete, missing: ['./b'], present: ['.', './b'] },
    ]);

    expect(violation).toContain('orders another condition ahead of it');
  });
});

describe('checkTsconfigConditions', () => {
  it('rejects a missing base condition even when no config declares the key', () => {
    const [violation] = checkTsconfigConditions([]);
    expect(violation).toContain('the base tsconfig declares customConditions');
    expect(violation).toContain(SOURCE_CONDITION);
  });

  it.each([
    'packages/app/tsconfig.json',
    'packages/core/tsconfig.build.json',
    'packages/cli/tsconfig.check.json',
    'packages/app/e2e/tsconfig.json',
  ])('rejects a source condition reset in %s', (file) => {
    const [violation] = checkTsconfigConditions([baseSite, [file, []]]);
    expect(violation).toContain(`${file} declares customConditions []`);
    expect(violation).toContain('REPLACES the base array');
  });

  it('rejects a leaf that claims the source condition only the base may declare', () => {
    const [violation] = checkTsconfigConditions([
      baseSite,
      ['docs/tsconfig.json', [SOURCE_CONDITION]],
    ]);

    expect(violation).toContain(
      `docs/tsconfig.json declares customConditions ["${SOURCE_CONDITION}"]`,
    );
  });
});

describe('tsconfigFiles', () => {
  it('walks the root and its packages, past node_modules and dot directories', () => {
    withTree(
      {
        'tsconfig.json': {},
        'tsconfig.md': 'not a config at all',
        'packages/a/package.json': {},
        'packages/a/tsconfig.json': {},
        'packages/a/tsconfig.tests.json': {},
        'packages/a/nested/deep/tsconfig.check.json': {},
        'packages/a/node_modules/dep/tsconfig.json': {},
        '.turbo/tsconfig.json': {},
      },
      (dir) => {
        expect(tsconfigFiles(dir).files).toEqual([
          'packages/a/nested/deep/tsconfig.check.json',
          'packages/a/tsconfig.json',
          'packages/a/tsconfig.tests.json',
          'tsconfig.json',
        ]);
      },
    );
  });

  it('skips every directory the gitignore rules name, at their declared anchor or by name and prefix', () => {
    const rules = outputDirRules(
      [
        'node_modules/',
        'dist/',
        'packages/desktop/out/',
        'packages/desktop/build/parcel-watcher-staging/',
        'tmp/',
        'playwright-report-*/',
        'desktop-smoke-test-results-*/',
        '/rooted-only/',
        'packages/*/coverage/',
      ].join('\n'),
    );
    const files = Object.fromEntries(
      [
        'tsconfig.json',
        'packages/a/tsconfig.tests.json',
        'packages/a/dist/tsconfig.json',
        'packages/a/deep/tmp/tsconfig.json',
        'packages/a/playwright-report-linux/tsconfig.tests.json',
        'packages/a/desktop-smoke-test-results-win/tsconfig.json',
        'packages/desktop/out/tsconfig.json',
        'packages/desktop/build/parcel-watcher-staging/tsconfig.json',
        'packages/app/out/tsconfig.json',
        'rooted-only/tsconfig.json',
        'packages/a/rooted-only/tsconfig.json',
        'packages/a/coverage/tsconfig.json',
      ].map((rel) => [rel, {}]),
    );
    withTree(files, (dir) => {
      expect(tsconfigFiles(dir, fs.readdirSync, rules).files).toEqual([
        'packages/a/coverage/tsconfig.json',
        'packages/a/rooted-only/tsconfig.json',
        'packages/a/tsconfig.tests.json',
        'packages/app/out/tsconfig.json',
        'tsconfig.json',
      ]);
    });
  });

  it('keeps a root-anchored single-segment pattern at the root only', () => {
    const rules = outputDirRules('/perf-fixtures/\nperf-cache/\n');
    expect(rules.anchored.has('perf-fixtures')).toBe(true);
    expect(rules.names.has('perf-fixtures')).toBe(false);
    expect(rules.names.has('perf-cache')).toBe(true);
  });

  it('walks a directory the gitignore names with a wildcard path, rather than skipping it', () => {
    const rules = outputDirRules('packages/*/coverage/\n');
    expect(rules.anchored.size).toBe(0);
    expect(rules.names.size).toBe(0);
  });

  it('takes its rules from the gitignore beside the root it walks when none are passed', () => {
    withTree(
      {
        '.gitignore': 'generated/\nreport-*/\npackages/b/out/\n',
        'tsconfig.json': {},
        'packages/a/tsconfig.tests.json': {},
        'packages/a/generated/tsconfig.json': {},
        'packages/a/report-ci/tsconfig.json': {},
        'packages/b/out/tsconfig.json': {},
        'packages/a/out/tsconfig.json': {},
      },
      (dir) => {
        expect(tsconfigFiles(dir).files).toEqual([
          'packages/a/out/tsconfig.json',
          'packages/a/tsconfig.tests.json',
          'tsconfig.json',
        ]);
      },
    );
  });

  it('walks every directory when no gitignore sits beside the root', () => {
    withTree({ 'tsconfig.json': {}, 'packages/a/dist/tsconfig.json': {} }, (dir) => {
      expect(tsconfigFiles(dir).files).toEqual(['packages/a/dist/tsconfig.json', 'tsconfig.json']);
    });
  });

  it('skips the nested build output at its one declared path, with or without a root gitignore', () => {
    expect(NESTED_BUILD_OUTPUTS).toEqual(['packages/native-config/target']);
    const files = {
      'tsconfig.json': {},
      'packages/native-config/target/tsconfig.json': {},
      'packages/native-config/tsconfig.json': {},
      'packages/other/target/tsconfig.json': {},
    };
    const listed = [
      'packages/native-config/tsconfig.json',
      'packages/other/target/tsconfig.json',
      'tsconfig.json',
    ];
    withTree(files, (dir) => {
      expect(tsconfigFiles(dir).files).toEqual(listed);
    });
    withTree({ ...files, '.gitignore': 'dist/\n' }, (dir) => {
      expect(tsconfigFiles(dir).files).toEqual(listed);
    });
  });

  it('drops a root-anchored wildcard pattern rather than turning it into a bare prefix', () => {
    const rules = outputDirRules('/report-*/\nreport-*/\n');
    expect(rules.anchored.size).toBe(0);
    expect(rules.prefixes).toEqual(['report-']);
  });

  it('reports a directory it cannot list rather than walking past it', () => {
    const { files, blind } = tsconfigFiles('/ok', () => {
      throw new Error('EACCES');
    });

    expect(files).toEqual([]);
    expect(blind).toHaveLength(1);
    expect(blind[0]).toContain('could not be listed (EACCES)');
    expect(blind[0]).toContain('could sit there unseen');
  });
});

describe('tsconfigConditions', () => {
  it('reports every config that declares the key, and only those, with the value it declares', () => {
    withTree(
      {
        'tsconfig.json': { compilerOptions: { customConditions: [SOURCE_CONDITION] } },
        'packages/a/tsconfig.json': { compilerOptions: { customConditions: [] } },
        'packages/b/tsconfig.tests.json': { compilerOptions: { customConditions: null } },
        'packages/c/tsconfig.json': { compilerOptions: { strict: true } },
        'packages/d/tsconfig.json': { extends: '../../tsconfig.json' },
      },
      (dir) => {
        expect(tsconfigConditions(dir, tsconfigFiles(dir).files)).toEqual({
          blind: [],
          sites: [
            ['packages/a/tsconfig.json', []],
            ['packages/b/tsconfig.tests.json', null],
            ['tsconfig.json', [SOURCE_CONDITION]],
          ],
        });
      },
    );
  });

  it('reads a config through its comments rather than calling it condition-less', () => {
    withTree(
      {
        'packages/a/tsconfig.json':
          '{\n  // a stray reset hiding under a comment\n  "compilerOptions": { "customConditions": [] },\n}\n',
      },
      (dir) => {
        expect(tsconfigConditions(dir, tsconfigFiles(dir).files).sites).toEqual([
          ['packages/a/tsconfig.json', []],
        ]);
      },
    );
  });

  it('reports an unparseable config as a blind spot rather than as no conditions', () => {
    withTree({ 'packages/a/tsconfig.json': '{ "compilerOptions": ' }, (dir) => {
      const { sites, blind } = tsconfigConditions(dir, tsconfigFiles(dir).files);

      expect(sites).toEqual([]);
      expect(blind).toHaveLength(1);
      expect(blind[0]).toContain('malformed rather than merely commented');
    });
  });
});

describe('the tsconfigs on disk', () => {
  it('declares customConditions only in the base config', () => {
    const listed = tsconfigFiles(OK_ROOT);
    const declared = tsconfigConditions(OK_ROOT, listed.files);

    expect(listed.blind).toEqual([]);
    expect(declared.blind).toEqual([]);
    expect(declared.sites).toEqual([baseSite]);
    expect(checkTsconfigConditions(declared.sites)).toEqual([]);
  });
});
