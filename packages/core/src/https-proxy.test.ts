import { execFile } from 'node:child_process';
import { once } from 'node:events';
import http from 'node:http';
import https from 'node:https';
import { connect, createServer, type Server } from 'node:net';
import { type Duplex, pipeline } from 'node:stream';
import tls from 'node:tls';
import { promisify } from 'node:util';
import { expect, onTestFinished, test, vi } from 'vitest';
import { makeLocalEndpointCertificate } from './background-host/endpoint/certificate.ts';
import { proxyAgentFor } from './https-proxy.ts';

const NOTHING_LISTENS = '127.0.0.1:1';
const CLOUD_HOST = 'app.example.test';

const CONNECTS_ONCE = `
  import https from 'node:https';
  const { proxyAgentFor } = await import(process.argv[1]);
  const agent = proxyAgentFor(process.argv[2]) ?? new https.Agent();
  const lookup = (_host, _options, found) => found(null, [{ address: '127.0.0.1', family: 4 }]);
  https.get(process.argv[2], { agent, lookup }).on('error', () => {});
`;

interface Row {
  readonly given: string;
  readonly env: (proxy: string) => Readonly<Record<string, string>>;
  readonly reaches: 'proxy' | 'server';
}

const ROWS: readonly Row[] = [
  {
    given: 'HTTPS_PROXY',
    env: (proxy) => ({ NODE_USE_ENV_PROXY: '1', HTTPS_PROXY: proxy }),
    reaches: 'proxy',
  },
  {
    given: 'HTTPS_PROXY beside another HTTP_PROXY',
    env: (proxy) => ({
      NODE_USE_ENV_PROXY: '1',
      HTTPS_PROXY: proxy,
      HTTP_PROXY: `http://${NOTHING_LISTENS}`,
    }),
    reaches: 'proxy',
  },
  {
    given: 'only HTTP_PROXY',
    env: (proxy) => ({ NODE_USE_ENV_PROXY: '1', HTTP_PROXY: proxy }),
    reaches: 'proxy',
  },
  {
    given: 'only https_proxy',
    env: (proxy) => ({ NODE_USE_ENV_PROXY: '1', https_proxy: proxy }),
    reaches: 'proxy',
  },
  {
    given: 'only http_proxy',
    env: (proxy) => ({ NODE_USE_ENV_PROXY: '1', http_proxy: proxy }),
    reaches: 'proxy',
  },
  {
    given: '--use-env-proxy in NODE_OPTIONS',
    env: (proxy) => ({ NODE_OPTIONS: '--use-env-proxy', HTTPS_PROXY: proxy }),
    reaches: 'proxy',
  },
  {
    given: 'the server in NO_PROXY',
    env: (proxy) => ({ NODE_USE_ENV_PROXY: '1', HTTPS_PROXY: proxy, NO_PROXY: CLOUD_HOST }),
    reaches: 'server',
  },
  {
    given: 'the server’s parent domain in NO_PROXY',
    env: (proxy) => ({ NODE_USE_ENV_PROXY: '1', HTTPS_PROXY: proxy, NO_PROXY: 'example.test' }),
    reaches: 'server',
  },
  {
    given: 'the server in a NO_PROXY list separated by spaces',
    env: (proxy) => ({
      NODE_USE_ENV_PROXY: '1',
      HTTPS_PROXY: proxy,
      NO_PROXY: `other.test ${CLOUD_HOST}`,
    }),
    reaches: 'server',
  },
  {
    given: 'the server in no_proxy',
    env: (proxy) => ({ NODE_USE_ENV_PROXY: '1', HTTP_PROXY: proxy, no_proxy: CLOUD_HOST }),
    reaches: 'server',
  },
  {
    given: 'proxy mode turned off',
    env: (proxy) => ({ NODE_USE_ENV_PROXY: '0', HTTPS_PROXY: proxy }),
    reaches: 'server',
  },
  {
    given: 'proxy mode not set',
    env: (proxy) => ({ HTTPS_PROXY: proxy }),
    reaches: 'server',
  },
];

async function listeningPort(server: Server): Promise<number> {
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  onTestFinished(() => new Promise<void>((resolve) => server.close(() => resolve())));
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('No listener address');
  return address.port;
}

async function listening(server: Server): Promise<string> {
  return `127.0.0.1:${await listeningPort(server)}`;
}

test.for(ROWS)(
  'with $given, a connection goes to the $reaches',
  async ({ env, reaches }, { signal }) => {
    const reached: Row['reaches'][] = [];
    const recording = (name: Row['reaches']) =>
      createServer((socket) => {
        reached.push(name);
        socket.destroy();
      });
    const proxy = await listening(recording('proxy'));
    const server = await listeningPort(recording('server'));

    await promisify(execFile)(
      process.execPath,
      [
        '--input-type=module',
        '--eval',
        CONNECTS_ONCE,
        new URL('./https-proxy.ts', import.meta.url).href,
        `https://${CLOUD_HOST}:${server}`,
      ],
      { env: { SystemRoot: process.env.SystemRoot, ...env(`http://${proxy}`) }, signal },
    );

    expect(reached).toEqual([reaches]);
  },
);

