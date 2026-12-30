import type { AttachmentPart } from '@inkeep/openknowledge-core/acp/thread-protocol';
import type {
  ChatAttachmentRefusal,
  ChatAttachmentRequest,
} from '@inkeep/openknowledge-core/desktop-bridge';
import { plural } from '@lingui/core/macro';
import { useLingui } from '@lingui/react/macro';
import { useEffect, useEffectEvent, useRef, useState } from 'react';
import { attachmentChannelOf } from '@/lib/acp/chat-places';
import {
  type AttachmentRefusal,
  type AttachmentSurface,
  attachmentBudgetKb,
  describeAttachmentRefusals,
  describeImageError,
  embeddedAttachmentBytes,
  fileToAttachment,
  isAttachmentRefusal,
  logAttachmentRejection,
  MAX_TOTAL_ATTACHMENT_BYTES,
  rejectedPart,
  totalEmbeddedAttachmentBytes,
} from '@/lib/acp/image-attachment';
import { attachmentsUnpreparedCopy } from '@/lib/acp/launch-agent-thread';
import { FolderUnavailableError, type NewChatDraft } from '@/lib/acp/new-chat-draft';
import { stagedCopyPath, unsentFilesOwner } from '@/lib/acp/restage-attachments';
import { attachmentSourceRoot } from '@/lib/acp/thread-attachment-paths';
import { useAgentThreadClient } from '@/lib/acp/thread-client';
import { cloudBrainOf } from '@/lib/brain-capabilities';
import { useShownBrain } from '@/lib/brain-scope';
import { toast } from '@/lib/toast';

function isAbsolutePath(path: string, separator: '/' | '\\'): boolean {
  if (separator === '/') return path.startsWith('/');
  return path.startsWith('/') || /^[A-Za-z]:[\\/]/.test(path) || path.startsWith('\\\\');
}

type StagingFailure = 'protected' | 'source-unresponsive' | 'read-failed' | 'stage-failed';

const STAGING_FAILURE_OF_REFUSAL = {
  'invalid-request': 'stage-failed',
  cancelled: 'stage-failed',
  'storage-failed': 'stage-failed',
  'unsafe-path': 'stage-failed',
  'not-allowed': 'stage-failed',
  unreadable: 'read-failed',
  unresponsive: 'source-unresponsive',
  protected: 'protected',
} as const satisfies Record<ChatAttachmentRefusal, StagingFailure>;

const EXPECTED_STAGING_FAILURES = {
  protected: true,
  'source-unresponsive': true,
  'read-failed': false,
  'stage-failed': false,
} as const satisfies Record<StagingFailure, boolean>;

const DRAFT_UNTOUCHED_BY_FAILURE = {
  protected: true,
  'source-unresponsive': true,
  'read-failed': false,
  'stage-failed': false,
} as const satisfies Record<StagingFailure, boolean>;

class AttachmentStagingRefusal extends Error {
  readonly failure: StagingFailure;
  constructor(failure: StagingFailure) {
    super(failure);
    this.failure = failure;
  }
}

function stagingFailureOf(error: unknown): StagingFailure {
  return error instanceof AttachmentStagingRefusal ? error.failure : 'read-failed';
}

function logStagingFailure(kind: StagingFailure): void {
  if (EXPECTED_STAGING_FAILURES[kind])
    console.warn('[acp-attachment] preparation refused', { kind });
  else console.error('[acp-attachment] preparation failed', { kind });
}

async function readStagedBytes(file: File): Promise<Uint8Array> {
  const buffer = await file.arrayBuffer().catch((error: unknown) => {
    if (
      (error instanceof DOMException || error instanceof Error) &&
      (error.name === 'NotReadableError' ||
        error.name === 'NotFoundError' ||
        error.name === 'SecurityError' ||
        error.name === 'AbortError')
    )
      throw new AttachmentStagingRefusal('read-failed');
    throw error;
  });
  return new Uint8Array(buffer);
}

export type UseComposerAttachmentsOptions = {
  readonly absPathOf?: (file: File) => string | null;
  readonly workspaceContentDir?: string;
  readonly pathSeparator?: '/' | '\\';
  readonly onError: (message: string, phase?: 'preparation') => void;
  readonly surface?: AttachmentSurface;
  readonly keptElsewhere?: (file: File) => boolean;
  readonly newChatFolder?: Pick<NewChatDraft, 'composerFolder' | 'release'>;
} & (
  | { readonly threadId?: undefined; readonly threadDraftId?: undefined }
  | { readonly threadId: string; readonly threadDraftId?: string }
);

