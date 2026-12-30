import { type HocuspocusProviderWebsocket, WebSocketStatus } from '@hocuspocus/provider';
import { COLLABORATION_CLOSE_REASON } from '@inkeep/openknowledge-core/cloud-request-headers';
import {
  applyCollaborationReconnectBackoff,
  DROPPED_SOCKET_RECONNECTS_WITHIN_MS,
} from '@inkeep/openknowledge-core/collaboration-reconnect';
import { getControlPlane } from './brain-capabilities';

export function applyCloudReconnectBackoff(websocket: HocuspocusProviderWebsocket): void {
  if (getControlPlane().kind !== 'cloud') return;
  applyCollaborationReconnectBackoff(websocket);
  let connectedAt = Number.POSITIVE_INFINITY;
  websocket.on('connect', () => {
    connectedAt = Date.now();
  });
  websocket.on('disconnect', ({ event }: { event?: { reason?: string } }) => {
    const heldMs = Date.now() - connectedAt;
    connectedAt = Number.POSITIVE_INFINITY;
    if (
      event?.reason !== COLLABORATION_CLOSE_REASON.authenticationRefresh ||
      heldMs < DROPPED_SOCKET_RECONNECTS_WITHIN_MS
    )
      return;
    websocket.configuration.initialDelay = 0;
    queueMicrotask(() => {
      if (websocket.shouldConnect && websocket.status === WebSocketStatus.Disconnected)
        void websocket.connect();
    });
  });
}
