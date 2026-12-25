import {
  type HandoffOutcome,
  type HandoffTarget,
  type InstallState,
  TERMINAL_CLI_IDS,
  TERMINAL_CLIS,
} from '@inkeep/openknowledge-core/handoff';
import { Trans, useLingui } from '@lingui/react/macro';
import { ArrowUpRight, SlidersHorizontal, Sparkles } from 'lucide-react';
import type { ReactNode } from 'react';
import { RegisteredAgentIcon } from '@/components/acp/RegisteredAgentIcon';
import { useAgentSettingsOpener } from '@/components/settings/use-cloud-settings-surface';
import {
  SkillMenuGroup as MenuGroup,
  SkillMenuItem as MenuItem,
  SkillMenuLabel as MenuLabel,
  SkillMenuSeparator as MenuSeparator,
  SkillMenuSub as MenuSub,
  SkillMenuSubContent as MenuSubContent,
  SkillMenuSubTrigger as MenuSubTrigger,
  type SkillMenuKind,
} from '@/components/skill-menu-primitives';
import { useIsEmbedded } from '@/hooks/use-is-embedded';
import {
  isDesktopTargetEnabled,
  isInAppAgentEnabled,
  isTerminalCliEnabled,
} from '@/lib/acp/agent-visibility';
import { useEnabledOverrides } from '@/lib/acp/enabled-agents';
import { useRegisteredAgents } from '@/lib/acp/registered-agents';
import { VISIBLE_TARGETS } from '@/lib/handoff/targets';
import { DesktopAppName } from './agent-launcher-labels';
import { TargetIcon } from './TargetIcon';
import { useTerminalLaunch } from './TerminalLaunchContext';
import { cliIconTargetId } from './terminal-cli-display';
import {
  type HandoffDispatchInput,
  type HandoffDispatchOptions,
  startAgentThreadForInput,
} from './useHandoffDispatch';
import { checkInstalledAgents } from './useInstalledAgents';

export interface OpenInAgentSubmenuProps {
  readonly input: HandoffDispatchInput | null;
  readonly installStates: Record<HandoffTarget, InstallState>;
  readonly dispatch: (
    target: HandoffTarget,
    input: HandoffDispatchInput,
    options: HandoffDispatchOptions,
  ) => Promise<HandoffOutcome>;
  readonly onBeforeLaunch?: () => void;
  readonly restoreFocus?: () => void;
}

