import { synthesiseConflictMarkersWithRegions } from '@inkeep/openknowledge-core/bridge';
import {
  type CloudFolderConflictContent,
  type CloudFolderConflictShape,
  type CloudFolderResolution,
  type CloudFolderSafety,
  type CloudFolderStagedChoice,
  EMPTIED_CONFLICT_DETAIL,
} from '@inkeep/openknowledge-core/desktop-bridge';
import { t } from '@lingui/core/macro';
import { type ConflictEntry, stuckConflict } from '@/hooks/use-conflicts';
import { getCloudBrain } from '@/lib/brain-capabilities';
import { stageRefusalCopy } from '@/lib/cloud-folder-review';
import {
  cloudFolderCommandFailureCopy,
  fetchCloudFolderConflict,
  getCloudFolderState,
  resolveCloudFolderDoc,
  stageCloudFolderConflictChoice,
  unstageCloudFolderConflictChoice,
} from '@/lib/cloud-folder-state';

export type ConflictResolveStrategy = 'mine' | 'theirs' | 'content' | 'delete' | 'both';

export type ConflictSides = {
  file: string;
  kind: CloudFolderConflictShape;
  stagedChoice?: CloudFolderStagedChoice | null;
} & (
  | {
      texts: Pick<CloudFolderConflictContent, 'base' | 'ours' | 'theirs'>;
      revision: string;
    }
  | { texts: null; revision?: never }
);

interface ConflictResolveInput {
  conflict: ConflictEntry;
  sides: ConflictSides;
  strategy: ConflictResolveStrategy;
  content?: string;
}

export interface ConflictSource {
  fetchSides(conflict: ConflictEntry): Promise<ConflictSides | null>;
  resolve(input: ConflictResolveInput): Promise<ResolveConflictResult>;
}

export type ResolveConflictResult =
  | { ok: true }
  | { ok: false; reason: 'stale' | 'held' | 'name-taken'; detail: string }
  | { ok: false; reason: 'no-conflict-tracked' | 'failed'; detail?: string };

export type StageConflictResult =
  | { ok: true; staged: CloudFolderStagedChoice; status: CloudFolderSafety }
  | {
      ok: false;
      reason: 'not-held' | 'changed' | 'name-taken' | 'no-conflict-tracked' | 'failed';
      detail: string;
    };

const REFUSED_MERGE_REASONS: ReadonlySet<string> = new Set([
  EMPTIED_CONFLICT_DETAIL,
  'dropped-local-line',
]);

function mergeAsksNothing({ base, ours, theirs }: CloudFolderConflictContent): boolean {
  return synthesiseConflictMarkersWithRegions(ours, base, theirs).regions.length === 0;
}

function cloudResolution(
  strategy: ConflictResolveStrategy,
  shape: CloudFolderConflictShape,
  content: string | undefined,
): Exclude<CloudFolderResolution, { readonly strategy: 'file' }> | null {
  switch (strategy) {
    case 'mine':
      return { strategy: 'mine' };
    case 'theirs':
      return { strategy: 'cloud' };
    case 'both':
      return { strategy: 'both' };
    case 'content':
      return content === undefined ? null : { strategy: 'content', content };
    case 'delete':
      return shape === 'modify-delete' ? { strategy: 'cloud' } : { strategy: 'mine' };
  }
}

function logCloudResolveRefusal(
  file: string,
  strategy: ConflictResolveStrategy,
  reason: string,
  detail: string | null,
): void {
  console.warn(
    JSON.stringify({ event: 'cloud-resolve-conflict-refused', file, strategy, reason, detail }),
  );
}

function cloudResolveRefusal(
  file: string,
  strategy: ConflictResolveStrategy,
  reason: string,
): ResolveConflictResult {
  logCloudResolveRefusal(file, strategy, reason, null);
  return { ok: false, reason: 'failed', detail: cloudFolderCommandFailureCopy('error') };
}