interface ComposerPendingUpload {
  readonly id: string;
  readonly name: string;
  readonly mimeType: string;
}

export type RefusedComposerAttachment = {
  readonly id: string;
  readonly name: string;
  readonly reason: string;
};

export interface DraftImages {
  readonly folder: string | undefined;
  readonly displaced: ReadonlyMap<AttachmentPart, AttachmentPart>;
}

export interface ComposerAttachments {
  readonly refusedAttachments: readonly RefusedComposerAttachment[];
  readonly removeRefused: (id: string) => void;
  readonly fileOfRefused: (id: string) => File | undefined;
  readonly prepareToSend: (
    selected?: readonly AttachmentPart[],
  ) => Promise<readonly AttachmentPart[] | null>;
  readonly folderReading: () => Promise<void> | null;
  readonly stillSelectedOf: (selected: readonly AttachmentPart[]) => readonly AttachmentPart[];
  readonly selectionOf: (part: AttachmentPart) => AttachmentPart;
  readonly prepareSubmission: (selected?: readonly AttachmentPart[]) => Promise<{
    readonly attachments: readonly AttachmentPart[];
    readonly attachmentDraftId: string | undefined;
  } | null>;
  readonly clearSent: (submitted?: readonly AttachmentPart[]) => void;
  readonly pendingAttachments: readonly AttachmentPart[];
  readonly pendingUploads: readonly ComposerPendingUpload[];
  readonly ingestFiles: (files: readonly File[], signal?: AbortSignal) => Promise<void>;
  readonly removeAt: (index: number) => void;
  readonly clear: () => void;
  readonly takeDraftId: () => string | undefined;
  readonly getRefused: () => readonly RefusedComposerAttachment[];
  readonly appendParts: (
    parts: readonly AttachmentPart[],
    images?: DraftImages,
    refused?: readonly RefusedComposerAttachment[],
  ) => void;
  readonly draftImages: () => DraftImages;
  readonly getAttachments: () => readonly AttachmentPart[];
  readonly filesLost: (parts: readonly AttachmentPart[]) => boolean;
  readonly filesOf: (parts: readonly AttachmentPart[]) => readonly File[];
}

function restoreDisplacedImages(
  parts: readonly AttachmentPart[],
  displaced: WeakMap<AttachmentPart, AttachmentPart>,
  currentFolder: string | undefined,
): readonly AttachmentPart[] {
  let available = MAX_TOTAL_ATTACHMENT_BYTES - totalEmbeddedAttachmentBytes(parts);
  let restored: AttachmentPart[] | undefined;
  for (const restoringStale of [false, true]) {
    for (const [index, part] of parts.entries()) {
      const image = displaced.get(part);
      if (!image) continue;
      const root = attachmentSourceRoot(image);
      const stale = root !== undefined && root !== currentFolder;
      if (stale !== restoringStale) continue;
      const bytes = embeddedAttachmentBytes(image);
      if (bytes > available) continue;
      available -= bytes;
      if (restored === undefined) restored = [...parts];
      restored[index] = image;
    }
  }
  return restored ?? parts;
}

