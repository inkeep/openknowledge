import type { PublicApiClient } from '@inkeep/openknowledge-core/public-api';
import type { WorkspaceKind } from '@inkeep/openknowledge-core/public-api-values';
import { useRef } from 'react';
import {
  type SetupFollowUps,
  showCompanyAccessOnScreen,
  writeSetupFollowUps,
} from '@/lib/setup-follow-ups';
import {
  type CreateFormEvent,
  type CreateFormState,
  hasDetailsStep,
  readCreateSubmission,
} from './create-form-state';
import type { SetupActionEvent } from './setup-action-state';
import { runSetupFollowUps } from './setup-follow-up-runner';
import type { SignedInSetupAccount } from './setup-page-state';
import {
  type CreatedCompanyAccess,
  type CreatedWorkspace,
  createSetupWorkspace,
  type SavedPersonName,
  type SetupStep,
} from './setup-workspace';

export function useCreateWorkspace({
  api,
  account,
  form,
  offersNewsletter,
  dispatch,
  saveName,
  signIn,
  onCreated,
  onFailed,
  onAction,
}: {
  api: PublicApiClient;
  account: SignedInSetupAccount;
  form: CreateFormState;
  offersNewsletter: boolean;
  dispatch: (event: CreateFormEvent) => void;
  saveName: (name: string) => Promise<SavedPersonName>;
  signIn: () => void;
  onCreated: (
    workspace: CreatedWorkspace,
    start: WorkspaceKind,
    companyAccess: Promise<CreatedCompanyAccess> | null,
  ) => void;
  onFailed: (submittedFrom: Extract<SetupStep, 'create' | 'details'>) => void;
  onAction: (event: SetupActionEvent) => void;
}) {
  const personInput = useRef<HTMLInputElement>(null);
  const teamInput = useRef<HTMLInputElement>(null);
  const creation = useRef<{ readonly workspace: string; readonly idempotencyKey: string } | null>(
    null,
  );
  const creationKey = (input: { readonly kind: WorkspaceKind; readonly teamName: string }) => {
    const workspace = JSON.stringify([
      input.kind,
      input.kind === 'team' ? input.teamName.trim() : '',
    ]);
    if (creation.current?.workspace !== workspace)
      creation.current = { workspace, idempotencyKey: crypto.randomUUID() };
    return creation.current.idempotencyKey;
  };

  const submit = async () => {
    const submission = readCreateSubmission(form);
    dispatch({ kind: 'submitted' });
    if (submission.kind === 'invalid') {
      (submission.personName === null ? teamInput : personInput).current?.focus();
      return;
    }
    onAction({ kind: 'action-started', action: { kind: 'creating' } });
    if (
      submission.personName !== null &&
      (await saveName(submission.personName)) === 'signed-out'
    ) {
      onAction({ kind: 'action-settled' });
      signIn();
      return;
    }
    const result = await createSetupWorkspace(api, submission.input, creationKey(submission.input));
    if (result.ok) {
      creation.current = null;
      const { workspace } = result;
      const followUps: SetupFollowUps = {
        workspaceId: workspace.id,
        membershipApplied: workspace.membershipApplied,
        companyAccess:
          workspace.companyAccessDomain === null
            ? null
            : { domain: workspace.companyAccessDomain, state: 'pending' },
        newsletter:
          submission.newsletter && offersNewsletter
            ? { email: account.email, state: 'pending' }
            : null,
      };
      const stored = writeSetupFollowUps(account.userId, followUps);
      const team = submission.input.kind === 'team';
      if (!team && stored) {
        onCreated(workspace, submission.input.kind, null);
        return;
      }
      if (team) showCompanyAccessOnScreen(workspace.id);
      const run = runSetupFollowUps(api, account.userId, followUps);
      void run.settled.catch((error: unknown) => {
        console.warn('[setup] workspace setup follow-ups stopped', error);
      });
      onCreated(workspace, submission.input.kind, team ? run.companyAccess : null);
      return;
    }
    onAction({ kind: 'action-settled' });
    if (result.reason === 'signed-out') {
      signIn();
      return;
    }
    onFailed(hasDetailsStep(form) ? 'details' : 'create');
    dispatch({ kind: 'refused', refusal: result });
    if (result.reason === 'invalid-name') teamInput.current?.focus();
  };

  return { submit, personInput, teamInput };
}
