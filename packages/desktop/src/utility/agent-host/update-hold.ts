import { readFileSync } from 'node:fs';
import { mkdir, rm } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { cloudStateDirectoryMode } from '@inkeep/openknowledge-core/constants/openknowledge-user-home';
import { type AppChat, atomicWriteFile } from '@inkeep/openknowledge-core/server';
import type { AcpThreadManager, getLogger, UpdateHoldSignal } from '@inkeep/openknowledge-server';
import {
  type AgentHostIncoming,
  type AgentHostOutgoing,
  UPDATE_STOP_GRACE_MS,
  type UpdateBlockingChat,
  type UpdateHoldReport,
} from '../../shared/agent-host.ts';

export type UpdateHoldRequest = Extract<AgentHostIncoming, { type: 'update' }>['request'];

export type HoldState =
  | { readonly kind: 'open'; readonly epoch: number }
  | {
      readonly kind: 'waiting';
      readonly epoch: number;
      readonly chats: readonly UpdateBlockingChat[];
    }
  | {
      readonly kind: 'stopping';
      readonly epoch: number;
      readonly stopBy: number;
      readonly since: number;
    }
  | { readonly kind: 'ready'; readonly epoch: number };

export type HoldEvent =
  | {
      readonly kind: 'request';
      readonly epoch: number;
      readonly request: UpdateHoldRequest;
      readonly now: number;
      readonly chats: readonly UpdateBlockingChat[];
    }
  | {
      readonly kind: 'chats-changed';
      readonly now: number;
      readonly chats: readonly UpdateBlockingChat[];
    }
  | { readonly kind: 'settled'; readonly since: number };

export type HoldEffect =
  | { readonly kind: 'report'; readonly epoch: number; readonly hold: UpdateHoldReport }
  | { readonly kind: 'settle'; readonly since: number; readonly stopBy: number }
  | { readonly kind: 'release' };

export interface HoldStep {
  readonly state: HoldState;
  readonly effects: readonly HoldEffect[];
}

const stay = (state: HoldState): HoldStep => ({ state, effects: [] });

const report = (epoch: number, hold: UpdateHoldReport): HoldEffect => ({
  kind: 'report',
  epoch,
  hold,
});

const startStopping = (epoch: number, stopBy: number): HoldStep => ({
  state: { kind: 'stopping', epoch, stopBy, since: epoch },
  effects: [report(epoch, { kind: 'stopping', stopBy }), { kind: 'settle', since: epoch, stopBy }],
});

const sameChats = (a: readonly UpdateBlockingChat[], b: readonly UpdateBlockingChat[]): boolean =>
  JSON.stringify(a) === JSON.stringify(b);

const waitFor = (
  epoch: number,
  chats: readonly UpdateBlockingChat[],
  now: number,
  reported: readonly UpdateBlockingChat[] | null,
): HoldStep => {
  if (chats.length === 0) return startStopping(epoch, now);
  const state: HoldState = { kind: 'waiting', epoch, chats };
  const unchanged = reported !== null && sameChats(reported, chats);
  return { state, effects: unchanged ? [] : [report(epoch, { kind: 'waiting', chats })] };
};

const onRequest = (
  state: HoldState,
  { epoch, request, now, chats }: Extract<HoldEvent, { kind: 'request' }>,
): HoldStep => {
  if (request === 'release') {
    const released = report(epoch, { kind: 'released' });
    return state.kind === 'open'
      ? { state: { kind: 'open', epoch }, effects: [released] }
      : { state: { kind: 'open', epoch }, effects: [{ kind: 'release' }, released] };
  }
  switch (state.kind) {
    case 'open':
    case 'waiting':
      return request === 'stop'
        ? startStopping(epoch, now + UPDATE_STOP_GRACE_MS)
        : waitFor(epoch, chats, now, null);
    case 'stopping':
      return {
        state: { ...state, epoch },
        effects: [report(epoch, { kind: 'stopping', stopBy: state.stopBy })],
      };
    case 'ready':
      return { state: { kind: 'ready', epoch }, effects: [report(epoch, { kind: 'ready' })] };
  }
};

export function stepHold(state: HoldState, event: HoldEvent): HoldStep {
  switch (event.kind) {
    case 'request':
      return event.epoch < state.epoch ? stay(state) : onRequest(state, event);
    case 'chats-changed':
      return state.kind === 'waiting'
        ? waitFor(state.epoch, event.chats, event.now, state.chats)
        : stay(state);
    case 'settled':
      return state.kind === 'stopping' && state.since === event.since
        ? {
            state: { kind: 'ready', epoch: state.epoch },
            effects: [report(state.epoch, { kind: 'ready' })],
          }
        : stay(state);
  }
}

export interface UpdateHold {
  readonly signal: UpdateHoldSignal;
  request(
    epoch: number,
    request: UpdateHoldRequest,
    reply: (message: AgentHostOutgoing) => void,
  ): void;
  chatsChanged(): void;
  owesWakeUp(brainKey: string): boolean;
  wokeUp(brainKey: string): void;
}

