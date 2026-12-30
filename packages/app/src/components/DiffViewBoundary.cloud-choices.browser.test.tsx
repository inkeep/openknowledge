import { cloudBrainBaseUrl } from '@inkeep/openknowledge-core/cloud-brain-url';
import type {
  CloudFolderCommandResult,
  CloudFolderConflictContent,
  CloudFolderConflictShape,
  CloudFolderResolution,
  CloudFolderState,
  CloudFolderStateEvent,
} from '@inkeep/openknowledge-core/desktop-bridge';
import { parseCloudBrainId, parseCloudServer } from '@inkeep/openknowledge-core/names';
import { getFiletypeFromFileName, getHighlighterOptions, preloadHighlighter } from '@pierre/diffs';
import { act, cleanup, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeAll, beforeEach, describe, expect, test, vi } from 'vitest';
import type { Notice } from '@/lib/toast';
import { renderedMessageText } from '@/test-utils/rendered-message.test-helper';
import { renderWithI18n as render } from '../../tests/foundation/render-with-i18n.test-helper';

interface ToastCall {
  kind: Notice['tone'];
  text: string;
  description?: string;
}

const toasts: ToastCall[] = [];

vi.doMock('@/lib/toast', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/toast')>();
  return {
    ...actual,
    toast: {
      ...actual.toast,
      show: ({ title, tone, description }: Notice) => {
        toasts.push({
          kind: tone,
          text: renderedMessageText(title),
          description: renderedMessageText(description),
        });
      },
    },
  };
});
vi.doMock('next-themes', async (importOriginal) => {
  const actual = await importOriginal<typeof import('next-themes')>();
  return { ...actual, useTheme: () => ({ resolvedTheme: 'light' }) };
});

const { enterBrain, switchBrainScope } = await import('@/lib/brain-scope');
const { DiffViewBoundary } = await import('./DiffViewBoundary');
const { _resetCloudFolderState } = await import('@/lib/cloud-folder-state');
const { okPierreTheme } = await import('@/lib/pierre-theme');

const CLOUD_SERVER = 'https://ok.example.com';
const BRAIN_ID = '44444444-4444-4444-8444-444444444444';

function issued<T>(value: T | undefined): T {
  if (value === undefined) throw new Error('a fixture value was refused');
  return value;
}
const DOC = 'notes/plan.md';
const FILE = DOC;

const resolveCalls: {
  documentPath: string;
  resolution: CloudFolderResolution;
  revision?: string;
}[] = [];

interface Sides {
  readonly base: string;
  readonly ours: string;
  readonly theirs: string;
}

const MERGEABLE_SIDES: Sides = {
  base: '# Plan\n\n- ship in October\n',
  ours: '# Plan\n\n- ship in November\n',
  theirs: '# Plan\n\n- ship in Q4\n',
};

let conflictFetches = 0;
let revisions: string[] = ['rev-1'];
let resolveResults: CloudFolderCommandResult[] = [];
let sides: Sides = MERGEABLE_SIDES;
let reason = 'block-conflict';
let stateListener: ((event: CloudFolderStateEvent) => void) | null = null;

function conflictContent(shape: CloudFolderConflictShape): CloudFolderConflictContent {
  const revision = revisions[Math.min(conflictFetches, revisions.length - 1)] ?? 'rev-1';
  conflictFetches += 1;
  return {
    documentPath: DOC,
    relPath: FILE,
    ...sides,
    reason,
    shape,
    revision,
  };
}

function installCloudWindow(
  shape: CloudFolderConflictShape,
  read: () => CloudFolderConflictContent = () => conflictContent(shape),
  stuck: readonly CloudFolderConflictShape[] = [],
): void {
  Object.defineProperty(window, 'okDesktop', {
    configurable: true,
    writable: true,
    value: {
      platform: 'darwin',
      config: {},
      cloud: {
        getFolderState: async () => (stuck.length === 0 ? null : folderState(stuck)),
        onFolderState: (listener: (event: CloudFolderStateEvent) => void) => {
          stateListener = listener;
          return () => {
            stateListener = null;
          };
        },
        folderConflictContent: async () => read(),
        resolveFolderDoc: async (input: {
          projectUrl: string;
          documentPath: string;
          resolution: CloudFolderResolution;
          revision?: string;
        }): Promise<CloudFolderCommandResult> => {
          resolveCalls.push({
            documentPath: input.documentPath,
            resolution: input.resolution,
            ...(input.revision === undefined ? {} : { revision: input.revision }),
          });
          return resolveResults.shift() ?? { ok: true };
        },
      },
    },
  });
  enterBrain({
    brain: {
      host: 'cloud',
      account: { server: issued(parseCloudServer(CLOUD_SERVER)), accountId: 'usr_ada' },
      workspaceId: 'workspace',
      brainId: issued(parseCloudBrainId(BRAIN_ID)),
    },
    name: 'Cloud notes',
  });
}

