import {
  acceptsGatewayService,
  type BackgroundHostPaths,
  type ControlClientKind,
  GATEWAY_CONFLICT,
  GATEWAY_DISCOVERY_VERSION,
  GatewayConflictError,
  type GatewayExpectation,
  type GatewayIdentity,
  inspectGatewayDiscovery,
  inspectLiveGateway,
  type LiveGatewayState,
  pinnedHostExpectation,
  waitForProcessExit,
} from '@inkeep/openknowledge-core/server';
import { assessLockHolder, verdictHoldsLock } from '@inkeep/openknowledge-server/process-identity';
import { GatewayRefusedError } from '../../brain/connection-errors.ts';
import { gatewayProbeTimeout } from '../../brain/gateway-probe.ts';
import { earlierBackgroundProcessAdvice } from '../../brain/running-product.ts';
import type { LaunchedHost } from './launch.ts';

export const GATEWAY_START_WAIT_MS = 6_000;
export const GATEWAY_LAUNCH_WAIT_MS = 30_000;
export const ENDING_WAIT_MS = 10_000;
const ENDING_RECHECK_MS = 500;
const STILL_STARTING_AFTER_MS = 3_000;
const WAIT_STEP_MS = 150;

export interface LiveGateway {
  readonly url: string;
  readonly token: string;
  readonly version: string | undefined;
  readonly host: 'app' | 'cli';
  readonly owner?: GatewayIdentity;
}

type GatewayStartFailure =
  | 'too-new'
  | 'older'
  | 'not-started'
  | 'refused'
  | 'update-installing'
  | 'still-ending'
  | 'blocked';

export type GatewayStart =
  | { readonly kind: 'live'; readonly gateway: LiveGateway }
  | {
      readonly kind: 'failed';
      readonly code: GatewayStartFailure;
      readonly cause: string;
    };

export type GatewayClientStart =
  | (Extract<GatewayStart, { kind: 'live' }> & { readonly launchRequested: boolean })
  | Extract<GatewayStart, { kind: 'failed' }>;

export const gatewayConflictRefusal = (
  error: GatewayConflictError,
): Extract<GatewayStart, { kind: 'failed' }> => ({
  kind: 'failed',
  code: 'refused',
  cause:
    error.cause instanceof Error ? `${GATEWAY_CONFLICT} ${error.cause.message}` : GATEWAY_CONFLICT,
});

export interface GatewayClientOptions {
  readonly paths: BackgroundHostPaths;
  readonly expectation?: GatewayExpectation | undefined;
  readonly productName: string;
  readonly version: string;
  readonly client: ControlClientKind;
  readonly env?: NodeJS.ProcessEnv;
  readonly launch: (expectation?: GatewayExpectation) => LaunchedHost | undefined;
  readonly waitMs?: number;
  readonly endingWaitMs?: number;
  readonly onLive?: (gateway: LiveGateway) => void;
  readonly onStillStarting?: () => void;
}

export interface GatewayClient {
  live(signal?: AbortSignal): Promise<LiveGateway | null>;
  start(signal?: AbortSignal): Promise<GatewayClientStart>;
}

