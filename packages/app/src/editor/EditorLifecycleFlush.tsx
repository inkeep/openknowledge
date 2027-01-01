import { useEffect } from 'react';
import { subscribeEditingResumed } from '@/lib/brain-open-store';
import { registerBrainSessionRecovery } from '@/lib/brain-session-ended';
import { installCollaborationLifecycle } from '@/lib/install-collaboration-lifecycle';
import { saveOpenFields } from '@/lib/on-page-left';
import { saveOpenLabels } from './components/focused-diagram-edit';
import { useDocumentContext } from './DocumentContext';
import { installEditorLifecycleFlush } from './install-editor-lifecycle-flush';
import { refreshDocumentsFromDisk } from './refresh-documents-from-disk';

export function EditorLifecycleFlush(): null {
  const { providerPool: pool } = useDocumentContext();

  useEffect(
    () =>
      installCollaborationLifecycle({
        beforeSuspend: () => {
          saveOpenLabels(document);
          saveOpenFields();
        },
      }),
    [],
  );

  useEffect(() => {
    if (pool === null) return;
    return registerBrainSessionRecovery({
      save: (unsent, homeDeparture) =>
        unsent === 'refused' ? pool.keepRefusedEdits() : pool.prepareForNavigation(homeDeparture),
      resume: () => pool.resumeAccountSession(),
      unfinishedSteps: () => pool.navigationSaveSteps.list(),
    });
  }, [pool]);

  useEffect(() => {
    if (pool === null) return;
    return subscribeEditingResumed(() => pool.resyncAll());
  }, [pool]);

  useEffect(() => {
    if (pool === null) return;
    return installEditorLifecycleFlush({
      onHide: () => {
        saveOpenFields();
        pool.flushOnHide();
      },
      onVisible: () => pool.resyncOnVisible(),
      onResume: () => {
        void refreshDocumentsFromDisk(pool.openPaths());
      },
    });
  }, [pool]);

  return null;
}
