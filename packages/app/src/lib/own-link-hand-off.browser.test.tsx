import type {
  OkAssetOpenOptions,
  OkAssetOpenResult,
  OkOpenExternalOptions,
} from '@inkeep/openknowledge-core/desktop-bridge';
import { parseDeviceBrainId } from '@inkeep/openknowledge-core/names';
import { fireEvent } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, onTestFinished, test, vi } from 'vitest';
import { switchBrainScope } from '@/lib/brain-scope';
import { installOwnLinkHandOff } from '@/lib/own-link-hand-off';
import { enterListedBrain } from '@/lib/shown-brain-listing.test-helper';

const SERVER = 'http://127.0.0.1:52001';
const BRAIN_ID =
  parseDeviceBrainId('3f2504e0-4f89-41d3-9a0c-0305e82c3301') ??
  expect.unreachable('the brain id parses');

let handed: string[];
let newWindows: string[];
let openedFiles: string[];

function stubDesktopBridge(): void {
  vi.stubGlobal('okDesktop', {
    shell: {
      openExternal: async (url: string, options?: OkOpenExternalOptions) => {
        handed.push(url);
        if (options?.newWindow === true) newWindows.push(url);
      },
      openAsset: async (relPath: string) => {
        openedFiles.push(relPath);
        return { ok: true };
      },
    },
  });
}

function link(href: string, attrs: Record<string, string> = {}): HTMLAnchorElement {
  const anchor = document.createElement('a');
  anchor.href = href;
  anchor.textContent = 'link';
  for (const [name, value] of Object.entries(attrs)) anchor.setAttribute(name, value);
  document.body.append(anchor);
  return anchor;
}

function click(modifier: MouseEventInit = {}): MouseEvent {
  return new MouseEvent('click', { button: 0, bubbles: true, cancelable: true, ...modifier });
}

function middleClick(): MouseEvent {
  return new MouseEvent('auxclick', { button: 1, bubbles: true, cancelable: true });
}

function handOffInOwnPage(shell: {
  openAsset?: (relPath: string, options?: OkAssetOpenOptions) => Promise<OkAssetOpenResult>;
  openExternal?: (url: string, options?: OkOpenExternalOptions) => Promise<void>;
}) {
  const page = document.implementation.createHTMLDocument('page');
  const notOpened = vi.fn();
  const linkNotOpened = vi.fn();
  onTestFinished(
    installOwnLinkHandOff(page, {
      shell: () => shell,
      localServerOrigin: () => SERVER,
      ownProtocol: () => 'http:',
      fileNotOpened: notOpened,
      linkNotOpened,
    }),
  );
  return {
    notOpened,
    linkNotOpened,
    link: (href: string) => {
      const anchor = page.createElement('a');
      anchor.href = href;
      page.body.append(anchor);
      return anchor;
    },
  };
}

function leftForThePage(anchor: HTMLAnchorElement, event: MouseEvent): boolean {
  let prevented: boolean | undefined;
  const after = (later: Event) => {
    prevented = later.defaultPrevented;
    later.preventDefault();
  };
  window.addEventListener(event.type, after);
  fireEvent(anchor, event);
  window.removeEventListener(event.type, after);
  return prevented === false;
}

beforeEach(() => {
  handed = [];
  newWindows = [];
  openedFiles = [];
});

afterEach(() => {
  document.body.replaceChildren();
  vi.unstubAllGlobals();
  switchBrainScope({ brainPath: null });
});

