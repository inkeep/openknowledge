import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, describe, expect, test, vi } from 'vitest';
import { switchBrainScope } from './brain-scope';
import type { OkMenuAction, OkMenuActionOrigin } from './desktop-bridge-types';
import {
  __resetLocalMenuActionBusForTests,
  emitLocalMenuAction,
  subscribeLocalMenuAction,
} from './local-menu-action-bus';
import { MENU_SCAN_ROOT } from './local-menu-action-bus.reads';

type Heard = [who: string, action: OkMenuAction, launcherBorne: boolean][];

function listen(
  heard: Heard,
  who: string,
  actions: readonly [OkMenuAction, ...OkMenuAction[]],
): () => void {
  return subscribeLocalMenuAction(actions, (action, { launcherBorne }) =>
    heard.push([who, action, launcherBorne]),
  );
}

const settle = () => new Promise<void>((resolve) => queueMicrotask(resolve));

afterEach(() => {
  __resetLocalMenuActionBusForTests();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe('a menu action', () => {
  test('reaches each handler of it once, with where it came from, until that handler leaves, and one added meanwhile from the next action on', () => {
    const heard: Heard = [];
    const leave = subscribeLocalMenuAction(['rename'], (action, { launcherBorne }) => {
      heard.push(['leaves at once', action, launcherBorne]);
      leave();
      listen(heard, 'comes back', ['rename']);
    });
    listen(heard, 'stays', ['rename', 'duplicate']);
    listen(heard, 'other', ['toggle-terminal']);

    emitLocalMenuAction('rename');
    emitLocalMenuAction('rename', { launcherBorne: true });

    expect(heard).toEqual([
      ['leaves at once', 'rename', false],
      ['stays', 'rename', false],
      ['stays', 'rename', true],
      ['comes back', 'rename', true],
    ]);
  });

  test('still reaches the other handlers when one throws', () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    const heard: Heard = [];
    subscribeLocalMenuAction(['rename'], () => {
      throw new Error('subscriber bug');
    });
    listen(heard, 'sibling', ['rename']);

    emitLocalMenuAction('rename');

    expect(heard).toEqual([['sibling', 'rename', false]]);
  });
});

describe('a menu action chosen before its handler is there', () => {
  test('waits, in order and with where it came from, for the handlers that mount together, and for no later one', async () => {
    emitLocalMenuAction('new-doc');
    emitLocalMenuAction('rename', { launcherBorne: true });

    const heard: Heard = [];
    listen(heard, 'first', ['new-doc', 'rename']);
    listen(heard, 'second', ['rename']);
    expect(heard).toEqual([]);
    await settle();
    listen(heard, 'later', ['new-doc', 'rename']);
    await settle();

    expect(heard).toEqual([
      ['first', 'new-doc', false],
      ['first', 'rename', true],
      ['second', 'rename', true],
    ]);
  });

  test('is passed over by handlers of other actions, mounted before or after it', async () => {
    const heard: Heard = [];
    listen(heard, 'dialogs', ['new-project']);
    emitLocalMenuAction('toggle-terminal');
    listen(heard, 'feedback', ['send-feedback']);
    await settle();
    listen(heard, 'terminal', ['toggle-terminal']);
    await settle();
    expect(heard).toEqual([['terminal', 'toggle-terminal', false]]);
  });

  test('goes to the handler left standing when one is replaced in the same task', async () => {
    emitLocalMenuAction('toggle-agent-panel');
    const heard: Heard = [];
    listen(heard, 'first mount', ['toggle-agent-panel'])();
    listen(heard, 'second mount', ['toggle-agent-panel']);
    await settle();
    expect(heard).toEqual([['second mount', 'toggle-agent-panel', false]]);
  });

  test('is dropped once its handler has come and gone, whether it was chosen before or after', async () => {
    const heard: Heard = [];
    emitLocalMenuAction('toggle-doc-panel');
    listen(heard, 'gone', ['toggle-doc-panel', 'new-doc'])();
    await settle();
    emitLocalMenuAction('new-doc');
    listen(heard, 'later', ['toggle-doc-panel', 'new-doc']);
    await settle();
    expect(heard).toEqual([]);
  });

  test('is never kept when it is destructive', async () => {
    const destructive = [
      'delete',
      'move-to-trash',
      'kill-terminal',
      'close-active-tab-or-window',
      'undo',
      'redo',
      'paste-without-formatting',
    ] as const;
    for (const action of destructive) emitLocalMenuAction(action);
    const heard: Heard = [];
    listen(heard, 'handler', destructive);
    await settle();
    expect(heard).toEqual([]);
  });

  test('is applied once when it is a toggle pressed twice in a row', async () => {
    emitLocalMenuAction('toggle-terminal');
    emitLocalMenuAction('toggle-terminal');
    const heard: Heard = [];
    listen(heard, 'handler', ['toggle-terminal']);
    await settle();
    expect(heard).toHaveLength(1);
  });

  test('does not follow the person into another brain', async () => {
    emitLocalMenuAction('new-doc');
    switchBrainScope({ brainPath: '/ws/b' });
    const heard: Heard = [];
    listen(heard, 'handler', ['new-doc']);
    await settle();
    switchBrainScope({ brainPath: null });
    expect(heard).toEqual([]);
  });
});

test('an action from the native menu reaches each handler once however many are mounted, also after all have left and come back, and waits for one not there yet', async () => {
  const toPage = new Set<(action: OkMenuAction, origin: OkMenuActionOrigin) => void>();
  const chooseInMenu = (action: OkMenuAction) => {
    for (const send of toPage) send(action, { launcherBorne: true });
  };
  vi.stubGlobal('window', {
    okDesktop: {
      onMenuAction: (send: (action: OkMenuAction, origin: OkMenuActionOrigin) => void) => {
        toPage.add(send);
        return () => toPage.delete(send);
      },
    },
  });
  const heard: Heard = [];
  const leaveFirst = listen(heard, 'first', ['toggle-sidebar']);
  const leaveSecond = listen(heard, 'second', ['toggle-sidebar']);
  chooseInMenu('toggle-sidebar');
  leaveFirst();
  chooseInMenu('toggle-sidebar');
  leaveSecond();
  expect(toPage.size).toBe(0);

  listen(heard, 'back', ['toggle-sidebar']);
  chooseInMenu('toggle-sidebar');
  chooseInMenu('report-bug');
  listen(heard, 'mounted late', ['report-bug']);
  await settle();

  expect(heard).toEqual([
    ['first', 'toggle-sidebar', true],
    ['second', 'toggle-sidebar', true],
    ['second', 'toggle-sidebar', true],
    ['back', 'toggle-sidebar', true],
    ['mounted late', 'report-bug', true],
  ]);
});

test('each place that asks for a bug report says whether it is itself in the way of the screenshot', () => {
  const appSrc = join(import.meta.dirname, '..', '..', '..', '..', MENU_SCAN_ROOT);
  const sources = readdirSync(appSrc, { recursive: true, encoding: 'utf8' }).filter(
    (path) => /\.[cm]?tsx?$/u.test(path) && !/\.(?:test|test-helper)\.[cm]?tsx?$/u.test(path),
  );
  const asks = sources.flatMap((path) =>
    [
      ...readFileSync(join(appSrc, path), 'utf8').matchAll(
        /emitLocalMenuAction\(\s*'report-bug'([^)]*)\)/gu,
      ),
    ].map(([, origin = '']) => [path, origin.includes('launcherBorne: true')]),
  );
  expect(Object.fromEntries(asks)).toEqual({
    'cloud-web/ReportBugSidebarItem.tsx': false,
    'cloud-web/desktop-window/background-process-message.tsx': false,
    'components/AppConnecting.tsx': false,
    'settings/sections/FolderSyncIssues.tsx': true,
  });
});
