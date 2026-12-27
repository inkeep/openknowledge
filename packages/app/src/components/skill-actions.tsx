import type { SkillScope, SkillsListEntry } from '@inkeep/openknowledge-core/schemas/api';
import { isReservedSkillName } from '@inkeep/openknowledge-core/skills-catalog/served-skill';
import { Trans, useLingui } from '@lingui/react/macro';
import {
  ArrowLeftRight,
  Copy,
  CopyPlus,
  Eye,
  FilePlus,
  FolderInput,
  FolderOpen,
  GitMerge,
  PencilLine,
  Trash2,
} from 'lucide-react';
import { type ReactNode, useState } from 'react';
import { EntityName, renderEntityNameList } from '@/components/entity-name';
import { FailedSkillNames } from '@/components/FailedSkillNames';
import { OpenInAgentContextSubmenu } from '@/components/handoff/OpenInAgentContextSubmenu';
import { OpenInAgentEmptySpaceSubmenu } from '@/components/handoff/OpenInAgentEmptySpaceSubmenu';
import {
  buildSkillHandoffInput,
  useHandoffDispatch,
} from '@/components/handoff/useHandoffDispatch';
import { useInstalledAgents } from '@/components/handoff/useInstalledAgents';
import { SkillDeleteDialog } from '@/components/SkillDeleteDialog';
import {
  SkillFileCreateDialog,
  type SkillFileCreateTarget,
} from '@/components/SkillFileCreateDialog';
import {
  SkillFileDeleteDialog,
  type SkillFileDeleteTarget,
} from '@/components/SkillFileDeleteDialog';
import {
  SkillFileRenameDialog,
  type SkillFileRenameTarget,
} from '@/components/SkillFileRenameDialog';
import { SkillForkResolveDialog } from '@/components/SkillForkResolveDialog';
import { SkillRenameDialog } from '@/components/SkillRenameDialog';
import { SkillScopeMoveDialog, type SkillScopeMoveTarget } from '@/components/SkillScopeMoveDialog';
import {
  SkillMenuGroup,
  SkillMenuItem,
  type SkillMenuKind,
  SkillMenuSeparator,
  SkillMenuSub,
  SkillMenuSubContent,
  SkillMenuSubTrigger,
} from '@/components/skill-menu-primitives';
import { useOpenSkill } from '@/hooks/use-open-skill';
import { copyFullPathWithToast, copyRelativePathWithToast } from '@/lib/copy-text-with-toast';
import { machineSkillsHidden } from '@/lib/device-skills';
import { beginSkillWrite, endSkillWrite } from '@/lib/documents-events';
import { revealInFileManagerLabel } from '@/lib/platform-labels';
import { takeBrainRequestScope } from '@/lib/public-api-client';
import { useCanChangeSkillsIn } from '@/lib/skill-change-access';
import { useSkillMoveToAgents } from '@/lib/skill-move-to-agents';
import {
  isBrainBehaviorSkill,
  isGlobalSkillFork,
  skillCopyHost,
  skillDir,
  useSkillScopeLabels,
} from '@/lib/skill-scope';
import { duplicateSkill, reimportSkillsBulk } from '@/lib/skills-api';
import { toast } from '@/lib/toast';
import { showUnconfirmedSkillChange } from '@/lib/unconfirmed-change-toast';
import { useBrain } from '@/lib/use-brain';

export interface SkillActions {
  duplicate: (skill: SkillsListEntry, existingNames: ReadonlySet<string>) => Promise<void>;
  updateAllFromSource: (input: {
    scope: SkillScope;
    skills: readonly Pick<SkillsListEntry, 'name' | 'modified'>[];
    sourceLabel: string;
  }) => Promise<void>;
  requestDelete: (skill: SkillsListEntry) => void;
  requestResolveFork: (skill: SkillsListEntry) => void;
  requestRename: (skill: SkillsListEntry, existingNames: ReadonlySet<string>) => void;
  requestScopeMove: (skill: SkillsListEntry, toScope: SkillScope) => void;
  requestFileRename: (skill: SkillsListEntry, filePath: string, host?: string) => void;
  requestFileDelete: (skill: SkillsListEntry, filePath: string, host?: string) => void;
  requestFileCreate: (skill: SkillsListEntry, prefix?: string) => void;
  dialogs: ReactNode;
}

