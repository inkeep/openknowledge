import { spawnSync } from 'node:child_process';
import { existsSync, readFileSync, realpathSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { ts } from 'ts-morph';
import { afterAll, describe, expect, test } from 'vitest';
import { createTempDirFactory } from '../../../test-support/temp-dir.test-helper.ts';
import { testHomeEnvironment } from '../../../test-support/test-home-environment.test-helper.ts';
import pkg from '../package.json' with { type: 'json' };

const makeTempDir = createTempDirFactory(afterAll);
const ENTRY = resolve(import.meta.dirname, '../dist/cli.mjs');
const REQUIRED = /^>=((\d+)\.\d+\.\d+)$/.exec(pkg.engines.node);
if (!REQUIRED) throw new Error(`engines.node is not a plain minimum: ${pkg.engines.node}`);
const [, required] = REQUIRED;
const major = Number(REQUIRED[2]);

function run(args: readonly string[], nodeVersion: string) {
  const home = realpathSync(makeTempDir('ok-require-node-'));
  const preload = join(makeTempDir('ok-require-node-preload-'), 'node-version.mjs');
  writeFileSync(
    preload,
    `Object.defineProperty(process, 'versions', { value: { ...process.versions, node: ${JSON.stringify(nodeVersion)} } });`,
  );
  const result = spawnSync(
    process.execPath,
    ['--import', pathToFileURL(preload).href, ENTRY, ...args],
    {
      cwd: home,
      encoding: 'utf8',
      env: testHomeEnvironment({
        home,
        launchingHome: home,
        environment: {
          SystemRoot: process.env.SystemRoot,
          NODE_DISABLE_COMPILE_CACHE: '1',
          NO_COLOR: '1',
          OPENKNOWLEDGE_CHANNEL: 'stable',
        },
      }),
      stdio: ['ignore', 'pipe', 'pipe'],
      timeout: 25_000,
    },
  );
  expect(result.error, result.stderr).toBeUndefined();
  return {
    status: result.status,
    stdout: result.stdout,
    stderr: result.stderr,
    startedAnything: existsSync(join(home, '.openknowledge')),
  };
}

function readBeforeTheCheck(file: string, seen = new Map<string, ts.SourceFile>()) {
  if (seen.has(file)) return seen;
  const source = ts.createSourceFile(file, readFileSync(file, 'utf8'), ts.ScriptTarget.ESNext);
  seen.set(file, source);
  for (const statement of source.statements) {
    if (!ts.isImportDeclaration(statement) && !ts.isExportDeclaration(statement)) continue;
    const from = statement.moduleSpecifier;
    if (from && ts.isStringLiteral(from) && from.text.startsWith('.'))
      readBeforeTheCheck(resolve(dirname(file), from.text), seen);
  }
  return seen;
}

function builtinImports(source: ts.SourceFile): string[] {
  return source.statements.flatMap((statement) => {
    if (!ts.isImportDeclaration(statement) || !ts.isStringLiteral(statement.moduleSpecifier))
      return [];
    const from = statement.moduleSpecifier.text;
    if (from.startsWith('.')) return [];
    const names = statement.importClause?.namedBindings;
    if (!names || !ts.isNamedImports(names)) return [from];
    return names.elements.map((name) => `${from} ${(name.propertyName ?? name.name).text}`);
  });
}

function transpiledTo(target: ts.ScriptTarget, code: string): string {
  return ts.transpile(code, { target, module: ts.ModuleKind.ESNext });
}

describe('the installed command on a Node.js that is too old', () => {
  test.for([
    { name: '--version on Node 18', args: ['--version'], node: '18.20.8' },
    { name: 'brains on Node 9', args: ['brains'], node: '9.11.2' },
    {
      name: 'mcp on the newest version that is too old',
      args: ['mcp'],
      node: `${major - 1}.99.99`,
    },
  ])('$name names the needed version, this one and where to get it', ({ args, node }) => {
    const result = run(args, node);
    expect(result.stderr).toBe(
      `OpenKnowledge needs Node.js ${required} or later. This is Node.js ${node}, at ${process.execPath}.\n` +
        'Get a newer version from https://nodejs.org/en/download, then try again.\n',
    );
    expect(result.stdout).toBe('');
    expect(result.status).toBe(1);
    expect(result.startedAnything).toBe(false);
  });

  test.for([`${major}.0.0`, required, `${major + 1}.0.0`])('runs on Node %s', (node) => {
    const result = run(['--version'], node);
    expect(result.status, result.stderr).toBe(0);
    expect(result.stdout).toContain(pkg.version);
    expect(result.stderr).not.toContain('needs Node.js');
  });

  test('everything read before the check is syntax and built-ins that Node 18 has', () => {
    const sources = readBeforeTheCheck(ENTRY);
    expect(sources.has(ENTRY)).toBe(true);
    for (const [file, source] of sources) {
      expect(transpiledTo(ts.ScriptTarget.ES2022, source.text), file).toBe(
        transpiledTo(ts.ScriptTarget.ESNext, source.text),
      );
      expect(builtinImports(source), file).toBeOneOf([[], ['node:module createRequire']]);
    }
  });
});
