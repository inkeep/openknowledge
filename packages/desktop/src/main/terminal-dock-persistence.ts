import { randomUUID } from 'node:crypto';
import { realpathSync } from 'node:fs';
import { isDeepStrictEqual } from 'node:util';
import {
  type OkTerminalDockStateWriteResult,
  type OkTerminalLayoutWrite,
  type OkTerminalRestartSnapshot,
  parseAgentsSplit,
} from '@inkeep/openknowledge-core/desktop-bridge';
import type { SendableWebContents } from '../shared/ipc-send.ts';
import {
  type AppState,
  getTerminalDockState,
  type PersistedTerminalDockState,
  parseTerminalLayout,
  setTerminalDockState,
  setTerminalLayout,
} from './state-store.ts';
import type { AgentsDockOrder } from './terminal-dock-memory';
import type { TerminalShutdownSession } from './terminal-manager';

class TerminalTabSet {
  readonly restored = new Map<string, OkTerminalRestartSnapshot['tabs']>();
  readonly submitted = new WeakMap<SendableWebContents, OkTerminalRestartSnapshot['tabs']>();
  readonly running = new Set<number>();
  readonly tabs: OkTerminalRestartSnapshot['tabs'];

  constructor(snapshot: OkTerminalRestartSnapshot) {
    this.tabs = snapshot.tabs;
  }

  tabsOf(writer: SendableWebContents, restoreId: string | undefined) {
    return (
      this.submitted.get(writer) ??
      (restoreId === undefined ? undefined : this.restored.get(restoreId))
    );
  }
}

const savedTabSets = new WeakMap<OkTerminalRestartSnapshot, TerminalTabSet>();

export function snapshotForRestore(snapshot: OkTerminalRestartSnapshot): OkTerminalRestartSnapshot {
  if (snapshot.tabs.length === 0) return snapshot;
  const group = savedTabSets.get(snapshot) ?? new TerminalTabSet(snapshot);
  const restoreId = randomUUID();
  group.restored.set(restoreId, snapshot.tabs);
  savedTabSets.set(snapshot, group);
  return { ...snapshot, restoreId };
}

interface CommitTerminalDockStateInput {
  readonly current: AppState;
  readonly stateKey: string;
  readonly update: Partial<PersistedTerminalDockState>;
  readonly snapshotWriter?: SendableWebContents;
  readonly save: (state: AppState) => boolean;
}

export function commitTerminalDockState({
  current,
  stateKey,
  update,
  snapshotWriter,
  save,
}: CommitTerminalDockStateInput): {
  readonly state: AppState;
  readonly result: OkTerminalDockStateWriteResult;
} {
  const retained = getTerminalDockState(current, stateKey);
  let group = savedTabSets.get(retained.terminalSnapshot);
  const submitted = update.terminalSnapshot;
  const writerTabs = snapshotWriter && group?.tabsOf(snapshotWriter, submitted?.restoreId);
  const shared =
    submitted &&
    writerTabs &&
    (isDeepStrictEqual(submitted.tabs, writerTabs) ||
      isDeepStrictEqual(submitted.tabs, retained.terminalSnapshot.tabs));
  const next = setTerminalDockState(current, stateKey, {
    ...retained,
    ...update,
    ...(shared
      ? {
          terminalSnapshot: {
            ...retained.terminalSnapshot,
            activeOrdinal: submitted.activeOrdinal,
          },
        }
      : {}),
  });
  const changed = !isDeepStrictEqual(getTerminalDockState(next, stateKey), retained);
  if (changed && !save(next))
    return { state: current, result: { ok: false, reason: 'persist-failed' } };
  const state = changed ? next : current;
  const { terminalSnapshot } = getTerminalDockState(state, stateKey);
  if (snapshotWriter && submitted) {
    if (!shared || !group) group = new TerminalTabSet(terminalSnapshot);
    group.submitted.set(snapshotWriter, submitted.tabs);
  }
  if (group) savedTabSets.set(terminalSnapshot, group);
  return { state, result: { ok: true } };
}

export function rememberAgentsOrder(
  write: { readonly order: string[]; readonly activeKey: string | null; readonly split: unknown },
  deps: {
    readonly remember: (order: AgentsDockOrder) => void;
    readonly persist: (
      update: Partial<PersistedTerminalDockState>,
    ) => OkTerminalDockStateWriteResult;
  },
): OkTerminalDockStateWriteResult {
  const split = parseAgentsSplit(write.split);
  const agentsOrder: AgentsDockOrder =
    split === undefined
      ? { order: write.order, activeKey: write.activeKey }
      : { order: write.order, activeKey: write.activeKey, split };
  deps.remember(agentsOrder);
  return deps.persist({ agentsOrder });
}

export type TerminalTabShutdownState = Pick<
  TerminalShutdownSession,
  'initialCwd' | 'cwd' | 'programRunning'
> & { readonly submittedCwd?: string };

