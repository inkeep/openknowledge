import {
  loneFileDigest,
  parseCloudBrainId,
  parseCloudServer,
  parseDeviceBrainId,
} from '@inkeep/openknowledge-core/names';
import { assetHref, toDesktopAssetHref } from '@inkeep/openknowledge-core/utils/asset-href';
import { screen } from '@testing-library/react';
import { afterEach, beforeEach, expect, onTestFinished, test, vi } from 'vitest';
import { commands } from 'vitest/browser';
import { LoadingImage } from '@/components/ui/loading-image';
import { renderWithI18n } from '../../tests/foundation/render-with-i18n.test-helper';
import { setBrowserBrainId } from './brain-capabilities';
import {
  enterBrain,
  enterLoneFile,
  holdShownLocalBrainServer,
  switchBrainScope,
} from './brain-scope';
import { notifyConnectionRecovered } from './connectivity-retry';
import { installOfflineAssetFallback } from './offline-assets';

const BRAIN = '3f2504e0-4f89-41d3-9a0c-0305e82c3301';
const PATHNAME = `/v1/brains/${BRAIN}/assets/download`;
const PAGE_PICTURE = '/images/map.png';
const PIXEL =
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=';
const LONG_AFTER_MS = 60 * 60 * 1000;

const picture = (pathname = PATHNAME, origin?: string) =>
  commands.servePathBytes({
    ...(origin === undefined ? {} : { origin }),
    pathname,
    contentType: 'image/png',
    body: { base64: PIXEL },
  });
const refusal = (retryAfterSeconds?: number, pathname = PATHNAME) =>
  commands.servePathBytes({
    pathname,
    status: 503,
    contentType: 'application/json',
    headers: retryAfterSeconds === undefined ? {} : { 'retry-after': String(retryAfterSeconds) },
    body: '{}',
  });
const damaged = () =>
  commands.servePathBytes({ pathname: PATHNAME, contentType: 'image/png', body: 'not a picture' });

const asks = async (pathname = PATHNAME) =>
  (await commands.servedPathsRequested()).filter((path) => path === pathname).length;
const slot = () => screen.getByTestId('image-slot');
const shown = () => {
  const image = slot().querySelector('img');
  return image !== null && image.naturalWidth > 0 && image.checkVisibility();
};

let uninstall = () => {};
let hidden = false;

function setTabHidden(next: boolean): void {
  hidden = next;
  document.dispatchEvent(new Event('visibilitychange'));
}

function showBrainOn(origin: string): void {
  const server = parseCloudServer(origin);
  const brainId = parseCloudBrainId(BRAIN);
  if (server === undefined || brainId === undefined) throw new Error('the fixture was refused');
  enterBrain({
    brain: { host: 'cloud', account: { server, accountId: 'usr_1' }, workspaceId: 'w', brainId },
    name: 'Handbook',
  });
}

function otherOrigin(): string {
  const other = new URL(location.href);
  other.hostname = other.hostname === 'localhost' ? '127.0.0.1' : 'localhost';
  return other.origin;
}

function showDesktopBrainOn(server: string): void {
  const brainId = parseDeviceBrainId(BRAIN);
  if (brainId === undefined) throw new Error('the fixture was refused');
  vi.stubGlobal('okDesktop', {});
  enterBrain({ brain: { host: 'device', brainId }, server });
}

async function showLoneFileOn(origin: string): Promise<void> {
  const path = '/notes/note.md';
  const digest = await loneFileDigest(path);
  vi.stubGlobal('okDesktop', {});
  enterLoneFile({ origin, documentName: 'note', fileName: 'note.md', path }, digest);
}

beforeEach(() => {
  showBrainOn(location.origin);
  hidden = false;
  vi.spyOn(document, 'hidden', 'get').mockImplementation(() => hidden);
  vi.spyOn(Math, 'random').mockReturnValue(0.5);
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  vi.spyOn(globalThis, 'setTimeout');
  uninstall = installOfflineAssetFallback();
});

afterEach(async () => {
  uninstall();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  vi.useRealTimers();
  switchBrainScope({ brainPath: null });
  setBrowserBrainId(null);
  await commands.stopServingPathBytes();
});

function showPicture() {
  return renderWithI18n(
    <LoadingImage src={assetHref('images/map.png')} alt="Map" loading="lazy" />,
  );
}

const showsError = () =>
  expect.poll(() => slot().getAttribute('data-image-error-kind')).toBe('undisplayable');

async function pauses(ms: number): Promise<void> {
  await expect
    .poll(() => ({
      last: vi.mocked(setTimeout).mock.lastCall?.[1],
      pending: vi.getTimerCount(),
    }))
    .toEqual({ last: ms, pending: 1 });
}

