import {
  APPLY_FAST_DIFF_MAX_BYTES,
  detectFmRegion,
  isExcalidrawDocFile,
  isMarkdownDocFile,
  isMermaidDocFile,
  isTextDocumentName,
  mergeFrontmatterKeepingBoth,
  mergeTextLines,
  splitDocumentHeadBom,
  type TextLineMerge,
} from '@inkeep/openknowledge-core';
import {
  type ReconcileOutcome as FidelityOutcome,
  type KeptBlockPair,
  reconcile as reconcileWithFidelityCheck,
} from '@inkeep/openknowledge-server';
import {
  type BlockConflict,
  containsConflictMarkers,
  MAX_LCS_CELLS,
  type ReconcileInput,
  type ReconcileOutcome,
  reconcile,
  reconcileMarkdown,
  splitMarkdownBlocks,
} from '@inkeep/openknowledge-server/merge';
import { containsConflictBlock } from './conflict-block.ts';

export type { BlockConflict, ReconcileInput, ReconcileOutcome };

const REGIME_ESCALATION_FRACTION = 0.6;

export type ReconcileFn = (input: ReconcileInput) => ReconcileOutcome;

const LOOSE_MARKER_LINE_START = /^(?=<{7} |={7}$|>{7} |\|{7} )/gm;

const SHIELD_CANDIDATES: readonly string[] = Array.from({ length: 16 }, (_, index) =>
  String.fromCodePoint(0xf0000 + index),
);

const REFUSED_FOR_MARKERS: ReconcileOutcome = { kind: 'refused', reason: 'conflict-markers' };

type FidelityRefusal = Extract<FidelityOutcome, { kind: 'refused' }>;

export interface KeepBothInput {
  readonly relPath: string;
  readonly base: string;
  readonly ours: string;
  readonly theirs: string;
}

export type KeepBothOutcome =
  | { readonly kind: 'noop' }
  | { readonly kind: 'clean'; readonly newContent: string }
  | {
      readonly kind: 'merged';
      readonly newContent: string;
      readonly kept: readonly KeptBlockPair[];
      readonly propertiesKeptAside: boolean;
    }
  | { readonly kind: 'kept-live'; readonly newContent: string; readonly refusal: FidelityRefusal }
  | { readonly kind: 'lines-collided'; readonly newContent: string };

type BodyMerge =
  | { readonly kind: 'merged'; readonly text: string; readonly kept: readonly KeptBlockPair[] }
  | { readonly kind: 'refused'; readonly refusal: FidelityRefusal };

const BODY_REFUSED_FOR_MARKERS: BodyMerge = {
  kind: 'refused',
  refusal: { kind: 'refused', reason: 'conflict-markers' },
};

export function mergeKeepingBoth(input: KeepBothInput): KeepBothOutcome {
  const { relPath, base, ours, theirs } = input;
  if (theirs === base) return { kind: 'noop' };
  if (ours === base || ours === theirs) return { kind: 'clean', newContent: theirs };
  if (!isMarkdownDocFile(relPath)) return mergeLinesKeepingBoth(input);
  const baseRegion = detectFmRegion(base);
  const ourRegion = detectFmRegion(ours);
  const theirRegion = detectFmRegion(theirs);
  const properties = mergeFrontmatterKeepingBoth(
    baseRegion.fenced,
    ourRegion.fenced,
    theirRegion.fenced,
  );
  const body = mergeBodiesKeepingBoth({
    documentPath: relPath,
    base: baseRegion.body,
    ours: ourRegion.body,
    theirs: theirRegion.body,
  });
  if (body.kind === 'refused')
    return { kind: 'kept-live', newContent: ours, refusal: body.refusal };
  return {
    kind: 'merged',
    newContent: properties.fenced + withPropertiesAside(body.text, properties.keptAside),
    kept: body.kept,
    propertiesKeptAside: properties.keptAside !== '',
  };
}

