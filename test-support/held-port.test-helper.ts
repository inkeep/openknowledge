import { once } from 'node:events';
import { connect, createServer, type Server, type Socket } from 'node:net';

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
  const keeper = createServer();
  const accepted = new Promise<Socket>((resolve) => keeper.once('connection', resolve));
  keeper.listen(0, host);
  await once(keeper, 'listening');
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
