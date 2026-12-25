import http from 'node:http';
import { fileURLToPath } from 'node:url';
import {
  LOOPBACK_VIA_SANDBOX_PROXY_ENV,
  LOOPBACK_VIA_SANDBOX_PROXY_MODES,
} from '@inkeep/openknowledge-core/cloud-token-client';
import { packagedAppRoot } from './brain/cli-install-kind.ts';

const LOOPBACK_ADDRESSES = 'localhost,127.0.0.1,::1';

function sandboxProxyCarriesLoopback(env: NodeJS.ProcessEnv): boolean {
  const mode = env[LOOPBACK_VIA_SANDBOX_PROXY_ENV];
  if (!mode) return false;
  if (mode !== LOOPBACK_VIA_SANDBOX_PROXY_MODES.codex) return Boolean(env.SANDBOX_RUNTIME);
  return (
    env.CODEX_NETWORK_PROXY_ACTIVE === '1' &&
    /^http:\/\/(?:127\.0\.0\.1|localhost):/.test(env.http_proxy ?? env.HTTP_PROXY ?? '')
  );
}

function proxyBypass(env: NodeJS.ProcessEnv): string {
  if (sandboxProxyCarriesLoopback(env)) return '';
  const bypass = env.no_proxy ?? env.NO_PROXY ?? '';
  if (bypass === '*') return bypass;
  return bypass === '' ? LOOPBACK_ADDRESSES : `${LOOPBACK_ADDRESSES},${bypass}`;
}

export type GlobalProxySetter = {
  setGlobalProxyFromEnv(env: NodeJS.ProcessEnv): () => void;
};

// WARN: desktop/resources/cli/bin/openknowledge.sh and oss-project.sh apply the same rules before Node starts; change them together.
export function followEnvironmentProxy(
  entry: string | URL,
  env: NodeJS.ProcessEnv = process.env,
): (() => void) | undefined {
  if ((env.NODE_USE_ENV_PROXY ?? '1') !== '1') return undefined;
  const httpProxy = env.http_proxy || env.HTTP_PROXY;
  const httpsProxy = env.https_proxy || env.HTTPS_PROXY || httpProxy;
  if (!httpsProxy) return undefined;
  if (packagedAppRoot(fileURLToPath(entry)) === null) return undefined;
  const bypass = proxyBypass(env);
  try {
    return (http as typeof http & GlobalProxySetter).setGlobalProxyFromEnv({
      http_proxy: httpProxy,
      https_proxy: httpsProxy,
      NO_PROXY: bypass,
    });
  } catch {
    process.stderr.write(
      '[openknowledge] The proxy set in HTTPS_PROXY or HTTP_PROXY is not a full address such as http://proxy.example.com:8080, so this command connects directly.\n',
    );
    return undefined;
  }
}
