import { CLOUD_REQUEST_HEADER } from '@inkeep/openknowledge-core/cloud-request-headers';
import type { OkAgentPlace } from '@inkeep/openknowledge-core/desktop-bridge';
import type { LocalListedBrain } from '@inkeep/openknowledge-core/local-api';
import {
  type BrainIdentity,
  type BrainRef,
  type CloudAccountRef,
  type DeviceBrainId,
  type PlaceRef,
  parseBrainKey,
  parseHomeKey,
} from '@inkeep/openknowledge-core/names';
import {
  createPublicApiClient,
  onlyCloudBrain,
  type PublicApiClient,
  workspaceIdentity,
} from '@inkeep/openknowledge-core/public-api';
import type { FrontDoorAuth } from '../cloud/front-door-auth.ts';
import type { AgentWindowBrain } from './agent-brain.ts';

export const PLACE_READ_TIMEOUT_MS = 10_000;

export interface ResolvedAgentPlace {
  readonly resolved: AgentWindowBrain;
  readonly view: OkAgentPlace['view'];
}

interface CloudPlaceReads {
  readonly brains: Pick<PublicApiClient['brains'], 'get'>;
  readonly workspaces: Pick<PublicApiClient['workspaces'], 'get'>;
}

export interface AgentPlaceDeps {
  readonly localBrain: (
    brain: DeviceBrainId,
  ) => Promise<Pick<LocalListedBrain, 'id' | 'name' | 'availability'>>;
  readonly brainFolder: (brain: BrainIdentity) => Promise<string | null>;
  readonly signedInAccount: () => CloudAccountRef | null;
  readonly cloud: (account: CloudAccountRef) => Promise<CloudPlaceReads | null>;
}

type CloudPlaceUnreadable =
  | Exclude<Awaited<ReturnType<FrontDoorAuth['apiToken']>>['kind'], 'token'>
  | 'no-account'
  | 'another-account';

export function cloudPlaceReads(deps: {
  readonly account: () => Pick<FrontDoorAuth, 'apiToken'> | undefined;
  readonly fetch: (url: string, init: RequestInit) => Promise<Response>;
  readonly unreadable: (reason: CloudPlaceUnreadable) => void;
}): AgentPlaceDeps['cloud'] {
  return async (account) => {
    const answer = await deps.account()?.apiToken(account.server, {
      interactive: false,
      signal: AbortSignal.timeout(PLACE_READ_TIMEOUT_MS),
    });
    if (answer?.kind !== 'token') {
      deps.unreadable(answer?.kind ?? 'no-account');
      return null;
    }
    const { accessToken, accountId } = answer.token;
    if (accountId !== undefined && accountId !== account.accountId) {
      deps.unreadable('another-account');
      return null;
    }
    return createPublicApiClient({
      connection: { connectionType: 'desktop' },
      origin: account.server,
      validation: 'except-outputs',
      token: () => accessToken,
      headers: { [CLOUD_REQUEST_HEADER.expectedPrincipalId]: account.accountId },
      fetch: (url, init) => deps.fetch(String(url), init),
    });
  };
}

export async function resolveAgentPlace(
  host: string,
  windowPlace: PlaceRef,
  deps: AgentPlaceDeps,
): Promise<ResolvedAgentPlace | null> {
  const account = windowPlace.host === 'cloud' ? windowPlace.account : deps.signedInAccount();
  const home = parseHomeKey(host);
  if (home !== undefined) return resolveHome(home, account, deps);
  const brain = parseBrainKey(host);
  if (brain?.host === 'device') return resolveLocalBrain(brain.brainId, deps);
  if (brain?.host === 'cloud' && account !== null && brain.server === account.server)
    return resolveCloudBrain(brain, account, deps);
  return null;
}

async function resolveHome(
  place: PlaceRef,
  account: CloudAccountRef | null,
  deps: AgentPlaceDeps,
): Promise<ResolvedAgentPlace | null> {
  if (place.host === 'device') {
    return {
      resolved: {
        identity: { kind: 'home', place },
        name: '',
        folder: null,
        cloudOrigin: undefined,
      },
      view: { kind: 'home', place },
    };
  }
  if (
    account === null ||
    place.account.server !== account.server ||
    place.account.accountId !== account.accountId
  )
    return null;
  const cloud = await deps.cloud(account);
  if (cloud === null) return null;
  const workspace = workspaceIdentity(
    await cloud.workspaces.get(
      { workspaceId: place.workspaceId },
      { signal: AbortSignal.timeout(PLACE_READ_TIMEOUT_MS) },
    ),
  );
  if (workspace?.id !== place.workspaceId) return null;
  return {
    resolved: {
      identity: { kind: 'home', place },
      name: workspace.name,
      folder: null,
      cloudOrigin: place.account.server,
    },
    view: { kind: 'home', place, ...(workspace.name === '' ? {} : { name: workspace.name }) },
  };
}

async function resolveLocalBrain(
  brainId: DeviceBrainId,
  deps: AgentPlaceDeps,
): Promise<ResolvedAgentPlace | null> {
  const brain: BrainRef = { host: 'device', brainId };
  const listed = await deps.localBrain(brainId);
  if (listed.id !== brainId || listed.availability.kind === 'unavailable') return null;
  const folder = await deps.brainFolder(brain);
  if (folder === null) return null;
  return {
    resolved: {
      identity: { kind: 'folder', projectId: brainId },
      name: listed.name,
      folder,
      cloudOrigin: undefined,
    },
    view: { kind: 'brain', brain, name: listed.name },
  };
}

async function resolveCloudBrain(
  { server, brainId }: Extract<BrainIdentity, { readonly host: 'cloud' }>,
  account: CloudAccountRef,
  deps: AgentPlaceDeps,
): Promise<ResolvedAgentPlace | null> {
  const cloud = await deps.cloud(account);
  if (cloud === null) return null;
  const read = onlyCloudBrain(
    await cloud.brains.get({ brainId }, { signal: AbortSignal.timeout(PLACE_READ_TIMEOUT_MS) }),
  );
  if (read.id !== brainId) return null;
  return {
    resolved: {
      identity: { kind: 'cloud', workspaceId: read.workspaceId, projectId: brainId },
      name: read.name,
      folder: await deps.brainFolder({ host: 'cloud', server, brainId }),
      cloudOrigin: server,
    },
    view: {
      kind: 'brain',
      brain: {
        host: 'cloud',
        account,
        workspaceId: read.workspaceId,
        brainId,
      },
      name: read.name,
    },
  };
}
