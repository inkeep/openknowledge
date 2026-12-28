import { type DocumentPath, storedDocumentPath } from '@inkeep/openknowledge-core/document-path';
import { fileRouteOfName } from '@inkeep/openknowledge-core/route-admit';
import type { MessageDescriptor } from '@lingui/core';
import { msg, t } from '@lingui/core/macro';
import type { ReactElement } from 'react';
import { notePageCreatedHere } from '@/editor/pages-created-here';
import { connectBrainApi } from '@/lib/brain-api-support';
import type { Refusal } from '@/lib/brain-call-failure';
import { type CreatedPage, createPage } from '@/lib/brain-files';
import { getBrainScopeGeneration } from '@/lib/brain-scope';
import { brainSetupUnavailableCopy } from '@/lib/cloud-connection-copy';
import { emitDocumentsChanged } from '@/lib/documents-events';
import {
  type FileChangeFailure,
  type FileChangeOutcome,
  sendKeyedFileChange,
} from '@/lib/keyed-file-change';
import { KEYED_FILE_CHANGE_TIMING } from '@/lib/keyed-file-change-timing';
import { messageText, namedMessage } from '@/lib/named-message';
import { appliedBeforeFailing } from '@/lib/parse-api-error';
import {
  claimPendingBrainPage,
  type PendingPageName,
  pendingPageDestination,
} from '@/lib/pending-brain-pages';
import { presentedPendingBrain } from '@/lib/pending-brain-presentation';
import { noteFileCreated } from '@/lib/proactive-cards-store';
import type { BrainRequestScope } from '@/lib/public-api-client';
import { thrownWriteMayHaveApplied } from '@/lib/public-api-failure';
import { recheckStorageLimit, storageLimitRefusing } from '@/lib/workspace-storage-refusal';

export type CreatePageError =
  | {
      kind: 'http';
      status: number;
      title?: string;
      noticeTitle?: ReactElement;
      brainOpenFailed?: true;
      outOfStorage?: true;
      nameTaken?: true;
      retryAfterMs?: number;
    }
  | { kind: 'unconfirmed'; committed?: true; documentId?: string }
  | { kind: 'network'; notSent?: true };

type PendingPageRefusal = {
  kind: 'http';
  status: number;
  title: string;
  noticeTitle?: ReactElement;
};

export type CreatePageResult =
  | { ok: true; path: DocumentPath; documentId?: string }
  | { ok: false; error: CreatePageError };

export function pendingPageRefusal(
  path: string,
  reason: Extract<PendingPageName, { kind: 'refused' }>['reason'],
): PendingPageRefusal {
  const namedRefusal = (descriptor: MessageDescriptor): PendingPageRefusal => {
    const message = namedMessage(descriptor, { fileName: path });
    return { kind: 'http', status: 400, title: messageText(message), noticeTitle: message.rich };
  };
  switch (reason) {
    case 'invalid':
      return namedRefusal(msg({ message: "{fileName} can't be used as a file name." }));
    case 'reserved':
      return { kind: 'http', status: 400, title: t`That name is reserved. Choose another.` };
    case 'secret':
      return namedRefusal(
        msg({
          message:
            "{fileName} looks like a credentials file, which a brain doesn't store. Choose another name.",
        }),
      );
    case 'after-setup':
      return { kind: 'http', status: 501, title: brainSetupUnavailableCopy() };
  }
}

export function pendingPageTakenRefusal(
  path: string,
  documentPath: string,
  by: string,
): PendingPageRefusal {
  if (by === documentPath)
    return { kind: 'http', status: 409, title: t`Something with that name already exists.` };
  const message = namedMessage(
    msg({
      message:
        '{fileName} clashes with {clashesWith}, whose name differs only by letter case or accents.',
    }),
    { fileName: path, clashesWith: by },
  );
  return { kind: 'http', status: 409, title: messageText(message), noticeTitle: message.rich };
}

