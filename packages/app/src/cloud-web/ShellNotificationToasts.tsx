import type { OkNotificationToast } from '@inkeep/openknowledge-core/desktop-bridge';
import { parseCloudBrainId } from '@inkeep/openknowledge-core/names';
import { isBrainSubjectKind } from '@inkeep/openknowledge-core/notifications-api';
import type { WindowTarget } from '@inkeep/openknowledge-core/shell-bridge';
import { plural } from '@lingui/core/macro';
import { useLingui } from '@lingui/react/macro';
import { useRouter } from '@tanstack/react-router';
import { useEffect, useEffectEvent, useLayoutEffect, useRef } from 'react';
import { renderEntityName } from '@/components/entity-name';
import { brainAddressOfRoute, pushRoute } from '@/lib/app-route';
import { getBrowserBrainId } from '@/lib/brain-capabilities';
import { useAccountSessionEnded, useBrainNavigationState } from '@/lib/brain-session-ended';
import { configuredClients } from '@/lib/data/clients/installed-clients';
import { queryClient } from '@/lib/data/query-client';
import { hashFromThreadId } from '@/lib/doc-hash';
import { type Notice, type ToastId, toast, toastId } from '@/lib/toast';
import { ActorAvatar } from '@/notifications/InboxRow';
import { NotificationSentence } from '@/notifications/notification-copy';
import { entryRead, markNotificationsRead } from '@/notifications/notification-queries';
import { switchToBrain } from './brain-switch';
import { landingBridge, shellWindowOf, windowBridge } from './desktop-window/window-bridge';
import { type ArrivedEntry, entriesOf } from './new-notifications';
import { openBellPage } from './open-bell-page';
import { shellNotificationsSource, type shellQueries, useSignedInAccount } from './shell-data';
import {
  matchesShellBrain,
  type ShellBrain,
  type ShellWorkspace,
  shellBrains,
} from './shell-lists';
import {
  type ShellBellDestination,
  type ShellOpenBrain,
  shellBellDestination,
} from './shell-notifications';
import {
  type NotificationArrival,
  quietNotifications,
  useNotificationArrivals,
} from './use-notification-arrivals';
import { useShellWorkspace } from './use-shell-location';

const NOTIFICATION_TOAST_MS = 10_000;
const TOAST_ID_PREFIX = 'shell-notification:';
const SUMMARY_TOAST_ID = `${TOAST_ID_PREFIX}summary`;

type ShellQueries = ReturnType<typeof shellQueries>;

interface ShownToast {
  readonly id: ToastId;
  readonly entries: ReadonlyMap<string, ArrivedEntry>;
  readonly count: number;
}

function subjectKey(entry: ArrivedEntry): string {
  return JSON.stringify([entry.brainId, entry.subject.kind, entry.subject.id]);
}

function openBrainId(
  openBrain: ShellOpenBrain | null,
  brains: readonly ShellBrain[] | null,
): string | undefined {
  if (openBrain === null) return undefined;
  const { identity } = openBrain;
  if ('brainId' in identity) return identity.brainId;
  const listed = brains?.find((brain) => matchesShellBrain(brain, identity));
  return listed?.brainId ?? getBrowserBrainId() ?? undefined;
}

export function ShellNotificationToasts({ desktopWindow }: { readonly desktopWindow: boolean }) {
  const account = useSignedInAccount();
  const sessionEnded = useAccountSessionEnded();
  const { accountChanged } = useBrainNavigationState();
  const accountId = sessionEnded || accountChanged ? null : (account.data?.id ?? null);
  const { cloud, queries, workspace, openBrain } = useShellWorkspace(accountId);
  const workspaceId =
    workspace?.workspaceId ?? (desktopWindow ? cloud?.brain.workspaceId : undefined);
  if (accountId === null || workspaceId === undefined || queries === null) return null;
  return (
    <WorkspaceNotificationToasts
      key={JSON.stringify([accountId, workspaceId])}
      desktopWindow={desktopWindow}
      accountId={accountId}
      queries={queries}
      workspaceId={workspaceId}
      workspace={workspace}
      openBrain={openBrain}
    />
  );
}