export function useSkillActions(): SkillActions {
  const { i18n } = useLingui();
  const openSkill = useOpenSkill();
  const [deleteTarget, setDeleteTarget] = useState<SkillsListEntry | null>(null);
  const [forkTarget, setForkTarget] = useState<SkillsListEntry | null>(null);
  const [renameTarget, setRenameTarget] = useState<{
    skill: SkillsListEntry;
    existingNames: ReadonlySet<string>;
  } | null>(null);
  const [scopeMoveTarget, setScopeMoveTarget] = useState<SkillScopeMoveTarget | null>(null);
  const [fileRenameTarget, setFileRenameTarget] = useState<SkillFileRenameTarget | null>(null);
  const [fileDeleteTarget, setFileDeleteTarget] = useState<SkillFileDeleteTarget | null>(null);
  const [fileCreateTarget, setFileCreateTarget] = useState<SkillFileCreateTarget | null>(null);

  async function duplicate(skill: SkillsListEntry, existingNames: ReadonlySet<string>) {
    const host = skill.scope === 'project' ? skillCopyHost(skill) : undefined;
    const result = await duplicateSkill({
      scope: skill.scope,
      name: skill.name,
      host,
      existingNames,
    });
    if (!result.ok && result.unconfirmed) {
      showUnconfirmedSkillChange(skill.name);
      return;
    }
    if (!result.ok) {
      const skillName = <EntityName>{skill.name}</EntityName>;
      const detail = <>{result.error}</>;
      toast.show({
        title: (
          <Trans>
            Couldn't duplicate {skillName}: {detail}
          </Trans>
        ),
        tone: 'error',
      });
      return;
    }
    const duplicateName = <EntityName>{result.name}</EntityName>;
    toast.show({ title: <Trans>Duplicated to {duplicateName}</Trans>, tone: 'success' });
    openSkill(skill.scope, result.name, { path: result.path });
  }

  async function updateAllFromSource(input: {
    scope: SkillScope;
    skills: readonly Pick<SkillsListEntry, 'name' | 'modified'>[];
    sourceLabel: string;
  }) {
    if (input.skills.length === 0) return;
    const marked = new Set(input.skills.filter(({ modified }) => modified).map(({ name }) => name));
    const names = input.skills.map(({ name }) => name).filter((name) => !marked.has(name));
    const requestScope = input.scope === 'project' ? takeBrainRequestScope() : undefined;
    for (const name of names) beginSkillWrite(input.scope, name);
    const result = await reimportSkillsBulk({ scope: input.scope, names }, requestScope);
    for (const name of names) endSkillWrite(input.scope, name);
    if (requestScope?.signal.aborted) return;
    const scope = input.scope === 'project' ? 'brain' : undefined;
    const source = <EntityName>{input.sourceLabel}</EntityName>;
    if (!result.ok) {
      const detail = <>{result.error}</>;
      toast.show({
        scope,
        title: (
          <Trans>
            Couldn't update from {source}: {detail}
          </Trans>
        ),
        tone: 'error',
      });
      return;
    }
    const failures = result.results.filter(
      (r) => r.status === 'failed' || r.status === 'not-found',
    );
    const unconfirmed = result.results.filter(({ status }) => status === 'unconfirmed');
    for (const { requested } of unconfirmed) showUnconfirmedSkillChange(requested);
    const updated = result.updated;
    const upToDate = result.upToDate;
    const kept = [
      ...marked,
      ...result.results.flatMap(({ requested, status }) => (status === 'edited' ? requested : [])),
    ];
    const edited = renderEntityNameList(kept, i18n.locale);
    const skipped = kept.length > 0 && <Trans>Skipped {edited} to keep local edits.</Trans>;
    const next =
      input.scope === 'project' ? (
        <Trans>To replace those edits, open each skill and choose Update when available.</Trans>
      ) : (
        <Trans>For a newer version, rename each edited skill and import it again.</Trans>
      );
    const description = skipped && (
      <>
        {skipped} {next}
      </>
    );
    if (failures.length > 0) {
      const detail = <FailedSkillNames skills={failures} />;
      const failed = failures.length;
      toast.show({
        scope,
        title: (
          <Trans>
            {source}: {updated} updated, {upToDate} already up to date, {failed} failed — {detail}
          </Trans>
        ),
        description,
        tone: 'warning',
      });
    } else if (skipped && updated === 0 && upToDate === 0) {
      toast.show({ scope, title: skipped, description: next, tone: 'warning' });
    } else if (updated > 0 || skipped || unconfirmed.length === 0) {
      toast.show({
        scope,
        title:
          updated > 0 || skipped ? (
            <Trans>
              {source}: {updated} updated, {upToDate} already up to date
            </Trans>
          ) : (
            <Trans>Everything from {source} is already up to date</Trans>
          ),
        description,
        tone: skipped ? 'warning' : 'success',
      });
    }
    for (const warning of new Set(result.results.flatMap((row) => row.warnings)))
      toast.show({ scope, title: warning, tone: 'warning' });
  }

  const dialogs = (
    <>
      <SkillDeleteDialog
        skill={deleteTarget}
        onOpenChange={(open) => {
          if (!open) setDeleteTarget(null);
        }}
        onDeleted={() => setDeleteTarget(null)}
      />
      <SkillForkResolveDialog
        skill={forkTarget}
        onOpenChange={(open) => {
          if (!open) setForkTarget(null);
        }}
      />
      <SkillRenameDialog
        skill={renameTarget?.skill ?? null}
        existingNames={renameTarget?.existingNames ?? EMPTY_NAME_SET}
        onOpenChange={(open) => {
          if (!open) setRenameTarget(null);
        }}
        onRenamed={() => setRenameTarget(null)}
      />
      <SkillScopeMoveDialog
        target={scopeMoveTarget}
        onOpenChange={(open) => {
          if (!open) setScopeMoveTarget(null);
        }}
      />
      <SkillFileRenameDialog
        target={fileRenameTarget}
        onOpenChange={(open) => {
          if (!open) setFileRenameTarget(null);
        }}
      />
      <SkillFileDeleteDialog
        target={fileDeleteTarget}
        onOpenChange={(open) => {
          if (!open) setFileDeleteTarget(null);
        }}
      />
      <SkillFileCreateDialog
        target={fileCreateTarget}
        onOpenChange={(open) => {
          if (!open) setFileCreateTarget(null);
        }}
      />
    </>
  );

  return {
    duplicate,
    updateAllFromSource,
    requestDelete: setDeleteTarget,
    requestResolveFork: setForkTarget,
    requestRename: (skill, existingNames) => setRenameTarget({ skill, existingNames }),
    requestScopeMove: (skill, toScope) =>
      setScopeMoveTarget({ scope: skill.scope, name: skill.name, toScope }),
    requestFileRename: (skill, filePath, host) => setFileRenameTarget({ skill, filePath, host }),
    requestFileDelete: (skill, filePath, host) => setFileDeleteTarget({ skill, filePath, host }),
    requestFileCreate: (skill, prefix) =>
      setFileCreateTarget(prefix !== undefined ? { skill, prefix } : { skill }),
    dialogs,
  };
}

