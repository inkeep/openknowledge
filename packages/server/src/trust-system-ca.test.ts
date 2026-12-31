import { spawnSync } from 'node:child_process';
import { X509Certificate } from 'node:crypto';
import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import tls from 'node:tls';
import { pathToFileURL } from 'node:url';
import { makeLocalEndpointCertificate } from '@inkeep/openknowledge-core/server';
import { afterEach, beforeEach, describe, expect, onTestFinished, test, vi } from 'vitest';
import {
  _resetTrustSystemCertificatesForTest,
  trustSystemCertificates,
} from './trust-system-ca.ts';

vi.mock('node:fs', { spy: true });

describe('trustSystemCertificates', () => {
  beforeEach(() => {
    vi.mocked(existsSync).mockReturnValue(true);
  });
  afterEach(() => {
    vi.mocked(existsSync).mockReset();
  });

  test('never throws (feature-detected; no-ops on older Node)', () => {
    _resetTrustSystemCertificatesForTest();
    expect(() => trustSystemCertificates()).not.toThrow();
  });

  test('is idempotent — a second call is a no-op', () => {
    _resetTrustSystemCertificatesForTest();
    let sets = 0;
    const api = tls as unknown as { setDefaultCACertificates?: unknown };
    const original = api.setDefaultCACertificates;
    if (typeof original !== 'function') return;
    api.setDefaultCACertificates = () => {
      sets += 1;
    };
    try {
      trustSystemCertificates();
      trustSystemCertificates();
      expect(sets).toBe(1);
    } finally {
      api.setDefaultCACertificates = original;
    }
  });

  test('a failed apply stays retryable — the next call tries again and can succeed', () => {
    _resetTrustSystemCertificatesForTest();
    const api = tls as unknown as { setDefaultCACertificates?: (c: readonly string[]) => void };
    const original = api.setDefaultCACertificates;
    if (typeof original !== 'function') return;
    let calls = 0;
    api.setDefaultCACertificates = () => {
      calls += 1;
      if (calls === 1) throw new Error('keychain locked');
    };
    try {
      trustSystemCertificates();
      trustSystemCertificates();
      trustSystemCertificates();
      expect(calls).toBe(2);
    } finally {
      api.setDefaultCACertificates = original;
      _resetTrustSystemCertificatesForTest();
    }
  });

  test('on a runtime with the CA APIs, it installs a superset of the default bundle', () => {
    const folder = mkdtempSync(join(tmpdir(), 'ok-trust-system-ca-'));
    onTestFinished(() => rmSync(folder, { recursive: true, force: true }));
    const extra = join(folder, 'extra.pem');
    const system = join(folder, 'system.pem');
    writeFileSync(extra, makeLocalEndpointCertificate().certificatePem);
    writeFileSync(system, makeLocalEndpointCertificate().certificatePem);
    const module = pathToFileURL(join(import.meta.dirname, 'trust-system-ca.ts')).href;
    const child = spawnSync(
      process.execPath,
      [
        '--conditions=@inkeep/source',
        '--input-type=module',
        '-e',
        `import assert from 'node:assert/strict';
         import { X509Certificate } from 'node:crypto';
         import { readFileSync } from 'node:fs';
         import tls from 'node:tls';
         import { trustSystemCertificates } from ${JSON.stringify(module)};
         assert(typeof tls.getCACertificates === 'function' && typeof tls.setDefaultCACertificates === 'function');
         const fingerprint = pem => new X509Certificate(pem).fingerprint256;
         const defaults = () => new Set(tls.getCACertificates('default').map(fingerprint));
         const extraFingerprint = fingerprint(readFileSync(process.env.NODE_EXTRA_CA_CERTS));
         const before = defaults();
         assert(before.has(extraFingerprint), 'Node did not load the extra CA');
         trustSystemCertificates();
         const after = defaults();
         assert.deepEqual([...before.difference(after)], [], 'Missing default CA fingerprints');
         assert(after.size >= before.size);
         process.stdout.write('verified');`,
      ],
      {
        encoding: 'utf8',
        env: {
          ...process.env,
          NODE_EXTRA_CA_CERTS: extra,
          SSL_CERT_FILE: system,
          SSL_CERT_DIR: '',
        },
        timeout: 20_000,
        killSignal: 'SIGKILL',
      },
    );
    expect(child.error).toBeUndefined();
    expect(child.status, child.stderr).toBe(0);
    expect(child.stdout).toBe('verified');
  });
});

