import { execFile } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import YAML from 'yaml';
import { z } from 'zod';

const execute = promisify(execFile);
export const PARENT = 'ok-cli-fixture-parent';
export const LEAF = 'ok-cli-fixture-leaf';
export const PEER = 'ok-cli-fixture-peer';

interface RegistryPackage {
  readonly manifest: { readonly name: string; readonly version: string };
  readonly filename: string;
  readonly integrity: string;
  readonly archive: Buffer;
}

async function packRegistryPackages(): Promise<readonly RegistryPackage[]> {
  const root = mkdtempSync(join(tmpdir(), 'ok-cli-registry-packages-'));
  try {
    const manifests = [LEAF, PEER, PARENT].flatMap((name) =>
      (name === PARENT ? ['1.0.0'] : ['1.0.0', '1.1.0']).map((version) => ({
        name,
        version,
        main: 'index.cjs',
        ...(name === PARENT
          ? { dependencies: { [LEAF]: '^1.0.0' }, peerDependencies: { [PEER]: '^1.0.0' } }
          : {}),
      })),
    );
    const folders = manifests.map((manifest) => {
      const { name, version } = manifest;
      const folder = join(root, `${name}-${version}`);
      mkdirSync(folder);
      writeFileSync(join(folder, 'package.json'), JSON.stringify(manifest));
      writeFileSync(
        join(folder, 'index.cjs'),
        name === PARENT
          ? `module.exports = { leaf: require('${LEAF}'), peer: require('${PEER}') };\n`
          : `module.exports = '${version}';\n`,
      );
      return folder;
    });
    const { stdout } = await execute('npm', ['pack', '--ignore-scripts', '--json', ...folders], {
      cwd: root,
      env: {
        ...process.env,
        npm_config_cache: join(root, 'cache'),
        npm_config_fetch_retries: '0',
        npm_config_update_notifier: 'false',
      },
    });
    const packed = z
      .array(z.object({ filename: z.string(), integrity: z.string() }))
      .length(manifests.length)
      .parse(JSON.parse(stdout));
    return manifests.map((manifest, index) => {
      const { filename, integrity } = packed[index];
      return { manifest, filename, integrity, archive: readFileSync(join(root, filename)) };
    });
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

let registryPackages: Promise<readonly RegistryPackage[]> | undefined;

export async function createInstallFixture(optionalParent = false) {
  const root = mkdtempSync(join(tmpdir(), 'ok-cli-graph-'));
  const packageDir = join(root, 'packages', 'cli');
  const packDest = join(root, 'pack');
  const installPrefix = join(root, 'install');
  const archives = new Map<string, Buffer>();
  const metadata = new Map<
    string,
    {
      readonly name: string;
      readonly 'dist-tags': { latest: string };
      readonly versions: Record<string, unknown>;
    }
  >();
  const responses = new Map<string, number | 'reset' | 'timeout'>();
  const oneShotResponses = new Map<string, number[]>();
  const requests: string[] = [];
  const registry = createServer((request, response) => {
    const path = decodeURIComponent((request.url ?? '/').split('?')[0]);
    requests.push(path);
    const failure = oneShotResponses.get(path)?.shift() ?? responses.get(path);
    if (failure === 'timeout') return;
    if (failure === 'reset') {
      response.destroy();
      return;
    }
    if (failure) {
      response.writeHead(failure);
      response.end('fixture registry response');
      return;
    }
    const archive = archives.get(path);
    if (archive) {
      response.writeHead(200, { 'content-type': 'application/octet-stream' });
      response.end(archive);
      return;
    }
    const manifest = metadata.get(path);
    response.writeHead(manifest ? 200 : 404, { 'content-type': 'application/json' });
    response.end(JSON.stringify(manifest ?? { error: 'not found' }));
  });
  await new Promise<void>((resolve) => registry.listen(0, '127.0.0.1', resolve));
  const address = registry.address();
  if (!address || typeof address === 'string') throw new Error('Registry did not bind TCP');
  const registryUrl = `http://127.0.0.1:${address.port}`;
  const env = {
    ...process.env,
    npm_config_registry: registryUrl,
    npm_config_fetch_retries: '0',
    pnpm_config_registry: registryUrl,
    pnpm_config_store_dir: join(root, 'store'),
    pnpm_config_cache_dir: join(root, 'pnpm-cache'),
    pnpm_config_fetch_retries: '0',
  };
  const close = async () => {
    await new Promise<void>((resolve, reject) =>
      registry.close((error) => (error ? reject(error) : resolve())),
    );
    rmSync(root, { recursive: true, force: true });
  };
  try {
    const resolutions: Record<string, { integrity: string; tarball: string }> = {};
    registryPackages ??= packRegistryPackages().catch((error: unknown) => {
      registryPackages = undefined;
      throw error;
    });
    for (const { manifest, filename, integrity, archive } of await registryPackages) {
      const { name, version } = manifest;
      const path = `/${name}/-/${filename}`;
      archives.set(path, archive);
      const resolution = { integrity, tarball: `${registryUrl}${path}` };
      resolutions[`${name}@${version}`] = resolution;
      const known = metadata.get(`/${name}`);
      metadata.set(`/${name}`, {
        name,
        'dist-tags': { latest: version },
        versions: { ...known?.versions, [version]: { ...manifest, dist: resolution } },
      });
    }
    for (const path of [
      packageDir,
      packDest,
      installPrefix,
      join(packageDir, 'dist/public'),
      join(packageDir, 'dist/assets/skills'),
    ]) {
      mkdirSync(path, { recursive: true });
    }
    writeFileSync(
      join(root, 'package.json'),
      JSON.stringify({
        private: true,
        packageManager: z
          .object({ packageManager: z.string() })
          .parse(
            JSON.parse(readFileSync(new URL('../../../../package.json', import.meta.url), 'utf8')),
          ).packageManager,
      }),
    );
    writeFileSync(
      join(root, 'pnpm-workspace.yaml'),
      YAML.stringify({
        packages: ['packages/*'],
        pmOnFail: 'ignore',
      }),
    );
    const manifest = {
      name: '@inkeep/openknowledge',
      version: '1.0.0',
      type: 'module',
      bin: { openknowledge: 'dist/cli.mjs' },
      files: ['dist'],
      dependencies: { [PEER]: '^1.0.0', ...(!optionalParent ? { [PARENT]: '^1.0.0' } : {}) },
      ...(optionalParent ? { optionalDependencies: { [PARENT]: '^1.0.0' } } : {}),
    };
    writeFileSync(join(packageDir, 'package.json'), JSON.stringify(manifest));
    writeFileSync(
      join(packageDir, 'dist/cli.mjs'),
      `#!/usr/bin/env node\nimport { createRequire } from 'node:module';\nconsole.log(JSON.stringify(createRequire(import.meta.url)('${PARENT}')));\n`,
    );
    writeFileSync(join(packageDir, 'dist/public/index.html'), '<title>CLI fixture</title>');
    writeFileSync(join(packageDir, 'dist/assets/skills/SKILL.md'), '# CLI fixture\n');
    const parentVersion = `1.0.0(${PEER}@1.0.0)`;
    const lock = {
      lockfileVersion: '9.0',
      settings: { autoInstallPeers: true, excludeLinksFromLockfile: false },
      importers: {
        'packages/cli': {
          dependencies: {
            [PEER]: { specifier: '^1.0.0', version: '1.0.0' },
            ...(!optionalParent
              ? { [PARENT]: { specifier: '^1.0.0', version: parentVersion } }
              : {}),
          },
          ...(optionalParent
            ? {
                optionalDependencies: { [PARENT]: { specifier: '^1.0.0', version: parentVersion } },
              }
            : {}),
        },
      },
      packages: {
        [`${PARENT}@1.0.0`]: {
          resolution: resolutions[`${PARENT}@1.0.0`],
          peerDependencies: { [PEER]: '^1.0.0' },
        },
        [`${LEAF}@1.0.0`]: { resolution: resolutions[`${LEAF}@1.0.0`] },
        [`${PEER}@1.0.0`]: { resolution: resolutions[`${PEER}@1.0.0`] },
      },
      snapshots: {
        [`${PARENT}@${parentVersion}`]: {
          dependencies: { [LEAF]: '1.0.0', [PEER]: '1.0.0' },
          ...(optionalParent ? { optional: true } : {}),
        },
        [`${LEAF}@1.0.0`]: optionalParent ? { optional: true } : {},
        [`${PEER}@1.0.0`]: {},
      },
    };
    const lockPath = join(root, 'pnpm-lock.yaml');
    writeFileSync(lockPath, YAML.stringify(lock));
    return {
      root,
      packageDir,
      packDest,
      installPrefix,
      env,
      close,
      requests,
      responses,
      oneShotResponses,
      manifest,
      lock,
      lockPath,
    };
  } catch (error) {
    await close();
    throw error;
  }
}
