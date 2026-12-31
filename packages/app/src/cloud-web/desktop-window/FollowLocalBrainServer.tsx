import { brainKey, type DeviceBrainId } from '@inkeep/openknowledge-core/names';
import { HOLD_TYPING_FOR_MOVE } from '@inkeep/openknowledge-core/shell-bridge';
import { useEffectEvent, useLayoutEffect } from 'react';
import { flushSync } from 'react-dom';
import { useDocumentContext } from '@/editor/DocumentContext';
import { holdDocumentEditsForMove } from '@/editor/document-access';
import { holdShownLocalBrainServer } from '@/lib/brain-scope';
import { queryClient } from '@/lib/data/query-client';
import { DEVICE_ROOT } from '@/lib/data/query-roots';
import { readAgain } from '@/lib/data/read-again';
import { type SavedWorkResult, waitForSavedWork } from '@/lib/install-stale-tab-reload-prompt';
import { pageEvent } from '@/lib/page-event';
import { followLocalBrainServer } from './follow-local-brain-server';
import type { LocalBrainReopen } from './use-local-brain-open';

const moveToCloud = pageEvent<{
  brainId: DeviceBrainId;
  hold: boolean;
  saved?: Promise<SavedWorkResult>;
}>(HOLD_TYPING_FOR_MOVE);

function saveOpenFieldsAsOnWindowSwitch() {
  document.activeElement?.dispatchEvent(new FocusEvent('focusout', { bubbles: true }));
  window.dispatchEvent(new FocusEvent('blur'));
}

export function FollowLocalBrainServer({
  brainId,
  server,
  reopening,
}: {
  brainId: DeviceBrainId;
  server: string;
  reopening: LocalBrainReopen;
}) {
  const { collaborationSession, providerPool } = useDocumentContext();
  const reopen = useEffectEvent(() => reopening.reopen());
  const moveTo = useEffectEvent((next: string) => reopening.moveTo(next));
  const fail = useEffectEvent((failure: Parameters<LocalBrainReopen['fail']>[0]) =>
    reopening.fail(failure),
  );

  useLayoutEffect(
    () =>
      moveToCloud.subscribe((request) => {
        if (request.brainId !== brainId || providerPool === null) return;
        if (request.hold) flushSync(saveOpenFieldsAsOnWindowSwitch);
        flushSync(() => holdDocumentEditsForMove(request.hold));
        if (request.hold) request.saved = waitForSavedWork(providerPool, 10_000);
      }),
    [brainId, providerPool],
  );

  useLayoutEffect(() => {
    if (collaborationSession === null || providerPool === null) return;
    return followLocalBrainServer(collaborationSession, providerPool, {
      server,
      reopen: () => reopen(),
      holdRequests: holdShownLocalBrainServer,
      readAgain: () =>
        void readAgain(queryClient, {
          queryKey: [DEVICE_ROOT, brainKey({ host: 'device', brainId })],
        }),
      moveTo: (next) => moveTo(next),
      fail: (failure) => fail(failure),
    });
  }, [brainId, collaborationSession, providerPool, server]);

  return null;
}
