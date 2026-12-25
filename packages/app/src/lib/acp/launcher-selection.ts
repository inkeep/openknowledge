import type { HandoffTarget, InstallState, TerminalCli } from '@inkeep/openknowledge-core/handoff';
import { TERMINAL_CLI_IDS, TERMINAL_CLIS } from '@inkeep/openknowledge-core/handoff';
import { t } from '@lingui/core/macro';
import type { ListedInstallState } from '@/lib/handoff/install-detect';
import { VISIBLE_TARGETS } from '@/lib/handoff/targets';
import {
  parseStickyCliId,
  parseStickyThreadAgent,
  terminalCliId,
  threadAgentId,
} from '../unified-agent-store';
import {
  isDesktopTargetEnabled,
  isInAppAgentEnabled,
  isTerminalCliEnabled,
} from './agent-visibility';
import { desktopEnabledKey, type EnabledOverrides } from './enabled-agents';
import type { RegisteredAgent } from './registered-agents';

export type LauncherRecipient =
  | { readonly kind: 'thread'; readonly agent: RegisteredAgent }
  | { readonly kind: 'cli'; readonly cli: TerminalCli }
  | { readonly kind: 'desktop'; readonly target: HandoffTarget };

export type LauncherSelection =
  | LauncherRecipient
  | { readonly kind: 'terminal' }
  | { readonly kind: 'none' };

export const LAUNCHER_KIND_PANE: Readonly<
  Record<LauncherSelection['kind'], 'agents' | 'terminal'>
> = {
  thread: 'agents',
  none: 'agents',
  cli: 'terminal',
  terminal: 'terminal',
  desktop: 'terminal',
};

export function enabledThreadAgents(
  agents: readonly RegisteredAgent[],
  overrides: EnabledOverrides,
): RegisteredAgent[] {
  return agents.filter((a) => isInAppAgentEnabled(overrides, a.source, a.id, true, a.supported));
}

export function enabledTerminalClis(
  overrides: EnabledOverrides,
  installedClis: Partial<Record<TerminalCli, boolean>>,
): TerminalCli[] {
  return TERMINAL_CLI_IDS.filter((cli) => isTerminalCliEnabled(overrides, cli, installedClis));
}

export function enabledDesktopTargets(
  overrides: EnabledOverrides,
  installStates: Partial<Record<HandoffTarget, InstallState>>,
): HandoffTarget[] {
  return VISIBLE_TARGETS.filter((t) =>
    isDesktopTargetEnabled(overrides, t.id, installStates[t.id]?.installed),
  ).map((t) => t.id);
}

export function unresolvedDesktopTargets(
  overrides: EnabledOverrides,
  installStates: Partial<Record<HandoffTarget, ListedInstallState>>,
): HandoffTarget[] {
  return VISIBLE_TARGETS.filter((t) => {
    const state = installStates[t.id];
    return (
      overrides[desktopEnabledKey(t.id)] === undefined &&
      (state?.installed == null || state.unanswered === true)
    );
  }).map((t) => t.id);
}

export interface LauncherSelectionInputs {
  readonly sticky: string | null;
  readonly effectiveThreadAgent: RegisteredAgent | null;
  readonly enabledClis: readonly TerminalCli[];
  readonly enabledDesktopTargets: readonly HandoffTarget[];
  readonly unresolvedDesktopTargets?: readonly HandoffTarget[];
  readonly installedClis: Partial<Record<TerminalCli, boolean>>;
  readonly terminalAvailable: boolean;
  readonly threadsAvailable: boolean;
  readonly desktopSelectable: boolean;
  readonly preferBareTerminal?: boolean;
  readonly bareTerminalFallback?: boolean;
}

