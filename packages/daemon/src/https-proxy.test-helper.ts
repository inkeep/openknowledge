import { once } from 'node:events';
import { createServer, type Server } from 'node:http';
import https from 'node:https';
import { connect, type Socket } from 'node:net';
import { pipeline } from 'node:stream';
import tls from 'node:tls';
import { makeLocalEndpointCertificate } from '@inkeep/openknowledge-core/server';
import { onTestFinished } from 'vitest';

const REFUSES_DIRECT_CONNECTIONS = '127.0.0.1:1';
const TUNNEL_OPENED = 'HTTP/1.1 200 Connection Established\r\n\r\n';

export interface CloudBehindAProxy {
  readonly origin: string;
  readonly host: string;
  readonly tunnelled: readonly string[];
}

export interface SilentTunnel {
  readonly origin: string;
  readonly handshakeSent: Promise<void>;
  readonly closed: Promise<void>;
}

async function inProxyMode(proxy: Server): Promise<void> {
  const connections = new Set<Socket>();
  proxy.on('connection', (socket) => {
    connections.add(socket);
    socket.once('close', () => connections.delete(socket));
  });
  proxy.listen(0, '127.0.0.1');
  await once(proxy, 'listening');
  const address = proxy.address();
  if (!address || typeof address === 'string') throw new Error('No proxy address');
  const agent = https.globalAgent;
  https.globalAgent = new https.Agent({
    proxyEnv: { HTTPS_PROXY: `http://127.0.0.1:${address.port}` },
  });
  onTestFinished(async () => {
    https.globalAgent = agent;
    for (const socket of connections) socket.destroy();
    proxy.close();
    await once(proxy, 'close');
  });
}

export async function silentTunnel(): Promise<SilentTunnel> {
  const handshake = Promise.withResolvers<void>();
  const closed = Promise.withResolvers<void>();
  const proxy = createServer();
  proxy.on('connect', (_request, socket) => {
    socket.on('error', () => undefined);
    socket.once('end', () => socket.destroy());
    socket.once('close', () => closed.resolve());
    socket.once('data', () => handshake.resolve());
    socket.write(TUNNEL_OPENED);
  });
  await inProxyMode(proxy);
  return {
    origin: `https://${REFUSES_DIRECT_CONNECTIONS}`,
    handshakeSent: handshake.promise,
    closed: closed.promise,
  };
}

export async function cloudBehindAProxy(plainOrigin: string): Promise<CloudBehindAProxy> {
  const { certificatePem, keyPem } = makeLocalEndpointCertificate();
  const tunnelled: string[] = [];
  const cloud = tls.createServer({ cert: certificatePem, key: keyPem }, (secure) => {
    const plain = connect(Number(new URL(plainOrigin).port), '127.0.0.1');
    pipeline(secure, plain, secure, () => undefined);
  });
  const proxy = createServer();
  proxy.on('connect', (request, socket) => {
    tunnelled.push(request.url ?? '');
    socket.write(TUNNEL_OPENED);
    cloud.emit('connection', socket);
  });
  const trusted = tls.getCACertificates('default');
  tls.setDefaultCACertificates([...trusted, certificatePem]);
  onTestFinished(() => tls.setDefaultCACertificates(trusted));
  await inProxyMode(proxy);
  return {
    origin: `https://${REFUSES_DIRECT_CONNECTIONS}`,
    host: REFUSES_DIRECT_CONNECTIONS,
    tunnelled,
  };
}
