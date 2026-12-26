import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import {
  appendFileSync,
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, test } from 'node:test';
import { resolveBuildArgs } from './build.mjs';

describe('resolveBuildArgs', () => {
  test('uses the napi cross toolchain for Linux x64 release builds', () => {
    assert.deepEqual(resolveBuildArgs({ platform: 'linux', arch: 'x64', release: true }), [
      'build',
      '--platform',
      '--release',
      '--target',
      'x86_64-unknown-linux-gnu',
      '--use-napi-cross',
    ]);
  });

  test('uses the napi cross toolchain for Linux arm64 debug builds', () => {
    assert.deepEqual(resolveBuildArgs({ platform: 'linux', arch: 'arm64', release: false }), [
      'build',
      '--platform',
      '--target',
      'aarch64-unknown-linux-gnu',
      '--use-napi-cross',
    ]);
  });

  test('keeps the existing native build on macOS and Windows', () => {
    assert.deepEqual(resolveBuildArgs({ platform: 'darwin', arch: 'arm64', release: true }), [
      'build',
      '--platform',
      '--release',
    ]);
    assert.deepEqual(resolveBuildArgs({ platform: 'win32', arch: 'x64', release: false }), [
      'build',
      '--platform',
    ]);
  });

  test('fails explicitly for an unsupported Linux architecture', () => {
    assert.throws(
      () => resolveBuildArgs({ platform: 'linux', arch: 'riscv64', release: true }),
      /Unsupported Linux architecture: riscv64/,
    );
  });
});

const binaryName = 'native-config.linux-x64-gnu.node';
const loader = 'exports.parseTomlToJson = () => JSON.stringify({probe:1})';

function fixture(context, committed = 'types', generated = committed, extra = '') {
  const workspace = mkdtempSync(join(tmpdir(), 'native-config-declarations-'));
  const root = join(workspace, 'packages/native-config');
  context.after(() => rmSync(workspace, { recursive: true, force: true }));
  mkdirSync(join(root, 'scripts'), { recursive: true });
  copyFileSync(new URL('../turbo.json', import.meta.url), join(root, 'turbo.json'));
  for (const folder of ['src/nested', '.cargo', '../.cargo', '../../.cargo']) {
    mkdirSync(join(root, folder), { recursive: true });
  }
  writeFileSync(join(root, 'package.json'), '{}');
  writeFileSync(join(root, 'scripts/ci-toolchain.json'), '{}');
  const cli = join(root, 'node_modules', '@napi-rs', 'cli');
  mkdirSync(join(cli, 'dist'), { recursive: true });
  copyFileSync(new URL('./build.mjs', import.meta.url), join(root, 'scripts/build.mjs'));
  writeFileSync(join(root, 'index.d.ts'), committed);
  writeFileSync(
    join(cli, 'package.json'),
    JSON.stringify({ name: '@napi-rs/cli', version: '3.7.3', type: 'module' }),
  );
  writeFileSync(
    join(cli, 'dist', 'cli.js'),
    [
      "import { rmSync, writeFileSync } from 'node:fs';",
      "writeFileSync('producer-invoked', 'yes');",
      "const output = process.argv.indexOf('--output-dir');",
      'if (output !== -1) process.chdir(process.argv[output + 1]);',
      "const at = process.argv.indexOf('--dts');",
      "const destination = at === -1 ? 'index.d.ts' : process.argv[at + 1];",
      ...(generated === null ? [] : [`writeFileSync(destination, ${JSON.stringify(generated)});`]),
      `writeFileSync('index.js', ${JSON.stringify(loader)});`,
      `writeFileSync('${binaryName}', 'compiled');`,
      extra,
    ].join('\n'),
  );
  return root;
}

function build(root, args, prebuilds) {
  const result = spawnSync(process.execPath, ['scripts/build.mjs', ...args], {
    cwd: root,
    env: {
      OK_NATIVE_CONFIG_PREBUILDS: prebuilds,
      PATH: '',
      NODE_OPTIONS: '',
      NODE_PATH: '',
      SystemRoot: process.env.SystemRoot,
    },
    encoding: 'utf8',
    timeout: 30_000,
  });
  assert.equal(result.error, undefined);
  assert.equal(result.signal, null);
  return result;
}

function buildFixture(context, committed, generated, args = []) {
  const root = fixture(context, committed, generated);
  const result = build(root, ['--release', ...args]);
  assert.equal(readFileSync(join(root, 'producer-invoked'), 'utf8'), 'yes');
  return { root, result };
}

