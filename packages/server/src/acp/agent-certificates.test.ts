import { X509Certificate } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import tls from 'node:tls';
import { composeWindowsShellLaunchArgs } from '@inkeep/openknowledge-core';
import type { ThreadAuthTerminalLaunch } from '@inkeep/openknowledge-core/acp/thread-protocol';
import {
  atomicTempPath,
  makeLocalEndpointCertificate,
  openKnowledgeUserHomeDir,
} from '@inkeep/openknowledge-core/server';
import { expect, test, vi } from 'vitest';
import { getLogger } from '../logger.ts';
import { withStubbedPlatform } from '../platform-stub.test-helper.ts';
import { createAcpHarnessAvailabilityProbe } from './harness-availability.ts';
import {
  agentSpawnPath,
  envPath,
  mergedEnv,
  resolveRegistryLaunch,
  rewriteLaunchToManagedRuntime,
} from './launch.ts';
import { registryPackage, withAcquisitionHome } from './package-acquisition.test-helper.ts';
import { terminalAuthBaseFor, terminalAuthLaunch } from './terminal-auth.ts';

const log = getLogger('agent-certificates');

function hostRoots(
  roots = [...tls.rootCertificates, makeLocalEndpointCertificate().certificatePem],
) {
  return vi
    .spyOn(tls, 'getCACertificates')
    .mockImplementation((kind) => (kind === 'bundled' ? [...tls.rootCertificates] : roots));
}

async function uvEnv(env?: Record<string, string>) {
  const launch = await resolveRegistryLaunch(
    registryPackage('example==1.0.0', 'uvx', env),
    null,
    log,
  );
  return launch.env;
}

test('npm and uv inherit the current trust bundle only when the host added roots', async () => {
  await withAcquisitionHome(async () => {
    const defaults = [...tls.rootCertificates];
    using read = hostRoots(defaults.map((pem) => new X509Certificate(pem).toString()));
    expect(mergedEnv().NODE_EXTRA_CA_CERTS).toBeUndefined();
    expect((await uvEnv()).SSL_CERT_FILE).toBeUndefined();
    expect(existsSync(join(openKnowledgeUserHomeDir(), 'run'))).toBe(false);

    const { certificatePem } = makeLocalEndpointCertificate();
    const active = [...defaults.slice(1), certificatePem];
    read.mockImplementation((kind) => (kind === 'bundled' ? defaults : active));
    const npm = await resolveRegistryLaunch(registryPackage('example'), null, log);
    const file = npm.env.NODE_EXTRA_CA_CERTS;
    expect(file).toBeDefined();
    expect((await uvEnv()).SSL_CERT_FILE).toBe(file);
    expect(readFileSync(file, 'utf8').trim()).toBe(active.join('\n').trim());
    if (process.platform !== 'win32') {
      expect(statSync(dirname(file)).mode & 0o777).toBe(0o700);
      expect(statSync(file).mode & 0o777).toBe(0o600);
    }
    expect(read.mock.calls.flat()).not.toContain('system');
  });
});

test('looking up agent executables does not create a certificate file', async () => {
  await withAcquisitionHome(async () => {
    using _roots = hostRoots();
    agentSpawnPath();
    await createAcpHarnessAvailabilityProbe({ preflight: async () => {} })();
    expect(existsSync(join(openKnowledgeUserHomeDir(), 'run'))).toBe(false);
  });
});

test('the next launch replaces a missing file with the same trusted roots', async () => {
  await withAcquisitionHome(async () => {
    using _roots = hostRoots();
    const file = mergedEnv().NODE_EXTRA_CA_CERTS;
    const expected = readFileSync(file, 'utf8');
    rmSync(file);
    expect(readFileSync((await uvEnv()).SSL_CERT_FILE, 'utf8')).toBe(expected);
  });
});

test('the sweep removes finished and unfinished bundles only for exited hosts', async () => {
  await withAcquisitionHome(async () => {
    using _roots = hostRoots();
    const dir = join(openKnowledgeUserHomeDir(), 'run');
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    const dead = join(dir, 'agent-ca-2147483647.pem');
    const temp = atomicTempPath(dead);
    const live = join(dir, `agent-ca-${process.ppid}.pem`);
    const keep = [live, atomicTempPath(live), `${dead}.tmp.backup`];
    for (const file of [dead, temp, ...keep]) writeFileSync(file, 'keep');
    mergedEnv();
    expect(existsSync(dead)).toBe(false);
    expect(existsSync(temp)).toBe(false);
    for (const file of keep) expect(readFileSync(file, 'utf8')).toBe('keep');
  });
});

