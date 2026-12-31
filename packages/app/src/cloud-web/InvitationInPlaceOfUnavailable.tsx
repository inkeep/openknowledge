import { parseDocRoute } from '@inkeep/openknowledge-core/doc-route';
import { invitationPath } from '@inkeep/openknowledge-core/notifications-api';
import { Trans, useLingui } from '@lingui/react/macro';
import { type QueryObserverResult, useQuery } from '@tanstack/react-query';
import { useRouter, useRouterState } from '@tanstack/react-router';
import {
  type ReactNode,
  useEffect,
  useEffectEvent,
  useRef,
  useState,
  useSyncExternalStore,
} from 'react';
import { renderEntityName } from '@/components/entity-name';
import { type InvitationReload, PendingInvitation } from '@/components/invitation/InvitationApp';
import {
  afterDeclineHref,
  type BrainOffer,
  type InvitationActionFailure,
  type InvitationAnswers,
  type InvitationPerson,
  pageFailure,
  personAskedAbout,
} from '@/components/invitation/invitation-data';
import { MessageScreen } from '@/components/invitation/invitation-screen';
import { Button, buttonVariants } from '@/components/ui/base-button';
import { routeOfBrainAddress } from '@/lib/app-route';
import { registerBrainScopeReset } from '@/lib/brain-scope';
import { configuredClients } from '@/lib/data/clients/installed-clients';
import { queryClient } from '@/lib/data/query-client';
import { dispatchExternalLinkClick } from '@/lib/external-link';
import type { ClassifiedAnswerFailure } from '@/lib/invitation-answer-failure';
import {
  type FileInvitationForYou,
  type InvitationForYou,
  inviterLabel,
} from '@/lib/invitations-for-you';
import {
  acceptFileInvitationForYou,
  declineInvitationForYou,
  type FileInvitationOpenFailure,
  joinInvitedWorkspace,
} from '@/lib/invitations-for-you-actions';
import { fileInvitationOpenMessage } from '@/lib/invitations-for-you-messages';
import { messageContent } from '@/lib/named-message';
import { useActivePageAccountId } from '@/lib/page-account';
import { REASON_COPY } from '@/lib/reason-copy';
import { BrainSkeleton } from './BrainSkeleton';
import { type NavigationOrder, openPageThrough, takePlaceInNavigationOrder } from './brain-switch';
import { ShellFrameless } from './ShellFrameless';
import { ShellPage } from './ShellPage';
import { ShellPageLoading } from './ShellPageState';
import {
  shellAccountApi,
  shellQueries,
  signedInAccountQueryOptions,
  useSignedInAccount,
} from './shell-data';
import { usePresentedRoute } from './use-shell-location';

type ReadState = 'reading' | 'answered' | 'failed';

function readStateOf(read: QueryObserverResult): ReadState {
  if (read.fetchStatus === 'fetching') return 'reading';
  return read.status === 'success' && read.fetchStatus === 'idle' ? 'answered' : 'failed';
}

interface PageAddress {
  readonly workspaceAlias: string | null;
  readonly workspaceId: string | null;
  readonly brainAlias: string | null;
  readonly brainId: string | null;
  readonly documentPath: string | null;
}

type Decision =
  | { readonly kind: 'brain'; readonly invitation: BrainOffer }
  | { readonly kind: 'file'; readonly invitation: FileInvitationForYou }
  | { readonly kind: 'workspace'; readonly invitation: InvitationForYou }
  | { readonly kind: 'none' };

const NONE: Decision = { kind: 'none' };

interface AnsweredArrival {
  readonly invitation: InvitationForYou;
  readonly reload: InvitationReload | null;
}

const answeredArrivals = new Map<string, AnsweredArrival>();
const leaveWatchers = new Map<string, () => void>();
const answerListeners = new Set<() => void>();

function subscribeToAnswers(listener: () => void): () => void {
  answerListeners.add(listener);
  return () => answerListeners.delete(listener);
}