describe("the app's own page hands its links to other apps to the desktop bridge", () => {
  test.each(['cursor://example/notes', 'openknowledge://example/notes'])(
    'cancels a click on %s without handing it to the desktop, says that it did not open and logs its scheme',
    (href) => {
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
      onTestFinished(() => warn.mockRestore());
      const openExternal = vi.fn(async () => {});
      const page = handOffInOwnPage({ openExternal });

      expect(fireEvent(page.link(href), click())).toBe(false);
      expect(openExternal).not.toHaveBeenCalled();
      expect(page.linkNotOpened).toHaveBeenCalledOnce();
      expect(warn.mock.calls).toEqual([
        [`[external-link] blocked non-safe scheme (${new URL(href).protocol})`],
      ]);
    },
  );

  test('says that a phone link the desktop refuses did not open', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    const page = handOffInOwnPage({
      openExternal: async () => {
        throw new Error('shell.openExternal blocked: scheme-not-allowed');
      },
    });

    expect(fireEvent(page.link('tel:+15555551234'), click())).toBe(false);
    await expect.poll(() => page.linkNotOpened.mock.calls.length).toBe(1);
  });

  test.each([
    'mailto:team@example.com',
    'jetbrains://idea/navigate/reference?project=example&path=src/Main.java',
  ])('hands a click on %s to the desktop', (href) => {
    stubDesktopBridge();

    expect(fireEvent.click(link(href, { target: '_blank' }))).toBe(false);
    expect(handed).toEqual([href]);
  });

  test("a middle click on a brain file's link opens the file through the bridge's open-asset member", () => {
    stubDesktopBridge();
    enterListedBrain({
      brain: { host: 'device', brainId: BRAIN_ID },
      server: SERVER,
      name: 'notes',
      folder: '/projects/notes',
    });
    const anchor = link(`${SERVER}/papers/annual%20report.pdf`, { target: '_blank' });

    expect(fireEvent(anchor, middleClick())).toBe(false);
    expect(openedFiles).toEqual(['papers/annual report.pdf']);
    expect(handed).toEqual([]);
  });

  test.each([
    ['a click', click, false],
    ['a Cmd-click', () => click({ metaKey: true }), true],
    ['a Ctrl-click', () => click({ ctrlKey: true }), true],
    ['a Shift-click', () => click({ shiftKey: true }), true],
    ['a middle click', middleClick, true],
  ] as const)(
    '%s on the web address of a brain page hands the address to the bridge with the window it asks for',
    (_label, activation, inNewWindow) => {
      stubDesktopBridge();
      const page = 'https://cloud.example/acme/wiki/~/plan#goals';
      const anchor = link(page, { target: '_blank' });

      expect(fireEvent(anchor, activation())).toBe(false);
      expect(handed).toEqual([page]);
      expect(newWindows).toEqual(inNewWindow ? [page] : []);
    },
  );

  test.each([
    ['a web address', 'https://example.com/guide', {}],
    ['a web address that no brain can have', 'https://cloud.example/auth/authorize', {}],
    ["one of the app's own routes", '#/notes/intro', {}],
    ['a download', 'mailto:team@example.com', { download: 'card.vcf' }],
  ] as const)('%s is left to the page', (_label, href, attrs) => {
    stubDesktopBridge();
    const anchor = link(href, attrs);

    expect(leftForThePage(anchor, middleClick())).toBe(true);
    expect(handed).toEqual([]);
    expect(openedFiles).toEqual([]);
  });

  test.each<[string, () => Promise<OkAssetOpenResult>]>([
    ['refuses to open', async () => ({ ok: false, reason: 'not-found' })],
    [
      'refuses to open and could not show in its folder',
      async () => ({ ok: false, reason: 'extension-blocked', reveal: 'not-found' }),
    ],
    [
      'fails to open',
      async () => {
        throw new Error('could not open papers/annual report.pdf');
      },
    ],
  ])(
    'a file of the shown brain that the bridge %s is answered with the failure notice, and its name stays out of the log',
    async (_outcome, openAsset) => {
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
      onTestFinished(() => warn.mockRestore());
      const page = handOffInOwnPage({ openAsset });

      expect(fireEvent(page.link(`${SERVER}/papers/annual%20report.pdf`), click())).toBe(false);

      await expect.poll(() => page.notOpened.mock.calls.length).toBe(1);
      expect(warn).toHaveBeenCalledOnce();
      const logged = warn.mock.calls
        .flat()
        .map((value) => (value instanceof Error ? value.message : JSON.stringify(value)));
      expect(logged.join(' ')).not.toContain('annual');
    },
  );

  test.each<[string, OkAssetOpenResult]>([
    ['opens', { ok: true }],
    [
      'shows in its folder instead',
      { ok: false, reason: 'extension-blocked', reveal: 'dispatched' },
    ],
  ])(
    'a file of the shown brain that main %s is asked for in one request, with no failure notice',
    async (_outcome, result) => {
      const asked: unknown[][] = [];
      const page = handOffInOwnPage({
        openAsset: async (...args) => {
          asked.push(args);
          return result;
        },
      });

      expect(fireEvent(page.link(`${SERVER}/papers/scan.pdf`), click())).toBe(false);

      await expect
        .poll(() => asked)
        .toEqual([['papers/scan.pdf', { revealIfRefused: true, server: SERVER }]]);
      expect(page.notOpened).not.toHaveBeenCalled();
    },
  );

  test('a link whose own handler already took the click is left as it is', () => {
    stubDesktopBridge();
    const anchor = link('mailto:team@example.com');
    anchor.addEventListener('click', (event) => event.preventDefault());

    fireEvent(anchor, click());
    expect(handed).toEqual([]);
  });

  test('with no desktop bridge, as on the web, a mail link is left to the page', () => {
    const anchor = link('mailto:team@example.com');

    expect(leftForThePage(anchor, click())).toBe(true);
  });
});