const EMPTY_NAME_SET: ReadonlySet<string> = new Set();

export function SkillRevealMenuItem({
  absolutePath,
  menuKind = 'dropdown',
}: {
  absolutePath: string | undefined;
  menuKind?: SkillMenuKind;
}) {
  const { t } = useLingui();
  const bridge = typeof window !== 'undefined' ? window.okDesktop : undefined;
  if (!bridge || !absolutePath) return null;
  return (
    <SkillMenuItem
      menuKind={menuKind}
      onClick={() => void bridge.shell.showItemInFolder(absolutePath)}
    >
      <FolderOpen aria-hidden />
      {revealInFileManagerLabel(bridge.platform, t)}
    </SkillMenuItem>
  );
}

function SkillCopyPathSubmenu({
  menuKind,
  fullPath,
  relativePath,
}: {
  menuKind: SkillMenuKind;
  fullPath: string | undefined;
  relativePath: string;
}) {
  return (
    <SkillMenuSub menuKind={menuKind}>
      <SkillMenuSubTrigger menuKind={menuKind}>
        <Copy aria-hidden />
        <Trans>Copy path</Trans>
      </SkillMenuSubTrigger>
      <SkillMenuSubContent menuKind={menuKind}>
        <SkillMenuGroup menuKind={menuKind}>
          {fullPath ? (
            <SkillMenuItem menuKind={menuKind} onClick={() => copyFullPathWithToast(fullPath)}>
              <Trans>Full path</Trans>
            </SkillMenuItem>
          ) : null}
          <SkillMenuItem
            menuKind={menuKind}
            onClick={() => copyRelativePathWithToast(relativePath)}
          >
            <Trans>Relative path</Trans>
          </SkillMenuItem>
        </SkillMenuGroup>
      </SkillMenuSubContent>
    </SkillMenuSub>
  );
}

