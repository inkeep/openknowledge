import type { HocuspocusProvider } from '@hocuspocus/provider';
import { knownWorkspaceKind } from '@inkeep/openknowledge-core/public-api-values';
import { useQuery } from '@tanstack/react-query';
import { useEffect, useEffectEvent, useReducer } from 'react';
import { useFileAccess } from '@/cloud-web/file-access';
import { useCommentDocumentId } from '@/comments/document-id';
import { usePublishDocument } from '@/components/publish/PublishSite';
import { useDocumentContext } from '@/editor/DocumentContext';
import { brainCan } from '@/lib/brain-capabilities';
import { useBrainReadScope } from '@/lib/data/brain-read-scope';
import { queryClient } from '@/lib/data/query-client';
import {
  brainMembersReadOptions,
  workspaceActiveMembersReadOptions,
} from '@/lib/data/settings-reads';
import { pickablePeoplePage } from '@/lib/data/workspace-people';
import { hashFromDocOrArtifactName, hashFromStudioPath } from '@/lib/doc-hash';
import {
  copyableLinkForHash,
  useDocumentLinkAddress,
  useDocumentLinkAddressPending,
} from '@/lib/document-link';
import { usePresentedPendingBrain } from '@/lib/pending-brain-presentation';
import { pageAudience } from '@/lib/share/page-audience';
import { type ShareTarget, usePendingGeneralAccess } from '@/lib/share/share-actions';
import { shareMode } from '@/lib/share/share-mode';
import {
  type DirectoryMember,
  documentAccessReadOptions,
  documentInvitationsReadOptions,
  shareAccountClients,
  shareWorkspacesReadOptions,
  useShareBrain,
} from '@/lib/share/share-reads';
import { useStudioPaths } from '@/lib/studio-doc-views';
import {
  CLOSED_SHARE_DIALOG,
  SHARE_VIEW,
  type ShareDialogViewEvent,
  type ShareTab,
  shareTabOf,
  transitionShareDialog,
} from './share-dialog-state';

