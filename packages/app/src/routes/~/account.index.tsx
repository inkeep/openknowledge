import { createFileRoute, redirect } from '@tanstack/react-router';
import { ACCOUNT_APPEARANCE_PATH } from '@/cloud-web/account-return';

export const Route = createFileRoute('/~/account/')({
  beforeLoad: ({ location, preload }) => {
    if (preload) return;
    throw redirect({
      to: ACCOUNT_APPEARANCE_PATH,
      search: location.search,
      hash: location.hash,
      state: location.state,
      replace: true,
    });
  },
});
