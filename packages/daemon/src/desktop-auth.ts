import { homedir } from 'node:os';
import { NATIVE_SIGN_IN_RESOURCE_PATH, parseCloudBrainUrl } from '@inkeep/openknowledge-core';
import type { FetchLike } from '@inkeep/openknowledge-core/cloud-auth';
import { CLOUD_SIGN_IN_FILE_RETRY_MS } from '@inkeep/openknowledge-core/cloud-token-client';
import {
  blockedAppConnectionMessage,
  type CloudTokenResult,
  rejectCloudToken,
  requestCloudTokenResult,
  unsafeSignInSocketMessage,
} from '@inkeep/openknowledge-core/server';
import {
  createAuthenticatedTransport,
  DaemonAuthenticationError,
  type DaemonTransport,
  type ReadAuthHeaders,
  type TransportIdentity,
} from './transport.ts';

export interface DesktopAuthDeps {
  readonly home?: string;
  readonly fetchImpl?: FetchLike;
  readonly requestToken?: (home: string, resource: string) => Promise<CloudTokenResult>;
  readonly rejectToken?: (home: string, resource: string, token: string) => Promise<boolean>;
  readonly now?: () => number;
  readonly identity?: TransportIdentity;
}

export async function createDesktopAuthHeaders(
  serverUrl: string,
  deps: DesktopAuthDeps = {},
): Promise<ReadAuthHeaders> {
  const brain = parseCloudBrainUrl(serverUrl);
  if (!brain)
    throw new DaemonAuthenticationError(
      'Desktop auth requires an HTTPS /brains/<brain-id> URL (HTTP is allowed on loopback).',
    );
  const home = deps.home ?? homedir();
  const requestToken = deps.requestToken ?? requestCloudTokenResult;
  const now = deps.now ?? Date.now;
  return async (): Promise<Readonly<Record<string, string>>> => {
    const result = await requestToken(home, `${brain.origin}${NATIVE_SIGN_IN_RESOURCE_PATH}`);
    if (result.kind === 'signed-out')
      throw new DaemonAuthenticationError('Open OpenKnowledge and sign in, then retry.');
    if (result.kind === 'blocked') throw new Error(blockedAppConnectionMessage('sent'));
    if (result.kind === 'permission-denied') throw new Error(unsafeSignInSocketMessage('sent'));
    if (result.kind === 'no-chat-sign-in')
      throw new Error(
        `OpenKnowledge has not passed its sign-in to this chat, or the app is now signed in to a different account. Retry in about ${CLOUD_SIGN_IN_FILE_RETRY_MS / 1000} seconds; if it keeps failing, start a new chat.`,
      );
    if (result.kind !== 'token')
      throw new Error(
        `Desktop account broker is ${result.kind}. Keep OpenKnowledge running and retry.`,
      );
    if (result.expiresAt <= now() || !/^[\x21-\x7e]+$/.test(result.token))
      throw new Error('Desktop account broker returned an invalid or expired token.');
    return { Authorization: `Bearer ${result.token}` };
  };
}

export async function createDesktopTransport(
  serverUrl: string,
  deps: DesktopAuthDeps = {},
): Promise<DaemonTransport> {
  const readHeaders = await createDesktopAuthHeaders(serverUrl, deps);
  const brain = parseCloudBrainUrl(serverUrl);
  if (!brain) throw new DaemonAuthenticationError();
  const rejectToken = deps.rejectToken ?? rejectCloudToken;
  return createAuthenticatedTransport(
    brain.projectUrl,
    readHeaders,
    deps.fetchImpl,
    undefined,
    async (headers) => {
      const authorization = headers.Authorization;
      if (authorization?.startsWith('Bearer '))
        await rejectToken(
          deps.home ?? homedir(),
          `${brain.origin}${NATIVE_SIGN_IN_RESOURCE_PATH}`,
          authorization.slice(7),
        );
    },
    deps.identity,
  );
}
