import type {
  OkTerminalRestartSnapshot,
  OkTerminalRestartTab,
} from '@inkeep/openknowledge-core/desktop-bridge';
import { describe, expect, test, vi } from 'vitest';
import {
  type AppState,
  emptyState,
  getTerminalDockState,
  normalizeTerminalRestartSnapshot,
  parseAppState,
  setTerminalDockState,
} from './state-store';
import type { TerminalScope } from './terminal-dock-memory';
import {
  commitTerminalDockState,
  commitTerminalLayout,
  commitTerminalShutdownState,
  parseTerminalLayoutWrite,
  shutdownStateByStateKey,
  snapshotForRestore,
} from './terminal-dock-persistence';

describe('commitTerminalDockState', () => {
  test('publishes the new state only after the durable write succeeds', () => {
    const current = emptyState();
    const save = vi.fn(() => false);
    const outcome = commitTerminalDockState({
      current,
      stateKey: '/project',
      update: {
        terminalVisible: true,
        terminalSnapshot: {
          tabs: [{ ordinal: 1, customLabel: 'Build' }],
          activeOrdinal: 1,
        },
      },
      save,
    });

    expect(save).toHaveBeenCalledOnce();
    expect(outcome).toEqual({ state: current, result: { ok: false, reason: 'persist-failed' } });
    expect(getTerminalDockState(outcome.state, '/project')).toEqual({
      terminalVisible: false,
      terminalSnapshot: { tabs: [], activeOrdinal: null },
      agentPanelVisible: false,
    });
  });

  test('returns the committed state and explicit success after the write succeeds', () => {
    const outcome = commitTerminalDockState({
      current: emptyState(),
      stateKey: '/project',
      update: { terminalVisible: true },
      save: () => true,
    });

    expect(outcome.result).toEqual({ ok: true });
    expect(getTerminalDockState(outcome.state, '/project').terminalVisible).toBe(true);
  });

  test('skips the durable write when the normalized dock state is unchanged', () => {
    const terminalSnapshot = {
      tabs: [{ ordinal: 1, customLabel: 'Build' }],
      activeOrdinal: 1,
    };
    const current = setTerminalDockState(emptyState(), '/project', {
      terminalVisible: true,
      terminalSnapshot,
      agentPanelVisible: false,
    });
    const save = vi.fn(() => true);

    const outcome = commitTerminalDockState({
      current,
      stateKey: '/project',
      update: { terminalSnapshot: structuredClone(terminalSnapshot) },
      snapshotWriter: { send() {} },
      save,
    });

    expect(save).not.toHaveBeenCalled();
    expect(outcome).toEqual({ state: current, result: { ok: true } });
  });
});

describe('commitTerminalShutdownState', () => {
  const saved = setTerminalDockState(emptyState(), '/project', {
    terminalVisible: true,
    terminalSnapshot: {
      tabs: [
        { ordinal: 1, customLabel: null, launch: { kind: 'cli', cli: 'claude' } },
        { ordinal: 2, customLabel: 'Build', cwd: '/project/old' },
        { ordinal: 3, customLabel: null, cwd: '/project/kept' },
      ],
      activeOrdinal: 2,
    },
    agentPanelVisible: false,
  });

  test("saves each shell's folder at shutdown on its tab and leaves the rest of the tab set as it was", () => {
    const outcome = commitTerminalShutdownState({
      current: saved,
      stateKey: '/project',
      byOrdinal: new Map([
        [1, { initialCwd: '/project', cwd: '/project/docs', programRunning: true }],
        [2, { initialCwd: '/project', cwd: '/tmp/scratch', programRunning: null }],
        [7, { initialCwd: '/project', cwd: '/project/closed-tab', programRunning: null }],
      ]),
      save: () => true,
    });

    expect(outcome.result).toEqual({ ok: true });
    expect(getTerminalDockState(outcome.state, '/project').terminalSnapshot).toEqual({
      tabs: [
        {
          ordinal: 1,
          customLabel: null,
          cwd: '/project/docs',
          launch: { kind: 'cli', cli: 'claude' },
        },
        { ordinal: 2, customLabel: 'Build', cwd: '/tmp/scratch' },
        { ordinal: 3, customLabel: null, cwd: '/project/kept' },
      ],
      activeOrdinal: 2,
    });
  });

  test('a launched program that had already exited when its shell stopped is no longer offered to run again', () => {
    const outcome = commitTerminalShutdownState({
      current: saved,
      stateKey: '/project',
      byOrdinal: new Map([[1, { initialCwd: '/project', cwd: null, programRunning: false }]]),
      save: () => true,
    });

    expect(getTerminalDockState(outcome.state, '/project').terminalSnapshot.tabs[0]).toEqual({
      ordinal: 1,
      customLabel: null,
    });
  });

  test('a shell that reported neither a folder nor a verdict leaves its tab as it was saved', () => {
    const outcome = commitTerminalShutdownState({
      current: saved,
      stateKey: '/project',
      byOrdinal: new Map([
        [1, { initialCwd: '/project', cwd: null, programRunning: null }],
        [2, { initialCwd: '/project', cwd: null, programRunning: null }],
      ]),
      save: () => true,
    });

    expect(getTerminalDockState(outcome.state, '/project').terminalSnapshot).toEqual(
      getTerminalDockState(saved, '/project').terminalSnapshot,
    );
  });

  test('keeps the saved folders when the write fails', () => {
    const outcome = commitTerminalShutdownState({
      current: saved,
      stateKey: '/project',
      byOrdinal: new Map([
        [2, { initialCwd: '/project', cwd: '/tmp/scratch', programRunning: null }],
      ]),
      save: () => false,
    });

    expect(outcome).toEqual({ state: saved, result: { ok: false, reason: 'persist-failed' } });
  });
});