function mergeLinesKeepingBoth({ relPath, base, ours, theirs }: KeepBothInput): KeepBothOutcome {
  const merge = mergeLines({ documentPath: relPath, base, ours, theirs });
  if (merge === undefined) return { kind: 'lines-collided', newContent: ours };
  if (merge.kind === 'conflicts' && merge.losesTheirs)
    return { kind: 'lines-collided', newContent: merge.text };
  return { kind: 'merged', newContent: merge.text, kept: [], propertiesKeptAside: false };
}

function mergeBodiesKeepingBoth(input: ReconcileInput): BodyMerge {
  const { base, ours, theirs } = input;
  if (theirs === base || ours === theirs) return { kind: 'merged', text: ours, kept: [] };
  if (ours === base) return { kind: 'merged', text: theirs, kept: [] };
  return withMarkerLinesShielded(input, BODY_REFUSED_FOR_MARKERS, (shielded, unshield) =>
    bodyMergeOf(
      reconcileWithFidelityCheck(shielded, { withoutBase: 'combine' }),
      shielded.ours,
      unshield,
    ),
  );
}

function bodyMergeOf(
  outcome: FidelityOutcome,
  ours: string,
  unshield: (text: string) => string,
): BodyMerge {
  switch (outcome.kind) {
    case 'clean':
    case 'merged':
      return { kind: 'merged', text: unshield(outcome.newContent), kept: [] };
    case 'both-kept':
      return {
        kind: 'merged',
        text: unshield(outcome.newContent),
        kept: outcome.kept.map((pair) => ({
          ...pair,
          base: unshield(pair.base),
          ours: unshield(pair.ours),
          theirs: unshield(pair.theirs),
        })),
      };
    case 'refused':
      return { kind: 'refused', refusal: outcome };
    case 'noop':
      return { kind: 'merged', text: unshield(ours), kept: [] };
  }
}

