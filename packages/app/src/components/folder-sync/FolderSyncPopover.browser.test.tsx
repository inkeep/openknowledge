import type { LocalApiClientOptions } from '@inkeep/openknowledge-core/local-api';
import type { FolderSync, FolderSyncPause } from '@inkeep/openknowledge-core/schemas/cc1';
import { act, cleanup, screen, waitFor, within } from '@testing-library/react';
import { afterEach, describe, expect, test, vi } from 'vitest';
import { userEvent } from 'vitest/browser';
import { Button } from '@/components/ui/base-button';
import { getFolderSync, setFolderSync } from '@/lib/folder-sync-store';
import { BrainSettingsOpenerContext } from '@/settings/open-brain-settings';
import { reduceMotionInThisFile } from '../../../tests/foundation/preferred-motion.test-helper';
import { renderWithI18n } from '../../../tests/foundation/render-with-i18n.test-helper';
import { FolderSyncPopover } from './FolderSyncPopover';

interface SwitchAnswer {
  readonly status: number;
  readonly body: unknown;
}

const rig = vi.hoisted(() => ({
  switch: vi.fn<(input: Record<string, unknown>) => Promise<SwitchAnswer>>(),
  openSettings: vi.fn<(section: string) => void>(),
  project: { contentDir: '/Users/sam/Notes/research', pathSeparator: '/' } as {
    contentDir: string;
    pathSeparator: string;
  } | null,
}));

vi.mock('@/lib/local-api-client', async () => {
  const { createLocalApiClient } = await vi.importActual<
    typeof import('@inkeep/openknowledge-core/local-api')
  >('@inkeep/openknowledge-core/local-api');
  return {
    connectLocalApi: async (options: Pick<LocalApiClientOptions, 'validation' | 'timeoutMs'>) =>
      createLocalApiClient({
        ...options,
        origin: 'http://127.0.0.1:4000',
        fetch: async (request: Request | string | URL, init?: RequestInit) => {
          const sent = request instanceof Request ? await request.text() : String(init?.body ?? '');
          const answer = await rig.switch(sent === '' ? {} : JSON.parse(sent));
          return Response.json(answer.body, { status: answer.status });
        },
      }),
  };
});

function switched(folderSync: FolderSync): SwitchAnswer {
  return { status: 200, body: folderSync };
}

function refused(
  code: 'FOLDER_SYNC_BLOCKED_BY_GIT' | 'FOLDER_SYNC_NOT_CHECKED_OUT',
  data: Record<string, unknown>,
): SwitchAnswer {
  return {
    status: 409,
    body: {
      code,
      message: 'Folder sync did not switch to the checked-out branch; nothing changed.',
      data,
    },
  };
}

vi.mock('@/lib/use-brain', () => ({
  useBrain: () => rig.project,
}));

const SYNCING_FEATURE: FolderSync = {
  kind: 'syncing',
  repositories: [{ path: '', lockedBranch: 'feature', checkedOutBranch: 'feature' }],
};

function pausedBy(
  pauses: [FolderSyncPause, ...FolderSyncPause[]],
  action: 'switch' | 'resume' | null,
  repositories = pauses.map(({ path, lockedBranch, checkedOutBranch }) => ({
    path,
    lockedBranch,
    checkedOutBranch,
  })),
): FolderSync {
  return { kind: 'paused', repositories, pauses, action };
}

const ON_FEATURE = pausedBy(
  [{ kind: 'mismatch', path: '', lockedBranch: 'main', checkedOutBranch: 'feature' }],
  'switch',
);

function show(folderSync: FolderSync | undefined): void {
  act(() => setFolderSync(folderSync));
}

function renderPopover(): void {
  renderWithI18n(
    <BrainSettingsOpenerContext value={rig.openSettings}>
      <FolderSyncPopover />
    </BrainSettingsOpenerContext>,
  );
}

async function openPopover(): Promise<HTMLElement> {
  await userEvent.click(screen.getByRole('button', { name: 'Folder sync paused' }));
  return screen.findByRole('dialog', { name: 'Folder sync' });
}