describe('shutdownStateByStateKey', () => {
  const first = { send() {} };
  const second = { send() {} };
  const project = '/project' as TerminalScope;
  const other = '/other' as TerminalScope;

  function submit(
    current: AppState,
    stateKey: TerminalScope,
    writer: typeof first,
    label: string,
    saved = true,
  ) {
    return commitTerminalDockState({
      current,
      stateKey,
      snapshotWriter: writer,
      update: {
        terminalSnapshot: { tabs: [{ ordinal: 1, customLabel: label }], activeOrdinal: 1 },
      },
      save: () => saved,
    }).state;
  }

  const report = (owner: typeof first, scope: TerminalScope | null) => ({
    owner,
    scope,
    ordinal: 1,
    initialCwd: '/project',
    cwd: owner === first ? '/first' : '/second',
    programRunning: owner === second ? true : null,
  });

  function restorableTerminal(tab: Pick<OkTerminalRestartTab, 'cwd' | 'launch'>) {
    let current = setTerminalDockState(emptyState(), project, {
      terminalVisible: true,
      agentPanelVisible: false,
      terminalSnapshot: {
        tabs: [
          { ordinal: 1, customLabel: null, ...tab },
          { ordinal: 2, customLabel: null },
        ],
        activeOrdinal: 1,
      },
    });
    const saved = () => getTerminalDockState(current, project).terminalSnapshot;
    const restore = () => {
      const owner = { send() {} };
      const snapshot = snapshotForRestore(saved());
      const save = (edit: Partial<OkTerminalRestartSnapshot> = {}) => {
        const { restoreId, ...submitted } = { ...snapshot, ...edit };
        const committed = commitTerminalDockState({
          current,
          stateKey: project,
          update: {
            terminalSnapshot: { ...normalizeTerminalRestartSnapshot(submitted), restoreId },
          },
          snapshotWriter: owner,
          save: () => true,
        });
        expect(committed.result.ok).toBe(true);
        current = committed.state;
      };
      const close = (initialCwd: string, cwd: string, programRunning: boolean | null = null) => {
        const byOrdinal = shutdownStateByStateKey(
          [{ owner, scope: project, ordinal: 1, initialCwd, cwd, programRunning }],
          current,
        ).get(project);
        if (!byOrdinal?.has(1)) throw new Error('restored owner lost write access');
        const closed = commitTerminalShutdownState({
          current,
          stateKey: project,
          byOrdinal,
          save: () => true,
        });
        expect(closed.result.ok).toBe(true);
        current = closed.state;
      };
      save();
      return { tabs: snapshot.tabs, save, close };
    };
    return { saved, restore };
  }

  test('accepts only the current writer for each brain, independent of the order of shutdown reports', () => {
    let state = submit(emptyState(), project, first, 'Old');
    state = submit(state, other, first, 'Separate');
    state = submit(state, project, second, 'Current');
    const reports = [
      report(first, project),
      report(second, project),
      report(second, other),
      report(first, other),
      report(first, null),
    ];
    for (const ordered of [reports, reports.toReversed()]) {
      const result = shutdownStateByStateKey(ordered, state);
      expect(result.size).toBe(2);
      expect(result.get(project)?.get(1)).toEqual({
        initialCwd: '/project',
        cwd: '/second',
        programRunning: true,
      });
      expect(result.get(other)?.get(1)).toEqual({
        initialCwd: '/project',
        cwd: '/first',
        programRunning: null,
      });
    }
    expect(shutdownStateByStateKey([report(first, project)], state).size).toBe(0);
  });

  test('a failed save and a visibility change leave the previous writer in charge', () => {
    const state = submit(emptyState(), project, first, 'Original');
    const failed = submit(state, project, second, 'Rejected', false);
    const changed = commitTerminalDockState({
      current: failed,
      stateKey: project,
      update: { terminalVisible: true },
      save: () => true,
    });
    const result = shutdownStateByStateKey(
      [report(first, project), report(second, project)],
      changed.state,
    );
    expect(result.get(project)?.get(1)?.cwd).toBe('/first');
  });

  test('a matching independent tab is not a restore, even when no disk write is needed', () => {
    const original = submit(emptyState(), project, first, 'Same');
    const shared = submit(original, project, second, 'Same');
    expect(shared).toBe(original);
    expect(shutdownStateByStateKey([report(first, project)], shared).size).toBe(0);
    expect(
      shutdownStateByStateKey([{ ...report(second, project), programRunning: false }], shared)
        .get(project)
        ?.get(1)?.programRunning,
    ).toBe(false);
  });

  test.each([
    ['was never left', []],
    ['was left and returned to', ['/elsewhere', '/gone']],
  ])('a shell starting in the project replaces a missing folder that %s', (_label, visited) => {
    const terminal = restorableTerminal({ cwd: '/gone' });
    let folder = '/gone';
    for (const next of visited) {
      terminal.restore().close(folder, next);
      folder = next;
    }
    expect(terminal.saved().tabs[0].cwd).toBe('/gone');
    terminal.restore().close(project, project);
    expect(terminal.saved().tabs[0].cwd).toBe(project);
  });

  test('restoring identical tabs keeps both writers eligible until a different tab set is saved', () => {
    const original = submit(emptyState(), project, first, 'Same');
    const tabs = snapshotForRestore(getTerminalDockState(original, project).terminalSnapshot);
    const shared = commitTerminalDockState({
      current: original,
      stateKey: project,
      update: { terminalSnapshot: tabs },
      snapshotWriter: second,
      save: () => true,
    }).state;
    expect(shared).toBe(original);
    const secondReport = shutdownStateByStateKey([report(second, project)], shared).get(project);
    if (!secondReport) throw new Error('the restored window did not own the saved tabs');
    const afterClose = commitTerminalShutdownState({
      current: shared,
      stateKey: project,
      byOrdinal: secondReport,
      save: () => true,
    }).state;
    expect(getTerminalDockState(afterClose, project).terminalSnapshot.tabs[0].cwd).toBe('/second');
    const unchanged = commitTerminalShutdownState({
      current: afterClose,
      stateKey: project,
      byOrdinal: new Map([[1, { initialCwd: '/first', cwd: '/first', programRunning: null }]]),
      save: () => true,
    });
    expect(unchanged.state).toBe(afterClose);
    expect(
      shutdownStateByStateKey([report(first, project)], afterClose)
        .get(project)
        ?.get(1)?.cwd,
    ).toBe('/first');

    const replaced = submit(afterClose, project, first, 'Changed');
    expect(shutdownStateByStateKey([report(second, project)], replaced).size).toBe(0);
  });

  test.each([
    ['returns to the original folder', '/a', 'closes last'],
    [
      'returns to the original folder after the unchanged sibling closes first',
      '/a',
      'closes first',
    ],
    [
      'returns to the original folder before the sibling selects another tab',
      '/a',
      'selects another tab',
    ],
    [
      'returns to the original folder before the sibling saves after a reload',
      '/a',
      'saves after a reload',
    ],
    ['moves to a third folder', '/c', 'closes last'],
  ])(
    'a sibling that stayed put does not overwrite a window that %s',
    (_label, destination, sibling) => {
      const terminal = restorableTerminal({ cwd: '/a' });
      terminal.restore().close('/a', '/b');

      const mover = terminal.restore();
      const stayer = terminal.restore();
      expect(stayer.tabs[0].cwd).toBe('/b');
      if (sibling === 'closes first') stayer.close('/b', '/b');
      mover.close('/b', destination);
      expect(terminal.saved().tabs[0].cwd).toBe(destination);
      terminal.restore();
      if (sibling === 'selects another tab') {
        stayer.save({ activeOrdinal: 2 });
        expect(terminal.saved().activeOrdinal).toBe(2);
      }
      if (sibling === 'saves after a reload') stayer.save({ restoreId: undefined });
      expect(terminal.saved().tabs[0].cwd).toBe(destination);
      if (sibling !== 'closes first') stayer.close('/b', '/b');
      expect(terminal.saved().tabs[0].cwd).toBe(destination);
    },
  );

  test('dismissing Run Again is saved even when another window was restored without it', () => {
    const launch = { kind: 'cli', cli: 'claude' } as const;
    const terminal = restorableTerminal({ cwd: project, launch });
    const idle = terminal.restore();
    const running = terminal.restore();
    idle.close(project, project, false);
    expect(terminal.restore().tabs[0]).not.toHaveProperty('launch');
    running.close(project, project, true);

    const dismissing = terminal.restore();
    expect(dismissing.tabs[0].launch).toEqual(launch);
    dismissing.save({
      tabs: dismissing.tabs.map(({ launch: _dismissed, ...tab }) => tab),
    });
    expect(terminal.saved().tabs[0]).not.toHaveProperty('launch');
    dismissing.close(project, project);
    expect(terminal.saved().tabs[0]).not.toHaveProperty('launch');
  });

  test.each([true, false])(
    'a running program keeps Run Again across shared reports, running first: %s',
    (runningFirst) => {
      const launch = { kind: 'cli', cli: 'claude' } as const;
      const snapshot = {
        tabs: [
          { ordinal: 1, customLabel: null, launch },
          { ordinal: 2, customLabel: null },
        ],
        activeOrdinal: 1,
      };
      const original = commitTerminalDockState({
        current: emptyState(),
        stateKey: project,
        snapshotWriter: first,
        update: { terminalSnapshot: snapshot },
        save: () => true,
      }).state;
      const restored = snapshotForRestore(getTerminalDockState(original, project).terminalSnapshot);
      let state = commitTerminalDockState({
        current: original,
        stateKey: project,
        snapshotWriter: second,
        update: { terminalSnapshot: { ...restored, activeOrdinal: 2 } },
        save: () => true,
      }).state;
      expect(getTerminalDockState(state, project).terminalSnapshot).toEqual({
        ...snapshot,
        activeOrdinal: 2,
      });
      for (const owner of [first, second]) {
        const ended = {
          ...report(owner, project),
          programRunning: owner === first ? runningFirst : !runningFirst,
        };
        const byOrdinal = shutdownStateByStateKey([ended], state).get(project);
        if (!byOrdinal) throw new Error('selection changed the eligible writers');
        state = commitTerminalShutdownState({
          current: state,
          stateKey: project,
          byOrdinal,
          save: () => true,
        }).state;
      }
      expect(getTerminalDockState(state, project).terminalSnapshot.tabs[0].launch).toEqual(launch);
    },
  );
});

