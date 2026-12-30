import { workspacePathById } from '@inkeep/openknowledge-core/notifications-api';
import { redirect } from '@tanstack/react-router';
import { welcomeHref } from '@/components/welcome/welcome';
import { isDesktopPage } from '@/lib/brain-capabilities';
import { hasAccountSessionEnded } from '@/lib/brain-session-ended';
import type { ThisComputerClients } from '@/lib/data/clients/clients';
import { clients } from '@/lib/data/clients/installed-clients';
import { readLastWorkspace, THIS_COMPUTER_LAST_PLACE } from '@/lib/last-open-brain';
import { type ArrivalReason, workspaceArrivalPath } from '@/lib/workspace-arrival';
import type { BillingCheckoutStart } from '@/settings/sections/billing-view';
import { ACCOUNT_WORKSPACES_PATH } from './account-return';
import {
  readThisComputerAccount,
  readUnlessBackgroundProcessNeedsYou,
} from './desktop-window/this-computer-account';
import { readThisComputerLanding } from './desktop-window/this-computer-landing';
import {
  type AccountRead,
  type DoorwayDestination,
  type DoorwayRead,
  type DoorwayReads,
  type ReadFreshness,
  type SharedLanding,
  settleBareDoorway,
  settleDoorway,
  type WorkspacesRead,
} from './doorway-state';
import { WORKSPACE_BILLING_SECTION } from './settings-sections';
import { guestWorkspaces } from './shared-files';
import { readShellQuery, readSignedInAccount, shellQueries } from './shell-data';
import { shellWorkspaces } from './shell-lists';
import { findLandingWorkspace, readLandingBrains } from './workspace-landing';

export class DoorwayReadFailure extends Error {
  override name = 'DoorwayReadFailure';
  readonly read: DoorwayRead;

  constructor(read: DoorwayRead, cause: unknown) {
    super(`The doorway could not read the ${read}.`, { cause });
    this.read = read;
  }
}

export class DoorwayWaitsForBackgroundProcess extends Error {
  override name = 'DoorwayWaitsForBackgroundProcess';

  constructor() {
    super('The doorway waits until the background process runs again.');
  }
}

function readAccountOfSession(): Promise<AccountRead> {
  return readSignedInAccount().then(
    (account): AccountRead => ({ kind: 'signed-in', accountId: account.id }),
    (cause: unknown): AccountRead =>
      hasAccountSessionEnded() ? { kind: 'signed-out' } : { kind: 'failed', cause },
  );
}

async function readAccount(): Promise<AccountRead> {
  const { thisComputer } = clients();
  if (thisComputer === null) return readAccountOfSession();
  const account = await readThisComputerAccount(thisComputer.backgroundProcess);
  switch (account.kind) {
    case 'signed-in':
      return readAccountOfSession();
    case 'signed-out':
    case 'background-process-needs-you':
      return account;
    case 'cannot-say':
      return { kind: 'failed', cause: account.error };
  }
}

function readWorkspaces(accountId: string, freshness: ReadFreshness): Promise<WorkspacesRead> {
  const options = shellQueries(accountId).workspaces();
  return readShellQuery(freshness === 'fresh' ? { ...options, staleTime: 0 } : options).then(
    (page): WorkspacesRead => ({ kind: 'listed', workspaces: shellWorkspaces(page) }),
    (cause: unknown): WorkspacesRead => ({ kind: 'failed', cause }),
  );
}

async function readShared(accountId: string) {
  const queries = shellQueries(accountId);
  const [brains, pages] = await Promise.allSettled([
    readShellQuery(queries.discoveredBrains()),
    readShellQuery(queries.sharedFiles()),
  ]);
  return {
    brains: brains.status === 'fulfilled' ? brains.value.items : [],
    files: pages.status === 'fulfilled' ? pages.value.items : [],
    failed: [brains, pages].find((read) => read.status === 'rejected'),
  };
}

export async function readSharedLanding(accountId: string): Promise<SharedLanding> {
  const { brains, files, failed } = await readShared(accountId);
  const recent = brains.find(
    (brain) =>
      brain.workspaceStanding === 'guest' && brain.lastOpenedAt && brain.status === 'ready',
  );
  if (recent) return { kind: 'shared', workspace: recent.workspaceAlias, brain: recent.alias };
  const [first] = guestWorkspaces(files, [], brains);
  if (first) return { kind: 'shared', workspace: first.alias, brain: null };
  if (failed) return { kind: 'failed', cause: failed.reason };
  return { kind: 'empty' };
}

const doorwayReads: DoorwayReads = {
  shared: readSharedLanding,
  account: readAccount,
  workspaces: readWorkspaces,
  landingWorkspace: findLandingWorkspace,
  landingBrains: (accountId, workspace) => readLandingBrains(accountId, workspace, 'cached'),
};

