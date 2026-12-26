import type { TerminalCli } from '@inkeep/openknowledge-core/handoff';
import type { ReactNode } from 'react';
import { useInstalledClis } from '@/hooks/use-installed-clis';
import type { OkDesktopBridge } from '@/lib/desktop-bridge-types';
import { useTerminalAvailable } from '@/lib/view-menu-state-store';
import { type TerminalLaunchContextValue, TerminalLaunchProvider } from './TerminalLaunchContext';
import { requestTerminalLaunch } from './terminal-launch-events';
import { composeTerminalLaunchPrompt, sayIfTerminalPromptWasCut } from './useHandoffDispatch';

export function desktopTerminalLaunch(
  bridge: OkDesktopBridge,
  installedClis: Partial<Record<TerminalCli, boolean>>,
): TerminalLaunchContextValue {
  return {
    launchInTerminal: (input, cli, onSettled, resume) => {
      const command = bridge.cliCommandName;
      const prompt = composeTerminalLaunchPrompt(input, cli);
      requestTerminalLaunch(prompt, cli, {
        resume,
        ...(command === null
          ? {}
          : {
              scratchPrompt: composeTerminalLaunchPrompt(input, cli, {
                kind: 'command',
                command,
              }),
            }),
        ...(onSettled === undefined
          ? {}
          : {
              onSettled: (started) => {
                onSettled(started);
                if (started) sayIfTerminalPromptWasCut(input, cli, prompt);
              },
            }),
      });
    },
    installedClis,
  };
}

export function DesktopTerminalLaunchProvider({
  bridge,
  children,
}: {
  readonly bridge: OkDesktopBridge | null;
  readonly children: ReactNode;
}): ReactNode {
  const installedClis = useInstalledClis();
  const terminalAvailable = useTerminalAvailable(bridge);
  const value =
    bridge !== null && terminalAvailable ? desktopTerminalLaunch(bridge, installedClis) : null;
  return <TerminalLaunchProvider value={value}>{children}</TerminalLaunchProvider>;
}