test('personal and per-agent CA choices take precedence over the app bundle', async () => {
  await withAcquisitionHome(async () => {
    using _roots = hostRoots();
    for (const store of ['openssl', 'bundled', 'system']) {
      const NODE_OPTIONS = `--trace-warnings --use-${store}-ca`;
      expect(mergedEnv({ NODE_OPTIONS }).NODE_EXTRA_CA_CERTS).toBeUndefined();
    }
    process.env.NODE_EXTRA_CA_CERTS = '/personal.pem';
    process.env.npm_config_cafile = '/npm.pem';
    expect(mergedEnv()).toMatchObject({
      NODE_EXTRA_CA_CERTS: '/personal.pem',
      npm_config_cafile: '/npm.pem',
    });
    expect(mergedEnv({ NODE_EXTRA_CA_CERTS: '/agent.pem' }).NODE_EXTRA_CA_CERTS).toBe('/agent.pem');
    expect((await uvEnv({ SSL_CERT_FILE: '/uv.pem' })).SSL_CERT_FILE).toBe('/uv.pem');
    for (const variable of ['SSL_CERT_DIR', 'UV_SYSTEM_CERTS', 'UV_NATIVE_TLS']) {
      expect((await uvEnv({ [variable]: '0' })).SSL_CERT_FILE).toBeUndefined();
    }
  });
});

test('empty certificate settings leave the automatic roots available', async () => {
  await withAcquisitionHome(async () => {
    using _roots = hostRoots();
    const env = await uvEnv({
      NODE_OPTIONS: '--trace-warnings',
      NODE_EXTRA_CA_CERTS: '',
      SSL_CERT_FILE: '',
      SSL_CERT_DIR: '',
      UV_SYSTEM_CERTS: '',
      UV_NATIVE_TLS: '',
      UV_TLS_CA_STORE: '',
    });
    expect(env.NODE_EXTRA_CA_CERTS).toBeTruthy();
    expect(env.SSL_CERT_FILE).toBe(env.NODE_EXTRA_CA_CERTS);
  });
});

test('Windows launches keep certificate settings in any letter case', async () => {
  await withAcquisitionHome(async () => {
    using _roots = hostRoots();
    expect((await uvEnv()).SSL_CERT_FILE).toBeDefined();
    await withStubbedPlatform('win32', async () => {
      const choices = { node_extra_ca_certs: 'personal.pem', Ssl_Cert_File: 'agent.pem' };
      const env = await uvEnv(choices);
      expect(env).toMatchObject(choices);
      expect(env.NODE_EXTRA_CA_CERTS).toBeUndefined();
      expect(env.SSL_CERT_FILE).toBeUndefined();
      expect((await uvEnv({ Uv_Tls_Ca_Store: 'bundled' })).SSL_CERT_FILE).toBeUndefined();
      expect(mergedEnv({ Node_Options: '"--use-system-ca"' }).NODE_EXTRA_CA_CERTS).toBeUndefined();
      for (const name of ['ssl_cert_dir', 'uv_system_certs', 'uv_native_tls']) {
        expect((await uvEnv({ [name]: '0' })).SSL_CERT_FILE).toBeUndefined();
      }
    });
  });
});

test.each<{ chosen: Record<string, string>; systemCerts: string; platform?: 'win32' }>([
  { chosen: { UV_SYSTEM_CERTS: 'true' }, systemCerts: 'true' },
  { chosen: { UV_NATIVE_TLS: 'true' }, systemCerts: 'true' },
  { chosen: { UV_NATIVE_TLS: 'true', UV_SYSTEM_CERTS: 'false' }, systemCerts: 'false' },
  { chosen: { uv_native_tls: 'false' }, systemCerts: 'false', platform: 'win32' },
])(
  'the downloaded uv keeps the store chosen with $chosen and gets no certificate file',
  async ({ chosen, systemCerts, platform = process.platform }) => {
    await withAcquisitionHome(async () => {
      using _roots = hostRoots();
      await withStubbedPlatform(platform, async () => {
        const launch = await resolveRegistryLaunch(
          registryPackage('example==1.0.0', 'uvx', chosen),
          null,
          log,
        );
        const { env } = rewriteLaunchToManagedRuntime(launch, {
          kind: 'uv',
          binDir: '/uv',
          uvxBin: '/uv/uvx',
          cacheDir: '/uv-cache',
        });
        expect(env.UV_SYSTEM_CERTS).toBe(systemCerts);
        expect(env.SSL_CERT_FILE).toBeUndefined();
      });
    });
  },
);

