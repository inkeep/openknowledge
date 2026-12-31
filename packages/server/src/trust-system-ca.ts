import { X509Certificate } from 'node:crypto';
import { existsSync } from 'node:fs';
import tls from 'node:tls';
import { getLogger } from './runtime-logger.ts';

let applied = false;
let checked: { roots: readonly string[]; hasExtra: boolean } | undefined;

function certificateBody(pem: string): string {
  return pem.replace(/\s/g, '');
}

export function agentCertificateRoots(): readonly string[] {
  const roots = tls.getCACertificates('default');
  if (checked?.roots !== roots) {
    const bundled = new Set(tls.rootCertificates.map(certificateBody));
    checked = { roots, hasExtra: roots.some((pem) => !bundled.has(certificateBody(pem))) };
  }
  return checked.hasExtra ? roots : [];
}

function systemStoreExists(): boolean {
  const { SSL_CERT_FILE, SSL_CERT_DIR } = process.env;
  return (
    process.platform !== 'linux' ||
    Boolean(SSL_CERT_FILE || SSL_CERT_DIR) ||
    existsSync('/etc/ssl/cert.pem') ||
    existsSync('/etc/ssl/certs')
  );
}

function hasExpired(pem: string): boolean {
  return new X509Certificate(pem).validToDate.getTime() < Date.now();
}

export function trustSystemCertificates(): void {
  if (applied) return;
  const api = tls as unknown as {
    getCACertificates?: (type?: 'default' | 'system' | 'bundled' | 'extra') => string[];
    setDefaultCACertificates?: (certs: readonly string[]) => void;
  };
  if (
    typeof api.getCACertificates !== 'function' ||
    typeof api.setDefaultCACertificates !== 'function' ||
    !systemStoreExists()
  ) {
    applied = true;
    return;
  }
  try {
    api.setDefaultCACertificates([
      ...api.getCACertificates('default'),
      ...api.getCACertificates('system').filter((pem) => !hasExpired(pem)),
    ]);
    applied = true;
  } catch (err) {
    getLogger('trust-system-ca').warn(
      { err },
      'system CA setup failed; falling back to the bundled CA set',
    );
  }
}

export function _resetTrustSystemCertificatesForTest(): void {
  applied = false;
}