export function resolveLauncherSelection(inputs: LauncherSelectionInputs): LauncherSelection {
  const {
    sticky,
    effectiveThreadAgent,
    enabledClis,
    enabledDesktopTargets: desktopTargets,
    unresolvedDesktopTargets: pendingDesktopTargets = [],
    installedClis,
    terminalAvailable,
    threadsAvailable,
    desktopSelectable,
    preferBareTerminal,
    bareTerminalFallback,
  } = inputs;

  if (preferBareTerminal && terminalAvailable) return { kind: 'terminal' };

  if (
    threadsAvailable &&
    parseStickyThreadAgent(sticky) !== null &&
    effectiveThreadAgent !== null
  ) {
    return { kind: 'thread', agent: effectiveThreadAgent };
  }
  if (terminalAvailable) {
    const cli = parseStickyCliId(sticky);
    if (cli !== null && enabledClis.includes(cli)) return { kind: 'cli', cli };
  }
  if (
    desktopSelectable &&
    sticky !== null &&
    (desktopTargets.includes(sticky as HandoffTarget) ||
      pendingDesktopTargets.includes(sticky as HandoffTarget))
  ) {
    return { kind: 'desktop', target: sticky as HandoffTarget };
  }

  if (threadsAvailable && effectiveThreadAgent !== null) {
    return { kind: 'thread', agent: effectiveThreadAgent };
  }
  if (terminalAvailable && enabledClis.length > 0) {
    const cli = enabledClis.find((c) => installedClis[c] === true) ?? enabledClis[0];
    return { kind: 'cli', cli };
  }
  if (desktopSelectable && desktopTargets.length > 0) {
    return { kind: 'desktop', target: desktopTargets[0] };
  }
  if (bareTerminalFallback && terminalAvailable) return { kind: 'terminal' };
  return { kind: 'none' };
}

export function resolveDraftSelection(
  pick: string | null,
  {
    threadAgents,
    settingsRead,
  }: { readonly threadAgents: readonly RegisteredAgent[]; readonly settingsRead: boolean },
  inputs: LauncherSelectionInputs,
): LauncherSelection {
  if (pick === null) return resolveLauncherSelection(inputs);
  const selection = resolveLauncherSelection({
    ...inputs,
    ...(settingsRead
      ? {}
      : {
          enabledClis: TERMINAL_CLI_IDS,
          unresolvedDesktopTargets: VISIBLE_TARGETS.map(({ id }) => id),
        }),
    sticky: pick,
    effectiveThreadAgent: threadAgents.find((agent) => threadAgentId(agent) === pick) ?? null,
  });
  const isPicked =
    selection.kind !== 'none' &&
    selection.kind !== 'terminal' &&
    launcherSelectionKey(selection) === pick;
  return isPicked ? selection : { kind: 'none' };
}

export function pickAwaitsAnswer(
  selection: LauncherSelection,
  known: {
    readonly settingsRead: boolean;
    readonly pickedHere: boolean;
    readonly clisRead: boolean;
  },
): boolean {
  if (selection.kind === 'none') return false;
  return (
    (!known.settingsRead && !known.pickedHere) || (selection.kind === 'cli' && !known.clisRead)
  );
}

export function launcherSelectionKey(selection: LauncherRecipient): string {
  switch (selection.kind) {
    case 'thread':
      return threadAgentId(selection.agent);
    case 'cli':
      return terminalCliId(selection.cli);
    case 'desktop':
      return selection.target;
    default: {
      const _exhaustive: never = selection;
      throw new Error(`Unhandled launcher selection: ${String(_exhaustive)}`);
    }
  }
}

export function launcherSelectionName(selection: LauncherSelection): string | null {
  switch (selection.kind) {
    case 'thread':
      return selection.agent.name;
    case 'cli': {
      const { displayName } = TERMINAL_CLIS[selection.cli];
      return t`${displayName} CLI`;
    }
    case 'desktop': {
      const displayName =
        VISIBLE_TARGETS.find((target) => target.id === selection.target)?.displayName ??
        selection.target;
      return t`${displayName} Desktop`;
    }
    case 'terminal':
      return t`Terminal`;
    case 'none':
      return null;
    default: {
      const _exhaustive: never = selection;
      throw new Error(`Unhandled launcher selection: ${String(_exhaustive)}`);
    }
  }
}
