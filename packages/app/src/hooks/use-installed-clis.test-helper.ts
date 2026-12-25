import { expect } from 'vitest';
import { queryClient } from '@/lib/data/query-client';
import { DEVICE_ROOT } from '@/lib/data/query-roots';

const INSTALLED_CLIS = { queryKey: [DEVICE_ROOT, 'installed-clis'] };

export async function recheckInstalledClis(): Promise<void> {
  await expect.poll(() => queryClient.isFetching(INSTALLED_CLIS)).toBe(0);
  void queryClient.refetchQueries(INSTALLED_CLIS);
}
