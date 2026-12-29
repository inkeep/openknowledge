import type { Document, Extension } from '@hocuspocus/server';
import { SYSTEM_DOC_NAME } from '@inkeep/openknowledge-core/constants/cc1';

const UNMERGED_CONNECTIONS = 3;

const PAGE_WINDOW = { msPerConnection: 0.25, maxMs: 100 };
export const LONGEST_BRAIN_WINDOW_MS = 1_000;
const BRAIN_WINDOW = { msPerConnection: 1, maxMs: LONGEST_BRAIN_WINDOW_MS };

function broadcastWindow(documentName: string, connections: number): number | false {
  if (connections <= UNMERGED_CONNECTIONS) return false;
  const { msPerConnection, maxMs } = documentName === SYSTEM_DOC_NAME ? BRAIN_WINDOW : PAGE_WINDOW;
  return Math.min(maxMs, connections * msPerConnection);
}

export function createBroadcastWindow(): Extension {
  const fit = (document: Document): void => {
    document.flushDelay = broadcastWindow(document.name, document.connections.size);
    if (document.flushDelay === false) document.flush();
  };
  const sendAgentWritesApart = (document: Document): void => {
    document.getMap('agent-flash').observe(() => {
      document.flush();
      document.once('afterAllTransactions', () => document.flush());
    });
  };
  return {
    extensionName: 'broadcast-window',
    async afterLoadDocument({ document }) {
      sendAgentWritesApart(document);
    },
    async connected({ connection }) {
      fit(connection.document);
      connection.onClose(fit);
    },
  };
}