reduceMotionInThisFile();

afterEach(() => {
  cleanup();
  setFolderSync(undefined);
  rig.switch.mockReset();
  rig.openSettings.mockReset();
  rig.project = { contentDir: '/Users/sam/Notes/research', pathSeparator: '/' };
});

describe('FolderSyncPopover states', () => {
  test('a syncing folder, or a server that sends no folder sync, shows no indicator', () => {
    renderPopover();
    expect(screen.queryByTestId('folder-sync-indicator')).toBeNull();
    show(SYNCING_FEATURE);
    expect(screen.queryByTestId('folder-sync-indicator')).toBeNull();
  });

  test('a folder on another branch names both branches, the folder path, and offers to sync the checked-out one', async () => {
    renderPopover();
    show(ON_FEATURE);
    const popover = await openPopover();
    expect(popover).toMatchTextContent(
      'Folder syncPausedresearch is on featureFolder sync was enabled on main. Check out main and sync resumes on its own.Sync feature instead',
    );
    expect(within(popover).getByTitle('/Users/sam/Notes/research')).toBeVisible();
    expect(within(popover).getByRole('button', { name: 'Sync feature instead' })).toBeVisible();
  });

  const REASONS: readonly [string, FolderSync, string, string | null][] = [
    [
      'a locked branch that no longer exists',
      pausedBy(
        [{ kind: 'ref_missing', path: '', lockedBranch: 'main', checkedOutBranch: 'feature' }],
        'switch',
      ),
      'main no longer existsFolder sync was enabled on main, which was deleted or merged. research is on feature now.',
      'Sync feature instead',
    ],
    [
      'a detached HEAD',
      pausedBy(
        [{ kind: 'detached', path: '', lockedBranch: 'main', checkedOutBranch: null }],
        null,
      ),
      "research isn't on a branchFolder sync needs a branch checked out. Check out main and sync resumes on its own.",
      null,
    ],
    [
      'a Git operation in progress',
      pausedBy([{ kind: 'busy', path: '', lockedBranch: 'main', checkedOutBranch: 'main' }], null),
      'A Git operation is in progress in researchFolder sync waits until it finishes, then resumes on its own.',
      null,
    ],
    [
      'a submodule in the folder',
      pausedBy(
        [{ kind: 'submodule', path: 'vendor/theme', lockedBranch: null, checkedOutBranch: null }],
        null,
      ),
      "research contains a submoduleFolder sync can't sync vendor/theme. Remove the submodule from the folder to resume.",
      null,
    ],
    [
      'unreadable Git data',
      pausedBy(
        [{ kind: 'unreadable', path: '', lockedBranch: 'main', checkedOutBranch: null }],
        null,
      ),
      "Git data in research can't be readFolder sync resumes on its own once Git can read the repository again.",
      null,
    ],
    [
      'a repository removed while sync was paused',
      pausedBy(
        [{ kind: 'git_removed', path: '', lockedBranch: 'main', checkedOutBranch: null }],
        'resume',
        [],
      ),
      'research is no longer a repositorySync was paused when its Git data was removed. Resume to sync the folder as it is now. Edits you made here are merged in.',
      'Resume sync',
    ],
  ];

  test('every kind of pause gives its reason and way out, also as one follows another in the open popover', async () => {
    renderPopover();
    show(ON_FEATURE);
    const popover = await openPopover();
    for (const [name, folderSync, text, action] of REASONS) {
      show(folderSync);
      expect(popover, name).toMatchTextContent(text);
      const buttons = within(popover)
        .getAllByRole('button')
        .map((button) => button.getAttribute('aria-label') ?? button.textContent);
      expect(
        buttons.filter((label) => label !== 'Folder sync settings'),
        name,
      ).toEqual(action === null ? [] : [action]);
    }
  });

  test('a nested repository is named by its path', async () => {
    renderPopover();
    show(
      pausedBy(
        [{ kind: 'mismatch', path: 'docs/api', lockedBranch: 'main', checkedOutBranch: 'next' }],
        'switch',
        [
          { path: '', lockedBranch: 'main', checkedOutBranch: 'main' },
          { path: 'docs/api', lockedBranch: 'main', checkedOutBranch: 'next' },
        ],
      ),
    );
    const popover = await openPopover();
    expect(popover).toMatchTextContent('docs/api is on next');
    expect(within(popover).getByRole('button', { name: 'Sync next instead' })).toBeVisible();
  });

  test('with no known folder, the reason names the folder in words', async () => {
    rig.project = null;
    renderPopover();
    show(
      pausedBy(
        [{ kind: 'detached', path: '', lockedBranch: 'main', checkedOutBranch: null }],
        null,
      ),
    );
    expect(await openPopover()).toMatchTextContent("The folder isn't on a branch");
  });

  test('the settings button opens folder sync settings and closes the popover', async () => {
    renderPopover();
    show(ON_FEATURE);
    const popover = await openPopover();
    await userEvent.click(within(popover).getByRole('button', { name: 'Folder sync settings' }));
    expect(rig.openSettings).toHaveBeenCalledExactlyOnceWith('folder-sync');
    await waitFor(() => expect(screen.queryByRole('dialog', { name: 'Folder sync' })).toBeNull());
  });
});

