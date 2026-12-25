import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import type { StartAtLoginChoice } from '@inkeep/openknowledge-core/local-api';
import type { HostLog } from '../client/logged-spawn.ts';

const LOGIN_ITEM_TOOL_WAIT_MS = 20_000;

const runTool = promisify(execFile);

export async function linkCommandAndRepairLoginItem<Linked>(deps: {
  readonly chosen: () => StartAtLoginChoice;
  readonly appOfSetupIsGone: boolean;
  readonly link: () => Linked;
  readonly tool: string;
  readonly info: HostLog;
  readonly warn: HostLog;
}): Promise<Awaited<Linked>> {
  const ask = async (command: 'status' | 'unregister' | 'register') => {
    const { stdout } = await runTool(deps.tool, [command], {
      timeout: LOGIN_ITEM_TOOL_WAIT_MS,
      windowsHide: true,
    });
    return (JSON.parse(stdout) as { readonly system?: unknown }).system;
  };
  let missing = false;
  if (deps.chosen() !== 'off')
    try {
      const known = await ask('status');
      const stale = known === 'registered' && deps.appOfSetupIsGone;
      if (stale) await ask('unregister');
      missing = stale || known === 'not_registered';
    } catch (err) {
      deps.warn({ err }, 'could not read or remove the login item');
    }
  const linked = await deps.link();
  if (!missing || deps.chosen() === 'off') return linked;
  try {
    deps.info({ system: await ask('register') }, 'registered the login item again');
  } catch (err) {
    deps.warn({ err }, 'could not register the login item again');
  }
  return linked;
}
