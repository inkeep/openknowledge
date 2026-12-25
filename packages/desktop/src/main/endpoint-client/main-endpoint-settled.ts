import { backgroundStateOf } from '@inkeep/openknowledge-core/desktop-bridge';
import { BACKGROUND_START_WAIT_MS } from '../background/start-tries.ts';
import type { ShellWindowMain } from '../window-states/install.ts';

export async function mainEndpointSettled(
  shell: Pick<ShellWindowMain, 'mainEndpoint' | 'statusForWindows' | 'onStatusForWindows'>,
): Promise<void> {
  const settled = Promise.withResolvers<void>();
  const check = () => {
    if (
      shell.mainEndpoint.current() !== null ||
      backgroundStateOf(shell.statusForWindows()) === 'needs-you'
    )
      settled.resolve();
  };
  const limit = setTimeout(settled.resolve, BACKGROUND_START_WAIT_MS);
  const stops = [shell.mainEndpoint.subscribe(check), shell.onStatusForWindows(check)];
  check();
  await settled.promise;
  clearTimeout(limit);
  for (const stop of stops) stop();
}
