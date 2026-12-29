import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  copyFileSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { unzipSync } from 'fflate';

const desktop = resolve(import.meta.dirname, '..');
const installed = {
  workspace: resolve(desktop, '../..'),
  stage: join(desktop, 'node_modules/.cache/windows-keyring'),
};
const { version, repository, revision, cargoLockSha256 } = JSON.parse(
  readFileSync(join(import.meta.dirname, 'windows-keyring-source.json'), 'utf8'),
);
const auditableVersion = '0.7.7';
const auditSection = '.dep-v0';
const minute = 60_000;
const targets = [
  {
    cpu: 'x64',
    target: 'x86_64-pc-windows-msvc',
    machine: 0x8664,
    toolIntegrity:
      'sha512-cRYYmkZ2S8OlQm/R2OXNd+t4x/9dUJrie5Dnr1NsnRLqh5zLAfNJg8hUzCKA2AVlh4dvuQM87LvzzxqW6h1VDQ==',
  },
  {
    cpu: 'arm64',
    target: 'aarch64-pc-windows-msvc',
    machine: 0xaa64,
    toolIntegrity:
      'sha512-Pnwat2CSHRZFwDdO21XPLI13Qzsuab0cwknBRETNbnuSZkzcU35RjAPZFF8a3crGPMUUC8QBZCnnqp1VrXUSaQ==',
  },
];

const sha256 = (bytes) => createHash('sha256').update(bytes).digest('hex');
const bindingPath = (cpu) => `keyring-win32-${cpu}-msvc/keyring.win32-${cpu}-msvc.node`;

function checkPackage(dir, name) {
  const pkg = JSON.parse(readFileSync(join(dir, 'package.json'), 'utf8'));
  if (pkg.name !== name || pkg.version !== version) {
    throw new Error(`Expected ${name}@${version} in ${dir}. Check the Windows keyring source pin.`);
  }
}

function checkInstalledPackages(workspace) {
  for (const name of [
    '@napi-rs/keyring',
    ...targets.map(({ cpu }) => `@napi-rs/keyring-win32-${cpu}-msvc`),
  ]) {
    checkPackage(join(workspace, 'node_modules', name), name);
  }
}

function manifest(stage) {
  const hashes = {};
  for (const { cpu, machine } of targets) {
    const path = bindingPath(cpu);
    const bytes = readFileSync(join(stage, path));
    const pe = bytes.readUInt32LE(0x3c);
    if (bytes.readUInt32LE(pe) !== 0x4550 || bytes.readUInt16LE(pe + 4) !== machine) {
      throw new Error(`Invalid Windows keyring image for ${cpu}`);
    }
    if (!bytes.includes(auditSection)) {
      throw new Error(`The Windows keyring for ${cpu} has no embedded dependency list`);
    }
    hashes[path] = sha256(bytes);
  }
  return JSON.stringify({ version, revision, cargoLockSha256, hashes });
}

export function recordWindowsKeyring(stage) {
  writeFileSync(join(stage, 'manifest.json'), manifest(stage));
}

function matchesRecord(stage) {
  try {
    return readFileSync(join(stage, 'manifest.json'), 'utf8') === manifest(stage);
  } catch (error) {
    if (error.code === 'ENOENT') return false;
    throw error;
  }
}

export function verifyWindowsKeyring({ workspace, stage } = installed) {
  checkInstalledPackages(workspace);
  if (!matchesRecord(stage)) {
    throw new Error(
      'The staged Windows keyring is missing or stale. Run `pnpm run prepare:platform-natives` in packages/desktop.',
    );
  }
}

async function installAuditable(dir, fetchVerified) {
  const host = targets.find(({ cpu }) => cpu === process.arch);
  if (!host) throw new Error(`Unsupported Windows build host: ${process.arch}`);
  const zip = await fetchVerified({
    fetchImpl: (url) => fetch(url, { signal: AbortSignal.timeout(5 * minute) }),
    url: `https://github.com/rust-secure-code/cargo-auditable/releases/download/v${auditableVersion}/cargo-auditable-${host.target}.zip`,
    pkgName: 'cargo-auditable',
    version: auditableVersion,
    integrity: host.toolIntegrity,
    sleepImpl: sleep,
    log: console.log,
  });
  const tool = join(dir, 'cargo-auditable.exe');
  writeFileSync(tool, unzipSync(zip)['cargo-auditable.exe']);
  return tool;
}