export function shutdownStateByStateKey(
  sessions: readonly TerminalShutdownSession[],
  current: AppState,
): Map<string, Map<number, TerminalTabShutdownState>> {
  const byStateKey = new Map<string, Map<number, TerminalTabShutdownState>>();
  for (const { owner, scope, ordinal, initialCwd, cwd, programRunning } of sessions) {
    if (scope === null) continue;
    const { terminalSnapshot } = getTerminalDockState(current, scope);
    const submitted = savedTabSets.get(terminalSnapshot)?.submitted.get(owner);
    if (!submitted) continue;
    const submittedCwd = submitted.find((tab) => tab.ordinal === ordinal)?.cwd;
    const byOrdinal = byStateKey.get(scope) ?? new Map<number, TerminalTabShutdownState>();
    byOrdinal.set(ordinal, { initialCwd, cwd, programRunning, submittedCwd });
    byStateKey.set(scope, byOrdinal);
  }
  return byStateKey;
}

function stayedInFolder(initial: string, final: string): boolean {
  if (initial === final) return true;
  try {
    return realpathSync.native(initial) === final;
  } catch {
    return false;
  }
}

export function commitTerminalShutdownState({
  current,
  stateKey,
  byOrdinal,
  save,
}: {
  readonly current: AppState;
  readonly stateKey: string;
  readonly byOrdinal: ReadonlyMap<number, TerminalTabShutdownState>;
  readonly save: (state: AppState) => boolean;
}): {
  readonly state: AppState;
  readonly result: OkTerminalDockStateWriteResult;
} {
  const { terminalSnapshot } = getTerminalDockState(current, stateKey);
  const group = savedTabSets.get(terminalSnapshot);
  const committed = commitTerminalDockState({
    current,
    stateKey,
    update: {
      terminalSnapshot: {
        ...terminalSnapshot,
        tabs: terminalSnapshot.tabs.map((tab, index) => {
          const ended = byOrdinal.get(tab.ordinal);
          if (ended === undefined) return tab;
          const { launch, ...rest } = tab;
          const original = group?.tabs[index];
          const running = ended.programRunning === true || group?.running.has(tab.ordinal);
          const keepLaunch = running
            ? (original?.launch ?? launch)
            : ended.programRunning === false
              ? undefined
              : launch;
          const keepFolder =
            ended.cwd === null ||
            (tab.cwd !== ended.submittedCwd && stayedInFolder(ended.initialCwd, ended.cwd));
          return {
            ...rest,
            ...(keepFolder ? {} : { cwd: ended.cwd }),
            ...(keepLaunch === undefined ? {} : { launch: keepLaunch }),
          };
        }),
      },
    },
    save,
  });
  if (committed.result.ok && group) {
    for (const { ordinal, launch } of group.tabs) {
      if (launch && byOrdinal.get(ordinal)?.programRunning) group.running.add(ordinal);
    }
  }
  return committed;
}

function isPlainObject(raw: unknown): raw is Record<string, unknown> {
  return typeof raw === 'object' && raw !== null && !Array.isArray(raw);
}

export function parseTerminalLayoutWrite(raw: unknown): OkTerminalLayoutWrite | null {
  if (!isPlainObject(raw)) return null;
  const { intent, layout: requested } = raw;
  if ((intent !== 'choice' && intent !== 'seed') || !isPlainObject(requested)) return null;
  const layout = parseTerminalLayout(requested);
  if (requested.placement !== undefined && layout.placement === undefined) return null;
  if (requested.rightWidth !== undefined && layout.rightWidth === undefined) return null;
  return { intent, layout };
}

export function commitTerminalLayout({
  current,
  write,
  save,
}: {
  readonly current: AppState;
  readonly write: OkTerminalLayoutWrite;
  readonly save: (state: AppState) => boolean;
}): {
  readonly state: AppState;
  readonly result: OkTerminalDockStateWriteResult;
} {
  const next = setTerminalLayout(current, write);
  if (isDeepStrictEqual(next.terminalLayout, current.terminalLayout)) {
    return { state: current, result: { ok: true } };
  }
  if (!save(next)) return { state: current, result: { ok: false, reason: 'persist-failed' } };
  return { state: next, result: { ok: true } };
}

export function resolveRestoredAgentPanelVisible({
  inMemory,
  persisted,
}: {
  readonly inMemory: boolean | undefined;
  readonly persisted: PersistedTerminalDockState | null | undefined;
}): boolean {
  return inMemory ?? persisted?.agentPanelVisible ?? false;
}

export function resolveRestoredAgentsOrder({
  inMemory,
  persisted,
}: {
  readonly inMemory: AgentsDockOrder | undefined;
  readonly persisted: PersistedTerminalDockState | null | undefined;
}): AgentsDockOrder | undefined {
  return inMemory ?? persisted?.agentsOrder;
}

export interface DockVisibilityUpdateDeps {
  readonly rememberForWindow: (visible: boolean) => void;
  readonly persist: (visible: boolean) => OkTerminalDockStateWriteResult;
  readonly warnPersistFailed: (reason: string) => void;
}

export function applyDockVisibilityUpdate(deps: DockVisibilityUpdateDeps, visible: boolean): void {
  deps.rememberForWindow(visible);
  const result = deps.persist(visible);
  if (!result.ok) deps.warnPersistFailed(result.reason);
}