test('a build refuses declaration drift without overwriting the committed declarations', (context) => {
  const committed = 'export declare function sample(): string\n';
  const generated = 'export declare function sample(): number\n';
  const { root, result } = buildFixture(context, committed, generated);
  assert.equal(result.status, 1, result.stdout + result.stderr);
  assert.match(result.stderr, /index\.d\.ts.*differs/);
  assert.match(result.stderr, /sample\(\): number/);
  assert.match(result.stderr, /sample\(\): string/);
  assert.equal(readFileSync(join(root, 'index.d.ts'), 'utf8'), committed);
});

test('a build accepts identical declarations and reports the non-empty comparison', (context) => {
  const committed = 'export declare function sample(): string\n';
  const { root, result } = buildFixture(context, committed, committed);
  assert.equal(result.status, 0, result.stdout + result.stderr);
  assert.match(
    result.stdout,
    new RegExp(`index\\.d\\.ts matches.*${Buffer.byteLength(committed)} bytes`),
  );
  assert.equal(readFileSync(join(root, 'index.d.ts'), 'utf8'), committed);
});

test('empty output cannot certify the declaration comparison', (context) => {
  const { result } = buildFixture(context, '', '');
  assert.equal(result.status, 77, result.stdout + result.stderr);
  assert.match(result.stderr, /NOT-RUN:.*empty/);
});

test('write-types replaces declarations with the producer output only when explicitly requested', (context) => {
  const committed = 'export declare function sample(): string\n';
  const generated = 'export declare function sample(): number\n';
  const { root, result } = buildFixture(context, committed, generated, ['--write-types']);
  assert.equal(result.status, 0, result.stdout + result.stderr);
  assert.equal(readFileSync(join(root, 'index.d.ts'), 'utf8'), generated);
});

test('a successful producer that writes no declarations is not a comparison', (context) => {
  const committed = 'export declare function sample(): string\n';
  const { root, result } = buildFixture(context, committed, null);
  assert.equal(result.status, 77, result.stdout + result.stderr);
  assert.match(result.stderr, /NOT-RUN:.*index\.d\.ts/);
  assert.equal(readFileSync(join(root, 'index.d.ts'), 'utf8'), committed);
});

test('a line-ending difference is declaration drift', (context) => {
  const committed = 'export declare function sample(): string\n';
  const { result } = buildFixture(context, committed, committed.replace('\n', '\r\n'));
  assert.equal(result.status, 1, result.stdout + result.stderr);
  assert.match(result.stderr, /index\.d\.ts.*differs/);
});

const prebuildOptions = {
  skip:
    process.platform === 'linux' && process.arch === 'x64'
      ? false
      : 'The runner image supplies prebuilds only on Linux x64',
};

function prepare(context, extra) {
  const source = fixture(context, 'types', 'types', extra);
  const prebuilds = join(source, 'prebuilds');
  const saved = build(source, ['--release', '--save-prebuild'], prebuilds);
  assert.equal(saved.status, 0, saved.stderr);
  return { source, prebuilds };
}

test(
  'a matching prebuild supplies the loader and binary without compiling',
  prebuildOptions,
  (context) => {
    const { source, prebuilds } = prepare(context);
    const job = fixture(context);
    const result = build(job, ['--release'], prebuilds);
    assert.equal(result.status, 0, result.stderr);
    assert.equal(existsSync(join(job, 'producer-invoked')), false);
    assert.equal(readFileSync(join(job, binaryName), 'utf8'), 'compiled');
    assert.equal(readFileSync(join(job, 'index.js'), 'utf8'), loader);
    assert.equal(readFileSync(join(source, 'producer-invoked'), 'utf8'), 'yes');
  },
);

test(
  'changed inputs, debug builds and type generation run the compiler',
  prebuildOptions,
  (context) => {
    const { prebuilds } = prepare(context);
    for (const change of [
      'src/nested/new.rs',
      'Cargo.toml',
      'Cargo.lock',
      'build.rs',
      'toolchain_guard.rs',
      'package.json',
      'scripts/build.mjs',
      'scripts/ci-toolchain.json',
      'index.d.ts',
      '.cargo/config.toml',
      '../.cargo/config',
      '../../.cargo/config.toml',
      'rust-toolchain',
      '../rust-toolchain.toml',
      '../../rust-toolchain.toml',
      'cli',
      'debug',
      '--write-types',
    ]) {
      const job = fixture(context);
      const args = ['--release'];
      if (change === 'cli') {
        writeFileSync(
          join(job, 'node_modules/@napi-rs/cli/package.json'),
          '{"version":"4.0.0","type":"module"}',
        );
      } else if (change === 'debug') args.pop();
      else if (change === '--write-types') args.push(change);
      else appendFileSync(join(job, change), ' ');
      const result = build(job, args, prebuilds);
      assert.equal(result.status, change === 'index.d.ts' ? 1 : 0, change + result.stderr);
      assert.equal(readFileSync(join(job, 'producer-invoked'), 'utf8'), 'yes', change);
    }
  },
);

