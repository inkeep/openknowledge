import type { DeviceBrainId } from '@inkeep/openknowledge-core/names';
import {
  type BrainOpenAnswer,
  type BrainOpenFailure,
  MOVE_TO_CLOUD_ENDED,
} from '@inkeep/openknowledge-core/shell-bridge';
import {
  createContext,
  useEffect,
  useEffectEvent,
  useLayoutEffect,
  useReducer,
  useRef,
  useState,
} from 'react';
import { registerMoveFailureArrival } from '@/components/cloud/move-failure-arrival';
import { getBrainScope, getBrainScopeSignal, switchBrainScope } from '@/lib/brain-scope';
import { pageEvent } from '@/lib/page-event';
import { noteArrivalInPlace } from '../brain-switch';
import { localBrainPath } from '../this-computer-paths';
import {
  LOCAL_BRAIN_OPENING,
  type LocalBrainOpenState,
  transitionLocalBrainOpen,
} from './local-brain-open-state';
import { landingBridge, localBrainsBridge, newWaiterId } from './window-bridge';

type ReopenDecision = 'resume' | 'deleted';
export type ReleaseReopen = (result: ReopenDecision) => void;
type HoldReopen = () => ReleaseReopen;
export const LocalBrainDeletionHold = createContext<HoldReopen | null>(null);
const moveToCloudEnded = pageEvent<{ brainId: DeviceBrainId }>(MOVE_TO_CLOUD_ENDED);

interface OpenAttempt {
  readonly resetScope: boolean;
  readonly stopHolder: boolean;
}

type ServerSwitch =
  | { readonly kind: 'server'; readonly server: string }
  | { readonly kind: 'failure'; readonly failure: BrainOpenFailure };

export interface LocalBrainReopen {
  reopen(): Promise<BrainOpenAnswer>;
  moveTo(server: string): void;
  fail(failure: BrainOpenFailure): void;
}

export interface LocalBrainOpen {
  readonly state: LocalBrainOpenState;
  readonly reopening: LocalBrainReopen;
  readonly holdReopen: HoldReopen;
  deletionHeld(): boolean;
  recordMoveStart(attemptId: string): void;
  tryAgain(stopHolder?: boolean): void;
  cancel(): void;
}

