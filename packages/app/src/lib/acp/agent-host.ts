import type { OkAgentHostEndpoint } from '@inkeep/openknowledge-core/desktop-bridge';
import type { LocalApiClient, LocalApiClientOptions } from '@inkeep/openknowledge-core/local-api';
import { homeKey, type PlaceRef, placeKey } from '@inkeep/openknowledge-core/names';
import type { WindowView } from '@inkeep/openknowledge-core/shell-bridge';
import { useSyncExternalStore } from 'react';
import { appliedWindowView } from '@/lib/applied-window-report';
import { serverServesAgentThreads, useServerServesAgentThreads } from '@/lib/brain-capabilities';
import {
  getShownBrain,
  registerBrainScopeReset,
  type ShownBrain,
  useShownBrain,
} from '@/lib/brain-scope';
import { hasBrainRuntime } from '@/lib/runtime-profile';

let unavailable = false;
let retrying = false;

let pending: {
  readonly brain: string | null;
  readonly endpoint: Promise<OkAgentHostEndpoint | null | undefined>;
} | null = null;

// precedent #project-scope-as-one-unit app-wide: this window listens for host stops across brains, including chats running in the background.
let stopWatchingHost: (() => void) | undefined;
const windowReportListeners = new Set<(reason: 'report' | 'stopped') => void>();
const unavailableListeners = new Set<() => void>();

function setUnavailable(next: boolean, retry = false): void {
  if (unavailable === next && retrying === retry) return;
  unavailable = next;
  retrying = retry;
  for (const listener of unavailableListeners) listener();
}

registerBrainScopeReset(() => {
  pending = null;
  if (!desktopRunsAgents()) {
    stopWatchingHost?.();
    stopWatchingHost = undefined;
  }
  setUnavailable(false);
});

function invalidateEndpoint(reason: 'report' | 'stopped'): void {
  pending = null;
  for (const listener of windowReportListeners) listener(reason);
}

export function windowReportTaken(): void {
  invalidateEndpoint('report');
}

export function subscribeWindowReportTaken(
  listener: (reason: 'report' | 'stopped') => void,
): () => void {
  windowReportListeners.add(listener);
  return () => {
    windowReportListeners.delete(listener);
  };
}

export function shownHome(
  brain: ShownBrain | null,
  view: WindowView | null = appliedWindowView(),
): PlaceRef | undefined {
  return brain === null && view?.kind === 'home' ? view.place : undefined;
}

function homePlaceOf(brain: ShownBrain | null, view: WindowView | null = appliedWindowView()) {
  const home = shownHome(brain, view);
  return home === undefined ? undefined : placeKey(home);
}

export async function heldPlaceEndpoint(
  host: string,
  brain: ShownBrain | null,
  view: WindowView | null,
): Promise<OkAgentHostEndpoint | null> {
  const agents = globalThis.window?.okDesktop?.agents;
  if (agents === undefined) return null;
  const answer = await agents.endpoint(host);
  return answer.brainId === brainIdOf(brain) && answer.homePlace === homePlaceOf(brain, view)
    ? answer.endpoint
    : null;
}

function brainKeyOf(brain: ShownBrain | null): string | null {
  if (brain === null) {
    const home = shownHome(null);
    return home === undefined ? null : homeKey(home);
  }
  if (brain.kind === 'lone-file') return `lone-file:${brain.server}:${brain.documentName}`;
  return `${brain.kind}:${brain.brain.brainId}`;
}

function brainIdOf(brain: ShownBrain | null): string | null {
  return brain === null || brain.kind === 'lone-file' ? null : brain.brain.brainId;
}

export function desktopRunsAgents(): boolean {
  return globalThis.window?.okDesktop?.agents !== undefined;
}

export function desktopHostsAgents(): boolean {
  return (
    desktopRunsAgents() &&
    (hasBrainRuntime() || globalThis.window?.okDesktop?.windowKind === 'main') &&
    getShownBrain()?.kind !== 'lone-file'
  );
}

function hostsAgentChatsIn(brain: ShownBrain | null, serverServesThreads: boolean): boolean {
  return brain?.kind !== 'lone-file' && (serverServesThreads || desktopHostsAgents());
}

export function hostsAgentChats(): boolean {
  return hostsAgentChatsIn(getShownBrain(), serverServesAgentThreads());
}

export function useHostsAgentChats(): boolean {
  return hostsAgentChatsIn(useShownBrain(), useServerServesAgentThreads());
}

function requestAgentHostEndpoint(
  brain: ShownBrain | null,
): Promise<OkAgentHostEndpoint | null | undefined> {
  const agents = globalThis.window?.okDesktop?.agents;
  if (agents === undefined || !desktopHostsAgents()) return Promise.resolve(null);
  stopWatchingHost ??= agents.onStopped?.(() => invalidateEndpoint('stopped'));
  const key = brainKeyOf(brain);
  if (pending?.brain === key) return pending.endpoint;
  const request = {
    brain: key,
    endpoint: agents.endpoint().then(
      (answer) => {
        if (pending !== request) return undefined;
        if (answer.brainId === brainIdOf(brain) && answer.homePlace === homePlaceOf(brain))
          return answer.endpoint;
        pending = null;
        return undefined;
      },
      (error: unknown) => {
        if (pending !== request) return undefined;
        pending = null;
        throw error;
      },
    ),
  };
  pending = request;
  return request.endpoint;
}

export function agentHostUnavailable(): boolean {
  return unavailable;
}

function subscribeAgentHostUnavailable(listener: () => void): () => void {
  unavailableListeners.add(listener);
  return () => {
    unavailableListeners.delete(listener);
  };
}

export function useAgentHostUnavailable(): boolean {
  return useSyncExternalStore(
    subscribeAgentHostUnavailable,
    agentHostUnavailable,
    agentHostUnavailable,
  );
}

export function noteAgentHostAnswer(endpoint: OkAgentHostEndpoint | null): void {
  if (endpoint === null && !unavailable)
    console.warn(JSON.stringify({ event: 'agent-host-unavailable' }));
  setUnavailable(endpoint === null);
}

export function retryAgentHost(): void {
  if (unavailable) setUnavailable(true, true);
  windowReportTaken();
}

function agentHostRetrying(): boolean {
  return retrying;
}

export function useAgentHostRetrying(): boolean {
  return useSyncExternalStore(subscribeAgentHostUnavailable, agentHostRetrying, agentHostRetrying);
}

export function agentThreadEndpoint(
  brain: ShownBrain | null,
): Promise<OkAgentHostEndpoint | null | undefined> {
  return requestAgentHostEndpoint(brain).catch((error: unknown) => {
    console.warn('[agent-host] endpoint request failed', error);
    return null;
  });
}

export async function agentHostEndpoint(
  brain: ShownBrain | null,
): Promise<OkAgentHostEndpoint | null> {
  return (await agentThreadEndpoint(brain)) ?? null;
}

export async function connectAgentHostApi({
  observe,
  ...options
}: Pick<LocalApiClientOptions, 'validation' | 'timeoutMs'> & {
  readonly observe?: (response: Response) => void;
}): Promise<LocalApiClient | undefined> {
  const endpoint = await requestAgentHostEndpoint(getShownBrain());
  if (endpoint == null) return undefined;
  const { createLocalApiClient } = await import('@inkeep/openknowledge-core/local-api');
  return createLocalApiClient({
    ...options,
    origin: endpoint.apiBase,
    headers: { authorization: `Bearer ${endpoint.token}` },
    fetch: async (url, init) => {
      const response = await fetch(url, init);
      observe?.(response);
      return response;
    },
  });
}