type HeldManager = Pick<AcpThreadManager, 'updateBlockers' | 'stopForUpdate'>;

export interface UpdateHoldDeps {
  readonly managers: () => Iterable<readonly [key: string, manager: HeldManager]>;
  readonly brainOf: (key: string) => AppChat['brain'] | undefined;
  readonly wakeUpFile: string;
  readonly log: Pick<ReturnType<typeof getLogger>, 'warn'>;
  readonly now?: () => number;
}

export function updateWakeUpFile(globalDir: string): string {
  return join(globalDir, 'agent-host', 'after-update.json');
}

function readWakeUps(file: string, log: UpdateHoldDeps['log']): Set<string> {
  let raw: string;
  try {
    raw = readFileSync(file, 'utf8');
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== 'ENOENT')
      log.warn({ err, file }, 'could not read which brains to start after the update');
    return new Set();
  }
  try {
    const keys: unknown = JSON.parse(raw);
    if (Array.isArray(keys)) return new Set(keys.filter((key) => typeof key === 'string'));
  } catch (err) {
    log.warn({ err, file }, 'could not parse which brains to start after the update');
  }
  return new Set();
}

export function createUpdateHold({
  managers,
  brainOf,
  wakeUpFile,
  log,
  now = Date.now,
}: UpdateHoldDeps): UpdateHold {
  let state: HoldState = { kind: 'open', epoch: 0 };
  let reply: (message: AgentHostOutgoing) => void = () => {};
  let changeDue = false;
  const holdListeners = new Set<() => void>();
  const releaseListeners = new Set<() => void>();
  const wakeUps = readWakeUps(wakeUpFile, log);
  let wakeUpWrites = Promise.resolve();

  const saveWakeUps = (): Promise<void> => {
    const keys = [...wakeUps];
    wakeUpWrites = wakeUpWrites.then(async () => {
      try {
        if (keys.length === 0) await rm(wakeUpFile, { force: true });
        else {
          const dir = dirname(wakeUpFile);
          await mkdir(dir, { recursive: true, mode: cloudStateDirectoryMode(dir) });
          await atomicWriteFile(wakeUpFile, JSON.stringify(keys));
        }
      } catch (err) {
        log.warn(
          { err, file: wakeUpFile },
          'could not save which brains to start after the update',
        );
      }
    });
    return wakeUpWrites;
  };

  const blockingChats = (): UpdateBlockingChat[] =>
    [...managers()].flatMap(([key, manager]) => {
      const brain = brainOf(key);
      if (brain === undefined) return [];
      return manager
        .updateBlockers()
        .map(({ threadId, title, why }) => ({ threadId, brain, title, why }));
    });

  async function settle(since: number, stopBy: number): Promise<void> {
    const held = [...managers()];
    const stopped = await Promise.allSettled(
      held.map(([, manager]) => manager.stopForUpdate(stopBy)),
    );
    for (const [i, result] of stopped.entries()) {
      if (result.status === 'rejected')
        log.warn(
          { err: result.reason, brainKey: held[i]?.[0] },
          'chats could not be stopped and saved for the update',
        );
    }
    for (const [key] of held) wakeUps.add(key);
    await saveWakeUps();
    if (stopped.every((result) => result.status === 'fulfilled')) {
      dispatch({ kind: 'settled', since });
    }
  }

  function dispatch(event: HoldEvent): void {
    const wasOpen = state.kind === 'open';
    const step = stepHold(state, event);
    state = step.state;
    if (wasOpen && state.kind !== 'open') {
      for (const listener of holdListeners) listener();
    }
    for (const effect of step.effects) {
      switch (effect.kind) {
        case 'report':
          reply({ type: 'update-hold', epoch: effect.epoch, hold: effect.hold });
          break;
        case 'settle':
          void settle(effect.since, effect.stopBy);
          break;
        case 'release':
          for (const listener of releaseListeners) listener();
          break;
      }
    }
  }

  return {
    signal: {
      get holding() {
        return state.kind !== 'open';
      },
      onHold(listener) {
        holdListeners.add(listener);
        return () => holdListeners.delete(listener);
      },
      onRelease(listener) {
        releaseListeners.add(listener);
        return () => releaseListeners.delete(listener);
      },
    },
    request(epoch, request, to) {
      reply = to;
      dispatch({ kind: 'request', epoch, request, now: now(), chats: blockingChats() });
    },
    chatsChanged() {
      if (state.kind !== 'waiting' || changeDue) return;
      changeDue = true;
      queueMicrotask(() => {
        changeDue = false;
        dispatch({ kind: 'chats-changed', now: now(), chats: blockingChats() });
      });
    },
    owesWakeUp(brainKey) {
      return wakeUps.has(brainKey);
    },
    wokeUp(brainKey) {
      if (state.kind === 'open' && wakeUps.delete(brainKey)) void saveWakeUps();
    },
  };
}
