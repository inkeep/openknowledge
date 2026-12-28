import { existsSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { currentDesktopProduct } from '@inkeep/openknowledge-core';
import {
  backgroundHostPaths,
  ensurePrivateRunDir,
  isAtomicTempOf,
  isValidLockPid,
  readProcessLiveness,
} from '@inkeep/openknowledge-core/server';
import { tracedAtomicWriteFileSync, tracedRmSync } from '../fs-traced.ts';
import { getLogger } from '../runtime-logger.ts';
import { agentCertificateRoots } from '../trust-system-ca.ts';

let bundle: { roots: readonly string[]; file: string } | undefined;

function removeBundle(file: string): void {
  try {
    tracedRmSync(file, { force: true });
  } catch (err) {
    getLogger('agent-certificates').warn({ err }, 'Could not remove the agent certificate bundle');
  }
}

function agentCertificateFile(): string | undefined {
  const roots = agentCertificateRoots();
  if (roots.length === 0) return;
  if (bundle?.roots === roots && existsSync(bundle.file)) return bundle.file;
  try {
    const paths = backgroundHostPaths(currentDesktopProduct());
    ensurePrivateRunDir(paths);
    for (const name of readdirSync(paths.runDir)) {
      const match = /^agent-ca-(\d+)\.pem/.exec(name);
      if (!match || (name !== match[0] && !isAtomicTempOf(name, match[0]))) continue;
      const pid = Number(match[1]);
      if (isValidLockPid(pid) && readProcessLiveness(pid) === 'absent')
        removeBundle(join(paths.runDir, name));
    }
    const file = join(paths.runDir, `agent-ca-${process.pid}.pem`);
    tracedAtomicWriteFileSync(file, roots.join('\n'), { mode: 0o600 });
    if (!bundle) {
      process.once('exit', () => {
        if (bundle) removeBundle(bundle.file);
      });
    }
    bundle = { roots, file };
    return file;
  } catch (err) {
    getLogger('agent-certificates').warn({ err }, 'Could not prepare the agent certificate bundle');
  }
}

function envKey(env: Record<string, string>, name: string): string {
  if (process.platform !== 'win32') return name;
  const upper = name.toUpperCase();
  return Object.keys(env).find((key) => key.toUpperCase() === upper) ?? name;
}

export function overlayEnv(
  base: Record<string, string>,
  overlay: Record<string, string> = {},
): Record<string, string> {
  const env = { ...base };
  for (const [key, value] of Object.entries(overlay)) env[envKey(env, key)] = value;
  return env;
}

const NODE_CA_OPTION = /(?:^|[\s"])--use[-_](?:openssl|bundled|system)[-_]ca(?=$|[\s"])/;

const UV_CERTIFICATE_VARIABLES = [
  'SSL_CERT_FILE',
  'SSL_CERT_DIR',
  'UV_SYSTEM_CERTS',
  'UV_NATIVE_TLS',
  'UV_TLS_CA_STORE',
];

const CERTIFICATE_FILES = ['NODE_EXTRA_CA_CERTS', 'SSL_CERT_FILE'] as const;
type CertificateFile = (typeof CERTIFICATE_FILES)[number];

function hasCertificateSetting(env: Record<string, string>, name: CertificateFile): boolean {
  if (name === 'SSL_CERT_FILE')
    return UV_CERTIFICATE_VARIABLES.some((key) => env[envKey(env, key)]);
  return (
    Boolean(env[envKey(env, name)]) || NODE_CA_OPTION.test(env[envKey(env, 'NODE_OPTIONS')] ?? '')
  );
}

export function withAgentCertificates(
  env: Record<string, string>,
  name: CertificateFile,
): Record<string, string> {
  if (hasCertificateSetting(env, name)) return env;
  const file = agentCertificateFile();
  return file === undefined ? env : { ...env, [envKey(env, name)]: file };
}

export function withUvNativeTlsAsSystemCerts(env: Record<string, string>): Record<string, string> {
  const nativeTls = env[envKey(env, 'UV_NATIVE_TLS')];
  const systemCerts = envKey(env, 'UV_SYSTEM_CERTS');
  return nativeTls && !env[systemCerts] ? { ...env, [systemCerts]: nativeTls } : env;
}

export function terminalAuthEnv(
  base: Record<string, string>,
  method: Record<string, string>,
): Record<string, string> {
  const env = { ...base };
  if (bundle) {
    for (const name of CERTIFICATE_FILES) {
      const key = envKey(env, name);
      if (env[key] === bundle.file && hasCertificateSetting(method, name)) delete env[key];
    }
  }
  return overlayEnv(env, method);
}
