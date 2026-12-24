import type {
  HocuspocusProvider,
  HocuspocusProviderWebsocket,
  HocuspocusProviderWebsocketConfiguration,
  onAuthenticatedParameters,
  onAuthenticationFailedParameters,
  onSyncedParameters,
  onUnsyncedChangesParameters,
  WebSocketStatus,
} from '@hocuspocus/provider';

export const UNCONNECTED_SOCKET = {
  url: 'ws://127.0.0.1:1/collab',
  autoConnect: false,
} satisfies HocuspocusProviderWebsocketConfiguration;

type SocketClosed = {
  event: Pick<CloseEvent, 'code' | 'reason'> & Partial<Pick<CloseEvent, 'wasClean'>>;
};

type ConnectionEvents = {
  connect: [];
  status: [{ status: `${WebSocketStatus}` }];
  close: [SocketClosed];
  disconnect: [SocketClosed];
};

type ProviderEvents = ConnectionEvents & {
  authenticated: [onAuthenticatedParameters];
  authenticationFailed: [onAuthenticationFailedParameters];
  synced: [onSyncedParameters];
  unsyncedChanges: [onUnsyncedChangesParameters];
};

type SocketEvents = ConnectionEvents & {
  open: [Event];
  message: [Pick<MessageEvent, 'data'>];
};

export function emitProviderEvent<Name extends keyof ProviderEvents>(
  provider: HocuspocusProvider,
  name: Name,
  ...payload: ProviderEvents[Name]
): void {
  // biome-ignore lint/complexity/useLiteralKeys: TypeScript lets a caller reach the protected emit only through a literal key
  provider['emit'](name, ...payload);
}

export function emitSocketEvent<Name extends keyof SocketEvents>(
  socket: HocuspocusProviderWebsocket,
  name: Name,
  ...payload: SocketEvents[Name]
): void {
  // biome-ignore lint/complexity/useLiteralKeys: TypeScript lets a caller reach the protected emit only through a literal key
  socket['emit'](name, ...payload);
}