function folderState(shapes: readonly CloudFolderConflictShape[]): CloudFolderState {
  return {
    projectUrl: cloudBrainBaseUrl(CLOUD_SERVER, BRAIN_ID),
    folder: '/Users/ada/Notes',
    phase: 'needs-attention',
    pauseReason: null,
    progress: null,
    pending: 0,
    stuck: shapes.map((shape) => ({
      incidentId: 'incident-1',
      documentPath: DOC,
      relPath: FILE,
      reason: 'conflict',
      owner: 'user',
      shape,
      detail: null,
      attempts: 0,
      since: 1,
      nextRetryAt: null,
    })),
    reachable: true,
    unseen: 0,
    activity: [],
    lastError: null,
    lastSyncedAt: null,
    updatedAt: 1,
  };
}

const ENTRY = {
  file: FILE,
  detectedAt: '2026-09-17T00:00:00.000Z',
  documentPath: DOC,
};

function offeredButtons(): string[] {
  return Array.from(document.querySelectorAll('button[data-testid^="conflict-"]'))
    .map((button) => button.getAttribute('data-testid') ?? '')
    .sort();
}

beforeAll(async () => {
  await preloadHighlighter(
    getHighlighterOptions(getFiletypeFromFileName(FILE), { theme: okPierreTheme() }),
  );
});

beforeEach(() => {
  resolveCalls.length = 0;
  toasts.length = 0;
  conflictFetches = 0;
  revisions = ['rev-1'];
  resolveResults = [];
  sides = MERGEABLE_SIDES;
  reason = 'block-conflict';
  vi.stubGlobal('fetch', () => {
    throw new Error('the cloud conflict source must not use HTTP');
  });
});

