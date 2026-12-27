import { expect, test, vi } from 'vitest';
import type {
  OkDesktopBridge,
  OkMcpWiringConfirmRequest,
  OkMcpWiringShowPayload,
} from './desktop-bridge-types';
import { createMcpConsentStore } from './mcp-consent-store';

const REQUEST: OkMcpWiringConfirmRequest = { editorIds: ['claude', 'cursor'], pathInstall: false };

const PAYLOAD: OkMcpWiringShowPayload = {
  origin: 'first-run',
  pathInstall: { shellDetected: true, rcFilesToTouch: ['~/.zshrc'], alreadyInstalled: false },
  globalSkills: [],
};

function desktopWindow() {
  let showDialog = (_payload: OkMcpWiringShowPayload): void => {
    throw new Error('the window never asked to hear of the dialog');
  };
  const mcpWiring = {
    onShow: (show: typeof showDialog) => {
      showDialog = show;
      return () => {};
    },
    signalReady: vi.fn<OkDesktopBridge['mcpWiring']['signalReady']>(),
    confirm: vi.fn<OkDesktopBridge['mcpWiring']['confirm']>(async () => ({ ok: true })),
    skip: vi.fn<OkDesktopBridge['mcpWiring']['skip']>(async () => ({ ok: true })),
    showIconAndStartAtLoginNotApplied: async () => 'start-at-login',
  };
  const store = createMcpConsentStore();
  store.install({ bridge: { mcpWiring } as unknown as OkDesktopBridge });
  return { store, mcpWiring, show: (payload = PAYLOAD) => showDialog(payload) };
}

test('a page with no desktop behind it never asks, and says so when answered', async () => {
  const store = createMcpConsentStore();
  store.install({ bridge: undefined });
  store.signalReady();

  expect(store.getSnapshot()).toBeNull();
  const refused = { ok: false, error: 'Not attached to desktop bridge' };
  expect(await store.confirm({ editorIds: [] })).toEqual(refused);
  expect(await store.skip()).toEqual(refused);
});

test('a window claims the dialog only when it says it is ready, and passes on what to show', () => {
  const { store, mcpWiring, show } = desktopWindow();
  expect(mcpWiring.signalReady).not.toHaveBeenCalled();
  store.signalReady();
  expect(mcpWiring.signalReady).toHaveBeenCalledTimes(1);

  const listener = vi.fn();
  const stop = store.subscribe(listener);
  show();
  expect(store.getSnapshot()).toEqual(PAYLOAD);
  expect(listener).toHaveBeenCalledTimes(1);
  store.dismiss();
  expect(listener).toHaveBeenCalledTimes(2);

  stop();
  show();
  expect(listener).toHaveBeenCalledTimes(2);
});

test('an answer goes to the desktop as given and closes the dialog', async () => {
  const { store, mcpWiring, show } = desktopWindow();

  show();
  expect(await store.confirm(REQUEST)).toEqual({ ok: true });
  expect(mcpWiring.confirm.mock.calls).toEqual([[REQUEST]]);
  expect(store.getSnapshot()).toBeNull();

  show();
  expect(await store.skip()).toEqual({ ok: true });
  expect(mcpWiring.skip).toHaveBeenCalledTimes(1);
  expect(store.getSnapshot()).toBeNull();
});

test.each([
  ['refused it', async () => ({ ok: false, error: 'disk full' }) as const],
  ['failed', () => Promise.reject(new Error('disk full'))],
] as const)(
  'an answer the desktop %s keeps the dialog open with the reason',
  async (_what, answer) => {
    const { store, mcpWiring, show } = desktopWindow();
    mcpWiring.confirm.mockImplementation(answer);
    mcpWiring.skip.mockImplementation(answer);
    show();

    expect(await store.confirm({ editorIds: ['claude'] })).toEqual({
      ok: false,
      error: 'disk full',
    });
    expect(await store.skip()).toEqual({ ok: false, error: 'disk full' });
    expect(store.getSnapshot()).toEqual(PAYLOAD);
  },
);

test('dismissing closes the dialog and records no decision', () => {
  const { store, mcpWiring, show } = desktopWindow();
  show();

  store.dismiss();

  expect(store.getSnapshot()).toBeNull();
  expect(mcpWiring.confirm).not.toHaveBeenCalled();
  expect(mcpWiring.skip).not.toHaveBeenCalled();
});

test.each(['confirm', 'skip'] as const)(
  'an accepted %s stays open until every wait for the page is over, also one taken as the last one ends',
  async (ending) => {
    const { store, mcpWiring, show } = desktopWindow();
    show();
    const drawnWhenItClosed: boolean[] = [];
    let pageDrawn = false;
    store.subscribe(() => drawnWhenItClosed.push(pageDrawn));

    const pageCodeLoaded = store.waitForPage();
    const closed = ending === 'confirm' ? store.confirm(REQUEST) : store.skip();
    await vi.waitFor(() => expect(mcpWiring[ending]).toHaveBeenCalledOnce());
    pageCodeLoaded();
    const firstRouteShown = store.waitForPage();
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(store.getSnapshot()).toEqual(PAYLOAD);

    pageDrawn = true;
    firstRouteShown();
    expect(await closed).toEqual({ ok: true });
    expect(store.getSnapshot()).toBeNull();
    expect(drawnWhenItClosed).toEqual([true]);
  },
);

test.each([
  { ending: 'confirm', moment: 'is being answered' },
  { ending: 'confirm', moment: 'waits for the page' },
  { ending: 'skip', moment: 'is being answered' },
  { ending: 'skip', moment: 'waits for the page' },
] as const)(
  'setup opened again while an accepted $ending $moment stays open',
  async ({ ending, moment }) => {
    const { store, mcpWiring, show } = desktopWindow();
    show();
    const pageDrawn = store.waitForPage();
    const closed = ending === 'confirm' ? store.confirm(REQUEST) : store.skip();
    if (moment === 'waits for the page') await mcpWiring[ending].mock.results[0]?.value;
    const openedAgain: OkMcpWiringShowPayload = { ...PAYLOAD, origin: 'reconfigure' };
    show(openedAgain);

    pageDrawn();
    expect(await closed).toEqual({ ok: true });
    expect(store.getSnapshot()).toBe(openedAgain);
  },
);

test('a refused setup is answered without waiting for the page', async () => {
  const { store, mcpWiring, show } = desktopWindow();
  mcpWiring.confirm.mockResolvedValue({ ok: false, error: 'EACCES' });
  show();
  store.waitForPage();

  expect(await store.confirm(REQUEST)).toEqual({ ok: false, error: 'EACCES' });
  expect(store.getSnapshot()).toEqual(PAYLOAD);
});

test('what could not be turned on is asked of main, and is nothing with no bridge', async () => {
  expect(await createMcpConsentStore().showIconAndStartAtLoginNotApplied()).toBeNull();
  expect(await desktopWindow().store.showIconAndStartAtLoginNotApplied()).toBe('start-at-login');
});