describe('commitTerminalLayout', () => {
  const choose = (current: AppState, layout: AppState['terminalLayout']) =>
    commitTerminalLayout({ current, write: { intent: 'choice', layout }, save: () => true }).state;
  const seed = (current: AppState, layout: AppState['terminalLayout']) =>
    commitTerminalLayout({ current, write: { intent: 'seed', layout }, save: () => true }).state;

  test('a placement and width chosen before quitting are read back by the next launch', () => {
    const written: string[] = [];
    const outcome = commitTerminalLayout({
      current: emptyState(),
      write: { intent: 'choice', layout: { placement: 'right', rightWidth: 860 } },
      save: (state: AppState) => {
        written.push(JSON.stringify(state));
        return true;
      },
    });

    expect(outcome.result).toEqual({ ok: true });
    expect(written).toHaveLength(1);
    const relaunched = parseAppState(JSON.parse(written[0] ?? '{}'));
    expect(relaunched?.terminalLayout).toEqual({ placement: 'right', rightWidth: 860 });
  });

  test('choosing only the width keeps the saved placement', () => {
    const resized = choose(choose(emptyState(), { placement: 'right' }), { rightWidth: 812 });

    expect(resized.terminalLayout).toEqual({ placement: 'right', rightWidth: 812 });
  });

  test('a later choice replaces the saved one', () => {
    const moved = choose(choose(emptyState(), { placement: 'right' }), { placement: 'bottom' });

    expect(moved.terminalLayout).toEqual({ placement: 'bottom' });
  });

  test('a seed fills only the fields nothing has saved yet', () => {
    const seeded = seed(choose(emptyState(), { placement: 'right' }), {
      placement: 'bottom',
      rightWidth: 860,
    });

    expect(seeded.terminalLayout).toEqual({ placement: 'right', rightWidth: 860 });
  });

  test('a Cloud window seeding its layout cannot replace the layout a local window chose', () => {
    const localChoiceFirst = seed(choose(emptyState(), { placement: 'right' }), {
      placement: 'bottom',
    });
    const localSeedFirst = seed(seed(emptyState(), { placement: 'right' }), {
      placement: 'bottom',
    });

    expect(localChoiceFirst.terminalLayout).toEqual({ placement: 'right' });
    expect(localSeedFirst.terminalLayout).toEqual({ placement: 'right' });
  });

  test('the layout is shared by every brain window', () => {
    const chosen = choose(emptyState(), { placement: 'right' });

    expect(chosen.terminalDockStates).toEqual({});
    expect(chosen.terminalLayout).toEqual({ placement: 'right' });
  });

  test('skips the durable write when the layout is unchanged', () => {
    const current = choose(emptyState(), { placement: 'right', rightWidth: 860 });
    const save = vi.fn(() => true);

    const chosenAgain = commitTerminalLayout({
      current,
      write: { intent: 'choice', layout: { placement: 'right' } },
      save,
    });
    const seededOver = commitTerminalLayout({
      current,
      write: { intent: 'seed', layout: { placement: 'bottom' } },
      save,
    });

    expect(save).not.toHaveBeenCalled();
    expect(chosenAgain).toEqual({ state: current, result: { ok: true } });
    expect(seededOver).toEqual({ state: current, result: { ok: true } });
  });

  test('keeps the previous layout and reports the failure when the write fails', () => {
    const current = emptyState();

    const outcome = commitTerminalLayout({
      current,
      write: { intent: 'choice', layout: { placement: 'right' } },
      save: () => false,
    });

    expect(outcome).toEqual({ state: current, result: { ok: false, reason: 'persist-failed' } });
  });
});

