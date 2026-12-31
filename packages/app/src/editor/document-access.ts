import type { HocuspocusProvider } from '@hocuspocus/provider';
import type { Editor } from '@tiptap/core';
import { createContext, use, useSyncExternalStore } from 'react';
import { useFileAccess } from '@/cloud-web/file-access';
import {
  appUpdateRequiredForShownBrain,
  useAppUpdateRequiredForShownBrain,
} from '@/lib/app-update-required';
import {
  accessWithoutHold,
  type BrainAccess,
  classifyDocumentEditAccess,
  type DocumentEditAccess,
  editsNow,
  fileViewAccess,
  getBrowserBrainEditAccess,
  subscribeBrowserBrain,
  type WriteHeldPhase,
} from '@/lib/brain-capabilities';
import {
  type BrainOpenState,
  getBrainOpenState,
  subscribeBrainOpenState,
} from '@/lib/brain-open-store';
import { registerBrainScopeReset } from '@/lib/brain-scope';
import {
  accountSessionEndedForShownBrain,
  useAccountSessionEndedForShownBrain,
} from '@/lib/brain-session-ended';
import { isReadOnlyDocumentProvider } from './read-only-document';

let moving = false;
const moveListeners = new Set<() => void>();
const isMoving = () => moving;
function subscribeMove(listener: () => void) {
  moveListeners.add(listener);
  return () => {
    moveListeners.delete(listener);
  };
}

export function holdDocumentEditsForMove(hold: boolean) {
  moving = hold;
  for (const listener of moveListeners) listener();
}

registerBrainScopeReset(() => holdDocumentEditsForMove(false));

export interface DocumentAccess extends BrainAccess {
  readonly writeHold: WriteHeldPhase | null;
}

function brainOpenPhase(): BrainOpenState['phase'] {
  return getBrainOpenState().phase;
}

function documentEditAccess(provider: HocuspocusProvider): DocumentEditAccess {
  return classifyDocumentEditAccess({
    brain: getBrowserBrainEditAccess(),
    file: isReadOnlyDocumentProvider(provider) ? fileViewAccess(undefined) : null,
    sessionEnded: accountSessionEndedForShownBrain(),
    updateRequired: appUpdateRequiredForShownBrain(),
    phase: brainOpenPhase(),
  });
}

export function canEditDocument(provider: HocuspocusProvider): boolean {
  return editsNow(documentEditAccess(provider));
}

export function pageTakesLocalChange(provider: HocuspocusProvider): boolean {
  return !moving && canEditDocument(provider);
}

export function hasDocumentEditAccess(provider: HocuspocusProvider): boolean {
  return accessWithoutHold(documentEditAccess(provider)).canEdit;
}

function documentAccessOf(access: DocumentEditAccess, hasProvider: boolean): DocumentAccess {
  const { canEdit, canComment } = accessWithoutHold(access);
  if (access.kind !== 'write-held') return { canEdit, canComment, writeHold: null };
  return { canEdit: !hasProvider && canEdit, canComment, writeHold: access.phase };
}

export const DocumentEditsContext = createContext<boolean | null>(null);

export function useEditorTakesEdits(editor: Editor | undefined): boolean {
  const documentTakesEdits = use(DocumentEditsContext);
  return editor !== undefined && (documentTakesEdits ?? editor.isEditable);
}

export function useDocumentAccessRefusesEdits(): boolean {
  return use(DocumentEditsContext) === false;
}

export function useDocumentAccess(provider?: HocuspocusProvider): DocumentAccess {
  const brain = useSyncExternalStore(
    subscribeBrowserBrain,
    getBrowserBrainEditAccess,
    getBrowserBrainEditAccess,
  );
  const sessionEnded = useAccountSessionEndedForShownBrain();
  const updateRequired = useAppUpdateRequiredForShownBrain();
  const phase = useSyncExternalStore(subscribeBrainOpenState, brainOpenPhase, brainOpenPhase);
  const held = useSyncExternalStore(subscribeMove, isMoving, isMoving);
  const fileAccess = useFileAccess();
  const file =
    fileAccess !== null
      ? fileViewAccess(fileAccess.capabilities)
      : provider !== undefined && isReadOnlyDocumentProvider(provider)
        ? fileViewAccess(undefined)
        : null;
  if (held) return { canEdit: false, canComment: false, writeHold: null };
  return documentAccessOf(
    classifyDocumentEditAccess({ brain, file, sessionEnded, updateRequired, phase }),
    provider !== undefined,
  );
}