export function createGatewayClient(options: GatewayClientOptions): GatewayClient {
  const waitMs = options.waitMs ?? GATEWAY_START_WAIT_MS;
  const launchWaitMs = options.waitMs ?? GATEWAY_LAUNCH_WAIT_MS;
  const endingWaitMs = options.endingWaitMs ?? ENDING_WAIT_MS;
  let launching: Promise<GatewayStart> | undefined;
  let launchWaiters = 0;
  let expectation = options.expectation;

  const blocked = (): Extract<GatewayStart, { kind: 'failed' }> => ({
    kind: 'failed',
    code: 'blocked',
    cause: `An agent sandbox refused the connection to ${options.productName} on this computer.`,
  });
  const inspect = () =>
    inspectLiveGateway(options.paths, {
      client: options.client,
      expectation,
      version: options.version,
      timeoutMs: options.client === 'cli' ? gatewayProbeTimeout(options.env ?? process.env) : 1_000,
      lock: { assess: assessLockHolder, holds: verdictHoldsLock },
    });
  const adopt = ({
    discovery,
    token,
    owner,
  }: Extract<LiveGatewayState, { kind: 'live' }>): LiveGateway | null => {
    if (expectation !== undefined && (!owner || !acceptsGatewayService(owner, expectation)))
      return null;
    expectation = pinnedHostExpectation(expectation, owner?.service);
    const gateway: LiveGateway = {
      url: discovery.url,
      token,
      version: discovery.runtimeVersion,
      host: discovery.host,
      ...(owner ? { owner } : {}),
    };
    options.onLive?.(gateway);
    return gateway;
  };
  const older = ({
    pid,
  }: Extract<LiveGatewayState, { kind: 'older' }>): Extract<GatewayStart, { kind: 'failed' }> => ({
    kind: 'failed',
    code: 'older',
    cause: `The ${options.productName} background process (pid ${pid}) is older than this CLI, so nothing ran. ${earlierBackgroundProcessAdvice()}`,
  });
  const tooNew = ({
    pid,
    version,
  }: Extract<LiveGatewayState, { kind: 'too-new' }>): Extract<
    GatewayStart,
    { kind: 'failed' }
  > => ({
    kind: 'failed',
    code: 'too-new',
    cause:
      version === undefined
        ? `A newer ${options.productName} background process (pid ${pid}) is running and cannot be controlled from this build. Update ${options.productName}, then try again.`
        : `A newer background process (pid ${pid}) is running and writes discovery format ${version}; this agent session reads format ${GATEWAY_DISCOVERY_VERSION}. Restart the agent session to use it.`,
  });
  const stillEnding = (): Extract<GatewayStart, { kind: 'failed' }> => ({
    kind: 'failed',
    code: 'still-ending',
    cause: `${options.productName} was still ending after ${Math.round(endingWaitMs / 1000)} seconds, so the call was not sent to it. Try again in a moment.`,
  });
  const settle = async (signal: AbortSignal | undefined): Promise<LiveGatewayState> => {
    const deadline = Date.now() + waitMs;
    let state = await inspect();
    while (state.kind === 'unverified' && Date.now() < deadline && signal?.aborted !== true) {
      await new Promise((resolve) => setTimeout(resolve, WAIT_STEP_MS));
      state = await inspect();
    }
    return state;
  };
  const live = async (signal?: AbortSignal): Promise<LiveGateway | null> => {
    const state = await settle(signal);
    if (state.kind === 'unverified')
      throw new GatewayRefusedError(gatewayConflictRefusal(state.error));
    if (state.kind === 'conflict')
      throw new GatewayRefusedError(gatewayConflictRefusal(new GatewayConflictError()));
    if (state.kind !== 'live') return null;
    const gateway = adopt(state);
    if (gateway === null)
      throw new GatewayRefusedError(gatewayConflictRefusal(new GatewayConflictError()));
    return gateway;
  };

  const startBy = async (endingBy: number, signal: AbortSignal): Promise<GatewayClientStart> => {
    if (launching !== undefined && !signal.aborted) return joinLaunch(endingBy, signal);
    let state = await settle(signal);
    while (state.kind === 'stopping' && !signal.aborted) {
      const left = endingBy - Date.now();
      if (left <= 0) return stillEnding();
      await waitForProcessExit(state.pid, Date.now() + Math.min(left, ENDING_RECHECK_MS));
      state = await settle(signal);
    }
    switch (state.kind) {
      case 'live': {
        const gateway = adopt(state);
        return gateway === null
          ? { kind: 'failed', code: 'refused', cause: GATEWAY_CONFLICT }
          : { kind: 'live', gateway, launchRequested: false };
      }
      case 'conflict':
        return { kind: 'failed', code: 'refused', cause: GATEWAY_CONFLICT };
      case 'unverified':
        return gatewayConflictRefusal(state.error);
      case 'blocked':
        return blocked();
      case 'older':
        return older(state);
      case 'too-new':
        return tooNew(state);
      case 'stopping':
      case 'none':
        break;
      default:
        state satisfies never;
    }
    const listed = inspectGatewayDiscovery(options.paths);
    if (listed.kind === 'too-new')
      return {
        kind: 'failed',
        code: 'too-new',
        cause: `A newer background process (pid ${listed.pid}) is running and writes discovery format ${listed.version}; this agent session reads format ${GATEWAY_DISCOVERY_VERSION}. Restart the agent session to use it.`,
      };
    if (signal.aborted) return stoppedWaiting(signal);
    return joinLaunch(endingBy, signal);
  };

  const joinLaunch = async (endingBy: number, signal: AbortSignal): Promise<GatewayClientStart> => {
    const launchRequested = launching === undefined;
    launchWaiters += 1;
    launching ??= launchAndWait().finally(() => {
      launching = undefined;
    });
    const stopped = Promise.withResolvers<GatewayStart>();
    const stop = () => stopped.resolve(stoppedWaiting(signal));
    signal.addEventListener('abort', stop, { once: true });
    try {
      const result = await Promise.race([launching, stopped.promise]);
      if (result.kind === 'live') return { ...result, launchRequested };
      return result.code === 'still-ending' ? startBy(endingBy, signal) : result;
    } finally {
      launchWaiters -= 1;
      signal.removeEventListener('abort', stop);
    }
  };

  const failed = (cause: string): Extract<GatewayStart, { kind: 'failed' }> => ({
    kind: 'failed',
    code: 'not-started',
    cause,
  });
  const stoppedWaiting = ({ reason }: AbortSignal) =>
    failed(reason instanceof Error ? reason.message : String(reason));
  const details = `Details: ${options.paths.logPath}`;
  const notStarted = (logLine: string) =>
    failed(
      `${options.productName} didn't start within ${Math.round(launchWaitMs / 1000)} seconds. ${logLine}`,
    );

  const launchAndWait = async (): Promise<GatewayStart> => {
    const launched = options.launch(expectation);
    const launchedAt = Date.now();
    let announced = false;
    if (launched?.refused !== undefined)
      return {
        kind: 'failed',
        code: launched.updateInstalling === true ? 'update-installing' : 'refused',
        cause: launched.refused,
      };
    const logLine = () => {
      const unwritten = launched?.logWriteError();
      return unwritten === undefined ? details : `Its log could not be written: ${unwritten}.`;
    };
    for (;;) {
      await new Promise((resolve) => {
        const step = setTimeout(resolve, WAIT_STEP_MS);
        if (launchWaiters === 0) step.unref();
      });
      const state = await inspect();
      if (state.kind === 'conflict')
        return { kind: 'failed', code: 'refused', cause: GATEWAY_CONFLICT };
      if (state.kind === 'blocked') return blocked();
      if (state.kind === 'older') return older(state);
      if (state.kind === 'too-new') return tooNew(state);
      if (state.kind === 'stopping') return stillEnding();
      if (state.kind === 'live') {
        const gateway = adopt(state);
        return gateway === null
          ? { kind: 'failed', code: 'refused', cause: GATEWAY_CONFLICT }
          : { kind: 'live', gateway };
      }
      const failure = launched?.failure();
      if (failure !== undefined) return failed(`${failure} ${logLine()}`);
      const waitedMs = Date.now() - launchedAt;
      if (!announced && waitedMs >= STILL_STARTING_AFTER_MS) {
        announced = true;
        options.onStillStarting?.();
      }
      if (waitedMs >= launchWaitMs)
        return state.kind === 'unverified'
          ? gatewayConflictRefusal(state.error)
          : notStarted(logLine());
    }
  };

  return {
    live,
    start: (signal = new AbortController().signal) => startBy(Date.now() + endingWaitMs, signal),
  };
}