describe('parseTerminalLayoutWrite', () => {
  test('accepts a choice or a seed of a placement, a width, or both, and normalizes the width', () => {
    expect(parseTerminalLayoutWrite({ intent: 'choice', layout: { placement: 'bottom' } })).toEqual(
      { intent: 'choice', layout: { placement: 'bottom' } },
    );
    expect(parseTerminalLayoutWrite({ intent: 'seed', layout: { rightWidth: 860.4 } })).toEqual({
      intent: 'seed',
      layout: { rightWidth: 860 },
    });
    expect(
      parseTerminalLayoutWrite({
        intent: 'choice',
        layout: { placement: 'right', rightWidth: 10 },
      }),
    ).toEqual({ intent: 'choice', layout: { placement: 'right', rightWidth: 324 } });
  });

  test('rejects a write without a known intent, or carrying an unknown placement or a non-numeric width', () => {
    expect(parseTerminalLayoutWrite({ layout: { placement: 'right' } })).toBeNull();
    expect(
      parseTerminalLayoutWrite({ intent: 'force', layout: { placement: 'right' } }),
    ).toBeNull();
    expect(parseTerminalLayoutWrite({ intent: 'choice', layout: ['right'] })).toBeNull();
    expect(
      parseTerminalLayoutWrite({ intent: 'choice', layout: { placement: 'sideways' } }),
    ).toBeNull();
    expect(parseTerminalLayoutWrite({ intent: 'seed', layout: { rightWidth: 'wide' } })).toBeNull();
    expect(
      parseTerminalLayoutWrite({ intent: 'seed', layout: { rightWidth: Number.NaN } }),
    ).toBeNull();
    expect(parseTerminalLayoutWrite(null)).toBeNull();
  });
});