async function cloneSource(source, env, retryWaitsMs) {
  const clone = () =>
    execFileSync(
      'git',
      [
        'clone',
        '--depth=1',
        '--branch',
        `v${version}`,
        '--config',
        'core.autocrlf=false',
        '--config',
        'core.eol=lf',
        `${repository}.git`,
        source,
      ],
      {
        env: { ...env, GIT_HTTP_LOW_SPEED_LIMIT: '1000', GIT_HTTP_LOW_SPEED_TIME: '30' },
        stdio: 'inherit',
        timeout: 2 * minute,
      },
    );
  for (const waitMs of [...retryWaitsMs, null]) {
    try {
      clone();
      break;
    } catch (error) {
      if (waitMs === null) throw error;
      console.log(
        `Cloning the Windows keyring source failed: ${error.message}. Trying again in ${waitMs / 1000}s.`,
      );
      rmSync(source, { recursive: true, force: true });
      await sleep(waitMs);
    }
  }
  const head = execFileSync('git', ['-C', source, 'rev-parse', 'HEAD'], {
    env,
    encoding: 'utf8',
    timeout: minute,
  }).trim();
  const lock = sha256(readFileSync(join(source, 'Cargo.lock')));
  if (head !== revision || lock !== cargoLockSha256) {
    throw new Error(
      `Windows keyring source hash mismatch, expected ${revision} with Cargo.lock ${cargoLockSha256}, got ${head} with ${lock}`,
    );
  }
  checkPackage(source, '@napi-rs/keyring');
}

export async function buildWindowsKeyring({ fetchVerified, removeIfPresent, retryWaitsMs }) {
  const { workspace, stage } = installed;
  checkInstalledPackages(workspace);
  const dir = mkdtempSync(join(tmpdir(), 'ok-keyring-'));
  mkdirSync(dirname(stage), { recursive: true });
  const pair = mkdtempSync(`${stage}-`);
  try {
    const source = join(dir, 'keyring-node');
    const env = Object.fromEntries(
      Object.entries(process.env).filter(
        ([key]) => !/^(?:AZURE_|WIN_CSC_|CSC_|ACTIONS_|GITHUB_|GH_|RUSTUP_TOOLCHAIN$)/i.test(key),
      ),
    );
    await cloneSource(source, env, retryWaitsMs);
    const tool = await installAuditable(dir, fetchVerified);
    const options = { cwd: workspace, stdio: 'inherit', env };
    const provision = { ...options, timeout: 5 * minute };
    execFileSync('rustup', ['toolchain', 'install', '--no-self-update'], provision);
    execFileSync('rustup', ['target', 'add', ...targets.map(({ target }) => target)], provision);
    const output = join(dir, 'target');
    for (const { cpu, target } of targets) {
      execFileSync(
        tool,
        [
          'auditable',
          'build',
          '--release',
          '--locked',
          '--target',
          target,
          '--target-dir',
          output,
          '--manifest-path',
          join(source, 'Cargo.toml'),
        ],
        {
          ...options,
          env: { ...env, CARGO_ENCODED_RUSTFLAGS: '-Ctarget-feature=+crt-static' },
          timeout: 10 * minute,
        },
      );
      const path = join(pair, bindingPath(cpu));
      mkdirSync(dirname(path));
      copyFileSync(join(output, target, 'release', 'napi_keyring.dll'), path);
    }
    recordWindowsKeyring(pair);
    rmSync(stage, { recursive: true, force: true });
    renameSync(pair, stage);
  } finally {
    removeIfPresent(pair, console.log);
    removeIfPresent(dir, console.log);
  }
}
