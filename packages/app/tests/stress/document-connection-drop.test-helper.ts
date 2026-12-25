import type { BrowserContext } from '@playwright/test';
import * as decoding from 'lib0/decoding';
import * as encoding from 'lib0/encoding';

const CLOSE_MESSAGE_TYPE = 7;

export async function routeDocumentConnectionDrop(
  context: BrowserContext,
  shouldDrop: (documentPath: string) => boolean,
): Promise<void> {
  await context.routeWebSocket(/collab/, (ws) => {
    const server = ws.connectToServer();
    ws.onMessage((message) => {
      if (typeof message === 'string' || message.length <= 1) {
        server.send(message);
        return;
      }
      const key = decoding.readVarString(decoding.createDecoder(message));
      if (!shouldDrop(key.split('\0')[0] ?? key)) {
        server.send(message);
        return;
      }
      const close = encoding.createEncoder();
      encoding.writeVarString(close, key);
      encoding.writeVarUint(close, CLOSE_MESSAGE_TYPE);
      encoding.writeVarString(close, 'document connection dropped');
      ws.send(Buffer.from(encoding.toUint8Array(close)));
    });
  });
}
