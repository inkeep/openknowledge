import { UPDATE_STOP_GRACE_MS, UPDATE_STOP_SAVE_ALLOWANCE_MS } from '../shared/agent-host.ts';
import type { OkUpdateWaitingChat } from '../shared/bridge-contract.ts';
import type { UpdateHoldReply, UpdateHoldRequest } from './agents/agent-host.ts';

export const AGENT_HOLD_FIRST_REPORT_MS = 10_000;

export const AGENT_HOLD_STOPPED_MS = UPDATE_STOP_GRACE_MS + UPDATE_STOP_SAVE_ALLOWANCE_MS;

export type QuietOutcome = 'quiet' | 'escalated' | 'cancelled' | 'host-gone';

export type StoppedOutcome = 'stopped' | 'host-gone' | 'timed-out' | 'released';

export type HoldTimer = 'first-report' | 'stop-deadline';

export type HoldState =
  | { readonly kind: 'idle' }
  | { readonly kind: 'waiting'; readonly heard: boolean; readonly stopping: boolean }
  | { readonly kind: 'quiet' }
  | { readonly kind: 'escalated' }
  | { readonly kind: 'stopping'; readonly heard: boolean }
  | { readonly kind: 'stopped' }
  | { readonly kind: 'gone' };

export type HoldEvent =
  | { readonly kind: 'until-quiet' }
  | { readonly kind: 'stopped' }
  | { readonly kind: 'escalate' }
  | { readonly kind: 'cancel' }
  | { readonly kind: 'release' }
  | { readonly kind: 'report'; readonly reply: UpdateHoldReply }
  | { readonly kind: 'timer'; readonly timer: HoldTimer };

export type HoldEffect =
  | { readonly kind: 'send'; readonly request: UpdateHoldRequest }
  | { readonly kind: 'arm'; readonly timer: HoldTimer }
  | { readonly kind: 'disarm'; readonly timer: HoldTimer }
  | { readonly kind: 'waiting'; readonly chats: readonly OkUpdateWaitingChat[] }
  | { readonly kind: 'settle-quiet'; readonly outcome: QuietOutcome }
  | { readonly kind: 'settle-stopped'; readonly outcome: StoppedOutcome }
  | { readonly kind: 'silent'; readonly timer: HoldTimer };

export interface HoldStep {
  readonly state: HoldState;
  readonly effects: readonly HoldEffect[];
}

const IDLE: HoldState = { kind: 'idle' };
const GONE: HoldState = { kind: 'gone' };

const stay = (state: HoldState): HoldStep => ({ state, effects: [] });

const releaseFrom = (state: HoldState): HoldStep => {
  switch (state.kind) {
    case 'idle':
      return stay(state);
    case 'waiting':
      return {
        state: IDLE,
        effects: [
          { kind: 'disarm', timer: 'first-report' },
          ...(state.stopping ? [{ kind: 'disarm', timer: 'stop-deadline' } as const] : []),
          { kind: 'send', request: 'release' },
          { kind: 'settle-quiet', outcome: 'cancelled' },
        ],
      };
    case 'stopping':
      return {
        state: IDLE,
        effects: [
          { kind: 'disarm', timer: 'first-report' },
          { kind: 'disarm', timer: 'stop-deadline' },
          { kind: 'send', request: 'release' },
          { kind: 'settle-stopped', outcome: 'released' },
        ],
      };
    case 'quiet':
    case 'escalated':
    case 'stopped':
    case 'gone':
      return { state: IDLE, effects: [{ kind: 'send', request: 'release' }] };
  }
};

const START_STOPPING: readonly HoldEffect[] = [
  { kind: 'send', request: 'stop' },
  { kind: 'arm', timer: 'first-report' },
  { kind: 'arm', timer: 'stop-deadline' },
];

