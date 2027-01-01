import {
  dominantLineEnding,
  type LineEnding,
  type SynthesisedConflictRegion,
  synthesiseConflictMarkersWithRegions,
} from '@inkeep/openknowledge-core/bridge';
import { useLingui } from '@lingui/react/macro';
import type {
  FileDiffMetadata,
  MergeConflictMarkerRow,
  MergeConflictRegion,
  MergeConflictResolution,
} from '@pierre/diffs';
import { UnresolvedFile } from '@pierre/diffs';
import { type ReactNode, useEffect, useReducer, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { Button } from '@/components/ui/base-button';
import { useConflictFooterHeightVar } from '@/hooks/use-conflict-footer-height';
import { copyDiffAsText, preserveBlankLines } from '@/lib/pierre-selection';
import { okPierreTheme } from '@/lib/pierre-theme';
import type { ConflictSnapshot } from './conflict-history';
import { ConflictHistory } from './conflict-history';
import {
  type ConflictAnnouncement,
  NEW_CONFLICT_RESOLUTION,
  resolutionEditable,
  transitionConflictResolution,
} from './conflict-resolution-state';

interface ConflictViewProps {
  fileName: string;
  ours: string;
  base: string;
  theirs: string;
  combined?: string;
  footerActions?: ReactNode;
  footerNote?: ReactNode;
  applyLabel?: string;
  onResolve: (content: string) => void | Promise<void>;
}

interface ConflictControl {
  key: string;
  host: HTMLElement;
  conflict: MergeConflictRegion;
}

type EofConflictChoice =
  | { selection: 'both' }
  | { selection: 'current' | 'incoming'; content: string };

const CONFLICT_CSS = `
[data-merge-conflict="current"] [data-diff-span] {
  background-color: color-mix(in oklab, var(--diff-added) 32%, transparent);
}
[data-merge-conflict="incoming"] [data-diff-span] {
  background-color: color-mix(in oklab, var(--diff-modified) 32%, transparent);
}
/* Pierre rounds every span and never joins the final diff item into the one
   before it, so a line whose last word changed renders as two boxes with a
   seam — "Priya | Raman" against a single "Marcus Webb" on the other side.
   The break is positional, not meaningful, so flatten the touching corners and
   let adjacent spans read as one run. Cheaper than patching the span builder,
   which is shared by every diff surface in the app. */
[data-diff-span]:has(+ [data-diff-span]) {
  border-top-right-radius: 0;
  border-bottom-right-radius: 0;
}
[data-diff-span] + [data-diff-span] {
  border-top-left-radius: 0;
  border-bottom-left-radius: 0;
}
[data-merge-conflict="marker-start"]::after,
[data-merge-conflict="marker-end"]::after {
  content: none;
}
`;

let _nextId = 0;

function remainingConflictCount(contents: string): number {
  return contents.split('\n').filter((line) => line.startsWith('<<<<<<< ')).length;
}

function parseAgreesWithSynthesis(
  written: readonly SynthesisedConflictRegion[],
  parsed: MergeConflictRegion,
): boolean {
  const expected = written[parsed.conflictIndex];
  if (!expected) return false;
  return (
    parsed.startLineIndex === expected.startLineIndex &&
    parsed.separatorLineIndex === expected.separatorLineIndex &&
    parsed.endLineIndex === expected.endLineIndex
  );
}

function matchTrailingNewline(
  resolved: string,
  ours: string,
  theirs: string,
  eofChoice: EofConflictChoice | undefined,
): string {
  if (eofChoice !== undefined && eofChoice.selection !== 'both') {
    const selected = eofChoice.selection === 'current' ? ours : theirs;
    if (!selected.endsWith('\n') && resolved.endsWith(`${eofChoice.content}\n`)) {
      return resolved.slice(0, -1);
    }
  }
  if (ours.endsWith('\n') || theirs.endsWith('\n')) return resolved;
  return resolved.endsWith('\n') ? resolved.slice(0, -1) : resolved;
}

function preserveUnterminatedBothSeparator(
  resolved: ConflictSnapshot,
  unresolved: ConflictSnapshot,
  conflict: MergeConflictRegion,
  lineEnding: LineEnding,
  ours: string,
): ConflictSnapshot {
  if (lineEnding === '\n' || ours.endsWith('\n')) return resolved;
  const lines = unresolved.file.contents.split('\n');
  const finalConflict =
    conflict.endLineIndex === lines.length - 1 ||
    (conflict.endLineIndex === lines.length - 2 && lines.at(-1) === '');
  if (!finalConflict) return resolved;
  const currentEnd = conflict.baseMarkerLineIndex ?? conflict.separatorLineIndex;
  const currentLines = lines.slice(conflict.startLineIndex + 1, currentEnd);
  const incomingLines = lines.slice(conflict.separatorLineIndex + 1, conflict.endLineIndex);
  if (currentLines.length === 0 || incomingLines.length === 0) return resolved;
  const current = currentLines.join('\n');
  if (current.endsWith('\r')) return resolved;
  const prefixLines = lines.slice(0, conflict.startLineIndex);
  const separatorOffset =
    prefixLines.join('\n').length + (prefixLines.length === 0 ? 0 : 1) + current.length;
  if (resolved.file.contents[separatorOffset] !== '\n') return resolved;
  return {
    ...resolved,
    file: {
      ...resolved.file,
      contents: `${resolved.file.contents.slice(0, separatorOffset)}\r\n${resolved.file.contents.slice(separatorOffset + 1)}`,
    },
  };
}

interface ConflictHeadings {
  readonly current: string;
  readonly incoming: string;
}

function labelConflictMarkers(
  root: ShadowRoot | null | undefined,
  headings: ConflictHeadings,
): void {
  for (const marker of root?.querySelectorAll(
    '[data-merge-conflict-marker-row][data-merge-conflict="marker-start"]',
  ) ?? []) {
    marker.textContent = `<<<<<<< ${headings.current}`;
  }
  for (const marker of root?.querySelectorAll(
    '[data-merge-conflict-marker-row][data-merge-conflict="marker-end"]',
  ) ?? []) {
    marker.textContent = `>>>>>>> ${headings.incoming}`;
  }
}

function withLinesOf(snapshot: ConflictSnapshot, contents: string): ConflictSnapshot {
  const lines = contents.split(/(?<=\n)/);
  return {
    ...snapshot,
    file: { ...snapshot.file, contents },
    fileDiff: snapshot.fileDiff && {
      ...snapshot.fileDiff,
      additionLines: lines,
      deletionLines: lines,
    },
  };
}

function isSnapshotAllResolved(snapshot: ConflictSnapshot): boolean {
  const { fileDiff } = snapshot;
  if (!fileDiff) return false;
  return fileDiff.additionLines.join('') === fileDiff.deletionLines.join('');
}

export function ConflictView({
  fileName,
  ours,
  base,
  theirs,
  combined,
  footerActions,
  footerNote,
  applyLabel,
  onResolve,
}: ConflictViewProps) {
  const { t } = useLingui();
  const currentHeading = t`On this computer`;
  const incomingHeading = t`In the cloud`;
  const headingsRef = useRef<ConflictHeadings>({ current: '', incoming: '' });
  const containerRef = useRef<HTMLElement>(null);
  const onResolveRef = useRef(onResolve);
  const conflictFooterRef = useConflictFooterHeightVar(true);
  const handleActionRef = useRef<
    ((conflict: MergeConflictRegion, resolution: MergeConflictResolution) => void) | null
  >(null);
  const handleUndoRef = useRef<(() => void) | null>(null);
  const handleRedoRef = useRef<(() => void) | null>(null);
  const handleApplyRef = useRef<(() => void | Promise<void>) | null>(null);
  const [controls, setControls] = useState<ConflictControl[]>([]);
  const [resolution, sendResolution] = useReducer(
    transitionConflictResolution,
    NEW_CONFLICT_RESOLUTION,
  );
  const applyingRef = useRef(false);
  const [showBase, setShowBase] = useState(false);

  useEffect(() => {
    onResolveRef.current = onResolve;
  });

  useEffect(() => {
    setControls((prev) => {
      const live = prev.filter((c) => c.host.isConnected);
      return live.length === prev.length ? prev : live;
    });
  });

  useEffect(() => {
    headingsRef.current = { current: currentHeading, incoming: incomingHeading };
    labelConflictMarkers(
      containerRef.current?.querySelector('diffs-container')?.shadowRoot,
      headingsRef.current,
    );
  }, [currentHeading, incomingHeading]);

  useEffect(() => {
    const container = containerRef.current;
    if (!container) return;

    const { text: markerText, regions: writtenRegions } = synthesiseConflictMarkersWithRegions(
      ours,
      base || null,
      theirs,
      {
        includeBaseSection: showBase,
      },
    );
    const lastLineIndex = markerText.split('\n').length - (markerText.endsWith('\n') ? 2 : 1);
    const hasEofConflict = writtenRegions.some(
      ({ endLineIndex }) => endLineIndex === lastLineIndex,
    );

    const history = new ConflictHistory({ file: { name: fileName, contents: markerText } });
    const eofChoices = new WeakMap<ConflictSnapshot, EofConflictChoice>();
    sendResolution({ kind: 'started' });
    let verifyParse = true;
    let parseMismatched = false;

    function syncState(snapshot: ConflictSnapshot) {
      sendResolution({
        kind: 'shown',
        resolved: isSnapshotAllResolved(snapshot),
        remaining: remainingConflictCount(history.current.file.contents),
        canUndo: history.canUndo,
        canRedo: history.canRedo,
      });
    }

    const inst = new UnresolvedFile({
      theme: okPierreTheme(),
      overflow: 'wrap',
      lineDiffType: showBase ? 'none' : 'word-alt',
      unsafeCSS: CONFLICT_CSS,
      onPostRender: (node, _instance, phase) => {
        if (phase === 'unmount') return;
        preserveBlankLines(node);
        labelConflictMarkers(node.shadowRoot, headingsRef.current);
      },
      onMergeConflictAction: (payload) => {
        handleActionRef.current?.(payload.conflict, payload.resolution);
      },
      mergeConflictActionsType: (action) => {
        const host = document.createElement('div');
        _nextId += 1;
        const key = `cc-${_nextId}`;
        if (parseMismatched) return host;
        if (verifyParse && !parseAgreesWithSynthesis(writtenRegions, action.conflict)) {
          parseMismatched = true;
          console.warn(
            JSON.stringify({
              event: 'conflict-parse-mismatch',
              'doc.name': fileName,
              conflictIndex: action.conflict.conflictIndex,
              expected: writtenRegions[action.conflict.conflictIndex] ?? null,
              parsed: {
                startLineIndex: action.conflict.startLineIndex,
                separatorLineIndex: action.conflict.separatorLineIndex,
                endLineIndex: action.conflict.endLineIndex,
              },
            }),
          );
          sendResolution({ kind: 'parse-mismatched' });
          setControls([]);
          return host;
        }
        setControls((prev) => [...prev, { key, host, conflict: action.conflict }]);
        return host;
      },
    });

    function rerenderAndRestore(snapshot: ConflictSnapshot) {
      if (!container) return;
      verifyParse = false;
      const scrollTop = container.scrollTop;
      inst.render({
        file: snapshot.file,
        fileDiff: snapshot.fileDiff,
        actions: snapshot.actions,
        markerRows: snapshot.markerRows,
        forceRender: true,
      });
      container.scrollTop = scrollTop;
      container.focus();
    }

    handleActionRef.current = (conflict, resolution) => {
      if (parseMismatched) {
        console.warn(
          JSON.stringify({
            event: 'conflict-action-refused-parse-mismatch',
            'doc.name': fileName,
            conflictIndex: conflict.conflictIndex,
            resolution,
          }),
        );
        sendResolution({ kind: 'refused' });
        return;
      }
      const unresolved = history.current;
      const lines = unresolved.file.contents.split('\n');
      const lastLineIndex = lines.length - (unresolved.file.contents.endsWith('\n') ? 2 : 1);
      let eofChoice = eofChoices.get(unresolved);
      if (hasEofConflict && eofChoice === undefined && conflict.endLineIndex === lastLineIndex) {
        eofChoice =
          resolution === 'both'
            ? { selection: resolution }
            : {
                selection: resolution,
                content: lines
                  .slice(
                    resolution === 'current'
                      ? conflict.startLineIndex + 1
                      : conflict.separatorLineIndex + 1,
                    resolution === 'current'
                      ? (conflict.baseMarkerLineIndex ?? conflict.separatorLineIndex)
                      : conflict.endLineIndex,
                  )
                  .join('\n'),
              };
      }
      const joined = resolution === 'both' ? combined : undefined;
      const resolved = inst.resolveConflict(
        conflict.conflictIndex,
        joined === undefined ? resolution : 'current',
      );
      if (!resolved) {
        console.warn(
          JSON.stringify({
            event: 'conflict-resolve-declined',
            'doc.name': fileName,
            conflictIndex: conflict.conflictIndex,
            resolution,
          }),
        );
        sendResolution({ kind: 'refused' });
        return;
      }

      const snapshot: ConflictSnapshot =
        joined !== undefined
          ? withLinesOf(resolved, joined)
          : resolution === 'both'
            ? preserveUnterminatedBothSeparator(
                resolved,
                history.current,
                conflict,
                dominantLineEnding(ours, dominantLineEnding(theirs, dominantLineEnding(base))),
                ours,
              )
            : resolved;
      if (eofChoice !== undefined) eofChoices.set(snapshot, eofChoice);
      history.push(snapshot);

      const done = isSnapshotAllResolved(snapshot);
      syncState(snapshot);
      if (done) setControls([]);

      rerenderAndRestore(snapshot);
    };

    handleUndoRef.current = () => {
      const snapshot = history.undo();
      if (!snapshot) return;
      syncState(snapshot);
      rerenderAndRestore(snapshot);
    };

    handleRedoRef.current = () => {
      const snapshot = history.redo();
      if (!snapshot) return;
      const done = isSnapshotAllResolved(snapshot);
      syncState(snapshot);
      if (done) setControls([]);
      rerenderAndRestore(snapshot);
    };

    handleApplyRef.current = () =>
      onResolveRef.current(
        matchTrailingNewline(
          history.current.file.contents,
          ours,
          theirs,
          eofChoices.get(history.current),
        ),
      );

    inst.render({
      file: { name: fileName, contents: markerText },
      containerWrapper: container,
    });

    const initCache = (
      inst as unknown as {
        computedCache: {
          fileDiff?: FileDiffMetadata;
          actions?: ConflictSnapshot['actions'];
          markerRows?: MergeConflictMarkerRow[];
        };
      }
    ).computedCache;
    if (initCache.fileDiff) {
      const initial: ConflictSnapshot = {
        file: { name: fileName, contents: markerText },
        fileDiff: initCache.fileDiff,
        actions: initCache.actions,
        markerRows: initCache.markerRows,
      };
      history.reset(initial);
      sendResolution({
        kind: 'read',
        resolved: isSnapshotAllResolved(initial),
      });
    }

    const stopCopy = copyDiffAsText(container);
    return () => {
      stopCopy?.();
      inst.cleanUp();
      handleActionRef.current = null;
      handleUndoRef.current = null;
      handleRedoRef.current = null;
      handleApplyRef.current = null;
      setControls([]);
    };
  }, [fileName, ours, base, theirs, combined, showBase]);

  const { session, saving } = resolution;
  const editable = resolutionEditable(resolution);
  const unreadable = session.kind === 'unreadable';
  const readyToApply = session.kind === 'resolved';
  const changedResolutions = editable !== null && (editable.canUndo || editable.canRedo);

  function announcementCopy(announcement: ConflictAnnouncement | null): string {
    switch (announcement?.kind) {
      case undefined:
        return '';
      case 'all-resolved':
        return applyLabel === undefined
          ? t`All conflicts resolved. Apply changes to save.`
          : t`All conflicts resolved. Choose ${applyLabel} to continue.`;
      case 'unavailable':
        return t`That conflict is no longer available.`;
      case 'remaining': {
        const liveRemaining = announcement.count;
        return t`Conflicts remaining: ${liveRemaining}.`;
      }
    }
  }

  return (
    <div className="flex h-full flex-col">
      <div aria-live="polite" aria-atomic="true" className="sr-only">
        {announcementCopy(session.announcement)}
      </div>
      {unreadable && (
        <p role="status" className="shrink-0 border-b px-3 py-2 text-xs text-muted-foreground">
          {t`This file contains lines that look like conflict markers, so the conflict boundaries can't be read reliably. Resolve the markers in the file by hand.`}
        </p>
      )}
      <div className="flex shrink-0 items-center gap-1 border-b px-3 py-2">
        <Button
          type="button"
          size="xs"
          variant="ghost"
          disabled={editable === null || !editable.canUndo}
          onClick={() => handleUndoRef.current?.()}
        >
          {t`Undo`}
        </Button>
        <Button
          type="button"
          size="xs"
          variant="ghost"
          disabled={editable === null || !editable.canRedo}
          onClick={() => handleRedoRef.current?.()}
        >
          {t`Redo`}
        </Button>
        {base ? (
          <Button
            type="button"
            size="xs"
            variant="ghost"
            aria-pressed={showBase}
            aria-label={t`Show original`}
            title={changedResolutions ? t`Undo your resolutions to change this.` : undefined}
            disabled={editable === null || changedResolutions}
            onClick={() => setShowBase((v) => !v)}
          >
            {showBase ? t`Hide original` : t`Show original`}
          </Button>
        ) : null}
      </div>
      <section
        ref={containerRef}
        // oxlint-disable-next-line jsx-a11y/no-noninteractive-tabindex -- keyboard-focusable scroll container — Chromium doesn't make overflow:auto elements focusable without tabIndex, and axe's scrollable-region-focusable requires the stop.
        tabIndex={0}
        aria-label={t`Conflict diff for ${fileName}`}
        className="conflict-view min-h-0 flex-1 overflow-y-auto subtle-scrollbar"
      />
      <div
        ref={conflictFooterRef}
        className="flex shrink-0 flex-wrap items-center justify-end gap-2 border-t px-3 py-2"
      >
        {!readyToApply && footerActions}
        {readyToApply && (
          <Button
            type="button"
            size="sm"
            pending={saving}
            onClick={() => {
              if (applyingRef.current) return;
              applyingRef.current = true;
              sendResolution({ kind: 'apply-started' });
              void Promise.resolve(handleApplyRef.current?.()).finally(() => {
                applyingRef.current = false;
                sendResolution({ kind: 'apply-settled' });
              });
            }}
          >
            {applyLabel ?? t`Apply changes`}
          </Button>
        )}
        {footerNote}
      </div>
      {!unreadable &&
        controls.map((control) =>
          createPortal(
            <ConflictActions
              conflictIndex={control.conflict.conflictIndex}
              onSelect={(selection) => handleActionRef.current?.(control.conflict, selection)}
            />,
            control.host,
            control.key,
          ),
        )}
    </div>
  );
}

function ConflictActions({
  conflictIndex,
  onSelect,
}: {
  conflictIndex: number;
  onSelect: (selection: MergeConflictResolution) => void;
}) {
  const { t } = useLingui();
  return (
    <div className="flex flex-wrap items-center gap-1">
      <Button
        type="button"
        size="xs"
        variant="outline"
        aria-label={t`Use this computer's change for conflict ${conflictIndex + 1}`}
        onClick={() => onSelect('current')}
      >
        {t`Use this computer's change`}
      </Button>
      <Button
        type="button"
        size="xs"
        variant="outline"
        aria-label={t`Use the cloud change for conflict ${conflictIndex + 1}`}
        onClick={() => onSelect('incoming')}
      >
        {t`Use the cloud change`}
      </Button>
      <Button
        type="button"
        size="xs"
        variant="outline"
        aria-label={t`Combine both changes for conflict ${conflictIndex + 1}`}
        onClick={() => onSelect('both')}
      >
        {t`Combine both changes`}
      </Button>
    </div>
  );
}
