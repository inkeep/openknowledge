import { createFileRoute } from '@tanstack/react-router';
import { AccountPage } from '@/cloud-web/AccountPage';
import { accountPageSearch } from '@/cloud-web/account-page-search';

export const Route = createFileRoute('/~/account/appearance')({
  validateSearch: accountPageSearch,
  component: AccountPage,
});