const onReply = (state: HoldState, reply: UpdateHoldReply): HoldStep => {
  if (state.kind === 'waiting') {
    const heard: readonly HoldEffect[] = state.heard
      ? []
      : [{ kind: 'disarm', timer: 'first-report' }];
    const ending: readonly HoldEffect[] = [
      ...heard,
      ...(state.stopping ? [{ kind: 'disarm', timer: 'stop-deadline' } as const] : []),
    ];
    switch (reply.kind) {
      case 'waiting':
        return {
          state: { ...state, heard: true },
          effects: [...heard, { kind: 'waiting', chats: reply.chats.map(toWaitingChat) }],
        };
      case 'ready':
        return {
          state: { kind: 'quiet' },
          effects: [...ending, { kind: 'settle-quiet', outcome: 'quiet' }],
        };
      case 'host-gone':
        return {
          state: GONE,
          effects: [...ending, { kind: 'settle-quiet', outcome: 'host-gone' }],
        };
      case 'stopping':
        return {
          state: { kind: 'waiting', heard: true, stopping: true },
          effects: state.stopping ? heard : [...heard, { kind: 'arm', timer: 'stop-deadline' }],
        };
      case 'released':
        return { state: { ...state, heard: true }, effects: heard };
    }
  }
  if (state.kind === 'stopping') {
    const ending: readonly HoldEffect[] = [
      ...(state.heard ? [] : [{ kind: 'disarm', timer: 'first-report' } as const]),
      { kind: 'disarm', timer: 'stop-deadline' },
    ];
    switch (reply.kind) {
      case 'ready':
        return {
          state: { kind: 'stopped' },
          effects: [...ending, { kind: 'settle-stopped', outcome: 'stopped' }],
        };
      case 'host-gone':
        return {
          state: GONE,
          effects: [...ending, { kind: 'settle-stopped', outcome: 'host-gone' }],
        };
      case 'waiting':
      case 'stopping':
      case 'released':
        return {
          state: { ...state, heard: true },
          effects: state.heard ? [] : [{ kind: 'disarm', timer: 'first-report' }],
        };
    }
  }
  if (
    reply.kind === 'host-gone' &&
    (state.kind === 'quiet' || state.kind === 'escalated' || state.kind === 'stopped')
  )
    return stay(GONE);
  return stay(state);
};

const onTimer = (state: HoldState, timer: HoldTimer): HoldStep => {
  if (state.kind === 'waiting' && timer === 'first-report' && !state.heard)
    return {
      state: GONE,
      effects: [
        { kind: 'silent', timer },
        { kind: 'settle-quiet', outcome: 'host-gone' },
      ],
    };
  if (state.kind === 'waiting' && timer === 'stop-deadline' && state.stopping)
    return {
      state: GONE,
      effects: [
        { kind: 'silent', timer },
        { kind: 'settle-quiet', outcome: 'host-gone' },
      ],
    };
  if (state.kind !== 'stopping') return stay(state);
  if (timer === 'first-report' && !state.heard)
    return {
      state: GONE,
      effects: [
        { kind: 'silent', timer },
        { kind: 'disarm', timer: 'stop-deadline' },
        { kind: 'settle-stopped', outcome: 'host-gone' },
      ],
    };
  if (timer === 'stop-deadline')
    return {
      state: GONE,
      effects: [
        ...(state.heard ? [] : [{ kind: 'disarm', timer: 'first-report' } as const]),
        { kind: 'silent', timer },
        { kind: 'settle-stopped', outcome: 'timed-out' },
      ],
    };
  return stay(state);
};

export function stepAgentHold(state: HoldState, event: HoldEvent): HoldStep {
  switch (event.kind) {
    case 'until-quiet':
      switch (state.kind) {
        case 'idle':
          return {
            state: { kind: 'waiting', heard: false, stopping: false },
            effects: [
              { kind: 'send', request: 'wait' },
              { kind: 'arm', timer: 'first-report' },
            ],
          };
        case 'waiting':
          return stay(state);
        case 'quiet':
          return { state, effects: [{ kind: 'settle-quiet', outcome: 'quiet' }] };
        case 'escalated':
        case 'stopping':
        case 'stopped':
          return { state, effects: [{ kind: 'settle-quiet', outcome: 'escalated' }] };
        case 'gone':
          return { state, effects: [{ kind: 'settle-quiet', outcome: 'host-gone' }] };
      }
      break;
    case 'escalate':
      if (state.kind !== 'waiting') return stay(state);
      return {
        state: { kind: 'escalated' },
        effects: [
          ...(state.heard ? [] : [{ kind: 'disarm', timer: 'first-report' } as const]),
          ...(state.stopping ? [{ kind: 'disarm', timer: 'stop-deadline' } as const] : []),
          { kind: 'settle-quiet', outcome: 'escalated' },
        ],
      };
    case 'stopped':
      switch (state.kind) {
        case 'idle':
        case 'escalated':
          return {
            state: { kind: 'stopping', heard: false },
            effects: START_STOPPING,
          };
        case 'waiting':
          return {
            state: { kind: 'stopping', heard: false },
            effects: [
              ...(state.heard ? [] : [{ kind: 'disarm', timer: 'first-report' } as const]),
              { kind: 'settle-quiet', outcome: 'escalated' },
              ...START_STOPPING,
            ],
          };
        case 'stopping':
          return stay(state);
        case 'quiet':
        case 'stopped':
          return { state, effects: [{ kind: 'settle-stopped', outcome: 'stopped' }] };
        case 'gone':
          return { state, effects: [{ kind: 'settle-stopped', outcome: 'host-gone' }] };
      }
      break;
    case 'cancel':
      return state.kind === 'waiting' ? releaseFrom(state) : stay(state);
    case 'release':
      return releaseFrom(state);
    case 'report':
      return onReply(state, event.reply);
    case 'timer':
      return onTimer(state, event.timer);
  }
}

