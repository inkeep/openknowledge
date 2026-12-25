import { useSignOutWritingConfirmation } from '@/cloud-web/use-sign-out-writing-confirmation';
import { useSignOut } from './use-sign-out';

export function useSwitchAccount(continueTo: () => void) {
  const { busy, failed, signOut } = useSignOut(continueTo);
  const { checking, confirmSignOut, dialog } = useSignOutWritingConfirmation();
  const switchAccount = (accountId: string) =>
    void confirmSignOut(accountId, () => void signOut(accountId));
  return { busy: busy || checking, failed, switchAccount, dialog };
}