describe('FolderSyncPopover with an unreadable branch record', () => {
  const unreadable = (checkedOutBranch: string | null): FolderSyncPause => ({
    kind: 'lock_unreadable',
    path: '',
    lockedBranch: null,
    checkedOutBranch,
  });

  test('offers to sync from the checked-out branch and switches once confirmed', async () => {
    rig.switch.mockResolvedValue(switched(SYNCING_FEATURE));
    renderPopover();
    show(pausedBy([unreadable('feature')], 'switch'));
    const popover = await openPopover();
    expect(popover).toMatchTextContent(
      "Folder syncPausedSync is paused. This brain's record of which branch it syncs from can't be read.Sync from feature",
    );

    await userEvent.click(within(popover).getByRole('button', { name: 'Sync from feature' }));
    expect(popover).toMatchTextContent(
      'This brain will sync from feature. Pages whose files are missing on feature are removed from this brain, unless you edited them while sync was paused. Those are kept and written into the folder.CancelSync from feature',
    );
    await userEvent.click(within(popover).getByRole('button', { name: 'Sync from feature' }));

    await waitFor(() => expect(screen.queryByTestId('folder-sync-indicator')).toBeNull());
    expect(rig.switch).toHaveBeenCalledExactlyOnceWith({ branch: 'feature' });
  });

  test('with several repositories, offers the checked-out branches', async () => {
    renderPopover();
    show(
      pausedBy([unreadable('main')], 'switch', [
        { path: '', lockedBranch: null, checkedOutBranch: 'main' },
        { path: 'docs/api', lockedBranch: null, checkedOutBranch: 'next' },
      ]),
    );
    const popover = await openPopover();
    expect(
      within(popover).getByRole('button', { name: 'Sync from the checked-out branches' }),
    ).toBeVisible();
  });

  test('on a detached HEAD asks for a branch, with no way out to click', async () => {
    renderPopover();
    show(
      pausedBy(
        [
          unreadable(null),
          { kind: 'detached', path: '', lockedBranch: null, checkedOutBranch: null },
        ],
        null,
        [{ path: '', lockedBranch: null, checkedOutBranch: null }],
      ),
    );
    const popover = await openPopover();
    expect(popover).toMatchTextContent(
      "Folder syncPausedSync is paused. This brain's record of which branch it syncs from can't be read. Check out a branch to resume sync.",
    );
    expect(within(popover).queryByRole('button', { name: /^Sync / })).toBeNull();
  });
});