export function OpenInAgentSubmenu(
  props: OpenInAgentSubmenuProps & {
    readonly menuKind: SkillMenuKind;
    readonly testIdPrefix: string;
  },
): ReactNode {
  const { t } = useLingui();
  const isEmbedded = useIsEmbedded();
  const terminalLaunch = useTerminalLaunch();
  const registeredAgents = useRegisteredAgents();
  const overrides = useEnabledOverrides();
  const configureAgents = useAgentSettingsOpener();
  if (isEmbedded) return null;
  const { input, installStates, dispatch, onBeforeLaunch, restoreFocus, menuKind, testIdPrefix } =
    props;
  const inputMissing = input === null;
  const hint = inputMissing ? t`No workspace` : null;

  const enabledTargets = VISIBLE_TARGETS.filter((target) =>
    isDesktopTargetEnabled(overrides, target.id, installStates[target.id]?.installed),
  );
  const enabledRegisteredAgents = registeredAgents.filter((agent) =>
    isInAppAgentEnabled(overrides, agent.source, agent.id, true, agent.supported),
  );
  const terminalClis = terminalLaunch
    ? TERMINAL_CLI_IDS.filter((cli) =>
        isTerminalCliEnabled(overrides, cli, terminalLaunch.installedClis),
      )
    : [];
  const showDesktopSection = enabledTargets.length > 0;
  const showTerminalSection = terminalLaunch !== null && terminalClis.length > 0;
  const showThreadSection = enabledRegisteredAgents.length > 0;
  if (
    configureAgents === undefined &&
    !showThreadSection &&
    !showTerminalSection &&
    !showDesktopSection
  ) {
    return null;
  }

  return (
    <MenuSub menuKind={menuKind}>
      <MenuSubTrigger menuKind={menuKind}>
        <Sparkles aria-hidden="true" />
        <Trans>Open with AI</Trans>
      </MenuSubTrigger>
      <MenuSubContent menuKind={menuKind} className="max-h-80">
        {showThreadSection ? (
          <MenuGroup menuKind={menuKind} aria-label={t`In app`}>
            <MenuLabel menuKind={menuKind}>
              <Trans>In app</Trans>
            </MenuLabel>
            {enabledRegisteredAgents.map((agent) => {
              const agentName = agent.name;
              return (
                <MenuItem
                  menuKind={menuKind}
                  key={`${agent.source}:${agent.id}`}
                  onClick={() => {
                    if (input === null) return;
                    onBeforeLaunch?.();
                    startAgentThreadForInput(input, {
                      agent: { source: agent.source, id: agent.id },
                    });
                  }}
                  disabled={inputMissing}
                  data-testid={`${testIdPrefix}-open-in-thread-${agent.id}`}
                  aria-label={hint ? t`Ask ${agentName}, ${hint}` : t`Ask ${agentName}`}
                >
                  <RegisteredAgentIcon
                    agentId={agent.id}
                    iconUrl={agent.iconUrl}
                    className="size-4"
                  />
                  <span className="flex-1">{agentName}</span>
                  {hint ? (
                    <span aria-hidden="true" className="ms-2 text-muted-foreground text-xs">
                      {hint}
                    </span>
                  ) : null}
                </MenuItem>
              );
            })}
          </MenuGroup>
        ) : null}
        {showThreadSection && (showTerminalSection || showDesktopSection) ? (
          <MenuSeparator menuKind={menuKind} />
        ) : null}
        {showTerminalSection ? (
          <MenuGroup menuKind={menuKind} aria-label={t`Terminal`}>
            <MenuLabel menuKind={menuKind}>
              <Trans>Terminal</Trans>
            </MenuLabel>
            {terminalClis.map((cli) => {
              const { displayName } = TERMINAL_CLIS[cli];
              return (
                <MenuItem
                  menuKind={menuKind}
                  key={cli}
                  onClick={() => {
                    if (input === null) return;
                    onBeforeLaunch?.();
                    terminalLaunch.launchInTerminal(input, cli);
                  }}
                  disabled={inputMissing}
                  data-testid={`${testIdPrefix}-open-in-terminal-${cli}`}
                  aria-label={hint ? t`${displayName} CLI, ${hint}` : t`${displayName} CLI`}
                >
                  <TargetIcon id={cliIconTargetId(cli)} aria-hidden="true" />
                  <span className="flex-1">{displayName}</span>
                  {hint ? (
                    <span aria-hidden="true" className="ms-2 text-muted-foreground text-xs">
                      {hint}
                    </span>
                  ) : null}
                </MenuItem>
              );
            })}
          </MenuGroup>
        ) : null}
        {showDesktopSection ? (
          <>
            {showTerminalSection ? <MenuSeparator menuKind={menuKind} /> : null}
            <MenuGroup menuKind={menuKind} aria-label={t`External apps`}>
              <MenuLabel menuKind={menuKind} className="flex items-center gap-1.5">
                <Trans>External apps</Trans>
                <ArrowUpRight aria-hidden="true" className="size-3" />
              </MenuLabel>
              {enabledTargets.map((target) => {
                const enabled = !inputMissing;
                const { displayName } = target;
                const accessibleLabel = hint
                  ? t`Open with AI ${displayName} Desktop, ${hint}`
                  : t`Open with AI ${displayName} Desktop`;
                return (
                  <MenuItem
                    menuKind={menuKind}
                    key={target.id}
                    disabled={!enabled}
                    onClick={() => {
                      if (!input) return;
                      onBeforeLaunch?.();
                      void dispatch(target.id, input, {
                        installState: installStates[target.id],
                        checkInstalled: checkInstalledAgents,
                        restoreFocus,
                      });
                    }}
                    data-testid={`${testIdPrefix}-open-in-${target.id}`}
                    aria-label={accessibleLabel}
                  >
                    <TargetIcon id={target.id} aria-hidden="true" />
                    <span className="flex-1">
                      <DesktopAppName displayName={displayName} />
                    </span>
                    {hint ? (
                      <span aria-hidden="true" className="ms-2 text-muted-foreground text-xs">
                        {hint}
                      </span>
                    ) : null}
                  </MenuItem>
                );
              })}
            </MenuGroup>
          </>
        ) : null}
        {configureAgents === undefined ? null : (
          <>
            {showThreadSection || showTerminalSection || showDesktopSection ? (
              <MenuSeparator menuKind={menuKind} />
            ) : null}
            <MenuItem
              menuKind={menuKind}
              onClick={configureAgents}
              data-testid={`${testIdPrefix}-open-in-settings`}
            >
              <SlidersHorizontal aria-hidden="true" />
              <span className="flex-1">
                <Trans>Configure agents</Trans>
              </span>
            </MenuItem>
          </>
        )}
      </MenuSubContent>
    </MenuSub>
  );
}