afterEach(() => {
  cleanup();
  _resetCloudFolderState();
  switchBrainScope({ brainPath: null });
  Object.defineProperty(window, 'okDesktop', {
    configurable: true,
    writable: true,
    value: undefined,
  });
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe('DiffViewBoundary — the cloud conflict source', () => {
  const FULL_PAGE =
    '# Plan\n\n- ship in October\n- tell the team\n\n## Later\n\n- write the notes\n- thank everybody\n';
  const EDITED_PAGE = FULL_PAGE.replace('tell the team', 'tell them all');
  test.each([
    {
      what: 'cut short on this computer',
      recorded: 'suspect-emptying',
      ours: '# Plan\n',
      theirs: FULL_PAGE,
    },
    {
      what: 'emptied on this computer',
      recorded: 'suspect-emptying',
      ours: '',
      theirs: FULL_PAGE,
    },
    {
      what: 'cut short in the cloud',
      recorded: 'suspect-emptying',
      ours: FULL_PAGE,
      theirs: '# Plan\n',
    },
    {
      what: 'cut short on this computer and edited in the cloud',
      recorded: 'suspect-emptying',
      ours: '# Plan\n\n## Later\n',
      theirs: EDITED_PAGE,
    },
    {
      what: 'cut short on this computer and then repaired',
      recorded: 'repair-divergence',
      ours: '# Plan\n',
      theirs: FULL_PAGE,
    },
    {
      what: 'cut short on this computer, edited elsewhere in the cloud, and then repaired',
      recorded: 'repair-divergence',
      ours: '# Plan\n\n- ship in October\n',
      theirs: FULL_PAGE.replace('# Plan', '# Plan for everybody'),
    },
    {
      what: 'set aside here before the cloud had taken it',
      recorded: 'block-conflict',
      ours: FULL_PAGE,
      theirs: EDITED_PAGE,
    },
    {
      what: 'given a line that a merge would have dropped',
      recorded: 'dropped-local-line',
      ours: `${FULL_PAGE.replace('tell the team', 'tell everyone')}- and me\n`,
      theirs: EDITED_PAGE,
    },
  ])(
    'a page that was $what shows both versions, and nothing is merged for the person',
    async ({ recorded, ours, theirs }) => {
      sides = { base: FULL_PAGE, ours, theirs };
      reason = recorded;
      installCloudWindow('both-modified');
      render(<DiffViewBoundary documentPath={DOC} conflict={ENTRY} />);

      await waitFor(() => {
        const root = document.querySelector('diffs-container')?.shadowRoot;
        expect(root?.querySelector('[data-merge-conflict="marker-start"]')).toBeTruthy();
        expect(root?.textContent).toContain('thank everybody');
      });
      expect(offeredButtons()).toEqual([
        'conflict-keep-both',
        'conflict-keep-mine',
        'conflict-use-theirs',
      ]);
      expect(screen.queryByRole('button', { name: 'Apply changes' })).toBeNull();
      expect(screen.queryByRole('button', { name: 'Show original' })).toBeNull();
    },
  );

  test('a repaired page that differs on both sides keeps a choice for each change', async () => {
    reason = 'repair-divergence';
    installCloudWindow('both-modified');
    render(<DiffViewBoundary documentPath={DOC} conflict={ENTRY} />);

    expect(await screen.findByRole('button', { name: 'Show original' })).toBeTruthy();
  });

  test('a both-modified conflict offers the three whole-version shortcuts and nothing else', async () => {
    installCloudWindow('both-modified');
    render(<DiffViewBoundary documentPath={DOC} conflict={ENTRY} />);

    const keepMine = await screen.findByTestId('conflict-keep-mine');
    expect(screen.getByRole('group', { name: 'Use a whole-file version instead' })).toBeTruthy();
    await waitFor(() => {
      const root = document.querySelector('diffs-container')?.shadowRoot;
      expect(root?.querySelector('[data-merge-conflict="marker-start"]')?.textContent).toBe(
        '<<<<<<< On this computer',
      );
      expect(root?.querySelector('[data-merge-conflict="marker-separator"]')?.textContent).toBe(
        '=======',
      );
      expect(root?.querySelector('[data-merge-conflict="marker-end"]')?.textContent).toBe(
        '>>>>>>> In the cloud',
      );
    });
    expect(offeredButtons()).toEqual([
      'conflict-keep-both',
      'conflict-keep-mine',
      'conflict-use-theirs',
    ]);
    expect(keepMine.textContent).toContain("Keep this computer's version");
    expect((await screen.findByTestId('conflict-use-theirs')).textContent).toContain(
      'Use the cloud version',
    );
    expect((await screen.findByTestId('conflict-keep-both')).textContent).toBe(
      'Keep both as separate files',
    );

    await userEvent.click(keepMine);
    expect(resolveCalls.at(-1)).toEqual({
      documentPath: DOC,
      resolution: { strategy: 'mine' },
      revision: 'rev-1',
    });

    await userEvent.click(await screen.findByTestId('conflict-use-theirs'));
    expect(resolveCalls.at(-1)).toEqual({
      documentPath: DOC,
      resolution: { strategy: 'cloud' },
      revision: 'rev-1',
    });

    await userEvent.click(await screen.findByTestId('conflict-keep-both'));
    expect(resolveCalls.at(-1)).toEqual({
      documentPath: DOC,
      resolution: { strategy: 'both' },
      revision: 'rev-1',
    });
  });

  test.each([
    [
      'both-modified',
      {
        'conflict-keep-mine': 'mine',
        'conflict-use-theirs': 'cloud',
        'conflict-keep-both': 'both',
      },
    ],
    ['delete-modify', { 'conflict-keep-deleted': 'mine', 'conflict-use-theirs': 'cloud' }],
    ['modify-delete', { 'conflict-keep-mine': 'mine', 'conflict-accept-deletion': 'cloud' }],
  ] as const)(
    'a %s conflict whose versions cannot be read says so, still takes each choice, and can be read again',
    async (shape, choices) => {
      let readable = false;
      installCloudWindow(shape, () => {
        if (!readable) throw new Error('Reply too large.');
        return conflictContent(shape);
      }, [shape]);
      render(<DiffViewBoundary documentPath={DOC} conflict={ENTRY} />);

      expect((await screen.findByRole('alert')).textContent).toBe(
        `Couldn't load conflict content for ${FILE}.You can still choose what to keep.`,
      );
      expect(offeredButtons()).toEqual(Object.keys(choices).sort());
      for (const [choice, strategy] of Object.entries(choices)) {
        const button = screen.getByTestId(choice);
        await waitFor(() => expect(button).toBeEnabled());
        await userEvent.click(button);
        await waitFor(() =>
          expect(resolveCalls.at(-1)).toEqual({
            documentPath: DOC,
            resolution: { strategy, offeredFor: shape },
          }),
        );
      }

      readable = true;
      await userEvent.click(screen.getByRole('button', { name: 'Retry' }));
      await waitFor(() =>
        expect(screen.queryByText(/Couldn't load conflict|Loading conflict/)).toBeNull(),
      );
      expect(offeredButtons()).toEqual(Object.keys(choices).sort());
      await userEvent.click(screen.getByTestId(Object.keys(choices)[0] ?? ''));
      await waitFor(() => expect(resolveCalls.at(-1)?.revision).toBe('rev-1'));
    },
  );

  function showUnread(shape: CloudFolderConflictShape) {
    installCloudWindow(shape, () => {
      throw new Error('Reply too large.');
    }, [shape]);
    render(<DiffViewBoundary documentPath={DOC} conflict={ENTRY} />);
    return screen.findByRole('alert');
  }

  function becomes(shape: CloudFolderConflictShape) {
    act(() =>
      stateListener?.({
        projectUrl: cloudBrainBaseUrl(CLOUD_SERVER, BRAIN_ID),
        state: folderState([shape]),
      }),
    );
  }

  test('unread versions whose page is deleted in the cloud meanwhile offer the choices for a deleted page and keep the focus on Retry', async () => {
    await showUnread('both-modified');
    expect(offeredButtons()).toContain('conflict-use-theirs');
    const retry = screen.getByRole('button', { name: 'Retry' });
    retry.focus();

    becomes('modify-delete');
    expect(offeredButtons()).toEqual(['conflict-accept-deletion', 'conflict-keep-mine']);
    expect(document.activeElement).toBe(retry);
    await userEvent.click(screen.getByTestId('conflict-accept-deletion'));
    expect(resolveCalls.at(-1)?.resolution).toEqual({
      strategy: 'cloud',
      offeredFor: 'modify-delete',
    });
  });

  test('a press on a focused choice does nothing once the kind of deletion has changed under it', async () => {
    await showUnread('delete-modify');
    screen.getByRole('button', { name: 'Restore with remote changes' }).focus();

    becomes('modify-delete');
    expect(screen.getByRole('button', { name: 'Accept their deletion' })).toBeEnabled();
    await userEvent.keyboard('{Enter}');
    expect(resolveCalls).toEqual([]);
  });

  test('a refused choice between unread versions says to choose again and claims no refresh', async () => {
    await showUnread('both-modified');
    resolveResults = [{ ok: false, reason: 'stale', message: 'the conflict changed' }];
    await userEvent.click(screen.getByTestId('conflict-use-theirs'));

    await waitFor(() =>
      expect(toasts.map(({ kind, text }) => ({ kind, text }))).toEqual([
        {
          kind: 'info',
          text: "This page changed, so your choice wasn't applied. Choose again.",
        },
      ]),
    );
  });

  test('two versions that have become the same say so, and applying them ends the conflict', async () => {
    const page = '# Plan\n\n- ship in Q4\n';
    sides = { ...MERGEABLE_SIDES, ours: page, theirs: page };
    installCloudWindow('both-modified');
    render(<DiffViewBoundary documentPath={DOC} conflict={ENTRY} />);

    expect((await screen.findByText(/are the same/)).textContent).toBe(
      `Both versions of ${FILE} are the same.`,
    );
    await userEvent.click(await screen.findByRole('button', { name: 'Apply changes' }));
    expect(resolveCalls).toEqual([
      { documentPath: DOC, resolution: { strategy: 'content', content: page }, revision: 'rev-1' },
    ]);
  });

  test('two differing versions with no common base leave every choice open: each whole-file version and no Apply', async () => {
    sides = {
      base: '',
      ours: '# Notes\n\nThe file on disk says something else entirely.\n',
      theirs: '# Notes\n\nThe page kept this paragraph while it waited for its file.\n',
    };
    installCloudWindow('both-modified');
    render(<DiffViewBoundary documentPath={DOC} conflict={ENTRY} />);

    await waitFor(() => {
      const root = document.querySelector('diffs-container')?.shadowRoot;
      expect(root?.querySelector('[data-merge-conflict="marker-start"]')?.textContent).toBe(
        '<<<<<<< On this computer',
      );
      expect(
        screen.getAllByRole('button', { name: /^Use this computer's change/ }).length,
      ).toBeGreaterThan(0);
    });
    expect(offeredButtons()).toEqual([
      'conflict-keep-both',
      'conflict-keep-mine',
      'conflict-use-theirs',
    ]);
    expect(screen.getByTestId('conflict-keep-mine').textContent).toContain(
      "Keep this computer's version",
    );
    expect(screen.getByTestId('conflict-use-theirs').textContent).toContain(
      'Use the cloud version',
    );
    expect(screen.getByTestId('conflict-keep-both').textContent).toBe(
      'Keep both as separate files',
    );
    expect(screen.queryByRole('button', { name: 'Apply changes' })).toBeNull();
  });

  test.each([
    ['this computer', { base: '', ours: '', theirs: '# Notes\n\nThe page kept this paragraph.\n' }],
    ['the cloud', { base: '', ours: '# Notes\n\nThe file kept this paragraph.\n', theirs: '' }],
  ])('an empty version on %s still offers both whole-file versions', async (_side, emptied) => {
    sides = emptied;
    installCloudWindow('both-modified');
    render(<DiffViewBoundary documentPath={DOC} conflict={ENTRY} />);

    expect((await screen.findByTestId('conflict-keep-mine')).textContent).toContain(
      "Keep this computer's version",
    );
    expect(screen.getByTestId('conflict-use-theirs').textContent).toContain(
      'Use the cloud version',
    );
  });

  test('two equal versions with no common base have nothing to choose between and are ready to apply', async () => {
    const text = '# Notes\n\nThe file and the page say the same thing.\n';
    sides = { base: '', ours: text, theirs: text };
    installCloudWindow('both-modified');
    render(<DiffViewBoundary documentPath={DOC} conflict={ENTRY} />);

    expect(await screen.findByRole('button', { name: 'Apply changes' })).toBeTruthy();
    expect(offeredButtons()).toEqual([]);
  });

  test.each([
    ['current', "Use this computer's change"],
    ['incoming', 'Use the cloud change'],
    ['both', 'Combine both changes'],
  ])('accepting %s leaves only Apply, and Undo restores the choices', async (choice, label) => {
    installCloudWindow('both-modified');
    render(<DiffViewBoundary documentPath={DOC} conflict={ENTRY} />);

    await userEvent.click(await screen.findByRole('button', { name: `${label} for conflict 1` }));
    expect(await screen.findByRole('button', { name: 'Apply changes' })).toBeTruthy();
    expect(offeredButtons()).toEqual([]);
    expect(resolveCalls).toEqual([]);

    await userEvent.click(screen.getByRole('button', { name: /^Undo$/ }));
    expect(screen.queryByRole('button', { name: 'Apply changes' })).toBeNull();
    expect(offeredButtons()).toHaveLength(3);
    const root = document.querySelector('diffs-container')?.shadowRoot;
    expect(root?.querySelector('[data-merge-conflict="marker-start"]')?.textContent).toBe(
      '<<<<<<< On this computer',
    );
    expect(root?.querySelector('[data-merge-conflict="marker-separator"]')?.textContent).toBe(
      '=======',
    );
    expect(root?.querySelector('[data-merge-conflict="marker-end"]')?.textContent).toBe(
      '>>>>>>> In the cloud',
    );

    await userEvent.click(screen.getByRole('button', { name: /^Redo$/ }));
    expect(await screen.findByRole('button', { name: 'Apply changes' })).toBeTruthy();
    expect(offeredButtons()).toEqual([]);
    await userEvent.click(screen.getByRole('button', { name: 'Apply changes' }));
    expect(resolveCalls).toHaveLength(1);
    expect(resolveCalls[0]?.resolution.strategy).toBe('content');
    const sent = resolveCalls[0]?.resolution;
    const content = sent?.strategy === 'content' ? sent.content : '';
    expect(content.includes('ship in November')).toBe(choice !== 'incoming');
    expect(content.includes('ship in Q4')).toBe(choice !== 'current');
    expect(content).not.toContain('<<<<<<<');
    expect(content).not.toContain('=======');
    expect(content).not.toContain('>>>>>>>');
    expect(content).not.toContain('On this computer');
    expect(content).not.toContain('In the cloud');
  });

  test('a both-modified conflict sends the merged text when the hunks are applied', async () => {
    installCloudWindow('both-modified');
    render(<DiffViewBoundary documentPath={DOC} conflict={ENTRY} />);

    await waitFor(() => {
      expect(
        screen.getAllByRole('button', { name: /^Use this computer's change/ }).length,
      ).toBeGreaterThan(0);
    });
    for (const button of screen.getAllByRole('button', { name: /^Use this computer's change/ })) {
      await userEvent.click(button);
    }

    await userEvent.click(await screen.findByRole('button', { name: 'Apply changes' }));

    await waitFor(() => {
      expect(resolveCalls.length).toBe(1);
    });
    const sent = resolveCalls[0];
    expect(sent?.documentPath).toBe(DOC);
    expect(sent?.resolution.strategy).toBe('content');
    const content = sent?.resolution.strategy === 'content' ? sent.resolution.content : '';
    expect(content).toContain('ship in November');
    expect(content).not.toContain('<<<<<<<');
  });

  test('the cloud wording replaces "their version"', async () => {
    installCloudWindow('both-modified');
    render(<DiffViewBoundary documentPath={DOC} conflict={ENTRY} />);

    const button = await screen.findByTestId('conflict-use-theirs');
    expect(button.textContent).toContain('Use the cloud version');
    expect(document.body.textContent).not.toContain('Use their version');
  });

  test('a modify-delete conflict keeps my file or accepts the cloud deletion, and offers nothing else', async () => {
    installCloudWindow('modify-delete');
    render(<DiffViewBoundary documentPath={DOC} conflict={ENTRY} />);

    const keepMine = await screen.findByTestId('conflict-keep-mine');
    expect(offeredButtons()).toEqual(['conflict-accept-deletion', 'conflict-keep-mine']);
    expect(keepMine.textContent).toContain("Keep this computer's version");
    expect((await screen.findByTestId('conflict-accept-deletion')).textContent).toContain(
      'Accept their deletion',
    );

    await userEvent.click(keepMine);
    expect(resolveCalls.at(-1)).toEqual({
      documentPath: DOC,
      resolution: { strategy: 'mine' },
      revision: 'rev-1',
    });

    await userEvent.click(await screen.findByTestId('conflict-accept-deletion'));
    expect(resolveCalls.at(-1)).toEqual({
      documentPath: DOC,
      resolution: { strategy: 'cloud' },
      revision: 'rev-1',
    });
  });

  test('a delete-modify conflict restores the cloud text or confirms my deletion, and offers nothing else', async () => {
    installCloudWindow('delete-modify');
    render(<DiffViewBoundary documentPath={DOC} conflict={ENTRY} />);

    const keepDeleted = await screen.findByTestId('conflict-keep-deleted');
    expect(offeredButtons()).toEqual(['conflict-keep-deleted', 'conflict-use-theirs']);
    expect(keepDeleted.textContent).toContain('Keep file deleted');
    expect((await screen.findByTestId('conflict-use-theirs')).textContent).toContain(
      'Restore with remote changes',
    );

    await userEvent.click(keepDeleted);
    expect(resolveCalls.at(-1)).toEqual({
      documentPath: DOC,
      resolution: { strategy: 'mine' },
      revision: 'rev-1',
    });

    await userEvent.click(await screen.findByTestId('conflict-use-theirs'));
    expect(resolveCalls.at(-1)).toEqual({
      documentPath: DOC,
      resolution: { strategy: 'cloud' },
      revision: 'rev-1',
    });
  });

  test('the cloud resolve carries the revision the sides were loaded with', async () => {
    revisions = ['rev-7'];
    installCloudWindow('both-modified');
    render(<DiffViewBoundary documentPath={DOC} conflict={ENTRY} />);

    await userEvent.click(await screen.findByTestId('conflict-keep-mine'));
    expect(resolveCalls.at(-1)?.revision).toBe('rev-7');
  });

  test('a stale refusal refreshes the sides, says so, and re-arms the next resolve', async () => {
    revisions = ['rev-1', 'rev-2'];
    resolveResults = [
      { ok: false, reason: 'stale', message: 'revision rev-1 is no longer current' },
    ];
    installCloudWindow('both-modified');
    render(<DiffViewBoundary documentPath={DOC} conflict={ENTRY} />);

    await userEvent.click(await screen.findByTestId('conflict-keep-mine'));
    expect(resolveCalls.at(-1)?.revision).toBe('rev-1');

    await waitFor(() => {
      expect(conflictFetches).toBe(2);
    });
    expect(toasts.at(-1)?.kind).toBe('info');
    expect(toasts.at(-1)?.text).toBe(
      'This file changed since you opened it; the sides were refreshed',
    );
    expect(JSON.stringify(toasts)).not.toContain('no longer current');

    await userEvent.click(await screen.findByTestId('conflict-keep-mine'));
    expect(resolveCalls.at(-1)?.revision).toBe('rev-2');
  });

  test('a refused resolve explains itself in our own words, never the host message', async () => {
    resolveResults = [{ ok: false, reason: 'offline', message: 'ENOTCONN on the daemon socket' }];
    installCloudWindow('both-modified');
    render(<DiffViewBoundary documentPath={DOC} conflict={ENTRY} />);

    await userEvent.click(await screen.findByTestId('conflict-keep-mine'));

    await waitFor(() => {
      expect(toasts.length).toBe(1);
    });
    expect(toasts[0]?.kind).toBe('error');
    expect(toasts[0]?.text).toBe(`Couldn't resolve the conflict for ${FILE}.`);
    expect(toasts[0]?.description).toBe('Come back online to repair');
    expect(JSON.stringify(toasts)).not.toContain('ENOTCONN');
    expect(document.body.textContent).not.toContain('ENOTCONN');
  });

  const NAME_TAKEN_ADVICE =
    'Another page has this name in the cloud now. To keep your version, rename this file in the folder on your computer.';

  test.each(['modify-delete', 'both-modified'] as const)(
    'while another page has the name, keeping this version of a %s conflict is refused and the view says how to keep it',
    async (shape) => {
      resolveResults = [{ ok: false, reason: 'name-taken', message: 'taken' }];
      installCloudWindow(shape);
      render(<DiffViewBoundary documentPath={DOC} conflict={ENTRY} />);

      await userEvent.click(await screen.findByTestId('conflict-keep-mine'));

      expect((await screen.findByTestId('conflict-advice')).textContent).toBe(NAME_TAKEN_ADVICE);
      expect(toasts.map(({ kind, text }) => ({ kind, text }))).toEqual([
        { kind: 'error', text: `Couldn't resolve the conflict for ${FILE}.` },
      ]);
    },
  );

  test("applying this computer's change to the whole conflict sends its text unchanged, and a refusal says how to keep it", async () => {
    sides = { ...MERGEABLE_SIDES, base: '' };
    resolveResults = [{ ok: false, reason: 'name-taken', message: 'taken' }];
    installCloudWindow('both-modified');
    render(<DiffViewBoundary documentPath={DOC} conflict={ENTRY} />);

    await userEvent.click(
      await screen.findByRole('button', { name: "Use this computer's change for conflict 1" }),
    );
    await userEvent.click(await screen.findByRole('button', { name: 'Apply changes' }));

    expect((await screen.findByTestId('conflict-advice')).textContent).toBe(NAME_TAKEN_ADVICE);
    expect(resolveCalls.at(-1)?.resolution).toEqual({ strategy: 'content', content: sides.ours });
  });
});
