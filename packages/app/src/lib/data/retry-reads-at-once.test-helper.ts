import type { QueryClient } from '@tanstack/react-query';
import { onTestFinished } from 'vitest';
import { queryClient } from './query-client';

export function retryReadsAtOnce(client: QueryClient = queryClient): void {
  const defaults = client.getDefaultOptions();
  client.setDefaultOptions({ ...defaults, queries: { ...defaults.queries, retryDelay: 0 } });
  onTestFinished(() => client.setDefaultOptions(defaults));
}
