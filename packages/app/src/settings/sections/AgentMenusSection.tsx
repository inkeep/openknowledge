import type { HandoffTarget, InstallState, TerminalCli } from '@inkeep/openknowledge-core/handoff';
import { TERMINAL_CLI_IDS, TERMINAL_CLIS } from '@inkeep/openknowledge-core/handoff';
import { useLingui } from '@lingui/react/macro';
import { queryOptions, useQuery } from '@tanstack/react-query';
import { ArrowUpRight, SquareTerminal } from 'lucide-react';
import { type ReactNode, useEffect, useState } from 'react';
import { ShellLoadError } from '@/cloud-web/ShellLoadError';
import { RegisteredAgentIcon } from '@/components/acp/RegisteredAgentIcon';
import { TargetIcon } from '@/components/handoff/TargetIcon';
import { cliIconTargetId } from '@/components/handoff/terminal-cli-display';
import { Badge } from '@/components/ui/base-badge';
import { Button } from '@/components/ui/base-button';
import { type CatalogAgent, withKnownSourceAgents } from '@/lib/acp/agent-source';
import {
  isDesktopTargetEnabled,
  isInAppAgentEnabled,
  isTerminalCliEnabled,
} from '@/lib/acp/agent-visibility';
import { isHarnessDetected } from '@/lib/acp/catalog';
import {
  desktopEnabledKey,
  type EnabledOverrides,
  inAppEnabledKey,
  terminalEnabledKey,
} from '@/lib/acp/enabled-agents';
import {
  getDefaultRegisteredAgent,
  reassignDefaultIfDisabled,
  registerAgent,
  useRegisteredAgents,
} from '@/lib/acp/registered-agents';
import { DEVICE_ROOT } from '@/lib/data/query-roots';
import { VISIBLE_TARGETS } from '@/lib/handoff/targets';
import { SettingsActionGroup, SettingsActionRowSkeleton } from '@/settings/kit/settings-action-row';
import {
  SettingsListFinder,
  SettingsListFinderResults,
  SettingsListFinderSearch,
  useSettingsListFinderMatch,
  useSettingsListFinderQuery,
} from '@/settings/kit/settings-list-finder';
import { SettingsRowNote } from '@/settings/kit/settings-row-note';
import { useSavedCheck } from '@/settings/kit/settings-row-write';
import { SettingsSectionForm, useSettingsSection } from '@/settings/kit/settings-section';
import { SettingsSwitchRowBody } from '@/settings/kit/settings-switch-row';
import { UnreadableSettingsNotice } from '@/settings/kit/unreadable-settings-notice';
import { BlockedSettingNote } from '@/settings/kit/unusable-setting-note';
import { useSetting, useSettingsRead } from '@/settings/root/use-setting';

const deviceAgentCatalog = queryOptions({
  queryKey: [DEVICE_ROOT, 'agent-catalog'],
  queryFn: async () => {
    const catalog = await window.okDesktop?.agents?.catalog?.();
    return catalog == null ? null : withKnownSourceAgents(catalog);
  },
  staleTime: 5 * 60_000,
  meta: { diagnostic: 'agent-catalog' },
});

interface MenuRow {
  readonly key: string;
  readonly label: string;
  readonly icon: ReactNode;
  readonly shown: boolean;
  readonly description?: string;
  readonly folded?: boolean;
  readonly opens?: 'terminal' | 'app';
  readonly keywords?: readonly string[];
  readonly fullName?: string;
}

type MenuValues = { readonly menus: Readonly<Record<string, boolean>> };

function fieldOf(key: string): string {
  return key.replace(/[^a-zA-Z0-9-]/g, '_');
}

function agentKey(agent: { readonly source: string; readonly id: string }): string {
  return `${agent.source}:${agent.id}`;
}

export interface AgentMenusSectionProps {
  readonly installed: {
    readonly apps: Readonly<Partial<Record<HandoffTarget, InstallState>>>;
    readonly appsComplete: boolean;
    readonly clis: Readonly<Partial<Record<TerminalCli, boolean>>>;
  };
  readonly location: string;
  readonly open: () => void;
}