async function landOnThisComputer(thisComputer: ThisComputerClients): Promise<never> {
  const landing = await readUnlessBackgroundProcessNeedsYou(
    thisComputer.backgroundProcess,
    async () => ({ kind: 'read' as const, brainId: await readThisComputerLanding() }),
  );
  if (landing.kind === 'background-process-needs-you') throw new DoorwayWaitsForBackgroundProcess();
  throw landing.brainId === null
    ? redirect({ to: '/this-device/' })
    : redirect({ to: '/this-device/$brainId/', params: { brainId: landing.brainId } });
}

async function followDestination(
  destination: DoorwayDestination,
  signInReturn: string,
): Promise<never> {
  const { thisComputer } = clients();
  switch (destination.kind) {
    case 'brain':
      throw redirect({
        to: '/$workspace/$brain/',
        params: { workspace: destination.workspace, brain: destination.brain },
      });
    case 'home':
      throw redirect({ to: '/$workspace', params: { workspace: destination.workspace } });
    case 'workspace-settings':
      throw redirect({
        to: '/$workspace/~/settings/$',
        params: { workspace: destination.workspace, _splat: destination.section },
      });
    case 'account-workspaces':
      throw redirect({ to: ACCOUNT_WORKSPACES_PATH });
    case 'setup':
    case 'this-computer':
      if (thisComputer !== null) return landOnThisComputer(thisComputer);
      throw redirect({ to: '/setup' });
    case 'sign-in':
      if (thisComputer !== null) return landOnThisComputer(thisComputer);
      throw redirect({
        href: welcomeHref({ mode: 'login', next: signInReturn }),
        reloadDocument: true,
      });
    case 'background-process-needs-you':
      throw new DoorwayWaitsForBackgroundProcess();
    case 'read-failed':
      throw new DoorwayReadFailure(destination.read, destination.cause);
  }
}

async function landsOnThisComputer({ backgroundProcess }: ThisComputerClients): Promise<boolean> {
  const account = await readThisComputerAccount(backgroundProcess);
  switch (account.kind) {
    case 'signed-in':
      return readLastWorkspace(account.accountId) === THIS_COMPUTER_LAST_PLACE;
    case 'signed-out':
      return true;
    case 'cannot-say':
      console.warn('[doorway] the account of this computer could not be read', account.error);
      return true;
    case 'background-process-needs-you':
      throw new DoorwayWaitsForBackgroundProcess();
  }
}

export async function enterByTheDoorway(): Promise<never> {
  const { kind, thisComputer } = clients();
  if (kind === 'device') return landOnThisComputer(thisComputer);
  if (thisComputer !== null && (await landsOnThisComputer(thisComputer)))
    return landOnThisComputer(thisComputer);
  const destination = await settleBareDoorway({ ...doorwayReads, account: readAccountOfSession });
  return followDestination(destination, '/');
}

async function enterGuestWorkspace(accountId: string, workspaceId: string): Promise<void> {
  const { brains, files, failed } = await readShared(accountId);
  const guest = guestWorkspaces(files, [], brains).find(
    (workspace) => workspace.workspaceId === workspaceId,
  );
  if (guest !== undefined)
    throw redirect({ to: '/$workspace', params: { workspace: guest.alias } });
  if (failed) throw new DoorwayReadFailure('brains', failed.reason);
}

export async function enterWorkspaceById(
  workspaceId: string,
  arrival: ArrivalReason | undefined,
): Promise<{ readonly accountId: string }> {
  const installed = clients();
  if (installed.kind === 'device') return landOnThisComputer(installed.thisComputer);
  const destination = await settleDoorway({ kind: 'workspace-by-id', workspaceId }, doorwayReads);
  if (destination.kind === 'not-listed') {
    const { accountId } = destination;
    if (arrival === undefined) await enterGuestWorkspace(accountId, workspaceId);
    return { accountId };
  }
  return followDestination(
    destination,
    arrival === undefined
      ? workspacePathById(workspaceId)
      : workspaceArrivalPath(workspaceId, arrival),
  );
}

export async function enterWorkspaceSettingsById(
  workspaceId: string,
  section: string,
  signInReturn: string,
  checkoutStart: BillingCheckoutStart | null,
): Promise<void> {
  const installed = clients();
  if (installed.kind === 'device') return landOnThisComputer(installed.thisComputer);
  const destination = await settleDoorway(
    { kind: 'workspace-settings-by-id', workspaceId, section },
    doorwayReads,
  );
  if (destination.kind === 'not-listed') return;
  if (
    destination.kind === 'workspace-settings' &&
    section === WORKSPACE_BILLING_SECTION.id &&
    checkoutStart !== null &&
    !isDesktopPage()
  )
    throw redirect({
      to: '/$workspace/~/settings/$',
      params: { workspace: destination.workspace, _splat: WORKSPACE_BILLING_SECTION.id },
      search: checkoutStart,
      replace: true,
    });
  return followDestination(destination, signInReturn);
}
