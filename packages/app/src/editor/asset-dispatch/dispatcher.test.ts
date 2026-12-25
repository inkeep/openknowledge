import {
  parseCloudBrainId,
  parseCloudServer,
  parseDeviceBrainId,
} from '@inkeep/openknowledge-core/names';
import { ASSET_TEXT_MAX_BYTES } from '@inkeep/openknowledge-core/schemas/api';
import { afterEach, describe, expect, onTestFinished, test, vi } from 'vitest';
import { enterBrain, switchBrainScope } from '@/lib/brain-scope';
import { enterListedBrain } from '@/lib/shown-brain-listing.test-helper';
import { toast } from '@/lib/toast';
import { dispatchAssetClick } from './dispatcher.ts';
import type { AssetClickContext } from './types.ts';

function bridgeWith(shell: Record<string, unknown>): NonNullable<typeof window.okDesktop> {
  return { shell } as unknown as NonNullable<typeof window.okDesktop>;
}

function localBrainBridge(shell: Record<string, unknown>): NonNullable<typeof window.okDesktop> {
  enterListedBrain({
    brain: {
      host: 'device',
      brainId:
        parseDeviceBrainId('3f2504e0-4f89-41d3-9a0c-0305e82c3301') ??
        expect.unreachable('the brain id parses'),
    },
    server: 'http://127.0.0.1:4310',
    name: 'Field notes',
    folder: '/Users/a/notes',
  });
  return bridgeWith(shell);
}

function cloudBrainBridge(shell: Record<string, unknown>): NonNullable<typeof window.okDesktop> {
  enterBrain({
    brain: {
      host: 'cloud',
      account: {
        server: parseCloudServer('https://app.example') ?? expect.unreachable('the server parses'),
        accountId: 'account-a',
      },
      workspaceId: 'wsp_atlas',
      brainId:
        parseCloudBrainId('abcdef01-2345-4234-8234-123456789012') ??
        expect.unreachable('the brain id parses'),
    },
    name: 'Atlas',
  });
  return bridgeWith(shell);
}

afterEach(() => {
  switchBrainScope({ brainPath: null });
});

const REPORT: AssetClickContext = {
  url: './meeting.pdf',
  brainRelPath: 'notes/meeting.pdf',
  ext: 'pdf',
  title: 'Notes of the meeting',
};
const BIG_JSON: AssetClickContext = {
  url: '/v1/brains/p1/assets/download?path=data%2Fbig.json',
  brainRelPath: 'data/big.json',
  ext: 'json',
  title: 'Quarterly numbers',
};
const OVER_CAP = ASSET_TEXT_MAX_BYTES + 1;

type OpenAnswer = { readonly ok: true } | { readonly ok: false; readonly reason: string };

async function click(
  file: AssetClickContext,
  {
    bridgeFor,
    answer = { ok: true },
    size,
  }: { bridgeFor?: typeof localBrainBridge; answer?: OpenAnswer; size?: number } = {},
) {
  const happened: string[] = [];
  const desktopBridge = bridgeFor?.({
    openAsset: async (path: string) => {
      happened.push(`its app opens ${path}`);
      return answer;
    },
    revealAsset: async (path: string) => {
      happened.push(`shown in its folder: ${path}`);
      return { ok: true };
    },
  });
  const notices = vi.spyOn(toast, 'show');
  onTestFinished(() => notices.mockRestore());
  await dispatchAssetClick(file, {
    desktopBridge,
    openUrl: (url) => happened.push(`a tab opens ${url}`),
    download: (url, name, path) => happened.push(`${url} is saved as ${name} from ${path}`),
    assetByteLength: (path) => (path === file.brainRelPath ? size : undefined),
  });
  return { happened, told: notices.mock.calls.map(([notice]) => notice.tone) };
}

const savedBigJson = `${BIG_JSON.url} is saved as big.json from data/big.json`;

describe('a click on a file in a window that shows files on this computer', () => {
  test.each([REPORT, BIG_JSON])('opens $brainRelPath in its app', async (file) => {
    expect(await click(file, { bridgeFor: localBrainBridge, size: OVER_CAP })).toEqual({
      happened: [`its app opens ${file.brainRelPath}`],
      told: [],
    });
  });

  test.each(['extension-blocked', 'not-a-file'])(
    'shows it in its folder when it may not be opened: %s',
    async (reason) => {
      const answer = { ok: false, reason } as const;
      expect(await click(REPORT, { bridgeFor: localBrainBridge, answer })).toEqual({
        happened: [
          `its app opens ${REPORT.brainRelPath}`,
          `shown in its folder: ${REPORT.brainRelPath}`,
        ],
        told: [],
      });
    },
  );

  test.each(['resolve-error', 'quarantined'])(
    'says so once when it cannot be opened, and tries nothing else: %s',
    async (reason) => {
      const answer = { ok: false, reason } as const;
      expect(await click(REPORT, { bridgeFor: localBrainBridge, answer })).toEqual({
        happened: [`its app opens ${REPORT.brainRelPath}`],
        told: ['error'],
      });
    },
  );
});

test.each([
  ['a document', REPORT],
  [
    'a program',
    { ...REPORT, url: '/tools/setup.exe', brainRelPath: 'tools/setup.exe', ext: 'exe' },
  ],
  ['a big text', BIG_JSON],
])('a cloud window saves %s, and never opens it itself', async (_what, file) => {
  const name = file.brainRelPath.split('/').at(-1);
  expect(await click(file, { bridgeFor: cloudBrainBridge, size: OVER_CAP })).toEqual({
    happened: [`${file.url} is saved as ${name} from ${file.brainRelPath}`],
    told: [],
  });
});

describe('a click on a file in a browser', () => {
  test.each([
    ['a document', REPORT, undefined],
    ['a text of the size the viewer still shows', BIG_JSON, ASSET_TEXT_MAX_BYTES],
    ['a text whose size is not known', BIG_JSON, undefined],
    [
      'a big archive',
      { ...BIG_JSON, url: '/data/big.zip', brainRelPath: 'data/big.zip', ext: 'zip' },
      OVER_CAP,
    ],
    [
      'a big text by its page in the app',
      { ...BIG_JSON, url: '#/__asset__/data/big.json' },
      OVER_CAP,
    ],
  ])('opens %s in a tab', async (_what, file, size) => {
    expect(await click(file, { size })).toEqual({
      happened: [`a tab opens ${file.url}`],
      told: [],
    });
  });

  test('saves a text too big for the viewer, under its file name', async () => {
    expect((await click(BIG_JSON, { size: OVER_CAP })).happened).toEqual([savedBigJson]);
    for (const [path, ext] of [
      ['cfg/app.toml', 'toml'],
      ['Cargo.lock', 'lock'],
    ] as const) {
      const file = { ...BIG_JSON, url: `/${path}`, brainRelPath: path, ext };
      expect((await click(file, { size: OVER_CAP })).happened).toEqual([
        `/${path} is saved as ${path.split('/').at(-1)} from ${path}`,
      ]);
    }
  });
});