async function createPendingBrainPage(brainId: string, path: string): Promise<CreatePageResult> {
  const name = pendingPageDestination(path);
  if (name.kind === 'refused') return { ok: false, error: pendingPageRefusal(path, name.reason) };
  const { documentPath } = name;
  const claim = await claimPendingBrainPage(brainId, documentPath);
  switch (claim.kind) {
    case 'setup-finished':
      return createPageRequest({ path });
    case 'taken':
      return { ok: false, error: pendingPageTakenRefusal(path, documentPath, claim.by) };
    case 'project-changed':
    case 'unlisted':
      return { ok: false, error: { kind: 'http', status: 409, title: t`Failed to create page` } };
    case 'claimed':
      notePageCreatedHere(documentPath);
      noteFileCreated();
      emitDocumentsChanged(['files']);
      return { ok: true, path: documentPath };
  }
}

export interface CreatePageAttempt {
  readonly callerManagedKey?: string;
  readonly recovering?: boolean;
  readonly signal?: AbortSignal;
  readonly madeDuringSetup?: true;
}

const NAME_TAKEN: ReadonlySet<Refusal['type']> = new Set([
  'document-already-exists',
  'name-collision',
]);

function refusedCreate({
  refusal,
  unconfirmed,
  message,
  retryAfterMs,
}: FileChangeFailure): CreatePageError {
  if (refusal === null) return { kind: 'unconfirmed' };
  if (unconfirmed)
    return appliedBeforeFailing(refusal.data)
      ? { kind: 'unconfirmed', committed: true }
      : { kind: 'unconfirmed' };
  const { status, type } = refusal;
  return {
    kind: 'http',
    status,
    title: message,
    ...(type === 'brain-open-failed' ? { brainOpenFailed: true } : {}),
    ...(type === 'storage-limit-reached' ? { outOfStorage: true } : {}),
    ...(status === 409 && NAME_TAKEN.has(type) ? { nameTaken: true } : {}),
    ...(retryAfterMs !== undefined && (status === 429 || status === 503) ? { retryAfterMs } : {}),
  };
}

export async function createPageRequest(
  { path }: { readonly path: string },
  scope?: BrainRequestScope,
  attempt: CreatePageAttempt = {},
): Promise<CreatePageResult> {
  const pendingBrain = presentedPendingBrain();
  if (pendingBrain !== null) return createPendingBrainPage(pendingBrain, path);
  if (storageLimitRefusing('createDocuments') !== null) {
    recheckStorageLimit();
    return { ok: false, error: { kind: 'http', status: 507, outOfStorage: true } };
  }
  const createStartedInScopeGeneration = getBrainScopeGeneration();

  let sent: FileChangeOutcome<CreatedPage>;
  try {
    sent = await sendKeyedFileChange(
      createPage,
      { path },
      {
        ...(scope === undefined ? {} : { scope }),
        ...(attempt.callerManagedKey === undefined
          ? {}
          : { idempotencyKey: attempt.callerManagedKey }),
        ...(attempt.signal === undefined ? {} : { signal: attempt.signal }),
      },
      attempt.callerManagedKey === undefined
        ? undefined
        : { ...KEYED_FILE_CHANGE_TIMING, retryDelaysMs: [] },
    );
  } catch (err) {
    console.warn('[create-page-request] create failed:', err);
    return {
      ok: false,
      error: thrownWriteMayHaveApplied(err)
        ? { kind: 'network' }
        : { kind: 'network', notSent: true },
    };
  }
  if (!sent.ok) return { ok: false, error: refusedCreate(sent) };

  const documentId = sent.answer.id;
  let createdPath = storedDocumentPath(sent.answer.path);
  if (attempt.recovering) {
    const unconfirmed = {
      ok: false,
      error: { kind: 'unconfirmed', committed: true, documentId },
    } as const;
    try {
      const { api, brainId } = await connectBrainApi('full', scope === undefined ? {} : { scope });
      const current = await api.brains.documents.get(
        { brainId, documentId },
        attempt.signal === undefined ? {} : { signal: attempt.signal },
      );
      if (current.id !== documentId || current.documentType !== 'markdown') return unconfirmed;
      createdPath = storedDocumentPath(current.path);
    } catch (err) {
      console.warn('[create-page-request] created page unreadable:', err);
      return unconfirmed;
    }
  }
  if (
    fileRouteOfName(path) === 'page' &&
    getBrainScopeGeneration() === createStartedInScopeGeneration
  ) {
    notePageCreatedHere(createdPath);
  }
  if (
    attempt.madeDuringSetup !== true &&
    getBrainScopeGeneration() === createStartedInScopeGeneration
  ) {
    noteFileCreated();
  }
  return { ok: true, path: createdPath, documentId };
}
