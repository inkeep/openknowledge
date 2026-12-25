import { ACP_AGENT_HARNESS_CLI_MAP } from '@inkeep/openknowledge-core/agent-registry';
import { TERMINAL_CLI_IDS, type TerminalCli } from '@inkeep/openknowledge-core/handoff';
import { useInstalledCliProbe } from '@/hooks/use-installed-clis';
import { isNoteWindow } from '@/lib/note-window-mode';
import { terminalAvailable, useTerminalAvailable } from '@/lib/view-menu-state-store';

export function harnessTerminalCli(
  agentId: string,
  installedClis: Partial<Record<TerminalCli, boolean>>,
  terminalAvailable: boolean,
  probePending = false,
): TerminalCli | null | undefined {
  if (!terminalAvailable) return null;
  const harness = ACP_AGENT_HARNESS_CLI_MAP[agentId];
  if (harness === undefined) return null;
  const launchable: readonly string[] = TERMINAL_CLI_IDS;
  if (!launchable.includes(harness)) return null;
  const cli = harness as TerminalCli;
  const installed = installedClis[cli];
  if (installed === undefined && probePending) return undefined;
  return installed === true ? cli : null;
}

export function terminalLaunchAvailable(): boolean {
  if (typeof window === 'undefined' || isNoteWindow()) return false;
  const bridge = window.okDesktop ?? null;
  return terminalAvailable(bridge);
}

export function useHarnessTerminalCli(agentId: string): TerminalCli | null | undefined {
  const { installedClis, pending } = useInstalledCliProbe();
  const available = useTerminalAvailable(
    typeof window === 'undefined' ? null : (window.okDesktop ?? null),
  );
  return harnessTerminalCli(agentId, installedClis, !isNoteWindow() && available, pending);
}