export function useComposerAttachments(
  options: UseComposerAttachmentsOptions,
): ComposerAttachments {
  const { t } = useLingui();
  const threadClient = useAgentThreadClient();
  const ownBrain = useShownBrain();
  const [pendingAttachments, setPendingAttachments] = useState<readonly AttachmentPart[]>([]);
  const [pendingUploads, setPendingUploads] = useState<readonly ComposerPendingUpload[]>([]);
  const [refusedAttachments, setRefusedAttachments] = useState<
    readonly RefusedComposerAttachment[]
  >([]);
  const refusedRef = useRef<readonly RefusedComposerAttachment[]>(refusedAttachments);
  const setRefused = (
    next: (previous: readonly RefusedComposerAttachment[]) => readonly RefusedComposerAttachment[],
  ): void => {
    refusedRef.current = next(refusedRef.current);
    setRefusedAttachments(refusedRef.current);
  };
  const attachmentsRef = useRef<readonly AttachmentPart[]>(pendingAttachments);
  const generationRef = useRef(0);
  const currentCloudFolder = useRef<string | undefined>(undefined);
  const imageProject = pendingAttachments.some(
    (part) => part.kind === 'path' && part.attachmentKind === 'image',
  )
    ? cloudBrainOf(ownBrain)?.projectUrl
    : undefined;
  const draftRef = useRef<Promise<string> | null>(null);
  const draftIdRef = useRef<string | undefined>(undefined);
  const transferredRef = useRef(false);
  const checkingBeforeSend = useRef(false);
  const boxClosed = useRef(false);
  const stagedFiles = useRef(new WeakMap<AttachmentPart, File>());
  const displacedImages = useRef(new WeakMap<AttachmentPart, AttachmentPart>());
  const selections = useRef(new WeakMap<AttachmentPart, AttachmentPart>());
  const selectionOf = (part: AttachmentPart) => selections.current.get(part) ?? part;
  const stillSelected = (part: AttachmentPart) =>
    attachmentsRef.current.some((current) => selectionOf(current) === selectionOf(part));
  const sourceFiles = useRef(new WeakMap<AttachmentPart, File>());
  const refusedFiles = useRef(new Map<string, File>());
  const activePreparations = useRef(0);
  const preparedDraftId = useRef<{ readonly id: string | undefined } | null>(null);
  const stagedPaths = useRef(new WeakMap<Promise<string>, Set<string>>());
  const unverifiedDrafts = useRef(new WeakSet<Promise<string>>());
  const stagingWrites = useRef(new WeakMap<Promise<string>, number>());

  const releaseNewChatDraft = (draftId: string | undefined, sent: boolean): boolean =>
    draftId !== undefined && options.newChatFolder?.release(draftId, sent) === true;

  const discardDraft = (threadId: string | undefined): void => {
    const draft = draftRef.current;
    const bridge = attachmentChannelOf(threadClient);
    if (
      threadId === undefined &&
      draft !== null &&
      bridge !== undefined &&
      !transferredRef.current
    ) {
      void draft
        .then(async (draftId) => {
          if (releaseNewChatDraft(draftId, false)) return;
          await bridge.dispatch({ kind: 'discard', draftId });
        })
        .catch(() => {
          console.warn('[chat-attachments] discard unavailable');
        });
    }
    draftRef.current = null;
    draftIdRef.current = undefined;
    transferredRef.current = false;
    stagedFiles.current = new WeakMap();
    preparedDraftId.current = null;
  };

  const ownerRef = useRef(options.threadId);
  const discardAtEffectBoundary = useEffectEvent(discardDraft);
  const releaseAtUnmount = useEffectEvent(() => {
    const draft = draftRef.current;
    if (draft === null || transferredRef.current || options.threadId !== undefined) return;
    if (checkingBeforeSend.current) return;
    void draft.then((draftId) => releaseNewChatDraft(draftId, false)).catch(() => {});
  });

  useEffect(() => {
    boxClosed.current = false;
    return () => {
      boxClosed.current = true;
      releaseAtUnmount();
    };
  }, []);

  useEffect(() => {
    const threadId = options.threadId;
    if (ownerRef.current !== threadId) {
      generationRef.current += 1;
      discardAtEffectBoundary(ownerRef.current);
      ownerRef.current = threadId;
      attachmentsRef.current = [];
      setPendingAttachments([]);
      setPendingUploads([]);
      refusedFiles.current.clear();
      refusedRef.current = [];
      setRefusedAttachments([]);
    }
  }, [options.threadId]);

  const createFolder = async (
    request: Extract<ChatAttachmentRequest, { kind: 'create' }>,
  ): Promise<string> => {
    const bridge = attachmentChannelOf(threadClient);
    if (bridge === undefined) throw new Error('staging-unavailable');
    const result = await bridge.dispatch(request);
    if (!result.ok) throw new AttachmentStagingRefusal(STAGING_FAILURE_OF_REFUSAL[result.reason]);
    if (result.kind !== 'create') throw new AttachmentStagingRefusal('stage-failed');
    return result.draftId;
  };

  const createDraft = (): Promise<string> =>
    createFolder(
      options.threadId === undefined
        ? { kind: 'create' }
        : {
            kind: 'create',
            threadId: options.threadId,
            ...(options.threadDraftId === undefined ? {} : { draftId: options.threadDraftId }),
          },
    );

  const stagingFailureReason = (kind: StagingFailure, fileName: string): string => {
    switch (kind) {
      case 'protected':
        return t`${fileName} looks like a credentials file, so it wasn't attached.`;
      case 'source-unresponsive':
        return t`${fileName} couldn't be reached, so it wasn't attached. Try adding it again.`;
      case 'stage-failed':
        return t`Couldn't save a copy of ${fileName} to attach it.`;
      case 'read-failed':
        return t`Couldn't read ${fileName}.`;
    }
  };

  const describeStagingFailure = (
    error: unknown,
    fileName: string,
  ): { readonly kind: StagingFailure; readonly reason: string } => {
    const kind = stagingFailureOf(error);
    return { kind, reason: stagingFailureReason(kind, fileName) };
  };

  const stage = async (
    request: Extract<ChatAttachmentRequest, { kind: 'stage' | 'stage-path' }>,
  ): Promise<string> => {
    const bridge = attachmentChannelOf(threadClient);
    if (bridge === undefined) throw new Error('staging-unavailable');
    const result = await bridge.dispatch(request);
    if (!result.ok) throw new AttachmentStagingRefusal(STAGING_FAILURE_OF_REFUSAL[result.reason]);
    if (result.kind !== 'stage') throw new AttachmentStagingRefusal('stage-failed');
    return result.path;
  };

  const stageInDraft = async (file: File, draft: Promise<string>): Promise<string> => {
    const draftId = await draft;
    const source = options.absPathOf?.(file);
    return stage(
      source
        ? { kind: 'stage-path', draftId, path: source }
        : {
            kind: 'stage',
            draftId,
            name: file.name || 'attachment',
            bytes: await readStagedBytes(file),
          },
    );
  };

  const stagePath = async (
    file: File,
  ): Promise<{ readonly path: string; readonly staged: boolean }> => {
    if (transferredRef.current && options.threadId === undefined) {
      draftRef.current = null;
      draftIdRef.current = undefined;
      transferredRef.current = false;
    }
    if (draftRef.current === null) {
      const generation = generationRef.current;
      const { newChatFolder } = options;
      const made =
        options.threadId !== undefined
          ? createFolder({ kind: 'create', threadId: unsentFilesOwner(options.threadId) })
          : newChatFolder === undefined
            ? createDraft()
            : newChatFolder.composerFolder().catch((error: unknown) => {
                throw new AttachmentStagingRefusal(
                  error instanceof FolderUnavailableError && error.reason !== 'unavailable'
                    ? STAGING_FAILURE_OF_REFUSAL[error.reason]
                    : 'stage-failed',
                );
              });
      draftRef.current = made.then((id) => {
        if (generation === generationRef.current) draftIdRef.current = id;
        return id;
      });
    }
    const draft = draftRef.current;
    stagingWrites.current.set(draft, (stagingWrites.current.get(draft) ?? 0) + 1);
    const staging = await stageInDraft(file, draft)
      .then((path) => ({ path, staged: true }))
      .catch((error: unknown) => {
        const original = options.absPathOf?.(file);
        const failure = stagingFailureOf(error);
        if (failure === 'protected' && original) return { path: original, staged: false };
        if (!DRAFT_UNTOUCHED_BY_FAILURE[failure]) unverifiedDrafts.current.add(draft);
        throw error;
      })
      .finally(() => {
        stagingWrites.current.set(draft, (stagingWrites.current.get(draft) ?? 1) - 1);
      });
    if (staging.staged) {
      const paths = stagedPaths.current.get(draft) ?? new Set<string>();
      paths.add(staging.path);
      stagedPaths.current.set(draft, paths);
    }
    return staging;
  };

  const commit = (next: readonly AttachmentPart[], generation: number): void => {
    if (generation !== generationRef.current) return;
    if (next.length < attachmentsRef.current.length) {
      next = restoreDisplacedImages(next, displacedImages.current, currentCloudFolder.current);
    }
    attachmentsRef.current = next;
    setPendingAttachments(next);
  };

  const previousImagePath = (part: AttachmentPart) =>
    part.kind === 'image' &&
    part.sourceRoot !== undefined &&
    part.sourceRoot !== currentCloudFolder.current
      ? part.path
      : undefined;

  const displacePreviousImage = (existing: AttachmentPart): AttachmentPart => {
    const previousPath = previousImagePath(existing);
    if (previousPath === undefined) return existing;
    const source = sourceFiles.current.get(existing);
    const path: AttachmentPart = {
      kind: 'path',
      path: previousPath,
      attachmentKind: 'image',
      sourceRoot: attachmentSourceRoot(existing),
      name: existing.name,
      sizeBytes: source?.size ?? embeddedAttachmentBytes(existing),
    };
    selections.current.set(path, selectionOf(existing));
    displacedImages.current.set(path, existing);
    if (source) sourceFiles.current.set(path, source);
    return path;
  };

  const updateCloudFolder = (folder: string | undefined) => {
    if (currentCloudFolder.current === folder) return;
    currentCloudFolder.current = folder;
    const parts = attachmentsRef.current;
    if (
      !parts.some(
        (part) => displacedImages.current.has(part) && attachmentSourceRoot(part) === folder,
      )
    )
      return;
    const next = restoreDisplacedImages(
      parts.map(displacePreviousImage),
      displacedImages.current,
      folder,
    );
    commit(next, generationRef.current);
  };
  const folderChanged = useEffectEvent(updateCloudFolder);

  const folderRead = useRef<Promise<void> | null>(null);
  useEffect(() => {
    const cloud = window.okDesktop?.cloud;
    if (imageProject === undefined || cloud === undefined) return;
    let subscribed = true;
    const stop = cloud.onFolderState(({ projectUrl, state }) => {
      if (projectUrl === imageProject) folderChanged(state?.folder);
    });
    const read: Promise<void> = cloud
      .getFolderState({ projectUrl: imageProject })
      .then(
        (state) => {
          if (subscribed) folderChanged(state?.folder);
        },
        () => console.warn('[acp-attachment] folder lookup unavailable'),
      )
      .finally(() => {
        if (folderRead.current === read) folderRead.current = null;
      });
    folderRead.current = read;
    return () => {
      subscribed = false;
      if (folderRead.current === read) folderRead.current = null;
      stop();
    };
  }, [imageProject]);

  const ingestFiles = async (files: readonly File[], signal?: AbortSignal): Promise<void> => {
    if (signal?.aborted) return;
    const generation = generationRef.current;
    if (window.okDesktop !== undefined && files.length > 0)
      commit([...attachmentsRef.current], generation);
    const placeholders = files.map((file) => ({
      id: crypto.randomUUID(),
      name: file.name || 'attachment',
      mimeType: file.type || '',
    }));
    setPendingUploads((previous) => [...previous, ...placeholders]);
    signal?.addEventListener(
      'abort',
      () => {
        const dropped = new Set<string>(placeholders.map((placeholder) => placeholder.id));
        setPendingUploads((previous) => previous.filter((p) => !dropped.has(p.id)));
      },
      { once: true },
    );
    activePreparations.current += files.length;
    let workspaceContentDir = options.workspaceContentDir;
    const desktop = window.okDesktop;
    const separator = options.pathSeparator ?? (desktop?.platform === 'win32' ? '\\' : '/');
    const cloudBrain = cloudBrainOf(ownBrain);
    if (cloudBrain !== null && desktop?.cloud !== undefined) {
      try {
        const folder = await desktop.cloud.getFolderState({ projectUrl: cloudBrain.projectUrl });
        workspaceContentDir = folder?.folder;
        if (generation === generationRef.current) updateCloudFolder(workspaceContentDir);
      } catch {
        console.warn('[acp-attachment] folder lookup unavailable');
      }
    }
    const stopped = () => generation !== generationRef.current || signal?.aborted === true;
    const refuse = (id: string, file: File, reason: string): void => {
      if (window.okDesktop === undefined || stopped()) return;
      refusedFiles.current.set(id, file);
      setRefused((previous) => [...previous, { id, name: file.name || 'attachment', reason }]);
    };
    const report = (message: string): void => {
      if (!stopped()) options.onError(message);
    };
    const refusals: AttachmentRefusal[] = [];
    let tooLargeTotalCount = 0;
    for (let i = 0; i < files.length; i += 1) {
      const file = files[i];
      const placeholderId = placeholders[i]?.id;
      if (file === undefined || placeholderId === undefined) continue;
      if (stopped()) {
        activePreparations.current -= files.length - i;
        return;
      }
      try {
        let staged = false;
        const outcome = await fileToAttachment(file, {
          absPathOf: options.absPathOf,
          workspaceContentDir,
          pathSeparator: separator,
          imageBudgetBytes:
            MAX_TOTAL_ATTACHMENT_BYTES -
            totalEmbeddedAttachmentBytes(
              attachmentsRef.current.filter(
                (part) => cloudBrain === null || previousImagePath(part) === undefined,
              ),
            ),
          ...(window.okDesktop === undefined
            ? {}
            : {
                stagePath: async (file: File) => {
                  const staging = await stagePath(file);
                  staged = staging.staged;
                  return staging.path;
                },
              }),
        }).finally(() => {
          activePreparations.current -= 1;
        });
        setPendingUploads((previous) => previous.filter((p) => p.id !== placeholderId));
        if (signal?.aborted) continue;
        if (!outcome.ok) {
          logAttachmentRejection(options.surface ?? 'composer', file, outcome.error);
          const reason = isAttachmentRefusal(outcome.error)
            ? describeAttachmentRefusals([outcome.error]).join(' ')
            : describeImageError(outcome.error);
          refuse(placeholderId, file, reason);
          if (isAttachmentRefusal(outcome.error)) refusals.push(outcome.error);
          else report(reason);
          continue;
        }
        let current = attachmentsRef.current;
        let part = outcome.part;
        const overBudget = () =>
          totalEmbeddedAttachmentBytes(current) + embeddedAttachmentBytes(outcome.part) >
          MAX_TOTAL_ATTACHMENT_BYTES;
        if (
          cloudBrain !== null &&
          overBudget() &&
          workspaceContentDir === currentCloudFolder.current
        ) {
          current = current.map(displacePreviousImage);
        }
        if (overBudget()) {
          if (desktop !== undefined && 'path' in part && part.path !== undefined) {
            part = {
              kind: 'path',
              path: part.path,
              name: part.name,
              attachmentKind: part.kind === 'image' ? 'image' : 'file',
              sizeBytes: file.size,
            };
          } else {
            tooLargeTotalCount += 1;
            logAttachmentRejection(options.surface ?? 'composer', rejectedPart(part), {
              kind: 'total-too-large',
              limitBytes: MAX_TOTAL_ATTACHMENT_BYTES,
            });
            continue;
          }
        }
        if (
          cloudBrain !== null &&
          workspaceContentDir !== undefined &&
          (part.kind === 'file' || part.kind === 'path' || part.kind === 'image') &&
          part.path !== undefined &&
          !isAbsolutePath(part.path, separator)
        )
          part = { ...part, sourceRoot: workspaceContentDir };
        const duplicate = current.find(
          (existing) =>
            existing.path !== undefined &&
            existing.path === part.path &&
            attachmentSourceRoot(existing) === attachmentSourceRoot(part),
        );
        if (
          duplicate &&
          !(
            duplicate.kind === 'path' &&
            duplicate.attachmentKind === 'image' &&
            part.kind === 'image'
          )
        )
          continue;
        if (duplicate) selections.current.set(part, selectionOf(duplicate));
        if (staged) stagedFiles.current.set(part, file);
        sourceFiles.current.set(part, file);
        commit(
          duplicate
            ? current.map((item) => (item === duplicate ? part : item))
            : [...current, part],
          generation,
        );
      } catch (error) {
        setPendingUploads((previous) => previous.filter((p) => p.id !== placeholderId));
        if (generation === generationRef.current && draftIdRef.current === undefined)
          draftRef.current = null;
        const fileName = file.name || 'attachment';
        const { kind, reason } = describeStagingFailure(error, fileName);
        logStagingFailure(kind);
        refuse(placeholderId, file, reason);
        report(reason);
      }
    }
    for (const message of describeAttachmentRefusals(refusals)) report(message);
    if (tooLargeTotalCount > 0) {
      const budgetKb = attachmentBudgetKb();
      report(
        t`${plural(tooLargeTotalCount, {
          one: `Skipped # file — attachments can't total more than ${budgetKb} KB per message.`,
          other: `Skipped # files — attachments can't total more than ${budgetKb} KB per message.`,
        })}`,
      );
    }
  };

  const stillSelectedOf = (selected: readonly AttachmentPart[]): readonly AttachmentPart[] => {
    const chosen = new Set(selected.map(selectionOf));
    const current = attachmentsRef.current;
    const kept = current.filter((part) => chosen.has(selectionOf(part)));
    return kept.length === current.length ? current : kept;
  };

  const filesLost = (parts: readonly AttachmentPart[]): boolean =>
    boxClosed.current &&
    parts.some((part) => {
      const file = sourceFiles.current.get(part);
      return file === undefined || options.keptElsewhere?.(file) !== true;
    });

  const reportUnprepared = (error: unknown, generation: number): null => {
    if (!(error instanceof AttachmentStagingRefusal)) throw error;
    if (generation !== generationRef.current) return null;
    const message = attachmentsUnpreparedCopy(filesLost(attachmentsRef.current));
    if (boxClosed.current) toast.show({ title: message, tone: 'error' });
    else options.onError(message, 'preparation');
    return null;
  };

  const refuseUncopied = (part: AttachmentPart, error: unknown, generation: number): null => {
    if (boxClosed.current) return reportUnprepared(error, generation);
    if (!(error instanceof AttachmentStagingRefusal)) throw error;
    if (generation !== generationRef.current) return null;
    commit(
      attachmentsRef.current.filter((current) => selectionOf(current) !== selectionOf(part)),
      generation,
    );
    const { kind, reason } = describeStagingFailure(error, part.name);
    setRefused((previous) => [...previous, { id: crypto.randomUUID(), name: part.name, reason }]);
    logStagingFailure(kind);
    return null;
  };

  const withCopies = (
    parts: readonly AttachmentPart[],
    copies: ReadonlyMap<AttachmentPart, AttachmentPart>,
    generation: number,
  ): readonly AttachmentPart[] => {
    if (copies.size === 0) return parts;
    const current = attachmentsRef.current;
    const updated = current.map((part) => copies.get(part) ?? part);
    commit(updated, generation);
    return current === parts ? updated : parts.map((part) => copies.get(part) ?? part);
  };

  const noteCopy = (part: AttachmentPart, copy: AttachmentPart): void => {
    selections.current.set(copy, selectionOf(part));
    const staged = stagedFiles.current.get(part);
    if (staged !== undefined) stagedFiles.current.set(copy, staged);
    const source = sourceFiles.current.get(part);
    if (source !== undefined) sourceFiles.current.set(copy, source);
  };

  const copyIntoChatFolder = async (
    parts: readonly AttachmentPart[],
    generation: number,
  ): Promise<readonly AttachmentPart[] | null> => {
    const separator = window.okDesktop?.platform === 'win32' ? '\\' : '/';
    if (!parts.some((part) => stagedCopyPath(part, separator) !== undefined)) return parts;
    let draftId: string;
    try {
      draftId = await createDraft();
    } catch (error) {
      return reportUnprepared(error, generation);
    }
    const copies = new Map<AttachmentPart, AttachmentPart>();
    for (const part of parts) {
      if (part.kind === 'comment-request') continue;
      const path = stagedCopyPath(part, separator, draftId);
      if (path === undefined || !stillSelected(part)) continue;
      try {
        const copy = { ...part, path: await stage({ kind: 'stage-path', draftId, path }) };
        noteCopy(part, copy);
        copies.set(part, copy);
      } catch (error) {
        return refuseUncopied(part, error, generation);
      }
      if (generation !== generationRef.current) return null;
    }
    const kept = parts.every(stillSelected) ? parts : parts.filter(stillSelected);
    return withCopies(kept, copies, generation);
  };

  const prepareSubmission: ComposerAttachments['prepareSubmission'] = async (selected) => {
    const generation = generationRef.current;
    let parts = selected === undefined ? attachmentsRef.current : stillSelectedOf(selected);
    let attachmentDraftId: string | undefined;
    const probe = window.okDesktop?.project?.checkTargetExists;
    const missing = new Set<AttachmentPart>();
    if (probe !== undefined) {
      const separator = window.okDesktop?.platform === 'win32' ? '\\' : '/';
      checkingBeforeSend.current = true;
      const results = await Promise.all(
        parts.map(async (part) => {
          if (!('path' in part) || part.path === undefined) return null;
          const path = part.path;
          const split = path.lastIndexOf(separator);
          if (split < 0 || !isAbsolutePath(path, separator)) return null;
          try {
            return await probe({
              projectPath:
                split === 2 && path[1] === ':'
                  ? path.slice(0, split + 1)
                  : path.slice(0, split) || separator,
              path: path.slice(split + 1),
              kind:
                part.kind === 'folder' || (part.kind === 'path' && part.attachmentKind === 'folder')
                  ? 'folder'
                  : 'doc',
            });
          } catch {
            console.warn('[acp-attachment] existence check unavailable');
            return null;
          }
        }),
      );
      checkingBeforeSend.current = false;
      if (generation !== generationRef.current) return null;
      for (const [index, part] of parts.entries()) {
        if (results[index] !== 'missing' || !stillSelected(part)) continue;
        missing.add(selectionOf(part));
        setRefused((previous) => [
          ...previous,
          {
            id: crypto.randomUUID(),
            name: part.name,
            reason: t`This file is no longer available. Attach it again.`,
          },
        ]);
        if (boxClosed.current)
          toast.show({
            title: stagingFailureReason('source-unresponsive', part.name),
            tone: 'error',
          });
        console.warn('[acp-attachment] send refused', { kind: 'file-missing' });
      }
    }
    if (generation !== generationRef.current) return null;
    const ready =
      parts === attachmentsRef.current && missing.size === 0
        ? parts
        : parts.filter((part) => !missing.has(selectionOf(part)) && stillSelected(part));
    if (missing.size > 0)
      commit(
        attachmentsRef.current === parts
          ? ready
          : attachmentsRef.current.filter((part) => !missing.has(selectionOf(part))),
        generation,
      );
    parts = ready;
    if (options.threadId !== undefined) {
      const attachments = await copyIntoChatFolder(parts, generation);
      return attachments === null ? null : { attachments, attachmentDraftId: undefined };
    }
    for (;;) {
      const source = draftRef.current;
      const paths = source === null ? undefined : stagedPaths.current.get(source);
      const staged = parts.filter((part) => stagedFiles.current.has(part));
      const matches =
        source !== null &&
        !unverifiedDrafts.current.has(source) &&
        (stagingWrites.current.get(source) ?? 0) === 0 &&
        paths !== undefined &&
        paths.size === staged.length &&
        staged.every((part) => 'path' in part && part.path !== undefined && paths.has(part.path));
      const mustCopy = transferredRef.current || activePreparations.current > 0 || !matches;
      const draft = staged.length === 0 ? null : mustCopy ? createDraft() : source;
      if (!transferredRef.current) releaseNewChatDraft(draftIdRef.current, draft === source);
      transferredRef.current = true;
      let targetId: string | undefined;
      try {
        targetId = draft === null ? undefined : await draft;
      } catch (error) {
        return reportUnprepared(error, generation);
      }
      if (generation !== generationRef.current) return null;
      attachmentDraftId = targetId;
      preparedDraftId.current = { id: targetId };
      const replacements = new Map<AttachmentPart, AttachmentPart>();
      for (const part of parts) {
        if (!('path' in part) || part.path === undefined) continue;
        const file = stagedFiles.current.get(part);
        const separator = window.okDesktop?.platform === 'win32' ? '\\' : '/';
        if (
          file === undefined ||
          draft === null ||
          (!mustCopy && part.path.includes(`${separator}${targetId}${separator}`))
        )
          continue;
        let path: string;
        try {
          path = await stageInDraft(file, draft);
        } catch (error) {
          return refuseUncopied(part, error, generation);
        }
        if (generation !== generationRef.current) return null;
        const next = { ...part, path };
        noteCopy(part, next);
        replacements.set(part, next);
      }
      const live = parts.filter(stillSelected);
      if (live.length !== parts.length) {
        if (mustCopy && targetId !== undefined)
          await attachmentChannelOf(threadClient)?.dispatch({ kind: 'discard', draftId: targetId });
        if (generation !== generationRef.current) return null;
        parts = live;
        continue;
      }
      return { attachments: withCopies(parts, replacements, generation), attachmentDraftId };
    }
  };

  const clearSent = (submitted?: readonly AttachmentPart[]): void => {
    if (
      submitted !== undefined &&
      (submitted !== attachmentsRef.current || activePreparations.current > 0)
    ) {
      const sent = new Set(submitted.map(selectionOf));
      commit(
        attachmentsRef.current.filter((part) => !sent.has(selectionOf(part))),
        generationRef.current,
      );
      return;
    }
    generationRef.current += 1;
    discardDraft(options.threadId);
    commit([], generationRef.current);
    setPendingUploads([]);
  };

  return {
    refusedAttachments,
    removeRefused: (id) => {
      refusedFiles.current.delete(id);
      setRefused((previous) => previous.filter((part) => part.id !== id));
    },
    fileOfRefused: (id) => refusedFiles.current.get(id),
    prepareToSend: async (selected) => (await prepareSubmission(selected))?.attachments ?? null,
    folderReading: () => folderRead.current,
    stillSelectedOf,
    selectionOf,
    prepareSubmission,
    clearSent,
    pendingAttachments,
    pendingUploads,
    ingestFiles,
    getAttachments: () => attachmentsRef.current,
    filesLost,
    filesOf: (parts) =>
      parts.flatMap((part) => {
        const file = sourceFiles.current.get(part);
        return file === undefined ? [] : [file];
      }),
    draftImages: () => {
      const displaced = new Map<AttachmentPart, AttachmentPart>();
      for (const part of attachmentsRef.current) {
        const image = displacedImages.current.get(part);
        if (image) displaced.set(part, image);
      }
      return { folder: currentCloudFolder.current, displaced };
    },
    appendParts: (parts, images, refused) => {
      if (images) {
        currentCloudFolder.current = images.folder;
        for (const [path, image] of images.displaced) {
          displacedImages.current.set(path, image);
          selections.current.set(path, image);
        }
      }
      if (refused !== undefined && refused.length > 0)
        setRefused((previous) => [...previous, ...refused]);
      commit([...attachmentsRef.current, ...parts], generationRef.current);
    },
    takeDraftId: () => {
      if (!transferredRef.current) releaseNewChatDraft(draftIdRef.current, true);
      transferredRef.current = true;
      return preparedDraftId.current === null ? draftIdRef.current : preparedDraftId.current.id;
    },
    getRefused: () => refusedRef.current,
    removeAt: (index: number) => {
      commit(
        attachmentsRef.current.filter((_, i) => i !== index),
        generationRef.current,
      );
    },
    clear: () => {
      generationRef.current += 1;
      discardDraft(options.threadId);
      commit([], generationRef.current);
      setPendingUploads([]);
      refusedFiles.current.clear();
      setRefused(() => []);
    },
  };
}