describe.runIf(process.platform === 'linux')('the system certificates on Linux', () => {
  let folder: string;

  beforeEach(() => {
    folder = mkdtempSync(join(tmpdir(), 'ok-trust-system-ca-'));
    writeFileSync(join(folder, 'company-ca.pem'), makeLocalEndpointCertificate().certificatePem);
  });
  afterEach(() => {
    rmSync(folder, { recursive: true, force: true });
  });

  function trustedWith(env: { SSL_CERT_FILE: string; SSL_CERT_DIR: string }) {
    const module = pathToFileURL(join(import.meta.dirname, 'trust-system-ca.ts')).href;
    const child = spawnSync(
      process.execPath,
      [
        '--conditions=@inkeep/source',
        '--input-type=module',
        '-e',
        `import tls from 'node:tls';
         import { trustSystemCertificates } from ${JSON.stringify(module)};
         const before = tls.getCACertificates('default').length;
         trustSystemCertificates();
         console.log(tls.getCACertificates('default').length - before);`,
      ],
      { encoding: 'utf8', env, timeout: 20_000 },
    );
    expect(child.status, child.stderr).toBe(0);
    return { added: Number(child.stdout), stderr: child.stderr };
  }

  test('a certificate file, or a folder of them, that the person names is trusted', () => {
    const file = join(folder, 'company-ca.pem');
    expect(trustedWith({ SSL_CERT_FILE: file, SSL_CERT_DIR: '' }).added).toBe(1);
    expect(trustedWith({ SSL_CERT_FILE: '', SSL_CERT_DIR: folder }).added).toBe(1);
  });

  test('a certificate that has expired is left out, and the one beside it is trusted', () => {
    const valid = makeLocalEndpointCertificate().certificatePem;
    const bytes = new X509Certificate(valid).raw;
    bytes.write('20210101000000Z', bytes.indexOf('99991231235959Z'), 'ascii');
    const expired = new X509Certificate(bytes).toString();
    const file = join(folder, 'store.pem');

    writeFileSync(file, expired);
    expect(trustedWith({ SSL_CERT_FILE: file, SSL_CERT_DIR: '' }).added).toBe(0);
    writeFileSync(file, expired + valid);
    expect(trustedWith({ SSL_CERT_FILE: file, SSL_CERT_DIR: '' }).added).toBe(1);
  });

  test('a certificate folder that the person names and that cannot be opened is still reported', () => {
    const absent = join(folder, 'absent');
    expect(trustedWith({ SSL_CERT_FILE: '', SSL_CERT_DIR: absent }).stderr).toContain(absent);
  });

  test.each([
    { store: 'is there', exists: true, read: ['system'] },
    { store: 'is missing', exists: false, read: [] },
  ])('the store is read only when it exists: it $store', ({ exists, read }) => {
    vi.stubEnv('SSL_CERT_FILE', undefined);
    vi.stubEnv('SSL_CERT_DIR', undefined);
    vi.mocked(existsSync).mockReturnValue(exists);
    const certificates = vi.spyOn(tls, 'getCACertificates').mockReturnValue([]);
    vi.spyOn(tls, 'setDefaultCACertificates').mockImplementation(() => {});
    onTestFinished(() => {
      vi.mocked(existsSync).mockReset();
      vi.restoreAllMocks();
      vi.unstubAllEnvs();
      _resetTrustSystemCertificatesForTest();
    });
    _resetTrustSystemCertificatesForTest();
    trustSystemCertificates();
    expect(certificates.mock.calls.flat().filter((kind) => kind === 'system')).toEqual(read);
  });
});
