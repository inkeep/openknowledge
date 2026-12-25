import type { Dialog as DialogPrimitive } from '@base-ui/react/dialog';
import { Fieldset } from '@base-ui/react/fieldset';
import {
  type AgentId,
  type BlockedReason,
  type ConnectionCell,
  requiresExplicitConsent,
  type SatisfierId,
} from '@inkeep/openknowledge-core/agent-registry';
import { EDITOR_LABELS } from '@inkeep/openknowledge-core/constants/editors';
import { plural } from '@lingui/core/macro';
import { Trans, useLingui } from '@lingui/react/macro';
import { Info, TriangleAlert } from 'lucide-react';
import { type ReactNode, useId, useReducer, useState } from 'react';
import { ErrorDetails } from '@/components/ErrorDetails';
import { EntityName, renderEntityName, renderFilePath } from '@/components/entity-name';
import {
  type AgentConnection,
  ConnectionAgentIcon,
  installedCount,
  partsForConnection,
  SETUP_PARTS,
  setupBlockedBy,
} from '@/components/settings/AgentConnectionDialogs';
import {
  type ConnectionApplyOutcome,
  canWiden,
  EDITING_CONNECTION,
  type SharedRemovalChoice,
  sharedChoiceOf,
  transitionConnectionApply,
} from '@/components/settings/agent-connection-apply-state';
import type { connectedRoutes } from '@/components/settings/agent-connection-status';
import { Badge } from '@/components/ui/base-badge';
import { Button } from '@/components/ui/base-button';
import { Checkbox } from '@/components/ui/base-checkbox';
import {
  Dialog,
  DialogBody,
  DialogCancel,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/base-dialog';
import { Field, FieldLabel } from '@/components/ui/base-field';
import { Tooltip, TooltipContent, TooltipTrigger } from '@/components/ui/base-tooltip';
import { connectionPathDisplay, sharedPathDisplays } from '@/lib/agent-connection-paths';
import { type ApplyAgentConnectionsResult, applyFailure } from '@/lib/agent-connections';
import { guidanceText, mcpServerLabel, troubleshootingText } from '@/lib/agent-guidance-copy';
import { okCliCommandName } from '@/lib/channel-cli-copy';
import { thisComputerLabel } from '@/lib/platform-labels';
import { SKILL_KEPT_IN_PLACE } from '@/lib/skill-install-messages';
import { formatToolList } from '@/lib/tool-list-format';
import { SettingsActionGroup, SettingsRowLabel } from '@/settings/kit/settings-action-row';
import { SETTINGS_ROW_BOX_CLASS } from '@/settings/kit/settings-row-classes';

export type ConnectionParts = ReturnType<typeof partsForConnection>;
const CONNECTION_PARTS = ['projectMcp', 'projectSkill', 'globalMcp', 'discoverySkill'] as const;
type VisiblePart = (typeof SETUP_PARTS)[number];

type ConnectionSaveResult =
  | ApplyAgentConnectionsResult
  | { readonly kind: 'saved-not-ready'; readonly message: string };

export interface ConnectToolDialogProps {
  readonly connection: AgentConnection;
  readonly open: boolean;
  readonly onOpenChange: (open: boolean) => void;
  readonly onSave: (
    parts: ConnectionParts,
    alsoRemove?: readonly SatisfierId[],
  ) => Promise<ConnectionSaveResult>;
  readonly closeAfterSave?: () => void;
  readonly validateSave?: (parts: ConnectionParts) => string | null;
  readonly alternateAction?: {
    readonly label: ReactNode;
    readonly onClick: () => void;
    readonly preference?: {
      readonly checked: boolean;
      readonly label: ReactNode;
      readonly onCheckedChange: (checked: boolean) => void;
    };
  };
  readonly isInstalled?: (agentId: AgentId) => boolean;
  readonly routes?: ReturnType<typeof connectedRoutes>;
  readonly showRouteBadges?: boolean;
  readonly finalFocus?: DialogPrimitive.Popup.Props['finalFocus'];
}

function initialParts(connection: AgentConnection): ConnectionParts {
  const current = partsForConnection(connection);
  if (installedCount(current) > 0) return current;
  const available = (part: VisiblePart) => {
    const cell = connection.cells[part];
    return (
      cell !== undefined && cell.disabledReason === null && !requiresExplicitConsent(cell.state)
    );
  };
  return {
    ...current,
    globalMcp: available('globalMcp'),
    discoverySkill: available('discoverySkill'),
  };
}

export function ConnectToolDialog({
  connection,
  open,
  onOpenChange,
  onSave,
  closeAfterSave,
  finalFocus,
  validateSave,
  isInstalled,
  routes = { mcp: false, cliSkill: false },
  showRouteBadges = false,
  alternateAction,
}: ConnectToolDialogProps) {
  const { i18n, t } = useLingui();
  const preference = alternateAction?.preference;
  const preferenceId = useId();
  const nothingToSaveId = useId();
  const [draft, setDraft] = useState(() => initialParts(connection));
  const [submitted, setSubmitted] = useState<ConnectionParts | null>(null);
  const [apply, sendApply] = useReducer(transitionConnectionApply, EDITING_CONNECTION);
  const saving = apply.kind === 'applying';
  const sharedChoice = sharedChoiceOf(apply);
  const notice = apply.kind === 'editing' ? apply.notice : null;
  const baseline = partsForConnection(connection);
  const effective = {
    ...draft,
    projectMcp: baseline.projectMcp,
    projectSkill: baseline.projectSkill,
  };
  const changed = CONNECTION_PARTS.some((part) => effective[part] !== baseline[part]);
  const introduction =
    connection.id === 'codex'
      ? t`Choose what OpenKnowledge sets up for Codex in the terminal, IDE and ChatGPT app.`
      : connection.id === 'claude'
        ? t`Choose what OpenKnowledge sets up for Claude. Covers the Claude Code terminal and the Claude app Code tab.`
        : connection.id === 'cursor'
          ? t`Choose what OpenKnowledge sets up for the Cursor editor and cursor-agent.`
          : t`Choose what OpenKnowledge sets up for ${connection.label}.`;

  const name = connection.label;
  const neverOpened = setupBlockedBy(connection) === 'structural-na';
  const overwriting = CONNECTION_PARTS.some((part) => {
    const cell = connection.cells[part];
    return effective[part] && cell !== undefined && requiresExplicitConsent(cell.state);
  });
  const removingCount = CONNECTION_PARTS.filter(
    (part) => connection.cells[part]?.checked === true && !effective[part],
  ).length;
  const addingCount = CONNECTION_PARTS.filter((part) => {
    const cell = connection.cells[part];
    return cell !== undefined && effective[part] && !cell.checked;
  }).length;
  const removingOnly = removingCount > 0 && addingCount === 0;
  const disconnecting = removingOnly && CONNECTION_PARTS.every((part) => !effective[part]);
  const widenable = canWiden(sharedChoice);
  const copiesRemovingCount = removingCount + (sharedChoice?.copies ?? 1) - 1;
  const statusNote =
    sharedChoice !== null && widenable
      ? sharedChoice.tools !== null
        ? addingCount > 0
          ? t`Removes it for ${sharedChoice.tools}. ${plural(addingCount, { one: '# added', other: '# added' })} · ${plural(copiesRemovingCount, { one: '# removed', other: '# removed' })}`
          : t`Removes it for ${sharedChoice.tools}. ${plural(copiesRemovingCount, { one: '# removed', other: '# removed' })}`
        : addingCount > 0
          ? t`Removes it for ${connection.label} and ${sharedChoice.peers}. ${plural(addingCount, { one: '# added', other: '# added' })} · ${plural(removingCount, { one: '# removed', other: '# removed' })}`
          : t`Removes it for ${connection.label} and ${sharedChoice.peers}. ${plural(removingCount, { one: '# removed', other: '# removed' })}`
      : disconnecting
        ? t`This disconnects ${connection.label} from OpenKnowledge.`
        : null;
  const savedNotReady = notice?.kind === 'saved-not-ready';
  const unsaved =
    changed &&
    (!savedNotReady ||
      (submitted !== null && CONNECTION_PARTS.some((part) => effective[part] !== submitted[part])));
  const opensOnly =
    alternateAction !== undefined && !saving && !savedNotReady && !changed && sharedChoice === null;
  const nothingToSave = !saving && !savedNotReady && sharedChoice === null && !changed;
  const offersOpen = opensOnly || (alternateAction !== undefined && savedNotReady);

  function save() {
    const validationMessage = validateSave?.(effective) ?? null;
    if (validationMessage !== null) {
      sendApply({ kind: 'refused', message: validationMessage });
      return;
    }
    const next = transitionConnectionApply(apply, { kind: 'submitted' });
    if (next.kind !== 'applying') return;
    sendApply({ kind: 'submitted' });
    setSubmitted(effective);
    void onSave(effective, next.widening.length === 0 ? undefined : next.widening)
      .then((result): ConnectionApplyOutcome => {
        if ('kind' in result) return { kind: 'saved-not-ready', message: result.message };
        if (result.ok) return { kind: 'applied' };
        const choice = sharedRemovalChoice(result, connection, i18n.locale);
        return choice === null ? { kind: 'failed', result } : { kind: 'shared', choice };
      })
      .catch(
        (error: unknown): ConnectionApplyOutcome => ({
          kind: 'failed',
          result: applyFailure(error),
        }),
      )
      .then((outcome) => {
        sendApply({ kind: 'answered', outcome });
        if (outcome.kind !== 'applied') return;
        if (closeAfterSave === undefined) onOpenChange(false);
        else closeAfterSave();
      });
  }

  return (
    <Dialog
      open={open}
      onOpenChange={(next, details) => {
        if (details.reason === 'escape-key' && details.event.defaultPrevented) {
          details.cancel();
          return;
        }
        if (!saving) onOpenChange(next);
      }}
    >
      <DialogContent
        className="sm:max-w-lg [&>[data-slot=dialog-close]]:hidden"
        finalFocus={finalFocus}
        aria-busy={saving}
      >
        <DialogHeader>
          <DialogTitle>
            <span className="flex items-center gap-2">
              <ConnectionAgentIcon agentId={connection.id} className="size-5" />
              <span>{name}</span>
            </span>
          </DialogTitle>
          <DialogDescription>
            {neverOpened ? (
              <Trans>
                <EntityName>{name}</EntityName> has never been opened, so open it with your request
                now and set it up next time.
              </Trans>
            ) : (
              introduction
            )}
            {routes.cliSkill ? (
              <>
                {' '}
                <CliRouteNote
                  skillShared={
                    connection.cells.discoverySkill !== undefined &&
                    skillSharing(connection.cells.discoverySkill, isInstalled).locked
                  }
                />
              </>
            ) : null}
          </DialogDescription>
          {showRouteBadges && (routes.mcp || routes.cliSkill) ? (
            <div className="flex flex-wrap gap-1">
              {routes.mcp ? (
                <Badge variant="gray">
                  <Trans>MCP</Trans>
                </Badge>
              ) : null}
              {routes.cliSkill ? (
                <Badge variant="gray">
                  <Trans>CLI + Skill</Trans>
                </Badge>
              ) : null}
            </div>
          ) : null}
        </DialogHeader>
        <DialogBody>
          <Fieldset.Root className="flex flex-col gap-2">
            <Fieldset.Legend className="sr-only">
              {thisComputerLabel(globalThis.window?.okDesktop?.platform, t)}
            </Fieldset.Legend>
            <SettingsActionGroup>
              {SETUP_PARTS.map((part) => {
                const cell = connection.cells[part];
                return cell === undefined ? null : (
                  <ToolPartRow
                    key={part}
                    part={part}
                    cell={cell}
                    checked={draft[part]}
                    isInstalled={isInstalled}
                    connectionName={connection.label}
                    onCheckedChange={(checked) => {
                      setDraft((current) => ({ ...current, [part]: checked }));
                      sendApply({ kind: 'edited' });
                    }}
                  />
                );
              })}
            </SettingsActionGroup>
          </Fieldset.Root>
          {preference === undefined || !offersOpen ? null : (
            <Field>
              <div className="flex items-center gap-2">
                <Checkbox
                  id={preferenceId}
                  checked={preference.checked}
                  onCheckedChange={preference.onCheckedChange}
                />
                <FieldLabel htmlFor={preferenceId}>{preference.label}</FieldLabel>
              </div>
            </Field>
          )}
          {notice?.kind === 'shared' ? (
            <SharedRemovalNote choice={notice.choice} />
          ) : notice?.kind === 'invalid' ? (
            <p role="alert" className="text-sm text-destructive">
              {notice.message}
            </p>
          ) : notice?.kind === 'saved-not-ready' ? (
            <p role="status" className="text-sm text-muted-foreground">
              {notice.message}
            </p>
          ) : notice?.kind === 'failed' ? (
            <ApplyFailureAlert result={notice.result} />
          ) : null}
        </DialogBody>
        <DialogFooter>
          <p
            role="status"
            className="me-auto flex items-center gap-1.5 text-xs text-muted-foreground sm:self-center"
            aria-atomic="true"
          >
            {statusNote !== null ? (
              <span>{statusNote}</span>
            ) : unsaved ? (
              <>
                <span aria-hidden className="size-1.5 shrink-0 rounded-full bg-primary" />
                <span>{t`Unsaved changes`}</span>
              </>
            ) : null}
          </p>
          <DialogCancel render={<Button variant="outline-mono" />} disabled={saving}>
            <Trans>Cancel</Trans>
          </DialogCancel>
          {savedNotReady && alternateAction !== undefined ? (
            <Button variant="ghost-mono" onClick={alternateAction.onClick}>
              {alternateAction.label}
            </Button>
          ) : null}
          {opensOnly ? (
            <Button onClick={alternateAction.onClick}>{alternateAction.label}</Button>
          ) : nothingToSave ? (
            <Tooltip>
              <TooltipTrigger
                aria-describedby={nothingToSaveId}
                render={
                  <Button
                    disabled
                    focusableWhenDisabled
                    // oxlint-disable-next-line shadcn/no-restyle -- Focusable disabled Save keeps its idle colors while its tooltip receives pointer events.
                    className="data-disabled:pointer-events-auto data-disabled:cursor-not-allowed data-disabled:hover:bg-primary! data-disabled:active:translate-y-0!"
                  />
                }
              >
                {t`Save`}
              </TooltipTrigger>
              <TooltipContent>{t`No changes to save`}</TooltipContent>
              <span id={nothingToSaveId} className="sr-only">
                {t`No changes to save`}
              </span>
            </Tooltip>
          ) : (
            <Button
              variant={overwriting || removingCount > 0 ? 'destructive' : 'default'}
              disabled={saving || (sharedChoice !== null && !widenable)}
              focusableWhenDisabled={saving}
              onClick={save}
            >
              {saving ? (
                t`Saving`
              ) : widenable && sharedChoice !== null ? (
                <WidenLabel choice={sharedChoice} />
              ) : overwriting ? (
                t`Replace and save`
              ) : removingOnly ? (
                disconnecting ? (
                  t`Remove from ${name}`
                ) : (
                  t`Remove`
                )
              ) : alternateAction === undefined ? (
                t`Save`
              ) : (
                t`Save and open`
              )}
            </Button>
          )}
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

type ReportedAction = ApplyAgentConnectionsResult['report']['actions'][number];

function ApplyFailureAlert({ result }: { result: ApplyAgentConnectionsResult }) {
  const { t } = useLingui();
  const titleOf = ({ piece, scope }: ReportedAction): string | null => {
    if (scope !== 'user') return null;
    if (piece === 'mcp') return t`Global MCP server`;
    return piece === 'skill' ? t`Skill` : null;
  };
  const detailFor = (failed: ReportedAction, cause: string | undefined): ReactNode => {
    switch (failed.errorId) {
      case 'surface-missing':
        return t`This agent has no file of this kind on this device yet. Open the agent once, then try again.`;
      case 'foreign-artifact':
        return t`OpenKnowledge does not recognize this entry, and cannot safely replace it in this file's format.`;
      case 'kept-changed-copy':
        return t(SKILL_KEPT_IN_PLACE);
      case 'no-writer':
      case 'not-installable':
        return t`This agent gives OpenKnowledge no way to set this up for you. Its setup guide has the manual steps.`;
      case 'write-declined':
        return t`OpenKnowledge left this file alone because it could not parse it safely. Fix the file by hand, then try again.`;
      case 'file-not-plain-json':
        return t`OpenKnowledge left this file alone because it can only edit plain JSON. OpenClaw also accepts other forms, so the file may be fine. Its setup guide has the manual steps.`;
      case 'file-too-large':
        return t`OpenKnowledge left this file alone because it is larger than 10 MB. The agent's setup guide has the manual steps.`;
      case 'write-failed':
      case 'executor-threw':
      case 'unrecognized-outcome':
        if (cause !== undefined) {
          const name = renderEntityName(agentLabel(failed.agentId));
          return <Trans>OpenKnowledge couldn't change this file for {name}.</Trans>;
        }
        return t`Writing this file failed. Check the OpenKnowledge log for the reason.`;
      default:
        return null;
    }
  };
  const rows = result.report.actions
    .filter((action) => action.errorId !== undefined)
    .map((failed) => {
      const failure = result.failures?.find(
        ({ satisfierId }) => satisfierId === failed.satisfierId,
      );
      return {
        key: failed.satisfierId,
        title: titleOf(failed),
        detail: detailFor(failed, failure?.detail),
        path: failure?.path,
        cause: failure?.detail,
      };
    })
    .filter((row) => row.detail !== null);

  if (rows.length === 0) {
    return (
      <div role="alert" className="flex flex-col gap-1 text-sm text-destructive">
        <p>
          <Trans>Something went wrong. Please try again.</Trans>
        </p>
        {result.error === undefined ? null : (
          <code className="block wrap-break-word font-mono text-xs opacity-80">{result.error}</code>
        )}
      </div>
    );
  }

  const causes = rows.flatMap(({ title, cause }) =>
    cause === undefined ? [] : [title === null ? cause : `${title}\n${cause}`],
  );
  return (
    <div className="flex flex-col gap-2 text-sm">
      <div role="alert" className="flex flex-col gap-2 text-destructive">
        {rows.map((row) => (
          <div key={row.key} className="flex flex-col gap-1">
            {row.title === null ? null : <p className="font-medium">{row.title}</p>}
            <p>{row.detail}</p>
            {row.path === undefined ? null : (
              <p className="text-xs text-foreground">{renderFilePath(row.path)}</p>
            )}
          </div>
        ))}
      </div>
      {causes.length === 0 ? null : <ErrorDetails detail={causes.join('\n\n')} />}
    </div>
  );
}

function agentLabel(agentId: AgentId): string {
  const labels: Partial<Record<AgentId, string>> = EDITOR_LABELS;
  return labels[agentId] ?? agentId;
}

function sharedRemovalChoice(
  result: ApplyAgentConnectionsResult,
  connection: AgentConnection,
  locale: string,
): SharedRemovalChoice | null {
  const shared = result.report.conflicts.filter(
    (conflict) => conflict.kind === 'unresolved-shared-copy',
  );
  const cells = Object.values(connection.cells);
  const own = new Set(cells.map((cell) => cell.satisfierId));
  const peerSatisfierIds = [...new Set(shared.flatMap((conflict) => conflict.satisfierIds))].filter(
    (id) => !own.has(id),
  );
  const peerAgentIds = [...new Set(shared.flatMap((conflict) => conflict.agentIds))].filter(
    (id) => id !== connection.id,
  );
  if (peerSatisfierIds.length === 0 && peerAgentIds.length === 0) return null;
  const paths = [
    ...new Set(
      shared
        .map(
          (conflict) =>
            connectionPathDisplay(conflict.pathId) ??
            cells.find((cell) => conflict.satisfierIds.includes(cell.satisfierId))?.resolvedPath ??
            null,
        )
        .filter((path): path is string => path !== null),
    ),
  ];
  const copies = peerSatisfierIds.length;
  return {
    peers: formatToolList(peerAgentIds.map(agentLabel), locale),
    tools:
      peerAgentIds.length > 1
        ? formatToolList([connection.label, ...peerAgentIds.map(agentLabel)], locale)
        : null,
    copies,
    path: paths.length === 1 && copies <= 1 ? paths[0] : null,
    peerSatisfierIds,
  };
}

function SharedFolderText({
  owners,
  lockedFor,
}: {
  owners: readonly AgentId[];
  lockedFor?: string;
}) {
  const { i18n, t } = useLingui();
  const alsoAffects = formatToolList(owners.map(agentLabel), i18n.locale);
  if (lockedFor !== undefined)
    return t`This setup is shared with ${alsoAffects}, so it can't be turned off for ${lockedFor} alone.`;
  return owners.length > 1
    ? t`This setup is shared with ${alsoAffects}.`
    : t`This folder is also ${alsoAffects}'s.`;
}

function WidenLabel({ choice }: { choice: SharedRemovalChoice }) {
  return (
    <span>
      {choice.tools === null ? <Trans>Remove for both</Trans> : <Trans>Remove for all</Trans>}
    </span>
  );
}

function SharedRemovalNote({ choice }: { choice: SharedRemovalChoice }) {
  const { peers, path } = choice;

  return (
    <div role="status" className="rounded-md border bg-muted/50 p-3 text-sm">
      {path === null ? (
        <Trans>
          This setup is shared with {peers}. Removing it here removes it for {peers} too.
        </Trans>
      ) : (
        <Trans>
          This setup is shared with {peers} through <code className="font-mono">{path}</code>.
          Removing it here removes it for {peers} too.
        </Trans>
      )}
    </div>
  );
}

function skillSharing(cell: ConnectionCell, isInstalled?: (agentId: AgentId) => boolean) {
  const sharedFolderWith =
    cell.disabledReason !== null || cell.piece !== 'skill'
      ? []
      : isInstalled === undefined
        ? cell.sharedFolderWith
        : cell.sharedFolderWith.filter(isInstalled);
  return {
    sharedFolderWith,
    locked: isInstalled !== undefined && cell.checked && sharedFolderWith.length > 0,
  };
}

function CliRouteNote({ skillShared }: { readonly skillShared: boolean }) {
  const commandName = okCliCommandName();
  return (
    <span>
      {skillShared ? (
        <Trans>
          Also connected through the <code className="inline-code">{commandName}</code> command and
          the Skill. This route stays connected while other tools on this device share the Skill.
        </Trans>
      ) : (
        <Trans>
          Also connected through the <code className="inline-code">{commandName}</code> command and
          the Skill. Turning off Skill disconnects this route.
        </Trans>
      )}
    </span>
  );
}

function ToolPartRow({
  part,
  cell,
  checked,
  isInstalled,
  connectionName,
  onCheckedChange,
}: {
  readonly part: VisiblePart;
  readonly cell: ConnectionCell;
  readonly checked: boolean;
  readonly isInstalled?: (agentId: AgentId) => boolean;
  readonly connectionName: string;
  readonly onCheckedChange: (checked: boolean) => void;
}) {
  const { t } = useLingui();
  const id = useId();
  const label = part === 'globalMcp' ? t`Global MCP server` : t`Skill`;
  const source = cell.skillSource;
  const disabled = cell.disabledReason !== null || source?.edited === true;
  const { sharedFolderWith, locked } = skillSharing(cell, isInstalled);
  const isWarning = cell.exception === 'warning' || cell.exception === 'error';
  const warning = !isWarning
    ? null
    : source !== undefined
      ? source.edited
        ? t`This entry changed after ${source.edition} wrote it. Move it aside before turning on Skill.`
        : t`${source.edition} set this up. Turning it on moves it to ${source.target}.`
      : cell.state === 'foreign'
        ? t`OpenKnowledge does not recognize this entry, and cannot safely replace it in this file's format.`
        : cell.state === 'foreign-replaceable'
          ? t`OpenKnowledge does not recognize this entry. Turning it on replaces it.`
          : t`This entry changed after OpenKnowledge wrote it. Turning it on replaces it.`;
  const reasons: Record<BlockedReason, string> = {
    foreign: t`OpenKnowledge does not recognize this entry, and cannot safely replace it in this file's format.`,
    'structural-na': t`This agent has no file of this kind on this device yet. You can turn this on once the agent has been opened.`,
    'not-installable': t`This agent gives OpenKnowledge no way to set this up for you. Its setup guide has the manual steps.`,
    'agent-undetected': t`OpenKnowledge could not find this agent on this device.`,
  };
  const server = mcpServerLabel();
  const info =
    cell.disabledReason !== null
      ? reasons[cell.disabledReason]
      : cell.state === 'foreign-replaceable'
        ? t`Replaces the existing ${server} entry in this file. Other servers in the file are left alone.`
        : part === 'globalMcp'
          ? t`Adds a global OpenKnowledge MCP entry for this agent.`
          : t`Installs the OpenKnowledge Skill for this agent.`;
  const path =
    disabled && !isWarning ? null : (cell.resolvedPath ?? connectionPathDisplay(cell.pathId));
  const sharedPaths =
    cell.resolvedPath === undefined && !(disabled && !isWarning)
      ? sharedPathDisplays(cell.pathId, cell.sharedFolderWith)
      : [];
  const description =
    part === 'globalMcp'
      ? guidanceText(cell.guidance)
      : t`Puts the OpenKnowledge Skill in this agent's machine-wide skills folder, so it can reach your OpenKnowledge brains from any folder.`;
  const notes =
    cell.checked && !disabled
      ? cell.troubleshooting.flatMap((ref) => {
          const text = troubleshootingText(ref);
          return text === null ? [] : [text];
        })
      : [];
  return (
    <Field disabled={disabled || locked}>
      <div className={SETTINGS_ROW_BOX_CLASS}>
        <div className="grid grid-cols-[auto_minmax(0,1fr)] items-center gap-x-3 gap-y-0.5 wrap-anywhere">
          <Checkbox
            checked={checked}
            disabled={disabled || locked}
            aria-describedby={id}
            onCheckedChange={onCheckedChange}
          />
          <div className="flex items-center gap-1">
            <FieldLabel>
              <SettingsRowLabel label={label} />
            </FieldLabel>
            <Tooltip>
              <TooltipTrigger
                render={
                  <Button
                    variant="ghost"
                    size="icon-sm"
                    aria-label={
                      warning === null
                        ? t`More information about ${label}`
                        : t`Why ${label} needs attention`
                    }
                  />
                }
              >
                {warning === null ? (
                  <Info aria-hidden />
                ) : (
                  <TriangleAlert aria-hidden className="text-warning" />
                )}
              </TooltipTrigger>
              <TooltipContent>
                <span className="flex flex-col gap-1.5">
                  {warning === null ? null : <span className="font-medium">{warning}</span>}
                  {disabled && warning !== null ? null : <span>{info}</span>}
                  {path === null ? null : <code className="wrap-anywhere font-mono">{path}</code>}
                  {sharedPaths.map((value) => (
                    <code key={value} className="wrap-anywhere font-mono">
                      {value}
                    </code>
                  ))}
                </span>
              </TooltipContent>
            </Tooltip>
          </div>
          <div id={id} className="col-start-2 flex flex-col gap-1.5 text-sm text-muted-foreground">
            {description === null ? null : <p>{description}</p>}
            {warning === null ? null : <p className="text-warning">{warning}</p>}
            {source?.edited && path !== null ? renderFilePath(path) : null}
            {notes.map((note) => (
              <p key={note}>{note}</p>
            ))}
            {cell.alsoLoads.map((path) => (
              <p key={path} className="text-warning">
                {t`An older open-knowledge skill at ${path} also loads. Delete it if you no longer use it.`}
              </p>
            ))}
            {sharedFolderWith.length === 0 ? null : (
              <p className="text-warning">
                <SharedFolderText
                  owners={sharedFolderWith}
                  lockedFor={locked ? connectionName : undefined}
                />
              </p>
            )}
          </div>
        </div>
      </div>
    </Field>
  );
}
