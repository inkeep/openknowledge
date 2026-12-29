import { type HocuspocusProvider, MessageType } from '@hocuspocus/provider';
import type { CC1StillPresentPayload } from '@inkeep/openknowledge-core/schemas/cc1';
import { createEncoder, toUint8Array, writeVarString, writeVarUint } from 'lib0/encoding';

const ASK_AGAIN_MS = 15_000;

function presenceQuery(address: string, clients: readonly number[]): Uint8Array {
  const encoder = createEncoder();
  writeVarString(encoder, address);
  writeVarUint(encoder, MessageType.QueryAwareness);
  for (const clientId of clients) writeVarUint(encoder, clientId);
  return toUint8Array(encoder);
}

export function createPeerRenewal(
  provider: HocuspocusProvider,
): (clients: CC1StillPresentPayload['clients']) => void {
  const askedAt = new Map<number, number>();
  return (clients) => {
    const { awareness } = provider;
    if (awareness === null) return;
    const now = Date.now();
    for (const [clientId, at] of askedAt) if (now - at >= ASK_AGAIN_MS) askedAt.delete(clientId);
    const missing: number[] = [];
    for (const [clientId, clock] of clients) {
      if (clientId === awareness.clientID) continue;
      if (awareness.states.has(clientId)) {
        const known = awareness.meta.get(clientId)?.clock ?? 0;
        if (clock >= known) awareness.meta.set(clientId, { clock, lastUpdated: now });
      } else if (!askedAt.has(clientId)) missing.push(clientId);
    }
    if (missing.length === 0) return;
    for (const clientId of missing) askedAt.set(clientId, now);
    provider.configuration.websocketProvider.send(presenceQuery(provider.effectiveName, missing));
  };
}