async function nothingArmedAfterPainting(asked = 0, pathname = PATHNAME): Promise<void> {
  for (let frame = 0; frame < 3; frame++)
    await new Promise((resolve) => requestAnimationFrame(resolve));
  expect(vi.getTimerCount()).toBe(0);
  expect(await asks(pathname)).toBe(asked);
}

async function passSpread(): Promise<void> {
  await pauses(500);
  vi.advanceTimersByTime(500);
}

test('a picture refused twice comes back by itself, no sooner than the refusal asked for', async () => {
  await refusal(10);
  showPicture();
  await showsError();
  expect(await asks()).toBe(2);
  await pauses(10_000);
  await picture();

  vi.advanceTimersByTime(9_999);
  expect(await asks()).toBe(0);
  vi.advanceTimersByTime(1);
  await passSpread();

  await expect.poll(shown).toBe(true);
  expect(slot()).not.toHaveAttribute('data-image-error');
});

test('a damaged picture says so at once and is not asked for again', async () => {
  const decoded = vi.spyOn(URL, 'revokeObjectURL');
  await damaged();
  showPicture();
  await showsError();
  await expect.poll(() => decoded.mock.calls.length).toBe(1);

  window.dispatchEvent(new Event('online'));

  await nothingArmedAfterPainting(2);
  expect(slot()).toHaveAttribute('data-image-error-kind', 'undisplayable');
});

test('a picture whose server is back by the time the failure is looked into is shown at once', async () => {
  await refusal(10);
  uninstall();
  const network = window.fetch;
  onTestFinished(() => {
    window.fetch = network;
  });
  window.fetch = async (input, init) => {
    await picture();
    return network(input, init);
  };
  uninstall = installOfflineAssetFallback();
  showPicture();

  await expect.poll(shown).toBe(true);
  expect(slot()).not.toHaveAttribute('data-image-error');
  expect(vi.getTimerCount()).toBe(0);
});

test.each([
  {
    shownAt: 'its download address',
    enter: () => {},
    href: () => assetHref('images/map.png'),
    pathname: PATHNAME,
  },
  {
    shownAt: 'the address of its file',
    enter: () => switchBrainScope({ brainPath: null }),
    href: () => toDesktopAssetHref(PAGE_PICTURE),
    pathname: PAGE_PICTURE,
  },
])(
  'a refused picture at $shownAt that was replaced while it waited is neither asked for nor put back',
  async ({ enter, href, pathname }) => {
    enter();
    await refusal(undefined, pathname);
    const { rerender } = renderWithI18n(<LoadingImage src={href()} alt="Map" loading="lazy" />);
    await showsError();
    await pauses(2_000);
    await picture(pathname);
    const next = `data:image/png;base64,${PIXEL}`;
    rerender(<LoadingImage src={next} alt="Map" loading="lazy" />);

    await nothingArmedAfterPainting(0, pathname);
    vi.advanceTimersByTime(2_500);
    await nothingArmedAfterPainting(0, pathname);
    expect(slot().querySelector('img')).toHaveAttribute('src', next);
  },
);

test('a refused picture is not asked for while its tab is hidden', async () => {
  await refusal();
  showPicture();
  await showsError();
  await pauses(2_000);
  await picture();
  setTabHidden(true);

  vi.advanceTimersByTime(LONG_AFTER_MS);
  await nothingArmedAfterPainting();
  setTabHidden(false);
  await passSpread();

  await expect.poll(shown).toBe(true);
});

test('a picture that stays refused is asked for a few times, then only when the connection or the tab comes back', async () => {
  const warned = vi.spyOn(console, 'warn');
  await refusal(1);
  showPicture();
  await showsError();
  for (const wait of [2_000, 4_000, 8_000, 16_000, 30_000]) {
    await pauses(wait);
    vi.advanceTimersByTime(wait);
    await passSpread();
  }
  await pauses(1_000);
  vi.advanceTimersByTime(LONG_AFTER_MS);
  expect(vi.getTimerCount()).toBe(0);
  expect(await asks()).toBe(7);

  notifyConnectionRecovered();
  await passSpread();
  await pauses(1_000);
  expect(await asks()).toBe(8);
  vi.advanceTimersByTime(LONG_AFTER_MS);
  notifyConnectionRecovered();
  await nothingArmedAfterPainting(8);

  window.dispatchEvent(new Event('online'));
  await passSpread();
  await pauses(1_000);
  expect(warned.mock.calls).toEqual([[expect.any(String), 503]]);
  vi.advanceTimersByTime(LONG_AFTER_MS);
  await picture();
  setTabHidden(true);
  await nothingArmedAfterPainting();

  setTabHidden(false);
  await passSpread();

  await expect.poll(shown).toBe(true);
});

