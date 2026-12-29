import { once } from 'node:events';
import { connect, type Server, type Socket } from 'node:net';
import { listenOnFreePort } from '../packages/app/tests/free-port.test-helper.ts';

export interface HeldPort {
  release(): void;
}

function tcpAddressOf(server: Server) {
  const address = server.address();
  if (address === null || typeof address === 'string')
    throw new Error('Only a server listening on a TCP port has a port to hold');
  return address;
}

export async function stopListeningAndHoldPort(server: Server): Promise<HeldPort> {
  const { address: host, port } = tcpAddressOf(server);
  const keeper = await listenOnFreePort(host);
  const accepted = new Promise<Socket>((resolve) => keeper.once('connection', resolve));
  server.close();
  const holder = connect({
    host,
    port: tcpAddressOf(keeper).port,
    localAddress: host,
    localPort: port,
  });
  holder.once('close', () => keeper.close());
  await once(holder, 'connect');
  const kept = await accepted;
  return {
    release() {
      holder.resetAndDestroy();
      kept.destroy();
    },
  };
}
