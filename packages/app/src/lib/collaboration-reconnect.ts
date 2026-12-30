import { type HocuspocusProviderWebsocket, WebSocketStatus } from '@hocuspocus/provider';
import { COLLABORATION_CLOSE_REASON } from '@inkeep/openknowledge-core/cloud-request-headers';
import {
  applyCollaborationReconnectBackoff,
  DROPPED_SOCKET_RECONNECT_SPREAD_MS,
  DROPPED_SOCKET_RECONNECTS_WITHIN_MS,
  SMALLEST_CROWD_SPREAD_MS,
} from '@inkeep/openknowledge-core/collaboration-reconnect';
import { getControlPlane } from './brain-capabilities';

export function applyCloudReconnectBackoff(
  websocket: HocuspocusProviderWebsocket,
  spreadMs: () => number | undefined,
): void {
  if (getControlPlane().kind !== 'cloud') return;
  applyCollaborationReconnectBackoff(websocket);
  let connectedAt: number | undefined;
  let due = 0;
  const connect = websocket.connect.bind(websocket);
  websocket.connect = () => {
    if (!websocket.shouldConnect) due = 0;
    websocket.configuration.initialDelay = Math.max(0, due - Date.now());
    return connect();
  };
  const spread = () => spreadMs() ?? DROPPED_SOCKET_RECONNECT_SPREAD_MS;
  const dialBy = (latest: number) => {
    if (!websocket.shouldConnect || websocket.status !== WebSocketStatus.Disconnected) return;
    due = due > Date.now() ? Math.min(due, latest) : latest;
    void websocket.connect();
  };
  const onOnline = () => {
    const crowded = spread() > SMALLEST_CROWD_SPREAD_MS;
    dialBy(crowded ? Date.now() + Math.floor(Math.random() * spread()) : 0);
  };
  const onVisibilityChange = () => {
    if (window.document.visibilityState === 'visible') dialBy(0);
  };
  window.addEventListener('online', onOnline);
  window.addEventListener('visibilitychange', onVisibilityChange);
  websocket.on('destroy', () => {
    window.removeEventListener('online', onOnline);
    window.removeEventListener('visibilitychange', onVisibilityChange);
  });
  websocket.on('connect', () => {
    connectedAt = Date.now();
  });
  websocket.on('disconnect', ({ event }: { event?: { reason?: string } }) => {
    if (connectedAt === undefined) return;
    const heldMs = Date.now() - connectedAt;
    connectedAt = undefined;
    due = 0;
    if (!websocket.shouldConnect) return;
    if (
      event?.reason === COLLABORATION_CLOSE_REASON.authenticationRefresh &&
      heldMs >= DROPPED_SOCKET_RECONNECTS_WITHIN_MS
    )
      queueMicrotask(() => dialBy(0));
    else due = Date.now() + websocket.configuration.delay + Math.floor(Math.random() * spread());
  });
}
