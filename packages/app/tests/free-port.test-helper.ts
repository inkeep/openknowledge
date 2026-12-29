import { randomInt } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { createServer as createNetServer, type Server } from 'node:net';

type LoopbackHost = '127.0.0.1' | '::1';

// STOP: keep FIRST_PORT to FIRST_PORT + 2 * PORTS clear of the fixed ports in packages/core/src/constants/product.ts, infra/local-config.ts and docker/otel-dev/docker-compose.yml
export const FIRST_PORT = 14_500;
const PORTS = 1_700;

export function lowestPortTheSystemHandsOut(): number {
  if (process.platform !== 'linux') return 49_152;
  const range = readFileSync('/proc/sys/net/ipv4/ip_local_port_range', 'utf8');
  return Number(range.trim().split(/\s+/)[0]);
}

export function listenOn(port: number, host: string): Promise<Server | null> {
  return new Promise((resolve, reject) => {
    const s = createNetServer();
    s.once('error', (error: NodeJS.ErrnoException) => {
      if (error.code === 'EADDRINUSE' || error.code === 'EACCES') resolve(null);
      else reject(error);
    });
    s.listen(port, host, () => {
      s.removeAllListeners('error');
      resolve(s);
    });
  });
}

async function claimFreePort(host: string, start = randomInt(PORTS)) {
  for (let tried = 0; tried < PORTS; tried += 1) {
    const port = FIRST_PORT + ((start + tried) % PORTS);
    const claim = await listenOn(port + PORTS, host);
    if (claim === null) continue;
    claim.unref();
    const listener = await listenOn(port, host).catch((error: unknown) => {
      claim.close();
      throw error;
    });
    if (listener !== null) return { port, claim, listener };
    await claim[Symbol.asyncDispose]();
  }
  throw new Error(`Every port from ${FIRST_PORT} to ${FIRST_PORT + PORTS - 1} is taken on ${host}`);
}

export async function getFreePort(
  loopbackHost: LoopbackHost = '127.0.0.1',
  start = randomInt(PORTS),
): Promise<number> {
  const { port, listener } = await claimFreePort(loopbackHost, start);
  await listener[Symbol.asyncDispose]();
  return port;
}

export async function listenOnFreePort(host: string): Promise<Server> {
  const { claim, listener } = await claimFreePort(host);
  listener.once('close', () => claim.close());
  return listener;
}