function announceAnswers(): void {
  for (const listener of answerListeners) listener();
}

function forgetAnswer(arrival: string): void {
  leaveWatchers.get(arrival)?.();
  leaveWatchers.delete(arrival);
  if (answeredArrivals.delete(arrival)) announceAnswers();
}

function rememberAnswer(
  router: ReturnType<typeof useRouter>,
  arrival: string,
  historyKey: string,
  answer: AnsweredArrival,
): void {
  if (router.history.location.state.__TSR_key !== historyKey) return;
  answeredArrivals.set(arrival, answer);
  announceAnswers();
  if (leaveWatchers.has(arrival)) return;
  leaveWatchers.set(
    arrival,
    router.history.subscribe(() => {
      if (router.history.location.state.__TSR_key !== historyKey) forgetAnswer(arrival);
    }),
  );
}

registerBrainScopeReset(() => {
  for (const stop of leaveWatchers.values()) stop();
  leaveWatchers.clear();
  answeredArrivals.clear();
  announceAnswers();
});

function namesBrain(
  address: PageAddress,
  invitation: Pick<BrainOffer, 'workspaceAlias' | 'brainAlias' | 'brainId'>,
): boolean {
  if (address.brainId !== null) return invitation.brainId === address.brainId;
  return (
    address.brainAlias !== null &&
    invitation.workspaceAlias === address.workspaceAlias &&
    invitation.brainAlias === address.brainAlias
  );
}

function fileInvitationNamedBy(
  invitations: readonly FileInvitationForYou[],
  address: PageAddress,
): FileInvitationForYou | null {
  if (address.documentPath === null) return null;
  const named = invitations.filter(
    (invitation) => namesBrain(address, invitation) && invitation.path === address.documentPath,
  );
  return named.length === 1 ? (named[0] ?? null) : null;
}

function workspaceInvitationFor(
  invitations: readonly InvitationForYou[],
  { workspaceAlias, workspaceId, brainId }: PageAddress,
): InvitationForYou | null {
  return (
    invitations.find(
      (invitation) =>
        invitation.workspaceAlias === workspaceAlias ||
        invitation.workspaceId === workspaceId ||
        invitation.brains.some((brain) => brain.brainId === brainId),
    ) ?? null
  );
}

function isInBrain(address: PageAddress): boolean {
  return address.brainAlias !== null || address.brainId !== null;
}

function useDecision(accountId: string, address: PageAddress): Decision | null {
  const inBrain = isInBrain(address);
  const files = useQuery({
    ...shellQueries(accountId).fileInvitationsForYou(),
    enabled: inBrain,
    refetchOnMount: 'always',
  });
  const brains = useQuery({
    ...shellQueries(accountId).brainOffers(),
    enabled: inBrain,
    refetchOnMount: 'always',
  });
  const workspaces = useQuery({
    ...shellQueries(accountId).invitationsForYou(),
    refetchOnMount: 'always',
  });
  const filesState = inBrain ? readStateOf(files) : 'answered';
  const workspacesState = readStateOf(workspaces);
  if (filesState === 'reading') return null;
  const file =
    filesState === 'answered' ? fileInvitationNamedBy(files.data?.items ?? [], address) : null;
  if (file !== null) return { kind: 'file', invitation: file };
  if (inBrain) {
    const state = readStateOf(brains);
    if (state === 'reading') return null;
    const invitation =
      state === 'answered' && brains.data?.find((offer) => namesBrain(address, offer));
    if (invitation) return { kind: 'brain', invitation };
    if (filesState === 'failed') return NONE;
  }
  if (workspacesState === 'reading') return null;
  if (workspacesState === 'failed') return NONE;
  const workspace = workspaceInvitationFor(workspaces.data?.items ?? [], address);
  return workspace === null ? NONE : { kind: 'workspace', invitation: workspace };
}

function BrainPageLoading() {
  return (
    <>
      <span role="status" className="sr-only">
        <Trans>Loading</Trans>
      </span>
      <BrainSkeleton delayed={false} />
    </>
  );
}