test('an agent PATH is searched where the environment also has a variable named Path', async () => {
  await withAcquisitionHome(async () => {
    process.env.Path = '/not-a-search-path';
    expect(envPath(mergedEnv({ PATH: '/agent/bin' }))).toBe('/agent/bin');
  });
});

test('Windows launches carry the agent setting alone when the inherited one is spelled differently', async () => {
  await withAcquisitionHome(async () => {
    using _roots = hostRoots();
    process.env.Node_Options = '--trace-warnings';
    process.env.SSL_CERT_FILE = '';
    const choices = { NODE_OPTIONS: '--use-bundled-ca', ssl_cert_file: 'agent.pem' };
    await withStubbedPlatform('win32', async () => {
      const env = await uvEnv(choices);
      const certificateSettings = Object.entries(env)
        .map(([key, value]) => [key.toUpperCase(), value])
        .filter(([key]) => ['NODE_OPTIONS', 'NODE_EXTRA_CA_CERTS', 'SSL_CERT_FILE'].includes(key))
        .sort();
      expect(certificateSettings).toEqual([
        ['NODE_OPTIONS', '--use-bundled-ca'],
        ['SSL_CERT_FILE', 'agent.pem'],
      ]);
    });
  });
});

async function windowsSignIn(
  home: string,
  profile: string,
  env: Record<string, string>,
  check: (signIn: ThreadAuthTerminalLaunch, file: string) => void,
) {
  using _roots = hostRoots();
  process.env.HOME = join(home, profile);
  process.env.USERPROFILE = process.env.HOME;
  mkdirSync(process.env.HOME);
  const launch = await resolveRegistryLaunch(registryPackage('example', 'uvx'), null, log);
  expect(launch.env.SSL_CERT_FILE).toContain(profile);
  await withStubbedPlatform('win32', async () => {
    const signIn = terminalAuthLaunch(
      [{ id: 'login', name: 'Sign in', type: 'terminal', env }],
      terminalAuthBaseFor(launch),
      'login',
    );
    if (!signIn) throw new Error('Expected a terminal sign-in');
    check(signIn, launch.env.SSL_CERT_FILE);
  });
}

test.each([
  { profile: 'Jo', commandPromptGetsFile: true },
  { profile: 'Sam (Work)', commandPromptGetsFile: false },
])(
  'Windows sign-in for $profile hands the certificates to each shell that can carry the path',
  async ({ profile, commandPromptGetsFile }) => {
    await withAcquisitionHome((home) =>
      windowsSignIn(home, profile, { LOGIN_FLOW: 'browser' }, (signIn, file) => {
        expect(signIn.env).toEqual({
          LOGIN_FLOW: 'browser',
          NODE_EXTRA_CA_CERTS: file,
          SSL_CERT_FILE: file,
        });
        const commandPrompt = composeWindowsShellLaunchArgs('cmd.exe', signIn);
        expect(commandPrompt).toContain('set "LOGIN_FLOW=');
        const powerShell = Buffer.from(
          composeWindowsShellLaunchArgs('pwsh.exe', signIn).at(-1) ?? '',
          'base64',
        ).toString('utf16le');
        const gitBash = Buffer.from(
          composeWindowsShellLaunchArgs('bash.exe', signIn).at(-1) ?? '',
          'base64',
        ).toString();
        for (const name of ['NODE_EXTRA_CA_CERTS', 'SSL_CERT_FILE']) {
          expect(commandPrompt.includes(`set "${name}=`)).toBe(commandPromptGetsFile);
          expect(powerShell).toContain(name);
          expect(gitBash).toContain(name);
        }
      }),
    );
  },
);

test.each<{ profile: string; env: Record<string, string> }>([
  { profile: 'Jo', env: { NODE_OPTIONS: '--use-bundled-ca', UV_TLS_CA_STORE: 'system' } },
  { profile: 'Sam', env: { node_extra_ca_certs: 'node.pem', Ssl_Cert_File: 'uv.pem' } },
])(
  'Windows sign-in for $profile carries only the choices of its method',
  async ({ profile, env }) => {
    await withAcquisitionHome((home) =>
      windowsSignIn(home, profile, env, (signIn) => {
        expect(() => composeWindowsShellLaunchArgs('cmd.exe', signIn)).not.toThrow();
        expect(signIn.env).toEqual(env);
      }),
    );
  },
);