describe('FolderSyncPopover switch', () => {
  test('confirming switches to the checked-out branch, and once the brain syncs the indicator goes and focus moves to the next control in the header', async () => {
    rig.switch.mockResolvedValue(switched(SYNCING_FEATURE));
    renderWithI18n(
      <BrainSettingsOpenerContext value={rig.openSettings}>
        <Button>Search</Button>
        <FolderSyncPopover />
        <Button>Notifications</Button>
      </BrainSettingsOpenerContext>,
    );
    show(ON_FEATURE);
    const popover = await openPopover();

    await userEvent.click(within(popover).getByRole('button', { name: 'Sync feature instead' }));
    expect(popover).toMatchTextContent(
      "research is on featureThis brain will take the files on feature. Edits you made here since sync paused are merged in; where they conflict, both versions are kept. Files only on feature are added. Pages that aren't on feature are removed from this brain, unless you edited them while sync was paused.CancelSync feature instead",
    );
    expect(within(popover).getByRole('button', { name: 'Cancel' })).toHaveFocus();
    expect(rig.switch).not.toHaveBeenCalled();

    await userEvent.click(within(popover).getByRole('button', { name: 'Sync feature instead' }));

    await waitFor(() => expect(screen.queryByTestId('folder-sync-indicator')).toBeNull());
    await waitFor(() =>
      expect(screen.getByRole('button', { name: 'Notifications' })).toHaveFocus(),
    );
    expect(rig.switch).toHaveBeenCalledExactlyOnceWith({ branch: 'feature' });
  });

  test('a switch that answers a sync state this version does not know leaves nothing to show', async () => {
    rig.switch.mockResolvedValue({ status: 200, body: { kind: 'stopped', repositories: [] } });
    renderPopover();
    show(ON_FEATURE);
    const popover = await openPopover();

    await userEvent.click(within(popover).getByRole('button', { name: 'Sync feature instead' }));
    await userEvent.click(within(popover).getByRole('button', { name: 'Sync feature instead' }));

    await waitFor(() => expect(screen.queryByTestId('folder-sync-indicator')).toBeNull());
    expect(screen.queryByRole('alert')).toBeNull();
    expect(getFolderSync()).toBeNull();
  });

  test('resume sync confirms with the folder as it is and sends no branch', async () => {
    rig.switch.mockResolvedValue(switched({ kind: 'syncing', repositories: [] }));
    renderPopover();
    show(
      pausedBy(
        [{ kind: 'git_removed', path: '', lockedBranch: 'main', checkedOutBranch: null }],
        'resume',
        [],
      ),
    );
    const popover = await openPopover();

    await userEvent.click(within(popover).getByRole('button', { name: 'Resume sync' }));
    expect(popover).toMatchTextContent(
      "This brain will take the folder's files as they are now. Edits you made here since sync paused are merged in; where they conflict, both versions are kept. Files only in the folder are added. Pages that aren't in the folder are removed from this brain, unless you edited them while sync was paused.CancelResume sync",
    );
    await userEvent.click(within(popover).getByRole('button', { name: 'Resume sync' }));

    await waitFor(() => expect(screen.queryByTestId('folder-sync-indicator')).toBeNull());
    expect(rig.switch).toHaveBeenCalledExactlyOnceWith({});
  });

  test('with repositories on different branches, the switch sends the branch each one had checked out', async () => {
    rig.switch.mockResolvedValue(switched(SYNCING_FEATURE));
    renderPopover();
    show(
      pausedBy(
        [{ kind: 'mismatch', path: 'docs/api', lockedBranch: 'main', checkedOutBranch: 'next' }],
        'switch',
        [
          { path: '', lockedBranch: 'main', checkedOutBranch: 'main' },
          { path: 'docs/api', lockedBranch: 'main', checkedOutBranch: 'next' },
        ],
      ),
    );
    const popover = await openPopover();

    await userEvent.click(within(popover).getByRole('button', { name: 'Sync next instead' }));
    await userEvent.click(within(popover).getByRole('button', { name: 'Sync next instead' }));

    await waitFor(() =>
      expect(rig.switch).toHaveBeenCalledExactlyOnceWith({
        repositories: [
          { path: '', branch: 'main' },
          { path: 'docs/api', branch: 'next' },
        ],
      }),
    );
  });

  test('Cancel, Escape and the end of the pause each drop the confirm step and change nothing', async () => {
    renderPopover();
    show(ON_FEATURE);
    const popover = await openPopover();
    const wayOut = (branch: string) =>
      within(screen.getByRole('dialog', { name: 'Folder sync' })).getByRole('button', {
        name: `Sync ${branch} instead`,
      });
    const confirming = () => screen.queryByRole('button', { name: 'Cancel' }) !== null;

    await userEvent.click(wayOut('feature'));
    await userEvent.click(within(popover).getByRole('button', { name: 'Cancel' }));
    expect(wayOut('feature')).toHaveFocus();
    expect(popover).toMatchTextContent('Folder sync was enabled on main.');

    await userEvent.click(wayOut('feature'));
    expect(confirming()).toBe(true);
    await userEvent.keyboard('{Escape}');
    await waitFor(() => expect(screen.queryByRole('dialog', { name: 'Folder sync' })).toBeNull());
    await openPopover();
    expect(confirming()).toBe(false);

    await userEvent.click(wayOut('feature'));
    expect(confirming()).toBe(true);
    show(SYNCING_FEATURE);
    await waitFor(() => expect(screen.queryByTestId('folder-sync-indicator')).toBeNull());
    show(
      pausedBy(
        [{ kind: 'mismatch', path: '', lockedBranch: 'feature', checkedOutBranch: 'next' }],
        'switch',
      ),
    );
    await openPopover();
    expect(wayOut('next')).toBeVisible();
    expect(confirming()).toBe(false);
    expect(rig.switch).not.toHaveBeenCalled();
  });

  test('a refused switch shows why in the popover, where it can be sent again', async () => {
    const paused = (...kinds: string[]) =>
      refused('FOLDER_SYNC_BLOCKED_BY_GIT', {
        pauses: kinds.map((kind) => ({
          kind,
          path: '',
          lockedBranch: 'main',
          checkedOutBranch: 'feature',
        })),
        description: 'the server says why',
      });
    const merging =
      'The folder has a Git operation in progress, such as a merge or rebase. Sync resumes when it ends.';
    const unknown =
      "Sync is paused for a reason this version of OpenKnowledge doesn't recognize. Update OpenKnowledge to see why.";
    renderPopover();
    show(ON_FEATURE);
    const popover = await openPopover();

    for (const [answer, message] of [
      [paused('busy'), `Nothing changed. ${merging}`],
      [paused('sparse-checkout'), `Nothing changed. ${unknown}`],
      [
        paused('sparse-checkout', 'busy', 'worktree-lock'),
        `Nothing changed. ${merging} ${unknown}`,
      ],
      [
        refused('FOLDER_SYNC_NOT_CHECKED_OUT', {
          branch: 'feature',
          checkedOutBranches: ['other'],
        }),
        'Nothing changed: feature is no longer checked out.',
      ],
    ] as const) {
      rig.switch.mockResolvedValueOnce(answer);
      await userEvent.click(within(popover).getByRole('button', { name: 'Sync feature instead' }));
      await userEvent.click(within(popover).getByRole('button', { name: 'Sync feature instead' }));
      await waitFor(() =>
        expect(within(popover).getByRole('alert').textContent?.trim()).toBe(message),
      );
    }
  });

  test('a switch that gets no answer says it may still finish, and a new state clears it', async () => {
    rig.switch.mockRejectedValue(new TypeError('Failed to fetch'));
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    renderPopover();
    show(ON_FEATURE);
    const popover = await openPopover();

    await userEvent.click(within(popover).getByRole('button', { name: 'Sync feature instead' }));
    await userEvent.click(within(popover).getByRole('button', { name: 'Sync feature instead' }));

    await waitFor(() =>
      expect(within(popover).getByRole('alert')).toHaveTextContent(
        "Couldn't confirm the change, and it may still finish. If sync is still paused in a moment, try again.",
      ),
    );
    show(
      pausedBy(
        [{ kind: 'mismatch', path: '', lockedBranch: 'main', checkedOutBranch: 'other' }],
        'switch',
      ),
    );
    expect(within(popover).getByRole('alert').textContent).toBe('');
  });
});