export function AgentMenusSection({ installed, location, open }: AgentMenusSectionProps) {
  const { t } = useLingui();
  const menus = useSetting('agents.inMenus');
  const settings = useSettingsRead(['agents.inMenus']);
  const { problem, source } = menus.answeredEntry ?? {};
  const overrides: EnabledOverrides = menus.value;
  const saved = menus.answeredEntry?.value;
  const registered = useRegisteredAgents();
  const catalog = useQuery(deviceAgentCatalog);
  const catalogAgents = catalog.data?.agents;
  useEffect(() => {
    if (saved !== undefined) followSavedMenus(saved, catalogAgents ?? []);
  }, [saved, catalogAgents]);
  const registeredKeys = new Set(registered.map(agentKey));
  const appFound = (id: HandoffTarget) => {
    const found = installed.apps[id]?.installed;
    return found === false && !installed.appsComplete ? null : found;
  };
  const found = new Map<string, boolean | null | undefined>([
    ...TERMINAL_CLI_IDS.map((cli) => [terminalEnabledKey(cli), installed.clis[cli]] as const),
    ...VISIBLE_TARGETS.map(({ id }) => [desktopEnabledKey(id), appFound(id)] as const),
  ]);
  const [missing, setMissing] = useState<ReadonlySet<string>>(new Set());
  const newlyMissing = [...found.keys()].filter(
    (key) => found.get(key) === false && overrides[key] === true && !missing.has(key),
  );
  if (newlyMissing.length > 0) setMissing(new Set([...missing, ...newlyMissing]));
  const hasRow = (key: string) => found.get(key) === true || missing.has(key);
  const absence = (key: string) =>
    found.get(key) !== true && missing.has(key) ? { description: t`Not installed` } : {};

  const inApp: MenuRow[] = (catalog.data?.agents ?? [])
    .filter((agent) => agent.supported)
    .map((agent) => {
      const onDevice = registeredKeys.has(agentKey(agent)) || isHarnessDetected(agent);
      const key = inAppEnabledKey(agent.source, agent.id);
      return {
        key,
        label: agent.name,
        icon: (
          <RegisteredAgentIcon
            agentId={agent.id}
            iconUrl={agent.iconUrl ?? undefined}
            className="size-4"
          />
        ),
        shown: isInAppAgentEnabled(overrides, agent.source, agent.id, onDevice, agent.supported),
        ...(agent.description == null ? {} : { description: agent.description }),
        folded: !onDevice && agent.source !== 'custom' && overrides[key] !== true,
      };
    });
  const terminal: MenuRow[] = TERMINAL_CLI_IDS.filter((cli) => hasRow(terminalEnabledKey(cli))).map(
    (cli) => {
      const { displayName } = TERMINAL_CLIS[cli];
      const key = terminalEnabledKey(cli);
      return {
        key,
        label: displayName,
        icon: <TargetIcon id={cliIconTargetId(cli)} aria-hidden="true" className="size-4" />,
        shown: isTerminalCliEnabled(overrides, cli, installed.clis),
        ...absence(key),
        opens: 'terminal',
        keywords: [t`Terminal`, t`CLI`],
        fullName: t`${displayName} CLI`,
      };
    },
  );
  const external: MenuRow[] = VISIBLE_TARGETS.filter(({ id }) => hasRow(desktopEnabledKey(id))).map(
    (target) => {
      const { displayName } = target;
      const key = desktopEnabledKey(target.id);
      return {
        key,
        label: displayName,
        icon: <TargetIcon id={target.id} aria-hidden="true" className="size-4" />,
        shown: isDesktopTargetEnabled(overrides, target.id, installed.apps[target.id]?.installed),
        ...absence(key),
        opens: 'app',
        keywords: [t`External app`, t`Desktop`],
        fullName: t`${displayName} Desktop`,
      };
    },
  );
  const rows = [...inApp, ...terminal, ...external];
  const registryNote =
    catalog.data?.stale === true
      ? t`Couldn't reach the agent registry. Showing the agents saved on this computer.`
      : catalog.data?.registryUnreachable === true
        ? t`Couldn't reach the agent registry. Only your own agents are listed.`
        : null;
  const inAppNote =
    registryNote !== null ? (
      <p role="status" className="text-xs text-muted-foreground">
        {registryNote}
      </p>
    ) : catalog.data !== undefined ? null : catalog.errorUpdateCount > 0 ? (
      <ShellLoadError
        message={t`Couldn't load your agents.`}
        onRetry={() => void catalog.refetch()}
        worksOffline
      />
    ) : (
      <div aria-busy="true">
        <span className="sr-only">{t`Loading`}</span>
        <SettingsActionGroup>
          <SettingsActionRowSkeleton value="short" />
        </SettingsActionGroup>
      </div>
    );
  if (rows.length === 0 && inAppNote === null) return null;

  return (
    <SettingsSectionForm<MenuValues>
      entry="deviceAgents.menus"
      searchUnit="whole"
      description={t`The agents you can pick in the composer.`}
      location={location}
      open={open}
      values={{ menus: Object.fromEntries(rows.map((row) => [fieldOf(row.key), row.shown])) }}
    >
      <UnreadableSettingsNotice unreadable={settings.unreadable} />
      {problem === undefined ? null : (
        <SettingsRowNote>
          <BlockedSettingNote place={problem} unusable={source === 'unusable'} />
        </SettingsRowNote>
      )}
      {settings.failed ? (
        <ShellLoadError message={t`This section couldn't be loaded.`} onRetry={settings.retry} />
      ) : (
        <SettingsListFinder>
          <SettingsListFinderSearch label={t`Search agents`} />
          <MenuGroups
            inApp={inApp}
            terminal={terminal}
            external={external}
            inAppNote={inAppNote}
            catalogPending={catalog.data === undefined}
          />
        </SettingsListFinder>
      )}
    </SettingsSectionForm>
  );
}