function withPropertiesAside(body: string, aside: string): string {
  if (aside === '') return body;
  const lead = /^(?:\r?\n)*/.exec(body)?.[0] ?? '';
  const rest = body.slice(lead.length);
  const longestRun = Math.max(0, ...(aside.match(/`+/g) ?? []).map((run) => run.length));
  const fence = '`'.repeat(Math.max(3, longestRun + 1));
  const block = `${fence}yaml\n${aside.endsWith('\n') ? aside : `${aside}\n`}${fence}\n`;
  return rest === '' ? `${lead}${block}` : `${lead}${block}\n${rest}`;
}

function mergeLines({
  documentPath,
  base,
  ours,
  theirs,
}: ReconcileInput): Exclude<TextLineMerge, { kind: 'over-budget' }> | undefined {
  const joinsWords = isMermaidDocFile(documentPath) || isExcalidrawDocFile(documentPath);
  const merge = mergeTextLines(base, ours, theirs, MAX_LCS_CELLS, { joinsWords });
  if (merge.kind === 'over-budget') return undefined;
  if (isExcalidrawDocFile(documentPath) && isJson(ours) && !isJson(merge.text)) return undefined;
  return merge;
}

function isJson(text: string): boolean {
  try {
    JSON.parse(splitDocumentHeadBom(text).source);
    return true;
  } catch {
    return false;
  }
}

function reconcileTextLines(input: ReconcileInput): ReconcileOutcome {
  const merge = mergeLines(input);
  switch (merge?.kind) {
    case 'merged':
      return { kind: 'merged', newContent: merge.text, mergedBlocks: merge.lineCount };
    case undefined:
      return regimeConflict(input);
    case 'conflicts':
      return {
        kind: 'conflicts',
        newContent: input.ours,
        conflicts: merge.conflicts.map((conflict) => ({
          blockIndex: conflict.baseLine,
          base: conflict.base,
          ours: conflict.ours,
          theirs: conflict.theirs,
        })),
      };
  }
}

export function mergesTextLines(relPath: string): boolean {
  return isTextDocumentName(relPath);
}

export function documentReconciler(relPath: string): ReconcileFn {
  return mergesTextLines(relPath) ? reconcileTextLines : reconcileMarkdown;
}

export function evaluateMerge(
  input: ReconcileInput,
  reconcileFn: ReconcileFn = reconcile,
): ReconcileOutcome {
  const { base, ours, theirs } = input;

  if (reconcileFn !== reconcileTextLines && containsConflictBlock(theirs)) {
    return REFUSED_FOR_MARKERS;
  }

  if (theirs === base) {
    return { kind: 'noop' };
  }

  if (ours === base) {
    return { kind: 'clean', newContent: theirs };
  }

  if (ours === theirs) {
    return { kind: 'clean', newContent: theirs };
  }

  if (reconcileFn === reconcileTextLines) return reconcileFn(input);

  const escalation = regimePreflight(input);
  if (escalation !== null) return escalation;

  return withMarkerLinesShielded(input, REFUSED_FOR_MARKERS, (shielded, unshield) =>
    unshieldOutcome(reconcileFn(shielded), unshield),
  );
}

function withMarkerLinesShielded<T>(
  input: ReconcileInput,
  refused: T,
  run: (input: ReconcileInput, unshield: (text: string) => string) => T,
): T {
  const sides = [input.base, input.ours, input.theirs];
  if (!sides.some(containsConflictMarkers)) return run(input, (text) => text);
  const shield = SHIELD_CANDIDATES.find((candidate) =>
    sides.every((side) => !side.includes(candidate)),
  );
  if (shield === undefined) return refused;
  const shielded: ReconcileInput = {
    ...input,
    base: shieldMarkerLines(input.base, shield),
    ours: shieldMarkerLines(input.ours, shield),
    theirs: shieldMarkerLines(input.theirs, shield),
  };
  if (containsConflictMarkers(shielded.theirs)) return refused;
  return run(shielded, (text) => text.split(shield).join(''));
}

function shieldMarkerLines(text: string, shield: string): string {
  return text.replace(LOOSE_MARKER_LINE_START, shield);
}

function unshieldOutcome(
  outcome: ReconcileOutcome,
  unshield: (text: string) => string,
): ReconcileOutcome {
  switch (outcome.kind) {
    case 'clean':
    case 'merged':
      return { ...outcome, newContent: unshield(outcome.newContent) };
    case 'conflicts':
      return {
        ...outcome,
        newContent: unshield(outcome.newContent),
        conflicts: outcome.conflicts.map((conflict) => ({
          ...conflict,
          base: unshield(conflict.base),
          ours: unshield(conflict.ours),
          theirs: unshield(conflict.theirs),
        })),
      };
    case 'refused':
    case 'noop':
      return outcome;
  }
}

function regimePreflight(input: ReconcileInput): ReconcileOutcome | null {
  const { base, ours, theirs } = input;

  const baseBlocks = splitMarkdownBlocks(base).length;
  const ourBlocks = splitMarkdownBlocks(ours).length;
  const theirBlocks = splitMarkdownBlocks(theirs).length;

  const worstGridCells = Math.max(
    (baseBlocks + 1) * (ourBlocks + 1),
    (baseBlocks + 1) * (theirBlocks + 1),
  );
  if (worstGridCells > MAX_LCS_CELLS * REGIME_ESCALATION_FRACTION) {
    return regimeConflict(input);
  }

  const projectedTargetSize = ours.length + theirs.length;
  if (projectedTargetSize > APPLY_FAST_DIFF_MAX_BYTES * REGIME_ESCALATION_FRACTION) {
    return regimeConflict(input);
  }

  return null;
}

function regimeConflict(input: ReconcileInput): ReconcileOutcome {
  const conflict: BlockConflict = {
    blockIndex: 0,
    base: input.base,
    ours: input.ours,
    theirs: input.theirs,
  };
  return { kind: 'conflicts', newContent: input.ours, conflicts: [conflict] };
}