function toWaitingChat(chat: Extract<UpdateHoldReply, { kind: 'waiting' }>['chats'][number]) {
  return {
    threadId: chat.threadId,
    brain: chat.brain,
    title: chat.title,
    why: chat.why,
  } satisfies OkUpdateWaitingChat;
}

export interface AgentHold {
  untilQuiet(o: { onWaiting(chats: readonly OkUpdateWaitingChat[]): void }): Promise<QuietOutcome>;
  stopped(): Promise<StoppedOutcome>;
  release(): void;
  escalate(): void;
  cancel(): boolean;
}

export interface AgentHoldDeps {
  readonly host: {
    update(request: UpdateHoldRequest, onReport: (reply: UpdateHoldReply) => void): void;
  };
  readonly defer: (fn: () => void, ms: number) => () => void;
  readonly log: { warn(data: Record<string, unknown>, msg: string): void };
}

const TIMER_MS: Record<HoldTimer, number> = {
  'first-report': AGENT_HOLD_FIRST_REPORT_MS,
  'stop-deadline': AGENT_HOLD_STOPPED_MS,
};

export function createAgentHold({ host, defer, log }: AgentHoldDeps): AgentHold {
  let state: HoldState = IDLE;
  const timers = new Map<HoldTimer, () => void>();
  let quietWaiters: ((outcome: QuietOutcome) => void)[] = [];
  let stoppedWaiters: ((outcome: StoppedOutcome) => void)[] = [];
  let onWaiting: (chats: readonly OkUpdateWaitingChat[]) => void = () => {};

  const dispatch = (event: HoldEvent): void => {
    const step = stepAgentHold(state, event);
    state = step.state;
    for (const effect of step.effects) {
      switch (effect.kind) {
        case 'send':
          host.update(effect.request, (reply) => dispatch({ kind: 'report', reply }));
          break;
        case 'arm':
          timers.get(effect.timer)?.();
          timers.set(
            effect.timer,
            defer(() => {
              timers.delete(effect.timer);
              dispatch({ kind: 'timer', timer: effect.timer });
            }, TIMER_MS[effect.timer]),
          );
          break;
        case 'disarm':
          timers.get(effect.timer)?.();
          timers.delete(effect.timer);
          break;
        case 'waiting':
          onWaiting(effect.chats);
          break;
        case 'settle-quiet': {
          const waiters = quietWaiters;
          quietWaiters = [];
          for (const resolve of waiters) resolve(effect.outcome);
          break;
        }
        case 'settle-stopped': {
          const waiters = stoppedWaiters;
          stoppedWaiters = [];
          for (const resolve of waiters) resolve(effect.outcome);
          break;
        }
        case 'silent':
          log.warn(
            {
              event: 'update-agent-hold.proceeding',
              timer: effect.timer,
              ms: TIMER_MS[effect.timer],
            },
            '[update] the agent host did not answer the update hold in time; relaunching anyway',
          );
          break;
      }
    }
  };

  return {
    untilQuiet(o) {
      onWaiting = o.onWaiting;
      const settled = new Promise<QuietOutcome>((resolve) => quietWaiters.push(resolve));
      dispatch({ kind: 'until-quiet' });
      return settled;
    },
    stopped() {
      const settled = new Promise<StoppedOutcome>((resolve) => stoppedWaiters.push(resolve));
      dispatch({ kind: 'stopped' });
      return settled;
    },
    release() {
      dispatch({ kind: 'release' });
    },
    escalate() {
      dispatch({ kind: 'escalate' });
    },
    cancel() {
      const cancellable = state.kind === 'waiting';
      dispatch({ kind: 'cancel' });
      return cancellable;
    },
  };
}
