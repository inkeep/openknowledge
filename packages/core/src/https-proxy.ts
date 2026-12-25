import https from 'node:https';
import type { Duplex } from 'node:stream';

export interface TunnelledRequestOptions extends https.RequestOptions {
  readonly abandoned?: AbortSignal;
}

function noProxyCovers(noProxy: string, target: URL): boolean {
  if (noProxy === '*') return true;
  const hostname = target.hostname.toLowerCase();
  const port = Number(target.port) || (/^(?:http|ws):$/.test(target.protocol) ? 80 : 443);
  return noProxy.split(/[,\s]/).some((entry) => {
    if (!entry) return false;
    const parsed = entry.match(/^(.+):(\d+)$/);
    if (parsed && Number(parsed[2]) !== port) return false;
    const host = (parsed?.[1] ?? entry).replace(/^\*?\./, '').toLowerCase();
    return hostname === host || hostname.endsWith(`.${host}`);
  });
}

export function proxyFor(
  target: URL,
  proxyEnv = https.globalAgent.options.proxyEnv,
): string | undefined {
  if (proxyEnv === undefined || !/^(?:https|wss):$/.test(target.protocol)) return undefined;
  const { https_proxy, HTTPS_PROXY, http_proxy, HTTP_PROXY, no_proxy, NO_PROXY } = proxyEnv;
  const proxy = https_proxy || HTTPS_PROXY || http_proxy || HTTP_PROXY;
  if (!proxy || noProxyCovers(no_proxy || NO_PROXY || '', target)) return undefined;
  const { protocol, href } = new URL(proxy);
  return protocol === 'http:' || protocol === 'https:' ? href : undefined;
}

class TunnelAgent extends https.Agent {
  override createConnection(
    options: TunnelledRequestOptions,
    opened: (error: Error | null, connection: Duplex) => void,
  ): Duplex | null | undefined {
    const { abandoned, timeout } = options;
    const proxy = super.createConnection(options, (error, connection) => {
      clearTimeout(limit);
      abandoned?.removeEventListener('abort', giveUp);
      if (error) proxy?.destroy();
      opened(error, connection);
    });
    const giveUp = () => {
      if (!proxy) return;
      proxy.destroy();
      const error = new Error('The connection through the proxy took too long to open');
      opened(Object.assign(error, { code: 'ETIMEDOUT' }), proxy);
    };
    abandoned?.addEventListener('abort', giveUp, { once: true });
    const limit = abandoned || !timeout ? undefined : setTimeout(giveUp, timeout);
    return proxy;
  }
}

export function proxyAgentFor(
  target: string | URL,
  options?: https.AgentOptions,
): https.Agent | undefined {
  const proxy = proxyFor(new URL(target));
  return proxy === undefined
    ? undefined
    : new TunnelAgent({ ...options, proxyEnv: { HTTPS_PROXY: proxy } });
}