export function useShareDocument(documentPath: string | null, provider: HocuspocusProvider | null) {
  const { principal } = useDocumentContext();
  const documentId = useCommentDocumentId(provider);
  const [dialog, sendDialog] = useReducer(transitionShareDialog, CLOSED_SHARE_DIALOG);
  const settingUp = usePresentedPendingBrain() !== null;
  const brain = useShareBrain({ enabled: documentPath !== null && !settingUp });
  const linkAddress = useDocumentLinkAddress();
  const linkAddressPending = useDocumentLinkAddressPending();
  const file = useFileAccess();
  const mode = shareMode({
    documentPath,
    file,
    settingUp,
    brain: brain.data,
    brainFailed: brain.errorUpdateCount > 0,
  });
  if (dialog.kind === 'open') {
    if (mode !== 'share') sendDialog({ kind: 'share-access-lost' });
    else if (dialog.documentPath !== documentPath) sendDialog({ kind: 'page-left' });
  }
  const open = dialog.kind === 'open' && dialog.documentPath === documentPath && mode === 'share';
  const view = dialog.kind === 'open' ? dialog.view : (dialog.lastView ?? SHARE_VIEW);
  const sendView: (event: ShareDialogViewEvent) => void = sendDialog;
  const tab = shareTabOf(view);
  const brainCapabilities = brain.data?.capabilities ?? undefined;
  const canPublish =
    brainCapabilities === undefined ? undefined : brainCan(brainCapabilities, 'delete');
  const publish = usePublishDocument(
    mode === 'share' ? documentPath : null,
    documentId,
    provider,
    canPublish,
  );

  const openOnPublish = useEffectEvent(() => {
    publish.takeDetails();
    if (documentPath !== null) sendDialog({ kind: 'opened', documentPath, tab: 'publish' });
    publish.showTab();
  });

  useEffect(() => {
    if (publish.detailsRequested) openOnPublish();
  }, [publish.detailsRequested]);

  const publishShown = open && tab === 'publish';
  const markShown = useEffectEvent((name: string) => publish.markShown(name));
  const markHidden = useEffectEvent((name: string) => publish.markHidden(name));

  useEffect(() => {
    if (!publishShown || documentPath === null) return;
    markShown(documentPath);
    return () => markHidden(documentPath);
  }, [publishShown, documentPath]);
  const sharing = mode === 'share' && documentId !== null;
  const scope = useBrainReadScope();
  const access = useQuery(
    { ...documentAccessReadOptions(scope, documentId ?? ''), enabled: sharing },
    queryClient,
  );
  const invitationsRead = documentInvitationsReadOptions(scope, {
    workspaceId: brain.data?.workspaceId ?? '',
    documentId: documentId ?? '',
  });
  const invitations = useQuery({ ...invitationsRead, enabled: sharing }, queryClient);
  const readAgainWhenSeen = { enabled: sharing && open, staleTime: 0, refetchOnWindowFocus: true };
  useQuery({ ...invitationsRead, ...readAgainWhenSeen }, queryClient);
  const workspaces = useQuery(
    { ...shareWorkspacesReadOptions(scope), enabled: mode === 'share' },
    queryClient,
  );
  const workspace = workspaces.data?.find((entry) => entry.id === brain.data?.workspaceId);
  const workspaceKind =
    workspace === undefined ? null : (knownWorkspaceKind(workspace.kind) ?? null);
  const accountId = mode === 'share' ? (principal?.id ?? null) : null;
  const directoryRead = workspaceActiveMembersReadOptions(shareAccountClients, {
    accountId,
    workspaceId: brain.data?.workspaceId ?? '',
  });
  const directoryReadable = accountId !== null && brain.data !== undefined;
  const directory = useQuery(
    {
      ...directoryRead,
      select: pickablePeoplePage,
      enabled: open && directoryReadable,
    },
    queryClient,
  );
  const loadMembers = async (
    freshness: 'cached' | 'fresh',
  ): Promise<readonly DirectoryMember[] | null> => {
    if (!directoryReadable) return null;
    return queryClient
      .query({ ...directoryRead, staleTime: freshness === 'cached' ? 'static' : 0 })
      .then(
        (page) => pickablePeoplePage(page).items,
        () => null,
      );
  };
  const page = pageAudience({
    workspaceKind,
    workspacesPending: workspaces.isPending,
    brainAudience: brain.data?.audience,
    brainCapabilities: brainCapabilities,
    access: access.data,
    invitations: invitations.data,
  });
  const teamBrain = page.teamBrain;
  const workspaceEdits = workspaceKind === 'team' && teamBrain && page.teamCanEdit;
  const brainMembers = useQuery(
    {
      ...brainMembersReadOptions(shareAccountClients, {
        accountId,
        brainId: brain.data?.id ?? '',
      }),
      enabled: open && directoryReadable && teamBrain,
    },
    queryClient,
  );
  const brainRoles =
    teamBrain && brainMembers.data !== undefined
      ? new Map(brainMembers.data.items.map(({ user, role }) => [user.id, role]))
      : null;
  const brainRolesState: 'not-needed' | 'loading' | 'failed' | 'ready' = !teamBrain
    ? 'not-needed'
    : brainMembers.isError || workspaces.isError
      ? 'failed'
      : brainMembers.data !== undefined && workspaces.data !== undefined
        ? 'ready'
        : 'loading';
  const target: ShareTarget | null =
    brain.data !== undefined && documentId !== null
      ? { brainId: brain.data.id, workspaceId: brain.data.workspaceId, documentId }
      : null;

  const studioPaths = useStudioPaths();
  const linkToCopy = () => {
    if (documentPath === null) throw new Error('No document is open to copy a link to');
    const hash = studioPaths.has(documentPath)
      ? hashFromStudioPath(documentPath)
      : hashFromDocOrArtifactName(documentPath);
    return copyableLinkForHash(hash, linkAddress);
  };

  return {
    documentPath,
    mode,
    open,
    view,
    sendView,
    setOpen: (next: boolean) => {
      if (next) {
        if (documentPath !== null) sendDialog({ kind: 'opened', documentPath, tab: 'share' });
        return;
      }
      if (open && tab === 'publish') publish.hideTab();
      sendDialog({ kind: 'dismissed' });
    },
    tab,
    setTab: (next: ShareTab) => {
      if (next === tab) return;
      if (next === 'publish') publish.showTab();
      else publish.hideTab();
      sendDialog({ kind: 'tab-chosen', tab: next });
    },
    publish,
    target,
    workspaceName: workspace?.name ?? null,
    workspaceKind,
    selfId: accountId,
    ...page,
    workspaceEdits,
    brainRoles,
    brainRolesState,
    brainMembers,
    workspaces,
    access,
    accessIsCurrent: !access.isFetching && !access.isError,
    invitations,
    pendingGeneralAccess: usePendingGeneralAccess(documentId),
    members: directory.data?.items ?? null,
    loadMembers,
    linkToCopy,
    canCopyLink: !linkAddressPending,
  };
}

export type ShareDocumentModel = ReturnType<typeof useShareDocument>;
