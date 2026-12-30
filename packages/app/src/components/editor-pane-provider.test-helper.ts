import { Doc } from 'yjs';

export function connectedProvider(document = new Doc()) {
  return {
    document,
    configuration: { websocketProvider: { status: 'connected' } },
    on: () => {},
    off: () => {},
  };
}