function followSavedMenus(saved: EnabledOverrides, agents: readonly CatalogAgent[]): void {
  for (const agent of agents)
    if (agent.supported && saved[inAppEnabledKey(agent.source, agent.id)] === true)
      registerAgent(
        {
          source: agent.source,
          id: agent.id,
          name: agent.name,
          supported: agent.supported,
          featured: agent.featured,
          ...(agent.iconUrl == null ? {} : { iconUrl: agent.iconUrl }),
        },
        { makeDefault: false },
      );
  const launchDefault = getDefaultRegisteredAgent();
  if (launchDefault === null) return;
  if (saved[inAppEnabledKey(launchDefault.source, launchDefault.id)] !== false) return;
  reassignDefaultIfDisabled(agentKey(launchDefault), (candidate) =>
    isInAppAgentEnabled(saved, candidate.source, candidate.id, true, candidate.supported),
  );
}

function byLabel(a: MenuRow, b: MenuRow): number {
  return a.label.localeCompare(b.label);
}

function MenuGroups({
  inApp,
  terminal,
  external,
  inAppNote,
  catalogPending,
}: {
  readonly inApp: readonly MenuRow[];
  readonly terminal: readonly MenuRow[];
  readonly external: readonly MenuRow[];
  readonly inAppNote: ReactNode;
  readonly catalogPending: boolean;
}) {
  const { t } = useLingui();
  const matches = useSettingsListFinderMatch();
  const searching = useSettingsListFinderQuery().trim() !== '';
  const [unfoldedAbove, setUnfoldedAbove] = useState<ReadonlySet<string> | null>(null);
  const found = (rows: readonly MenuRow[]) =>
    rows.filter((row) => {
      const keywords = row.keywords ?? [];
      return matches(
        row.label,
        ...(row.fullName === undefined ? [] : [row.fullName]),
        ...keywords,
        ...keywords.map((keyword) => `${row.label} ${keyword}`),
      );
    });
  const inAppFound = found(inApp);
  const terminalFound = found(terminal);
  const externalFound = found(external);
  const above = inApp.filter((row) => !row.folded);
  const folded = inApp.filter((row) => row.folded).sort(byLabel);
  const hiddenCount = folded.length;
  const foldable = !searching && hiddenCount > 1;
  const inAppShown = searching
    ? [...inAppFound].sort(byLabel)
    : !foldable
      ? [...above, ...folded]
      : unfoldedAbove === null
        ? above
        : [
            ...inApp.filter((row) => unfoldedAbove.has(row.key)),
            ...inApp.filter((row) => !unfoldedAbove.has(row.key)).sort(byLabel),
          ];
  return (
    <SettingsListFinderResults
      found={
        catalogPending ||
        !searching ||
        inAppFound.length + terminalFound.length + externalFound.length > 0
      }
      emptyLabel={t`No agents match your search.`}
    >
      <MenuGroup label={t`In OpenKnowledge`} hideLabel rows={inAppShown} note={inAppNote}>
        {foldable ? (
          <Button
            variant="ghost-mono"
            size="sm"
            className="self-start"
            aria-expanded={unfoldedAbove !== null}
            onClick={() =>
              setUnfoldedAbove(unfoldedAbove === null ? new Set(above.map((row) => row.key)) : null)
            }
          >
            {unfoldedAbove === null ? t`Show ${hiddenCount} more` : t`Show less`}
          </Button>
        ) : null}
      </MenuGroup>
      <MenuGroup
        label={t`Also found on this computer`}
        description={t`Show these in the composer too.`}
        rows={[...terminalFound, ...externalFound]}
      />
    </SettingsListFinderResults>
  );
}

