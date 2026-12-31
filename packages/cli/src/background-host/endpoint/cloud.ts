import type { NativeAccountHolder } from '@inkeep/openknowledge-core/cloud-auth';
import { cloudBrainBaseUrl } from '@inkeep/openknowledge-core/cloud-brain-url';
import { appVersionBelowFloor, readCloudRelease } from '@inkeep/openknowledge-core/cloud-constants';
import { cloudCheckedReleaseVersion } from '@inkeep/openknowledge-core/constants/product';
import type { LocalEndpointHandlerOutputs } from '@inkeep/openknowledge-core/local-api';
import { createCloudForward, type ForwardAccount } from './forward.ts';
import type { ForwardedCall, LocalEndpointCloud, LocalEndpointLogEvent } from './local-endpoint.ts';
import { createCloudRelay, type RelayAccount } from './relay.ts';

type LocalCloudRelease = LocalEndpointHandlerOutputs['cloudRelease']['get'];

export type EndpointAccount = ForwardAccount &
  RelayAccount &
  Pick<NativeAccountHolder, 'signedInAccount' | 'onSignedInAccountChange'>;

export interface EndpointCloud extends LocalEndpointCloud {
  readonly simulatedOffline: boolean;
  setSimulatedOffline(enabled: boolean): void;
  onSimulatedOfflineChange(listener: (enabled: boolean) => void): () => void;
  onAccountUpdate(listener: () => void): () => void;
}

async function readReleaseVerdict(
  cloudOrigin: string,
  appVersion: string,
  event: (fields: LocalEndpointLogEvent, message: string) => void,
  signal: AbortSignal,
): Promise<LocalCloudRelease> {
  const read = await readCloudRelease(cloudOrigin, {
    fetchImpl: (input, init) => fetch(input, { ...init, redirect: 'manual' }),
    signal,
  });
  if (read.kind !== 'release') {
    if (read.kind === 'unread')
      event(
        { event: 'local-endpoint.cloud-release-unread', reason: String(read.reason) },
        'the Cloud’s release record could not be read',
      );
    return { kind: 'unavailable' };
  }
  const { minAppVersion } = read.release;
  return minAppVersion !== null && appVersionBelowFloor(appVersion, minAppVersion)
    ? { kind: 'outdated', appVersion, minAppVersion }
    : { kind: 'current' };
}

const BRAIN_PATH = /^\/v1\/brains\/([^/]+)$/;

// oxlint-disable-next-line ok/no-hand-written-api-path -- the forwarder takes raw requests and tells a window's change by its path, which a contract client cannot
export const CLOUD_ACCOUNT_PATH = '/v1/me';

function reportingSuccess(call: ForwardedCall, report: () => void): ForwardedCall {
  return {
    ...call,
    page: {
      ...call.page,
      begin: (status, headers) => {
        if (status >= 200 && status < 300) report();
        return call.page.begin(status, headers);
      },
    },
  };
}

export function localEndpointCloud(
  auth: { readonly trustedOrigin: string | undefined; readonly frontDoor: EndpointAccount },
  options: {
    readonly appVersion?: string | undefined;
    readonly now?: () => number;
    readonly event?: (fields: LocalEndpointLogEvent, message: string) => void;
    readonly armRelayDeadline?: (expired: () => void) => () => void;
    readonly simulatedOffline?: boolean;
    readonly onBrainDeleted?: (brainUrl: string) => void;
  } = {},
): EndpointCloud | undefined {
  const cloudOrigin = auth.trustedOrigin;
  if (cloudOrigin === undefined) return undefined;
  const appVersion = 'appVersion' in options ? options.appVersion : cloudCheckedReleaseVersion();
  const event = options.event ?? (() => undefined);
  const onBrainDeleted = options.onBrainDeleted ?? (() => undefined);
  let simulatingOffline = options.simulatedOffline === true;
  const simulatedOfflineListeners = new Set<(enabled: boolean) => void>();
  const accountUpdateListeners = new Set<() => void>();
  const forwarding = createCloudForward({
    origin: cloudOrigin,
    account: auth.frontDoor,
    appVersion,
    simulatingOffline: () => simulatingOffline,
    ...(options.now === undefined ? {} : { now: options.now }),
  });
  const relaying = createCloudRelay({
    origin: cloudOrigin,
    account: auth.frontDoor,
    appVersion,
    armDeadline: options.armRelayDeadline,
    simulatingOffline: () => simulatingOffline,
  });
  const reportingChanges = (call: ForwardedCall): ForwardedCall => {
    const { origin, pathname } = call.address;
    const brainId = BRAIN_PATH.exec(pathname)?.[1];
    if (call.method === 'DELETE' && brainId !== undefined)
      return reportingSuccess(call, () => onBrainDeleted(cloudBrainBaseUrl(origin, brainId)));
    if (call.method === 'PATCH' && pathname === CLOUD_ACCOUNT_PATH)
      return reportingSuccess(call, () => {
        for (const listener of accountUpdateListeners) listener();
      });
    return call;
  };
  let releaseRead:
    | { readonly verdict: Promise<LocalCloudRelease>; readonly reading: AbortController }
    | undefined;
  return {
    origin: cloudOrigin,
    account: async () => {
      const account = await auth.frontDoor.signedInAccount(cloudOrigin);
      if (account.status === 'unreadable') return 'cloud_unreachable';
      if (account.status === 'signed-out') return { kind: 'signed_out', cloudOrigin };
      return {
        kind: 'signed_in',
        cloudOrigin,
        accountId: account.accountId,
        email: account.email,
        saved: account.saved,
      };
    },
    cloudRelease: () => {
      if (appVersion === undefined) return Promise.resolve({ kind: 'current' });
      if (simulatingOffline) return Promise.resolve({ kind: 'unavailable' });
      if (releaseRead === undefined) {
        const reading = new AbortController();
        const verdict = readReleaseVerdict(cloudOrigin, appVersion, event, reading.signal).finally(
          () => {
            releaseRead = undefined;
          },
        );
        releaseRead = { verdict, reading };
      }
      return releaseRead.verdict;
    },
    onAccountChange: (listener) =>
      auth.frontDoor.onSignedInAccountChange((origin) => {
        if (origin === cloudOrigin) listener();
      }),
    forward: (call) => forwarding.forward(reportingChanges(call)),
    relay: (upgrade) => relaying.relay(upgrade),
    get simulatedOffline() {
      return simulatingOffline;
    },
    setSimulatedOffline: (enabled) => {
      simulatingOffline = enabled;
      if (enabled) {
        forwarding.endCallsInFlight();
        relaying.endRelayedSockets();
        releaseRead?.reading.abort();
      }
      for (const listener of simulatedOfflineListeners) listener(enabled);
    },
    onSimulatedOfflineChange: (listener) => {
      simulatedOfflineListeners.add(listener);
      return () => simulatedOfflineListeners.delete(listener);
    },
    onAccountUpdate: (listener) => {
      accountUpdateListeners.add(listener);
      return () => accountUpdateListeners.delete(listener);
    },
    changesArrive: (until) => relaying.changesArrive(until),
    closeRelayedSockets: () => relaying.closeRelayedSockets(),
    close: () => {
      relaying.close();
      forwarding.close();
    },
  };
}
