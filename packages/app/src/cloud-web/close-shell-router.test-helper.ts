import { createMemoryHistory } from '@tanstack/react-router';
import type { ShellRouter } from './router';

export function closeShellRouter(router: ShellRouter): void {
  router.update({
    ...router.options,
    history: createMemoryHistory({ initialEntries: ['/~/closed'] }),
  });
  void router.load();
}