test('a refused picture out of view is asked for only once it is scrolled to', async () => {
  await refusal();
  renderWithI18n(
    <div data-testid="page" style={{ height: 300, overflow: 'auto' }}>
      <div style={{ height: 5_000 }} />
      <LoadingImage src={assetHref('images/map.png')} alt="Map" />
    </div>,
  );
  await showsError();
  await pauses(2_000);
  await picture();

  vi.advanceTimersByTime(LONG_AFTER_MS);
  await nothingArmedAfterPainting();
  const page = screen.getByTestId('page');
  page.scrollTop = page.scrollHeight;
  await passSpread();

  await expect.poll(shown).toBe(true);
});

test.each([
  { first: 'could not be reached', reached: false, shows: true },
  { first: 'answered', reached: true, shows: false },
])(
  'a failed picture from another origin, whose answers cannot be read, is loaded again only if its server $first at first',
  async ({ reached, shows }) => {
    const other = otherOrigin();
    showBrainOn(other);
    await refusal();
    uninstall();
    const network = window.fetch;
    onTestFinished(() => {
      window.fetch = network;
    });
    let probes = 0;
    window.fetch = async (input, init) => {
      probes += 1;
      if (probes === 1 && !reached) throw new TypeError('Failed to fetch');
      return network(input, init);
    };
    uninstall = installOfflineAssetFallback();
    renderWithI18n(
      <LoadingImage src={new URL(assetHref('images/map.png'), other).href} alt="Map" />,
    );
    await showsError();
    await picture();
    if (shows) {
      await pauses(2_000);
      vi.advanceTimersByTime(2_000);
      await passSpread();
      await expect.poll(shown).toBe(true);
    } else await nothingArmedAfterPainting();
  },
);

test.each([
  {
    shownAs: 'a picture in a page of a brain in the desktop app',
    server: otherOrigin(),
    enter: showDesktopBrainOn,
    href: () => toDesktopAssetHref(PAGE_PICTURE),
  },
  {
    shownAs: 'a picture first drawn while the desktop app waits for its server',
    server: otherOrigin(),
    enter: (server: string) => {
      showDesktopBrainOn(server);
      onTestFinished(holdShownLocalBrainServer());
    },
    href: () => toDesktopAssetHref(PAGE_PICTURE),
  },
  {
    shownAs: 'a picture in a file opened on its own',
    server: otherOrigin(),
    enter: showLoneFileOn,
    href: () => toDesktopAssetHref(PAGE_PICTURE),
  },
  {
    shownAs: 'the cover of a file opened on its own',
    server: otherOrigin(),
    enter: showLoneFileOn,
    href: () => assetHref('images/map.png'),
  },
  {
    shownAs: 'a picture in a page of a brain in the browser editor',
    server: location.origin,
    enter: () => switchBrainScope({ brainPath: null }),
    href: () => toDesktopAssetHref(PAGE_PICTURE),
  },
])('$shownAs comes back by itself after its server was away', async ({ server, enter, href }) => {
  await enter(server);
  uninstall();
  const network = window.fetch;
  onTestFinished(() => {
    window.fetch = network;
  });
  let away = true;
  window.fetch = async (input, init) => {
    if (away) throw new TypeError('Failed to fetch');
    return network(input, init);
  };
  uninstall = installOfflineAssetFallback();
  const src = href();
  const { pathname } = new URL(src, location.href);
  await commands.servePathBytes({ pathname, status: 503, contentType: 'text/plain', body: '' });
  renderWithI18n(<LoadingImage src={src} alt="Map" />);
  await showsError();
  await pauses(2_000);
  away = false;
  await picture(pathname, server);

  vi.advanceTimersByTime(2_000);
  await passSpread();

  await expect.poll(shown).toBe(true);
  expect(slot()).not.toHaveAttribute('data-image-error');
});

test.each([
  {
    kind: 'a missing picture in a page of a local brain is asked for once more and then left',
    enter: () => switchBrainScope({ brainPath: null }),
    asked: 2,
  },
  {
    kind: 'a failed picture of the Cloud app itself is not asked for again',
    enter: () => showBrainOn(location.origin),
    asked: 1,
  },
])('$kind', async ({ enter, asked }) => {
  enter();
  await commands.servePathBytes({
    pathname: PAGE_PICTURE,
    status: 404,
    contentType: 'text/plain',
    body: '',
  });
  renderWithI18n(<LoadingImage src={PAGE_PICTURE} alt="Map" />);
  await showsError();
  await expect.poll(() => asks(PAGE_PICTURE)).toBe(asked);
  await expect.poll(() => vi.getTimerCount()).toBe(0);

  window.dispatchEvent(new Event('online'));

  await nothingArmedAfterPainting(asked, PAGE_PICTURE);
});
