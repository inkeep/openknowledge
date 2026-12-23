import {
  colorFromSeed,
  formatPresenceLabel,
  HUMAN_COLORS,
  isWatcherAwarenessState,
  WATCHER_AWARENESS_STATE,
} from '@inkeep/openknowledge-core';
import { UNKNOWN_MENTIONED_USER } from '@inkeep/openknowledge-core/comments-api';
import type { AwarenessUser } from '@inkeep/openknowledge-core/types/awareness';

const roleNames = { owner: 'Owner', member: 'Member', guest: 'Guest' };

export interface AuthenticatedAwarenessIdentity {
  principalId: string;
  displayName: string | undefined;
  role?: AwarenessUser['fallbackRole'];
  image?: string;
  tabSessionId: string;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

export function stampHumanAwarenessStates(
  states: Map<number, Record<string, unknown>>,
  identity: AuthenticatedAwarenessIdentity,
): void {
  const fallbackRole = identity.displayName === undefined ? identity.role : undefined;
  const name = formatPresenceLabel(
    identity.displayName ?? (fallbackRole ? roleNames[fallbackRole] : UNKNOWN_MENTIONED_USER),
  );
  const color = colorFromSeed(identity.principalId, HUMAN_COLORS);

  for (const [clientId, state] of states) {
    if (!isRecord(state.user)) {
      if (isWatcherAwarenessState(state)) states.set(clientId, { ...WATCHER_AWARENESS_STATE });
      else states.delete(clientId);
      continue;
    }

    const coeditor = typeof state.user.coeditor === 'string' ? state.user.coeditor : 'standalone';
    const user = {
      type: 'human',
      name,
      ...(fallbackRole === undefined ? {} : { fallbackRole }),
      color,
      coeditor,
      tabId: identity.tabSessionId,
      principalId: identity.principalId,
      ...(identity.image === undefined ? {} : { image: identity.image }),
    };
    state.user = user;
    delete state.agentPresence;
    if (isRecord(state.humanPresence)) state.humanPresence = { ...state.humanPresence, user };
  }
}
