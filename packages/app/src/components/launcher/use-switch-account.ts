import {
  type SignOutConsent,
  useSignOutWritingConfirmation,
} from '@/cloud-web/use-sign-out-writing-confirmation';
import { useSignOut } from './use-sign-out';

export function useSwitchAccount(continueTo: () => void) {
  const { busy, failed, signOut } = useSignOut(continueTo);
  const { checking, canSignOut, dialog } = useSignOutWritingConfirmation();
  const switchAccount = (accountId: string) => {
    const check = async (consent: SignOutConsent) => {
      if (await canSignOut(accountId, consent, check)) await signOut(accountId);
    };
    void check('none');
  };
  return { busy: busy || checking, failed, switchAccount, dialog };
}