export function useLocalBrainOpen(
  brainId: DeviceBrainId,
  enter: (server: string) => void,
): LocalBrainOpen {
  const [opened, dispatch] = useReducer(transitionLocalBrainOpen, LOCAL_BRAIN_OPENING);
  const [acceptedAttemptId, recordMoveStart] = useState<string | null>(null);
  const [attempt, setAttempt] = useState<OpenAttempt>({ resetScope: false, stopHolder: false });
  const [switching, setSwitching] = useState<ServerSwitch | null>(null);
  const [moveEnded, setMoveEnded] = useState(false);
  const waiting = useRef<string | null>(null);
  const deletionHold = useRef<Promise<ReopenDecision> | null>(null);
  const reopens = useRef(new Set<string>());
  const enterReady = useEffectEvent((server: string) => {
    const pageShown =
      opened.kind === 'importing' || (opened.kind === 'opening' && opened.retryingAfter !== null);
    if (pageShown) noteArrivalInPlace(localBrainPath(brainId));
    enter(server);
  });

  function tryAgain(stopHolder = false, resetScope = false) {
    dispatch({ kind: 'retried' });
    setAttempt({ stopHolder, resetScope });
  }

  useLayoutEffect(() => {
    if (
      acceptedAttemptId === null ||
      switching !== null ||
      opened.kind !== 'failed' ||
      opened.failure.kind !== 'moved-to-cloud' ||
      opened.failure.conversion.state !== 'converting'
    )
      return;
    const { projectUrl } = opened.failure.conversion;
    return registerMoveFailureArrival({
      attemptId: acceptedAttemptId,
      projectUrl,
      showMoved: () =>
        dispatch({
          kind: 'answered',
          answer: {
            kind: 'failed',
            failure: { kind: 'moved-to-cloud', conversion: { state: 'converted', projectUrl } },
          },
        }),
    });
  }, [acceptedAttemptId, opened, switching]);

  useEffect(
    () =>
      moveToCloudEnded.subscribe((move) => {
        if (move.brainId === brainId) setMoveEnded(true);
      }),
    [brainId],
  );

  const askAgainAfterMove = useEffectEvent(() => {
    setMoveEnded(false);
    tryAgain();
  });

  useEffect(() => {
    const saysItMoves =
      opened.kind === 'failed' &&
      opened.failure.kind === 'moved-to-cloud' &&
      opened.failure.conversion.state === 'converting';
    if (moveEnded && saysItMoves) askAgainAfterMove();
  }, [moveEnded, opened]);

  const recoverAfterMove = useEffectEvent(() => {
    tryAgain(false, opened.kind === 'ready');
  });

  useEffect(() => {
    if (attempt.resetScope) switchBrainScope(getBrainScope());
    const localBrains = localBrainsBridge();
    const waiterId = newWaiterId();
    waiting.current = waiterId;
    const live = () => waiting.current === waiterId;
    const stopEvents = localBrains.onOpenEvent((event) => {
      if (event.waiterId === waiterId && event.kind === 'progress' && live())
        dispatch({ kind: 'progress', progress: event.progress });
    });
    const leave = () => {
      if (!live()) return;
      waiting.current = null;
      void localBrains.leave({ waiterId });
    };
    const stopTargets = landingBridge().onTarget(({ target }) => {
      if (
        target.kind === 'brain' &&
        target.reopenAfterMove &&
        target.brain.host === 'device' &&
        target.brain.brainId === brainId
      ) {
        leave();
        recoverAfterMove();
      }
    });
    localBrains
      .open(attempt.stopHolder ? { waiterId, brainId, stopHolder: true } : { waiterId, brainId })
      .then(
        (answer) => {
          if (!live()) return;
          waiting.current = null;
          stopEvents();
          if (answer.kind === 'ready') enterReady(answer.origin);
          dispatch({ kind: 'answered', answer });
        },
        (error: unknown) => {
          if (!live()) return;
          waiting.current = null;
          stopEvents();
          console.warn('[local-brain-open] the open request failed', error);
          dispatch({
            kind: 'answered',
            answer: { kind: 'failed', failure: { kind: 'cannot-open', message: null } },
          });
        },
      );
    return () => {
      stopTargets();
      stopEvents();
      leave();
    };
  }, [brainId, attempt]);

  useEffect(() => {
    if (switching === null) return;
    // precedent #project-scope-as-one-unit: this effect runs after the old project's cleanups and before the new one mounts.
    switchBrainScope(getBrainScope());
    if (switching.kind === 'server') {
      enterReady(switching.server);
      dispatch({ kind: 'answered', answer: { kind: 'ready', origin: switching.server } });
    } else {
      dispatch({ kind: 'answered', answer: { kind: 'failed', failure: switching.failure } });
    }
    setSwitching(null);
  }, [switching]);

  useEffect(() => {
    const pending = reopens.current;
    return () => {
      for (const waiterId of pending) void localBrainsBridge().leave({ waiterId });
      pending.clear();
    };
  }, []);

  return {
    state: switching === null ? opened : LOCAL_BRAIN_OPENING,
    recordMoveStart,
    deletionHeld: () => deletionHold.current !== null,
    holdReopen: () => {
      const { promise, resolve } = Promise.withResolvers<ReopenDecision>();
      deletionHold.current = promise;
      return (result) => {
        if (result === 'resume' && deletionHold.current === promise) deletionHold.current = null;
        resolve(result);
      };
    },
    reopening: {
      reopen: async () => {
        if (deletionHold.current !== null) {
          const scope = getBrainScopeSignal();
          const result = await deletionHold.current;
          if (scope.aborted || result === 'deleted') return { kind: 'stopped-waiting' };
        }
        const waiterId = newWaiterId();
        reopens.current.add(waiterId);
        const settled = () => {
          reopens.current.delete(waiterId);
        };
        const asked = localBrainsBridge().open({ waiterId, brainId });
        asked.then(settled, settled);
        return asked;
      },
      moveTo: (server) => setSwitching({ kind: 'server', server }),
      fail: (failure) => setSwitching({ kind: 'failure', failure }),
    },
    tryAgain,
    cancel: () => {
      const waiterId = waiting.current;
      if (waiterId === null) return;
      waiting.current = null;
      void localBrainsBridge().cancel({ waiterId });
    },
  };
}
