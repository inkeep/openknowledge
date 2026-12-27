import { existsSync, rmSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { currentDesktopProduct, type DesktopProduct } from '@inkeep/openknowledge-core';
import { resolveBundledSkillDir } from '@inkeep/openknowledge-server/cli-support';
import type { EditorId } from '../commands/editors.ts';
import {
  assertSkillTargetContained,
  cloudSkillDir,
  cloudSkillFolderState,
  cloudUserSkillBase,
  cloudUserSkillRootBase,
  findCloudSkillCopy,
  folderEntryPath,
  isCloudUserSkillHostPresent,
} from './cloud-skill-roots.ts';
import { brainIndexFiles } from './discovery-catalog.ts';
import {
  cachedDiscoveryCatalog,
  classifyDiscoverySkillCopy,
  discoverySkillTextFor,
  matchesDiscoverySkillEdition,
  otherEditionSkillCopies,
  refreshDiscoverySkill,
  renderDiscoverySkill,
  skillRefreshLog,
  writeBrainIndex,
} from './discovery-skill-index.ts';
import { replaceBundleDir } from './replace-bundle-dir.ts';
import { sweepRetiredBuiltinSkillCopies } from './retired-skill-copies.ts';

function userSkillPath(editor: EditorId, home: string, product: DesktopProduct): string | null {
  const dir = cloudSkillDir('user', editor, home, product.discoverySkillDirName);
  return dir === null ? null : join(dir, 'SKILL.md');
}

interface UserSkillResultBase {
  readonly editorId: EditorId;
  readonly label: string;
  readonly path: string;
  readonly error?: string;
}

export interface UserSkillWriteResult extends UserSkillResultBase {
  readonly action:
    | 'written'
    | 'overwritten'
    | 'skipped-unsupported'
    | 'skipped-present'
    | 'skipped-foreign'
    | 'failed';
}

export interface UserSkillRemoveResult extends UserSkillResultBase {
  readonly action:
    | 'removed'
    | 'not-present'
    | 'skipped-unsupported'
    | 'skipped-foreign'
    | 'kept-changed'
    | 'failed';
}

interface OwnershipBlocked extends UserSkillResultBase {
  readonly action: 'failed' | 'skipped-foreign';
}

function ownershipBlock(editor: EditorId, skillPath: string): OwnershipBlocked | null {
  const ownership = cloudSkillFolderState(dirname(skillPath));
  if (ownership === 'unreadable')
    return {
      editorId: editor,
      label: editor,
      action: 'failed',
      path: skillPath,
      error: `Could not read the existing skill at ${skillPath}.`,
    };
  if (ownership === 'foreign')
    return { editorId: editor, label: editor, action: 'skipped-foreign', path: skillPath };
  return null;
}

export function writeUserSkill(
  editor: EditorId,
  home: string,
  { toolInstalled = false }: { readonly toolInstalled?: boolean } = {},
): UserSkillWriteResult {
  const product = currentDesktopProduct();
  const skillPath = userSkillPath(editor, home, product);
  if (skillPath === null) {
    return { editorId: editor, label: editor, action: 'skipped-unsupported', path: '' };
  }
  if (!toolInstalled && !isCloudUserSkillHostPresent(editor, home)) {
    return { editorId: editor, label: editor, action: 'skipped-unsupported', path: skillPath };
  }
  const copy = findCloudSkillCopy('user', editor, home, product.discoverySkillDirName);
  let path = skillPath;
  try {
    const others = otherEditionSkillCopies(editor, home, product);
    const targets = new Map<string, string>();
    for (const other of others) {
      path = join(other.dir, 'SKILL.md');
      if (other.edited)
        throw new Error(
          `The discovery skill written by ${other.edition} was modified. Move it aside before installing this copy.`,
        );
      assertSkillTargetContained(other.dir, cloudUserSkillRootBase(home, other.root));
      targets.set(folderEntryPath(other.dir), path);
    }
    if (others.length === 0 && (copy === null || copy.own)) {
      const blocked = ownershipBlock(editor, skillPath);
      if (blocked !== null) return blocked;
      assertSkillTargetContained(dirname(skillPath), cloudUserSkillBase(editor, home));
      targets.set(dirname(skillPath), skillPath);
    }
    if (copy !== null && (copy.own || others.length === 0)) {
      path = join(copy.dir, 'SKILL.md');
      const existing = classifyDiscoverySkillCopy(copy.dir, product);
      if (!matchesDiscoverySkillEdition(existing, product, copy.own ? 'write' : 'read'))
        throw new Error(
          'The existing discovery skill was modified or belongs to another installation. Move it aside before installing this copy.',
        );
    }
    const oss = product.discoverySkillDirName === 'openknowledge-oss';
    const cached = !oss && targets.size > 0 ? cachedDiscoveryCatalog(home, product) : undefined;
    if (cached !== undefined) {
      path = brainIndexFiles(home, product).path;
      writeBrainIndex(home, cached, product);
    }
    let action: UserSkillWriteResult['action'] = 'skipped-present';
    for (path of targets.values())
      action = replaceBundleDir(resolveBundledSkillDir('discovery'), path, (text) => {
        const shipped = discoverySkillTextFor(text, product);
        return oss ? shipped : renderDiscoverySkill(shipped, [], [], undefined);
      });
    if (!oss) {
      if (cached?.kind === 'complete') refreshDiscoverySkill(home, skillRefreshLog(home));
      sweepRetiredBuiltinSkillCopies({ home, editors: [editor] });
    }
    return { editorId: editor, label: editor, action, path };
  } catch (err) {
    return {
      editorId: editor,
      label: editor,
      action: 'failed',
      path,
      error: err instanceof Error ? err.message : String(err),
    };
  }
}

export function removeUserSkill(editor: EditorId, home: string): UserSkillRemoveResult {
  const product = currentDesktopProduct();
  const skillPath = userSkillPath(editor, home, product);
  if (skillPath === null) {
    return { editorId: editor, label: editor, action: 'skipped-unsupported', path: '' };
  }
  return removeUserSkillAt(editor, dirname(skillPath), cloudUserSkillBase(editor, home));
}

export function removeUserSkillAt(
  editor: EditorId,
  targetDir: string,
  base: string,
): UserSkillRemoveResult {
  const skillPath = join(targetDir, 'SKILL.md');
  try {
    if (!existsSync(skillPath)) {
      return { editorId: editor, label: editor, action: 'not-present', path: skillPath };
    }
    const blocked = ownershipBlock(editor, skillPath);
    if (blocked !== null) return blocked;
    assertSkillTargetContained(targetDir, base);
    if (classifyDiscoverySkillCopy(targetDir, currentDesktopProduct()).kind !== 'ours')
      return { editorId: editor, label: editor, action: 'kept-changed', path: skillPath };
    rmSync(targetDir, { recursive: true, force: true });
    return { editorId: editor, label: editor, action: 'removed', path: skillPath };
  } catch (err) {
    return {
      editorId: editor,
      label: editor,
      action: 'failed',
      path: skillPath,
      error: err instanceof Error ? err.message : String(err),
    };
  }
}
