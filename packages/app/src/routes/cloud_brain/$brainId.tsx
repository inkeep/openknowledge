import { createFileRoute, notFound } from '@tanstack/react-router';
import { readCloudBrainSearch } from '@/cloud-web/desktop-window/brain-arrival';
import { CloudBrainArrivalPage } from '@/cloud-web/desktop-window/CloudBrainArrivalPage';
import { enterCloudBrain } from '@/cloud-web/desktop-window/cloud-brain-entry';
import { PageNotFound } from '@/cloud-web/PageNotFound';
import { ShellPageLoading } from '@/cloud-web/ShellPageState';
import { cloudBrainPath } from '@/cloud-web/this-computer-paths';
import { hashAddressesPage } from '@/lib/doc-hash';

export const Route = createFileRoute('/cloud_brain/$brainId')({
  validateSearch: readCloudBrainSearch,
  beforeLoad: async ({ context, location, params, search }) => {
    if (context.clients.thisComputer === null) throw notFound();
    return { entry: await enterCloudBrain(params.brainId, search, location.hash) };
  },
  pendingMs: 0,
  pendingComponent: ShellPageLoading,
  notFoundComponent: PageNotFound,
  component: CloudBrainRoute,
});

function CloudBrainRoute() {
  const { brain, hash, arrival } = Route.useRouteContext().entry;
  return (
    <CloudBrainArrivalPage
      arrival={arrival}
      arrivalPath={cloudBrainPath(brain.brainId)}
      namesPage={hash !== undefined && hashAddressesPage(hash)}
    />
  );
}