export function SkillFileContextMenuItems({
  skill,
  filePath,
  host,
  actions,
  menuKind = 'dropdown',
}: {
  skill: SkillsListEntry;
  filePath: string;
  host?: string;
  actions: SkillActions;
  menuKind?: SkillMenuKind;
}) {
  const machineHidden = machineSkillsHidden();
  const canChange = useCanChangeSkillsIn()(skill.scope);
  const differs = isGlobalSkillFork(skill);
  const absoluteFile = skill.absolutePath
    ? `${skillDir(skill.absolutePath)}/${filePath}`
    : undefined;
  const relativeFile = `${skillDir(skill.path)}/${filePath}`;

  return (
    <>
      <SkillMenuGroup menuKind={menuKind}>
        {!canChange || (skill.scope === 'global' && machineHidden) ? null : differs ? (
          <SkillMenuItem menuKind={menuKind} onClick={() => actions.requestResolveFork(skill)}>
            <GitMerge aria-hidden />
            <Trans>Resolve</Trans>
          </SkillMenuItem>
        ) : (
          <SkillMenuItem
            menuKind={menuKind}
            onClick={() => actions.requestFileRename(skill, filePath, host)}
          >
            <PencilLine aria-hidden />
            <Trans>Rename</Trans>
          </SkillMenuItem>
        )}
        <SkillRevealMenuItem absolutePath={absoluteFile} menuKind={menuKind} />
        <SkillCopyPathSubmenu
          menuKind={menuKind}
          fullPath={absoluteFile}
          relativePath={relativeFile}
        />
      </SkillMenuGroup>
      {canChange && !differs ? (
        <>
          <SkillMenuSeparator menuKind={menuKind} />
          <SkillMenuGroup menuKind={menuKind}>
            <SkillMenuItem
              menuKind={menuKind}
              variant="destructive"
              onClick={() => actions.requestFileDelete(skill, filePath, host)}
            >
              <Trash2 aria-hidden />
              <Trans>Delete</Trans>
            </SkillMenuItem>
          </SkillMenuGroup>
        </>
      ) : null}
    </>
  );
}

export function SkillManagedContextMenuItems({
  skill,
  actions,
}: {
  skill: SkillsListEntry;
  actions: SkillActions;
}) {
  const absolutePath = skill.absolutePath;
  const storeBuiltin = isBrainBehaviorSkill(skill);
  const canChange = useCanChangeSkillsIn()(skill.scope);

  return (
    <>
      <SkillMenuGroup menuKind="dropdown">
        <SkillRevealMenuItem absolutePath={absolutePath} />
        <SkillCopyPathSubmenu
          menuKind="dropdown"
          fullPath={absolutePath}
          relativePath={skill.path}
        />
      </SkillMenuGroup>
      {canChange ? (
        <>
          <SkillMenuSeparator menuKind="dropdown" />
          <SkillMenuGroup menuKind="dropdown">
            <SkillMenuItem
              menuKind="dropdown"
              variant="destructive"
              onClick={() => actions.requestDelete(skill)}
            >
              <Trash2 aria-hidden />
              {storeBuiltin ? <Trans>Remove</Trans> : <Trans>Delete</Trans>}
            </SkillMenuItem>
          </SkillMenuGroup>
        </>
      ) : null}
    </>
  );
}

export function SkillContextMenuItems({
  skill,
  actions,
  existingNames,
  menuKind = 'dropdown',
  onOpen,
}: {
  skill: SkillsListEntry;
  actions: SkillActions;
  existingNames: ReadonlySet<string>;
  menuKind?: SkillMenuKind;
  onOpen?: () => void;
}) {
  const workspace = useBrain();
  const installStates = useInstalledAgents().states;
  const { dispatch } = useHandoffDispatch();
  const input = buildSkillHandoffInput({
    skillName: skill.name,
    scope: skill.scope,
    workspace,
  });

  return (
    <SkillTargetMenuItems
      actions={actions}
      existingNames={existingNames}
      menuKind={menuKind}
      skill={skill}
      onOpen={onOpen}
      openWithAi={
        menuKind === 'context' ? (
          <OpenInAgentEmptySpaceSubmenu
            input={input}
            installStates={installStates}
            dispatch={dispatch}
          />
        ) : (
          <OpenInAgentContextSubmenu
            input={input}
            installStates={installStates}
            dispatch={dispatch}
          />
        )
      }
    />
  );
}

