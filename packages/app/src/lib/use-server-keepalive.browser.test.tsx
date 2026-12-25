import { renderHook } from '@testing-library/react';
import { afterEach, expect, test, vi } from 'vitest';
import { useServerKeepalive } from './use-server-keepalive';

const FIRST = 'ws://localhost:1111/collab';
const SECOND = 'ws://localhost:2222/collab';

function recordSockets() {
  const sockets: { url: string; closed: boolean }[] = [];
  vi.stubGlobal(
    'WebSocket',
    class extends EventTarget {
      private readonly socket: { url: string; closed: boolean };
      constructor(url: string) {
        super();
        this.socket = { url, closed: false };
        sockets.push(this.socket);
      }
      close() {
        this.socket.closed = true;
      }
    },
  );
  return sockets;
}

function renderKeepalive(collabUrl: string | null) {
  return renderHook(({ collabUrl }) => useServerKeepalive(collabUrl), {
    initialProps: { collabUrl },
  });
}

afterEach(() => {
  vi.unstubAllGlobals();
});

test('a tab holds one connection to the server it collaborates with, from when that is known until the tab leaves it', async () => {
  const sockets = recordSockets();
  const { rerender, unmount } = renderKeepalive(null);

  rerender({ collabUrl: FIRST });
  await expect.poll(() => sockets).toEqual([{ url: `${FIRST}/keepalive`, closed: false }]);

  rerender({ collabUrl: SECOND });
  await expect
    .poll(() => sockets)
    .toEqual([
      { url: `${FIRST}/keepalive`, closed: true },
      { url: `${SECOND}/keepalive`, closed: false },
    ]);

  unmount();
  expect(sockets.map(({ closed }) => closed)).toEqual([true, true]);
});

test('the desktop app, which keeps its own servers alive, opens no such connection', async () => {
  const sockets = recordSockets();
  vi.stubGlobal('okDesktop', {});
  renderKeepalive(FIRST);
  vi.stubGlobal('okDesktop', undefined);
  renderKeepalive(SECOND);
  await expect.poll(() => sockets).toEqual([{ url: `${SECOND}/keepalive`, closed: false }]);
});