function InvitationPage({ children }: { children: ReactNode }) {
  return (
    <ShellPage className="items-center justify-center-safe overflow-y-auto">{children}</ShellPage>
  );
}

function useNamedPath(brainPath: string | null): string | null {
  const href = useRouterState({ select: (state) => state.location.href });
  if (brainPath === null) return null;
  const route = parseDocRoute(
    routeOfBrainAddress(brainPath, new URL(href, window.location.origin)),
  );
  return route?.kind === 'doc' ? route.path : null;
}

export function InvitationInPlaceOfUnavailable({
  workspaceAlias = null,
  workspaceId = null,
  brainAlias = null,
  brainId = null,
  documentPath = null,
  children,
}: Partial<PageAddress> & { children: ReactNode }) {
  const accountId = useActivePageAccountId();
  const { brainPath } = usePresentedRoute();
  const pathInAddress = useNamedPath(brainPath);
  const place = workspaceAlias ?? workspaceId ?? brainId;
  if (accountId === null || place === null) return children;
  const path = documentPath ?? pathInAddress;
  return (
    <Matching
      key={`${accountId}/${place}/${brainAlias ?? ''}/${path ?? ''}`}
      accountId={accountId}
      place={place}
      address={{ workspaceAlias, workspaceId, brainAlias, brainId, documentPath: path }}
    >
      {children}
    </Matching>
  );
}

function Matching({
  accountId,
  place,
  address,
  children,
}: {
  accountId: string;
  place: string;
  address: PageAddress;
  children: ReactNode;
}) {
  const { pagePath } = usePresentedRoute();
  const router = useRouter();
  const historyKey = router.history.location.state.__TSR_key ?? '';
  const arrival = `${accountId}/${place}/${historyKey}`;
  const answer = useDecision(accountId, address);
  const [decision, setDecision] = useState<Decision | null>(null);
  const answered = useSyncExternalStore(subscribeToAnswers, () => answeredArrivals.get(arrival));
  const replaced =
    answered !== undefined &&
    answer !== null &&
    answer.kind !== 'none' &&
    !(answer.kind === 'workspace' && answer.invitation.id === answered.invitation.id);
  const retire = useEffectEvent(() => {
    forgetAnswer(arrival);
    setDecision(answer);
  });
  useEffect(() => {
    if (replaced) retire();
  }, [replaced]);
  if (decision === null && answer !== null) setDecision(answer);
  const settled: Decision | null =
    answered !== undefined && !replaced
      ? { kind: 'workspace', invitation: answered.invitation }
      : replaced
        ? answer
        : (decision ?? answer);
  if (settled?.kind === 'none') return children;
  const framed = (page: ReactNode) =>
    pagePath === null ? <ShellFrameless>{page}</ShellFrameless> : page;
  if (settled === null)
    return framed(isInBrain(address) ? <BrainPageLoading /> : <ShellPageLoading />);
  if (settled.kind === 'brain')
    return framed(
      <InvitationPage>
        <div className="flex w-full max-w-md px-4">
          <BrainInvitationReview offer={settled.invitation} />
        </div>
      </InvitationPage>,
    );
  if (settled.kind === 'file')
    return framed(
      <FileInvitationScreen
        key={settled.invitation.id}
        accountId={accountId}
        invitation={settled.invitation}
        fallback={children}
      />,
    );
  return framed(
    <InvitationPage>
      <WorkspaceInvitationScreen
        key={settled.invitation.id}
        accountId={accountId}
        invitation={settled.invitation}
        answeredReload={answered?.invitation.id === settled.invitation.id ? answered.reload : null}
        arrival={arrival}
        historyKey={historyKey}
      />
    </InvitationPage>,
  );
}

