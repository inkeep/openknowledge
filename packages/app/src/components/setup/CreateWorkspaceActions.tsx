import { Trans, useLingui } from '@lingui/react/macro';
import { useFailureToast } from '@/components/failure-toast';
import { Alert, AlertDescription } from '@/components/ui/alert';
import { Button } from '@/components/ui/base-button';
import { type CreateFailure, type CreateFormState, shownCreateFailure } from './create-form-state';
import { isCreating, type SetupActionState } from './setup-action-state';

export function mayCreate(form: CreateFormState, action: SetupActionState): boolean {
  return action.kind === 'idle' && shownCreateFailure(form)?.reason !== 'cannot-confirm';
}

export function CreateWorkspaceActions({
  form,
  action,
}: {
  form: CreateFormState;
  action: SetupActionState;
}) {
  const { t } = useLingui();
  const failureMessage = (value: CreateFailure): string => {
    switch (value.reason) {
      case 'offline':
        return t`You appear to be offline. Check your connection and try again.`;
      case 'unavailable':
        return t`OpenKnowledge is temporarily unavailable. Try again in a few minutes.`;
      case 'unconfirmed':
        return t`OpenKnowledge did not confirm whether your workspace was created. Try again. You won't get a second one.`;
      case 'cannot-confirm':
        return t`OpenKnowledge did not confirm whether your workspace was created. Check your workspaces before you try again.`;
      case 'failed':
        return t`Your workspace could not be created. Try again.`;
      case 'membership-limit':
        return t`You're a member of the maximum number of workspaces. Leave one of them, then try again.`;
      case 'ownership-limit':
        return t`You've reached the limit for workspaces you can own. Leave or delete one first.`;
      case 'personal-workspace-limit':
        return t`You already have a personal workspace.`;
    }
  };

  const failure = isCreating(action) ? null : shownCreateFailure(form);
  const failureText = failure === null ? null : failureMessage(failure);
  useFailureToast(form.failure === null ? null : failureMessage(form.failure));

  return (
    <>
      {failureText !== null ? (
        <Alert variant="destructive" data-testid="setup-create-error">
          <AlertDescription>{failureText}</AlertDescription>
        </Alert>
      ) : null}

      {failure?.reason === 'cannot-confirm' ? (
        <Button
          type="button"
          variant="outline-mono"
          className="h-11 w-full bg-transparent dark:bg-transparent"
          onClick={() => window.location.assign('/')}
          data-testid="setup-check-workspaces"
        >
          <Trans>Check your workspaces</Trans>
        </Button>
      ) : null}

      <Button
        type="submit"
        className="h-11 w-full"
        pending={isCreating(action)}
        disabled={!mayCreate(form, action)}
        focusableWhenDisabled={failure?.reason === 'cannot-confirm'}
        data-testid="setup-create"
      >
        <span>
          <Trans>Create workspace</Trans>
        </span>
      </Button>
    </>
  );
}
