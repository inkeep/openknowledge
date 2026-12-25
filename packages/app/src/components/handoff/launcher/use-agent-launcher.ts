import type { HandoffTarget, TerminalCli } from '@inkeep/openknowledge-core/handoff';
import { TERMINAL_CLI_IDS } from '@inkeep/openknowledge-core/handoff';
import { useState } from 'react';
import { useTerminalLaunch } from '@/components/handoff/TerminalLaunchContext';
import { useInstalledAgents } from '@/components/handoff/useInstalledAgents';
import { isDesktopTargetEnabled, isInAppAgentEnabled } from '@/lib/acp/agent-visibility';
import { useAgentCatalogEnabled, useAgentCatalogQuery } from '@/lib/acp/catalog';
import { useEnabledOverrides, useEnabledOverridesSettled } from '@/lib/acp/enabled-agents';
import {
  enabledDesktopTargets,
  enabledTerminalClis,
  type LauncherSelectionInputs,
  resolveDraftSelection,
  resolveLauncherSelection,
  unresolvedDesktopTargets,
} from '@/lib/acp/launcher-selection';
import {
  pickEffectiveDefaultAgent,
  type RegisteredAgent,
  registerAgent,
  useDefaultRegisteredAgent,
  useRegisteredAgents,
} from '@/lib/acp/registered-agents';
import { VISIBLE_TARGETS } from '@/lib/handoff/targets';
import {
  IN_APP_THREAD_ID,
  parseStickyCliId,
  saveStickyAgent,
  terminalCliId,
  threadAgentId,
} from '@/lib/unified-agent-store';

export type LauncherTerminalCliSource =
  | { readonly kind: 'window-terminal' }
  | {
      readonly kind: 'confirmed';
      readonly clis: readonly TerminalCli[];
      readonly notRuledOut: readonly TerminalCli[];
    }
  | { readonly kind: 'none' };

const WINDOW_TERMINAL_CLI_SOURCE: LauncherTerminalCliSource = { kind: 'window-terminal' };

export function useAgentLauncherWithDefault(
  defaultId: string | null,
  {
    pick,
    onPick,
    outsideApps = true,
    terminalCliSource = WINDOW_TERMINAL_CLI_SOURCE,
  }: {
    readonly pick: string | null;
    readonly onPick: (agentId: string) => void;
    readonly outsideApps?: boolean;
    readonly terminalCliSource?: LauncherTerminalCliSource;
  },
) {
  const { states, detects, refresh } = useInstalledAgents();
  const overrides = useEnabledOverrides();
  const settingsRead = useEnabledOverridesSettled();
  const terminalContext = useTerminalLaunch();
  const terminalLaunch = terminalCliSource.kind === 'none' ? null : terminalContext;
  const installedClis =
    terminalCliSource.kind === 'window-terminal' ? terminalLaunch?.installedClis : undefined;

  const [picks, setPicks] = useState(0);
  const [pickerOpen, setPickerOpen] = useState(false);

  const defaultRegisteredAgent = useDefaultRegisteredAgent();
  const threadAgents = useRegisteredAgents().filter((agent) =>
    isInAppAgentEnabled(overrides, agent.source, agent.id, true, agent.supported),
  );
  const defaultThreadAgent = pickEffectiveDefaultAgent(threadAgents, defaultRegisteredAgent);
  const chosenCli = parseStickyCliId(pick);
  const terminalClis =
    terminalCliSource.kind === 'confirmed'
      ? TERMINAL_CLI_IDS.filter(
          (cli) =>
            terminalCliSource.clis.includes(cli) ||
            (cli === chosenCli && terminalCliSource.notRuledOut.includes(cli)),
        )
      : installedClis === undefined
        ? []
        : enabledTerminalClis(overrides, installedClis);

  const unansweredTargets = outsideApps ? unresolvedDesktopTargets(overrides, states) : [];
  const inputs: LauncherSelectionInputs = {
    sticky: defaultId,
    effectiveThreadAgent: defaultThreadAgent,
    enabledClis: terminalClis,
    enabledDesktopTargets: outsideApps ? enabledDesktopTargets(overrides, states) : [],
    unresolvedDesktopTargets: unansweredTargets,
    installedClis: installedClis ?? {},
    terminalAvailable: installedClis !== undefined || terminalClis.length > 0,
    threadsAvailable: true,
    desktopSelectable: outsideApps,
  };
  const selection = resolveDraftSelection(pick, { threadAgents, settingsRead }, inputs);
  const selectedCli: TerminalCli | null = selection.kind === 'cli' ? selection.cli : null;
  const selectedTarget: HandoffTarget | null =
    selection.kind === 'desktop' ? selection.target : null;

  const desktopTargets = outsideApps
    ? VISIBLE_TARGETS.filter((target) =>
        isDesktopTargetEnabled(overrides, target.id, states[target.id]?.installed),
      )
    : [];
  const probeSettled =
    !detects || VISIBLE_TARGETS.every((target) => states[target.id]?.installed != null);
  const catalog = useAgentCatalogQuery(useAgentCatalogEnabled());
  const noAgents =
    probeSettled &&
    selection.kind === 'none' &&
    desktopTargets.length === 0 &&
    threadAgents.length === 0 &&
    terminalClis.length === 0;

  const showPicker = (open: boolean) => {
    setPickerOpen(open);
    if (open) void refresh();
  };

  return {
    states,
    refresh,
    terminalLaunch,
    settingsRead,
    selection,
    defaultSelection: resolveLauncherSelection(inputs),
    pickUnavailable: pick !== null && selection.kind === 'none',
    pickerOpen,
    showPicker,
    selectedCli,
    selectedTarget,
    threadAgents,
    terminalClis,
    desktopTargets,
    unansweredTargets,
    probeSettled,
    noAgents,
    discoveryFailed: noAgents && catalog.error != null,
    retryDiscovery: () => {
      void catalog.refetch();
    },
    picks,
    chooseTarget: (targetId: HandoffTarget) => {
      setPicks((count) => count + 1);
      onPick(targetId);
      saveStickyAgent(targetId);
    },
    chooseCli: (cli: TerminalCli) => {
      setPicks((count) => count + 1);
      onPick(terminalCliId(cli));
      saveStickyAgent(terminalCliId(cli));
    },
    chooseThreadAgent: (agent: RegisteredAgent) => {
      setPicks((count) => count + 1);
      registerAgent(agent);
      onPick(threadAgentId(agent));
      saveStickyAgent(IN_APP_THREAD_ID);
    },
  };
}

export type AgentLauncher = ReturnType<typeof useAgentLauncherWithDefault>;