function BrainInvitationReview({ offer }: { offer: BrainOffer }) {
  const { t } = useLingui();
  const inviter = renderEntityName(inviterLabel(offer.invitedBy) || t`Someone`);
  const workspace = renderEntityName(offer.workspaceName);
  const { href } = new URL(invitationPath(offer.id), configuredClients().cloudServer);
  return (
    <MessageScreen
      embedded
      focus
      testId="page-brain-invitation"
      title={offer.brainName ? renderEntityName(offer.brainName) : t`a brain`}
      description={
        <Trans>
          Shared by {inviter} · {workspace}
        </Trans>
      }
      actions={
        <a
          className={buttonVariants()}
          href={href}
          onClick={(event) => dispatchExternalLinkClick(event, href)}
        >
          <Trans>Review</Trans>
        </a>
      }
    />
  );
}

type FileAcceptance =
  | { readonly kind: 'accepting' }
  | { readonly kind: 'signed-out' }
  | {
      readonly kind: 'failed';
      readonly reason: Exclude<FileInvitationOpenFailure, 'signed-out'>;
      readonly retrying: boolean;
    }
  | { readonly kind: 'accepted'; readonly address: string; readonly retrying: boolean };

function FileInvitationScreen({
  accountId,
  invitation,
  fallback,
}: {
  accountId: string;
  invitation: FileInvitationForYou;
  fallback: ReactNode;
}) {
  const { t } = useLingui();
  const router = useRouter();
  const started = useRef(false);
  const [acceptance, setAcceptance] = useState<FileAcceptance>({ kind: 'accepting' });
  const [round, setRound] = useState(0);
  const settle = (next: FileAcceptance) => {
    setRound((value) => value + 1);
    setAcceptance(next);
  };
  const inviter = inviterLabel(invitation.invitedBy) || t`Someone`;
  const documentTitle = invitation.documentTitle;

  const open = (address: string, order: NavigationOrder) => {
    if (order.superseded()) {
      settle({ kind: 'accepted', address, retrying: false });
      return;
    }
    window.location.replace(address);
  };

  const accept = async () => {
    const order = takePlaceInNavigationOrder(router);
    const result = await acceptFileInvitationForYou(
      shellAccountApi(accountId),
      accountId,
      invitation.id,
    );
    if (!result.ok) {
      settle(
        result.reason === 'signed-out'
          ? { kind: 'signed-out' }
          : { kind: 'failed', reason: result.reason, retrying: false },
      );
      return;
    }
    open(result.address, order);
  };
  const begin = useEffectEvent(() => void accept());

  useEffect(() => {
    if (started.current) return;
    started.current = true;
    begin();
  }, []);

  const retry = () => {
    if (acceptance.kind !== 'failed' && acceptance.kind !== 'accepted') return;
    if (acceptance.retrying) return;
    setAcceptance({ ...acceptance, retrying: true });
    if (acceptance.kind === 'accepted')
      open(acceptance.address, takePlaceInNavigationOrder(router));
    else void accept();
  };

  if (acceptance.kind === 'accepting') return <BrainPageLoading />;
  if (acceptance.kind === 'signed-out') return <InvitationPage>{fallback}</InvitationPage>;
  const retrying = acceptance.retrying;
  const tryAgain = (
    <>
      <Button onClick={retry} pending={retrying}>
        <span>
          <Trans>Try again</Trans>
        </span>
      </Button>
      <div role="status" aria-live="polite" className="sr-only">
        {retrying ? (
          <span>
            <Trans>Opening your invitation</Trans>
          </span>
        ) : null}
      </div>
    </>
  );
  const sharedTitle = t`${inviter} shared ${documentTitle} with you`;
  return (
    <InvitationPage>
      <div className="flex w-full max-w-md px-4">
        {acceptance.kind === 'accepted' ? (
          <MessageScreen
            key={round}
            embedded
            kind="recovery"
            testId="page-file-invitation-accepted"
            focus
            title={sharedTitle}
            description={
              <p>{t`Your invitation was accepted. Try checking again, or return later.`}</p>
            }
            actions={tryAgain}
          />
        ) : acceptance.reason === 'unusable' ? (
          <MessageScreen
            key={round}
            embedded
            kind="recovery"
            testId="page-file-invitation-unusable"
            focus
            title={t`This invitation is no longer valid`}
            description={
              <p>
                <Trans>Ask {inviter} for a new invitation.</Trans>
              </p>
            }
          />
        ) : acceptance.reason === 'workspace-read-only' ? (
          <MessageScreen
            key={round}
            embedded
            kind="recovery"
            testId="page-file-invitation-workspace-read-only"
            focus
            title={t`This invitation is still pending`}
            description={<p>{t(REASON_COPY.workspace_read_only())}</p>}
            actions={tryAgain}
          />
        ) : (
          <MessageScreen
            key={round}
            embedded
            kind="recovery"
            testId="page-file-invitation-failed"
            focus
            title={sharedTitle}
            description={
              <p>{messageContent(fileInvitationOpenMessage(invitation, acceptance.reason))}</p>
            }
            actions={tryAgain}
          />
        )}
      </div>
    </InvitationPage>
  );
}