export const conflictSource: ConflictSource = {
  fetchSides: async (conflict) => {
    const brainUrl = getCloudBrain()?.projectUrl ?? null;
    if (brainUrl === null) return null;
    const content = await fetchCloudFolderConflict(brainUrl, conflict.documentPath);
    if (content === null) {
      const stuck = stuckConflict(getCloudFolderState(brainUrl), conflict.documentPath);
      if (stuck === undefined) return null;
      return { file: stuck.relPath, texts: null, kind: stuck.shape ?? 'both-modified' };
    }
    const compareDirectly = REFUSED_MERGE_REASONS.has(content.reason) || mergeAsksNothing(content);
    return {
      file: content.relPath,
      texts: {
        base: compareDirectly ? '' : content.base,
        ours: content.ours,
        theirs: content.theirs,
      },
      kind: content.shape,
      revision: content.revision,
      stagedChoice: content.stagedChoice ?? null,
    };
  },
  resolve: async ({ conflict, sides, strategy, content }) => {
    const brainUrl = getCloudBrain()?.projectUrl ?? null;
    if (brainUrl === null) {
      return cloudResolveRefusal(sides.file, strategy, 'no-cloud-project');
    }
    const resolution = cloudResolution(strategy, sides.kind, content);
    if (resolution === null) return cloudResolveRefusal(sides.file, strategy, 'missing-content');
    const result = await resolveCloudFolderDoc(
      brainUrl,
      conflict.documentPath,
      { ...resolution, ...(sides.texts === null ? { offeredFor: sides.kind } : {}) },
      sides.revision,
    );
    if (result.ok) return { ok: true };
    logCloudResolveRefusal(sides.file, strategy, result.reason, result.message);
    const detail = cloudFolderCommandFailureCopy(result.reason, result.limitBytes);
    if (result.reason === 'not-stuck') return { ok: false, reason: 'no-conflict-tracked', detail };
    if (result.reason === 'stale')
      return {
        ok: false,
        reason: 'stale',
        detail:
          sides.texts === null
            ? t`This page changed, so your choice wasn't applied. Choose again.`
            : detail,
      };
    if (result.reason === 'name-taken') return { ok: false, reason: 'name-taken', detail };
    if (result.reason === 'held-stage-instead') return { ok: false, reason: 'held', detail };
    return { ok: false, reason: 'failed', detail };
  },
};

function cloudChoiceTarget(conflict: ConflictEntry) {
  const brainUrl = getCloudBrain()?.projectUrl ?? null;
  if (brainUrl === null) return null;
  const safety = getCloudFolderState(brainUrl)?.safety ?? null;
  if (safety === null || safety.bindingId === null) return null;
  return {
    projectUrl: brainUrl,
    conflictId: conflict.documentPath,
    bindingId: safety.bindingId,
    generation: safety.generation,
  };
}

const STAGE_UNAVAILABLE: StageConflictResult = {
  ok: false,
  reason: 'failed',
  detail: cloudFolderCommandFailureCopy('error'),
};

export async function stageCloudConflict({
  conflict,
  sides,
  strategy,
  content,
}: ConflictResolveInput): Promise<StageConflictResult> {
  const target = cloudChoiceTarget(conflict);
  const resolution = cloudResolution(strategy, sides.kind, content);
  if (target === null || resolution === null || sides.texts === null) return STAGE_UNAVAILABLE;
  const result = await stageCloudFolderConflictChoice(target.projectUrl, {
    bindingId: target.bindingId,
    generation: target.generation,
    conflictId: target.conflictId,
    conflictRevision: sides.revision,
    strategy: resolution.strategy,
    ...(resolution.strategy === 'content' ? { manualContent: resolution.content } : {}),
  });
  if (result.ok)
    return result.staged === null
      ? STAGE_UNAVAILABLE
      : { ok: true, staged: result.staged, status: result.status };
  logCloudResolveRefusal(sides.file, strategy, result.reason, result.message);
  const detail = stageRefusalCopy(result.reason);
  switch (result.reason) {
    case 'not-held':
      return { ok: false, reason: 'not-held', detail };
    case 'conflict-changed':
      return { ok: false, reason: 'changed', detail };
    case 'name-taken':
      return { ok: false, reason: 'name-taken', detail };
    case 'not-found':
      return { ok: false, reason: 'no-conflict-tracked', detail };
    default:
      return { ok: false, reason: 'failed', detail };
  }
}

export async function unstageCloudConflict(
  conflict: ConflictEntry,
): Promise<{ ok: true } | { ok: false; detail: string }> {
  const target = cloudChoiceTarget(conflict);
  if (target === null) return { ok: false, detail: cloudFolderCommandFailureCopy('error') };
  const result = await unstageCloudFolderConflictChoice(target.projectUrl, {
    bindingId: target.bindingId,
    generation: target.generation,
    conflictId: target.conflictId,
  });
  if (result.ok || result.reason === 'not-found') return { ok: true };
  return { ok: false, detail: stageRefusalCopy(result.reason) };
}