test('unsupported Turbo inputs stop the build before compilation', prebuildOptions, (context) => {
  const root = fixture(context);
  const config = join(root, 'turbo.json');
  const turbo = JSON.parse(readFileSync(config, 'utf8'));
  for (const input of ['$TURBO_DEFAULT$', '!src/x.rs', 'src/{lib,bin}.rs', 'src/**/!x.rs']) {
    turbo.tasks.build.inputs.push(input);
    writeFileSync(config, JSON.stringify(turbo));
    const result = build(root, ['--release'], join(root, 'prebuilds'));
    assert.equal(result.status, 77, input);
    assert.ok(result.stderr.includes(`Unsupported native build input: ${input}`), result.stderr);
    assert.equal(existsSync(join(root, 'producer-invoked')), false);
    turbo.tasks.build.inputs.pop();
  }
});

test(
  'a damaged or incomplete prebuild is replaced by compilation only in the job',
  prebuildOptions,
  (context) => {
    const { prebuilds } = prepare(context);
    const [key] = readdirSync(prebuilds);
    const binary = join(prebuilds, key, binaryName);
    for (const damage of [() => appendFileSync(binary, 'bad'), () => rmSync(binary)]) {
      damage();
      const job = fixture(context);
      const result = build(job, ['--release'], prebuilds);
      assert.equal(result.status, 0, result.stderr);
      assert.equal(readFileSync(join(job, binaryName), 'utf8'), 'compiled');
      assert.match(result.stdout, /compiling/);
    }
    assert.equal(existsSync(binary), false);
  },
);

test('an intact prebuild that cannot load triggers compilation', prebuildOptions, (context) => {
  const { prebuilds } = prepare(
    context,
    `writeFileSync('index.js', "require('./dependency'); ${loader}"); writeFileSync('dependency.js', '');`,
  );
  const job = fixture(context);
  const result = build(job, ['--release'], prebuilds);
  assert.equal(result.status, 0, result.stderr);
  assert.equal(existsSync(join(job, 'producer-invoked')), true);
  assert.match(result.stdout, /compiling/);
});

test(
  'copy-only reports success only after a match and never invokes the compiler',
  prebuildOptions,
  (context) => {
    const { prebuilds } = prepare(context);
    const root = fixture(context);
    for (const directory of [undefined, join(root, 'missing'), prebuilds]) {
      const result = build(root, ['--release', '--copy-only'], directory);
      assert.equal(result.status, directory === prebuilds ? 0 : 1, result.stderr);
      if (directory === undefined) {
        assert.equal(
          result.stdout,
          'native-config: compiling, no prebuild directory on this runner\n',
        );
      }
      assert.equal(existsSync(join(root, 'index.js')), directory === prebuilds);
      assert.equal(existsSync(join(root, 'producer-invoked')), false);
    }
  },
);

test('a compiler that omits its binary cannot publish an old one', prebuildOptions, (context) => {
  const root = fixture(context, 'types', 'types', `rmSync('${binaryName}')`);
  writeFileSync(join(root, binaryName), 'stale');
  const result = build(root, ['--release', '--save-prebuild'], join(root, 'prebuilds'));
  assert.equal(result.status, 77, result.stderr);
  assert.match(result.stderr, /ENOENT.*native-config.*node/);
});

test(
  'the image refuses declaration drift or an unloadable build without publishing',
  prebuildOptions,
  (context) => {
    for (const drift of [true, false]) {
      const root = drift
        ? fixture(context, 'types', 'different')
        : fixture(context, 'types', 'types', "writeFileSync('index.js', 'throw Error()');");
      const prebuilds = join(root, 'prebuilds');
      mkdirSync(prebuilds);
      const result = build(root, ['--release', '--save-prebuild'], prebuilds);
      assert.equal(result.status, drift ? 1 : 77, result.stderr);
      assert.deepEqual(readdirSync(prebuilds), []);
    }
  },
);