function answerFailure(result: {
  readonly classified?: ClassifiedAnswerFailure;
}): InvitationActionFailure {
  return result.classified === undefined
    ? { reason: 'unavailable' }
    : pageFailure(result.classified);
}

function WorkspaceInvitationScreen({
  accountId,
  invitation,
  answeredReload,
  arrival,
  historyKey,
}: {
  accountId: string;
  invitation: InvitationForYou;
  answeredReload: InvitationReload | null;
  arrival: string;
  historyKey: string;
}) {
  const router = useRouter();
  const account = useSignedInAccount();
  const workspaces = useQuery(shellQueries(accountId).workspaces());
  const [reload, setReload] = useState<InvitationReload | null>(answeredReload);
  const [settledPerson, setSettledPerson] = useState<InvitationPerson | null>();
  if (
    account.data === undefined ||
    (workspaces.status === 'pending' && workspaces.fetchStatus === 'fetching')
  )
    return null;
  const person =
    settledPerson === undefined
      ? personAskedAbout({
          member: invitation.member,
          workspaceCount: workspaces.data?.items.length ?? 0,
          name: account.data.name,
        })
      : settledPerson;
  if (settledPerson === undefined) setSettledPerson(person);
  const api = shellAccountApi(accountId);
  const answers: InvitationAnswers = {
    accept: async () => {
      rememberAnswer(router, arrival, historyKey, { invitation, reload });
      const result = await joinInvitedWorkspace(api, accountId, invitation);
      void queryClient.invalidateQueries({
        queryKey: signedInAccountQueryOptions(accountId).queryKey,
      });
      return result.ok ? result : { ok: false, ...answerFailure(result) };
    },
    decline: async () => {
      rememberAnswer(router, arrival, historyKey, { invitation, reload });
      const result = await declineInvitationForYou(api, accountId, invitation.id);
      return result.ok
        ? { ok: true, href: await afterDeclineHref(api) }
        : { ok: false, ...answerFailure(result) };
    },
  };
  return (
    <div className="flex w-full max-w-md px-4">
      <PendingInvitation
        embedded
        api={api}
        answers={answers}
        view={{
          kind: 'pending',
          accountId,
          preview: {
            kind: 'workspace',
            id: invitation.id,
            email: account.data.email,
            role: invitation.role,
            status: 'pending',
            expiresAt: invitation.expiresAt,
            workspaceName: invitation.workspaceName,
            inviterName: invitation.invitedBy.name || null,
          },
          account: { id: accountId, email: account.data.email, image: account.data.image },
          detail: invitation,
          person,
        }}
        navigation={{
          assign: (href) => {
            forgetAnswer(arrival);
            void openPageThrough(router, { name: invitation.workspaceName, href });
          },
        }}
        reload={reload}
        onReload={(next) => {
          rememberAnswer(router, arrival, historyKey, { invitation, reload: next });
          setReload(next);
        }}
      />
    </div>
  );
}