function WorkspaceNotificationToasts({
  desktopWindow,
  accountId,
  queries,
  workspaceId,
  workspace,
  openBrain,
}: {
  readonly desktopWindow: boolean;
  readonly accountId: string;
  readonly queries: ShellQueries;
  readonly workspaceId: string;
  readonly workspace: ShellWorkspace | undefined;
  readonly openBrain: ShellOpenBrain | null;
}) {
  const { t } = useLingui();
  const router = useRouter();
  const shown = useRef<ShownToast | null>(null);
  const currentBrain = useRef(openBrain);
  useLayoutEffect(() => {
    currentBrain.current = openBrain;
  }, [openBrain]);

  useEffect(
    () => () => {
      const current = shown.current;
      shown.current = null;
      if (current !== null) toast.clear(current.id);
    },
    [],
  );

  const open = (
    entry: ArrivedEntry,
    destination: ShellBellDestination | Extract<WindowTarget, { kind: 'notice' }>,
  ) => {
    shown.current = null;
    if (entry.subject.kind !== 'comment_thread') {
      const read = entryRead(entry);
      if (read !== null)
        void markNotificationsRead(queryClient, shellNotificationsSource(accountId), read);
    }
    if (destination.kind === 'notice') {
      void landingBridge().land(destination);
      return;
    }
    if (destination.kind === 'open-project') {
      pushRoute(destination.route);
      return;
    }
    if (workspace === undefined) return;
    if (destination.kind === 'page') {
      void openBellPage(router, workspace, destination);
      return;
    }
    const refreshBrains = () => {
      void queryClient.invalidateQueries({
        queryKey: queries.brains(workspaceId).queryKey,
      });
    };
    if (destination.kind === 'shared-file') {
      void switchToBrain(router, {
        ...destination.target,
        brainId: null,
        name: destination.name,
        focus: 'stay',
      });
      return;
    }
    void switchToBrain(router, {
      workspace: workspace.alias,
      brain: destination.brain.alias,
      brainId: destination.brain.brainId,
      name: destination.brain.name,
      refreshBrains,
      focus: 'stay',
      hash: destination.hash,
    });
  };

  const entryPresentation = (
    entry: ArrivedEntry,
    { brains, sharedFiles }: NotificationArrival,
  ): Pick<Notice, 'title' | 'description' | 'leading' | 'actions'> => {
    const brain = brains?.find((candidate) => candidate.brainId === entry.brainId);
    const destination = () => {
      if (desktopWindow && entry.brainId !== null) {
        const brainId = parseCloudBrainId(entry.brainId);
        if (brainId === undefined) return null;
        const own = currentBrain.current;
        if (
          own !== null &&
          entry.subject.kind === 'comment_thread' &&
          openBrainId(own, brains) === brainId
        ) {
          const route = hashFromThreadId(entry.subject.id);
          return {
            kind: 'open-project',
            href: brainAddressOfRoute(own.path, route),
            route,
          } as const;
        }
        return {
          kind: 'notice',
          account: { server: configuredClients().cloudServer, accountId },
          workspaceId,
          brainId,
          subject: entry.subject,
        } as const;
      }
      if (workspace === undefined) return null;
      return shellBellDestination(entry, {
        workspace,
        brains,
        openBrain: currentBrain.current,
        sharedFiles,
      });
    };
    return {
      title: <NotificationSentence entry={entry} />,
      leading: { avatar: <ActorAvatar entry={entry} /> },
      description:
        brain === undefined ||
        isBrainSubjectKind(entry.subject.kind) ||
        entry.subject.kind === 'document'
          ? undefined
          : renderEntityName(brain.name),
      actions:
        destination() === null
          ? undefined
          : {
              main: {
                kind: 'page',
                label: t`Open`,
                onSelect: () => {
                  const target = destination();
                  if (target !== null) open(entry, target);
                },
              },
            },
    };
  };

  const present = (arrival: NotificationArrival) => {
    const previous = shown.current;
    const merged = new Map(previous?.entries);
    for (const entry of arrival.entries) {
      const key = subjectKey(entry);
      merged.delete(key);
      merged.set(key, entry);
    }
    const count = (previous?.count ?? 0) + arrival.count;
    const summaryId = toastId(SUMMARY_TOAST_ID);
    const summary = arrival.overflowed || merged.size > 1 || previous?.id === summaryId;
    const [only] = summary ? [] : [...merged];
    const id = only === undefined ? summaryId : toastId(`${TOAST_ID_PREFIX}${only[0]}`);
    shown.current = { id, entries: merged, count };
    const forget = () => {
      shown.current = null;
    };
    if (previous !== null && previous.id !== id) toast.clear(previous.id);
    toast.show({
      ...(only === undefined
        ? {
            title: t`${plural(count, { one: '# new notification', other: '# new notifications' })}`,
          }
        : entryPresentation(only[1], arrival)),
      tone: 'info',
      id,
      lifetime: { kind: 'timed', ms: NOTIFICATION_TOAST_MS },
      onDismiss: forget,
      onExpire: forget,
    });
  };

  const receive = useEffectEvent(({ place, items, overflowed }: OkNotificationToast) => {
    if (
      !document.hasFocus() ||
      place.account.server !== configuredClients().cloudServer ||
      place.account.accountId !== accountId ||
      place.workspaceId !== workspaceId
    )
      return false;
    const page = queryClient.getQueryData(queries.brains(workspaceId).queryKey);
    const brains = page === undefined ? null : shellBrains(page);
    const quiet = quietNotifications(accountId, openBrainId(openBrain, brains));
    const visible = items.filter((item) => !quiet(item));
    if (visible.length > 0)
      present({
        workspaceId: place.workspaceId,
        entries: entriesOf(visible),
        count: visible.length,
        overflowed,
        brains,
        sharedFiles: [],
      });
    return true;
  });
  useLayoutEffect(() => {
    if (desktopWindow) return shellWindowOf(windowBridge()).onNotificationToast(receive);
  }, [desktopWindow]);

  return desktopWindow ? null : (
    <WebNotificationFeed
      accountId={accountId}
      workspaceId={workspaceId}
      openBrain={openBrain?.identity ?? null}
      onArrival={present}
    />
  );
}

function WebNotificationFeed(props: Parameters<typeof useNotificationArrivals>[0]) {
  useNotificationArrivals(props);
  return null;
}