function SkillTargetMenuItems({
  actions,
  existingNames,
  menuKind,
  onOpen,
  openWithAi,
  skill,
}: {
  actions: SkillActions;
  existingNames: ReadonlySet<string>;
  menuKind: SkillMenuKind;
  onOpen: (() => void) | undefined;
  openWithAi: ReactNode;
  skill: SkillsListEntry;
}) {
  const scopeLabels = useSkillScopeLabels();
  const machineHidden = machineSkillsHidden();
  const moveToAgents = useSkillMoveToAgents(skill);
  const absolutePath = skill.absolutePath;
  const canChangeSkillsIn = useCanChangeSkillsIn();
  const canChange = canChangeSkillsIn(skill.scope);
  const moveTarget: SkillScope = skill.scope === 'project' ? 'global' : 'project';

  if (isGlobalSkillFork(skill))
    return (
      <SkillMenuGroup menuKind={menuKind}>
        {onOpen ? (
          <SkillMenuItem menuKind={menuKind} onClick={onOpen}>
            <Eye aria-hidden />
            <Trans>Open</Trans>
          </SkillMenuItem>
        ) : null}
        {canChange ? (
          <SkillMenuItem menuKind={menuKind} onClick={() => actions.requestResolveFork(skill)}>
            <GitMerge aria-hidden />
            <Trans>Resolve</Trans>
          </SkillMenuItem>
        ) : null}
      </SkillMenuGroup>
    );

  const readOnlyItems = (
    <SkillMenuGroup menuKind={menuKind}>
      <SkillRevealMenuItem absolutePath={absolutePath} menuKind={menuKind} />
      {openWithAi}
      <SkillCopyPathSubmenu menuKind={menuKind} fullPath={absolutePath} relativePath={skill.path} />
    </SkillMenuGroup>
  );
  if (!canChange) return readOnlyItems;

  return (
    <>
      {readOnlyItems}
      <SkillMenuSeparator menuKind={menuKind} />
      <SkillMenuGroup menuKind={menuKind}>
        {skill.scope === 'global' && machineHidden ? null : (
          <>
            {isReservedSkillName(skill.name) ? null : (
              <SkillMenuItem
                menuKind={menuKind}
                onClick={() => void actions.duplicate(skill, existingNames)}
              >
                <CopyPlus aria-hidden />
                <Trans>Duplicate</Trans>
              </SkillMenuItem>
            )}
            <SkillMenuItem
              menuKind={menuKind}
              onClick={() => actions.requestRename(skill, existingNames)}
            >
              <PencilLine aria-hidden />
              <Trans>Rename</Trans>
            </SkillMenuItem>
          </>
        )}
        <SkillMenuItem menuKind={menuKind} onClick={() => actions.requestFileCreate(skill)}>
          <FilePlus aria-hidden />
          <Trans>New file</Trans>
        </SkillMenuItem>
        {moveToAgents.offered ? (
          <SkillMenuItem
            menuKind={menuKind}
            disabled={moveToAgents.state.kind === 'moving'}
            onClick={moveToAgents.move}
          >
            <FolderInput aria-hidden />
            {moveToAgents.state.kind === 'moving' ? (
              <Trans>Moving to .agents</Trans>
            ) : (
              <Trans>Move to .agents</Trans>
            )}
          </SkillMenuItem>
        ) : null}
        {machineHidden ||
        isReservedSkillName(skill.name) ||
        !canChangeSkillsIn(moveTarget) ? null : (
          <SkillMenuItem
            menuKind={menuKind}
            onClick={() => actions.requestScopeMove(skill, moveTarget)}
          >
            <ArrowLeftRight aria-hidden />
            {skill.scope === 'project' ? (
              <Trans>Move to {scopeLabels.global}</Trans>
            ) : (
              <Trans>Move to {scopeLabels.project}</Trans>
            )}
          </SkillMenuItem>
        )}
      </SkillMenuGroup>
      <SkillMenuSeparator menuKind={menuKind} />
      <SkillMenuGroup menuKind={menuKind}>
        <SkillMenuItem
          menuKind={menuKind}
          variant="destructive"
          onClick={() => actions.requestDelete(skill)}
        >
          <Trash2 aria-hidden />
          <Trans>Delete</Trans>
        </SkillMenuItem>
      </SkillMenuGroup>
    </>
  );
}