function MenuGroup({
  label,
  hideLabel = false,
  description,
  rows,
  note = null,
  children = null,
}: {
  readonly label: string;
  readonly hideLabel?: boolean;
  readonly description?: string;
  readonly rows: readonly MenuRow[];
  readonly note?: ReactNode;
  readonly children?: ReactNode;
}) {
  if (rows.length === 0 && note === null && children === null) return null;
  return (
    <fieldset className="flex min-w-0 flex-col gap-2">
      <legend className={hideLabel ? 'sr-only' : 'mb-1 text-sm font-medium'}>{label}</legend>
      {description === undefined ? null : (
        <p className="-mt-1 mb-1 text-1sm text-muted-foreground">{description}</p>
      )}
      {note}
      {rows.length > 0 ? (
        <SettingsActionGroup>
          {rows.map((row) => (
            <MenuSwitch key={row.key} row={row} />
          ))}
        </SettingsActionGroup>
      ) : null}
      {children}
    </fieldset>
  );
}

function MenuSwitch({ row }: { readonly row: MenuRow }) {
  const section = useSettingsSection();
  const setting = useSetting('agents.inMenus', {
    setting: row.fullName ?? row.label,
    identity: row.key,
    location: section.location,
    open: section.open,
  });
  const write = useSavedCheck<boolean, void>({
    status: setting.status,
    saving: setting.saving,
    commit: (shown, handlers) => setting.set((saved) => ({ ...saved, [row.key]: shown }), handlers),
  });
  return (
    <SettingsSwitchRowBody<MenuValues, boolean, void>
      name={`menus.${fieldOf(row.key)}`}
      entry={null}
      label={row.label}
      icon={row.icon}
      {...(row.opens === undefined ? {} : { badge: <OpensBadge opens={row.opens} /> })}
      {...(row.description === undefined ? {} : { description: row.description })}
      write={write}
      viewOnly={!setting.canChange}
      readOnly={setting.writing}
      intent={(shown) => shown}
    />
  );
}

function OpensBadge({ opens }: { readonly opens: 'terminal' | 'app' }) {
  const { t } = useLingui();
  return (
    <Badge variant="gray">
      {opens === 'terminal' ? <SquareTerminal aria-hidden /> : <ArrowUpRight aria-hidden />}
      <span>{opens === 'terminal' ? t`Terminal` : t`External app`}</span>
    </Badge>
  );
}