const HANDSHAKE_LIMIT_MS = 30_000;

function inProxyMode(proxyEnv: http.ProxyEnv): void {
  const agent = https.globalAgent;
  https.globalAgent = new https.Agent({ proxyEnv });
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  onTestFinished(() => {
    vi.useRealTimers();
    https.globalAgent = agent;
  });
}

test('a NO_PROXY entry that names port 443 covers a live connection on the default port', () => {
  inProxyMode({ HTTPS_PROXY: `http://${NOTHING_LISTENS}`, NO_PROXY: `${CLOUD_HOST}:443` });

  expect(proxyAgentFor(`wss://${CLOUD_HOST}`)).toBeUndefined();
  expect(proxyAgentFor('wss://other.test')).toBeDefined();
});

interface ProxyKind {
  readonly scheme: 'http' | 'https';
  readonly create: () => Server;
}

const PROXY_KINDS: readonly ProxyKind[] = [
  { scheme: 'http', create: () => createServer() },
  {
    scheme: 'https',
    create: () => {
      const { certificatePem, keyPem } = makeLocalEndpointCertificate();
      const trusted = tls.getCACertificates('default');
      tls.setDefaultCACertificates([...trusted, certificatePem]);
      onTestFinished(() => tls.setDefaultCACertificates(trusted));
      return tls.createServer({ cert: certificatePem, key: keyPem });
    },
  },
];

async function connectThrough({ scheme, create }: ProxyKind, answer: string) {
  const proxy = create();
  inProxyMode({ HTTPS_PROXY: `${scheme}://${await listening(proxy)}` });
  const connected = once(proxy, scheme === 'http' ? 'connection' : 'secureConnection');
  const handshake = https.get(`https://${NOTHING_LISTENS}`, {
    agent: proxyAgentFor(`wss://${NOTHING_LISTENS}`),
    timeout: HANDSHAKE_LIMIT_MS,
  });
  const failed = once(handshake, 'error');
  const [tunnel]: Duplex[] = await connected;
  if (!tunnel) throw new Error('No connection to the proxy');
  onTestFinished(() => {
    tunnel.destroy();
  });
  await once(tunnel, 'data');
  const closed = once(tunnel, 'close');
  tunnel.write(answer);
  return { tunnel, failed, closed };
}

test.for(PROXY_KINDS)(
  'a WebSocket handshake left silent inside an $scheme proxy’s tunnel fails at its time limit and closes its connection',
  async (kind) => {
    const { tunnel, failed, closed } = await connectThrough(
      kind,
      'HTTP/1.1 200 Connection Established\r\n\r\n',
    );
    await once(tunnel, 'data');
    vi.advanceTimersByTime(HANDSHAKE_LIMIT_MS);

    expect(await failed).toMatchObject([{ code: 'ETIMEDOUT' }]);
    await closed;
  },
);

test.for(PROXY_KINDS)('a connection an $scheme proxy refuses to tunnel is closed', async (kind) => {
  const { failed, closed } = await connectThrough(
    kind,
    'HTTP/1.1 407 Proxy Authentication Required\r\ncontent-length: 0\r\n\r\n',
  );

  expect(await failed).toMatchObject([{ code: 'ERR_PROXY_TUNNEL', statusCode: 407 }]);
  await closed;
});

test('a WebSocket connection opened through the proxy outlives its handshake’s time limit', async () => {
  const { certificatePem, keyPem } = makeLocalEndpointCertificate();
  const server = https.createServer({ cert: certificatePem, key: keyPem });
  const port = await listeningPort(server);
  let tunnels = 0;
  const proxy = http.createServer().on('connect', (_request, client) => {
    tunnels += 1;
    const upstream = connect(port, '127.0.0.1');
    client.write('HTTP/1.1 200 Connection Established\r\n\r\n');
    pipeline(client, upstream, client, () => undefined);
  });
  inProxyMode({ HTTPS_PROXY: `http://${await listening(proxy)}` });
  const received = once(server, 'request');

  const handshake = https.get(`https://127.0.0.1:${port}`, {
    agent: proxyAgentFor(`wss://127.0.0.1:${port}`),
    rejectUnauthorized: false,
    timeout: HANDSHAKE_LIMIT_MS,
  });
  onTestFinished(() => {
    handshake.destroy();
  });
  const answered = once(handshake, 'response');
  const [, answer] = await received;
  vi.advanceTimersByTime(HANDSHAKE_LIMIT_MS);
  answer.end();

  expect(await answered).toMatchObject([{ statusCode: 200 }]);
  expect(tunnels).toBe(1);
});
