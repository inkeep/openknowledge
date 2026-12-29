import {
  type BrainIdentity,
  parseCloudBrainId,
  parseCloudServer,
  parseDeviceBrainId,
} from '@inkeep/openknowledge-core/names';
import type {
  BrainCreateCheckAnswer,
  BrainCreateCheckRequest,
} from '@inkeep/openknowledge-core/shell-bridge';
import { act, cleanup, fireEvent, screen, waitFor, within } from '@testing-library/react';
import { afterEach, describe, expect, onTestFinished, test, vi } from 'vitest';
import { page, userEvent } from 'vitest/browser';
import { BaseToaster } from '@/components/ui/base-toast';
import { shownNotices } from '@/components/ui/base-toast.test-helper';
import type { OkDesktopBridge } from '@/lib/desktop-bridge-types';
import { toast } from '@/lib/toast';
import { advanceTime, framesPassed } from '../../tests/foundation/controlled-time.test-helper';
import { renderWithI18n } from '../../tests/foundation/render-with-i18n.test-helper';
import { withAppStylesheet } from '../../tests/foundation/theme-cases.test-helper';
import {
  CreateBrainDialog,
  CreateBrainError,
  type InsideBrain,
  type NewLocalBrainInput,
} from './CreateBrainDialog';

const PARENT = '/Users/ada/Projects';
const TEAM_BRAIN_ID = parseDeviceBrainId('3f2504e0-4f89-41d3-9a0c-0305e82c3301');
if (TEAM_BRAIN_ID === undefined) throw new Error('the fixture id is a brain id');
const TEAM_BRAIN: BrainIdentity = { host: 'device', brainId: TEAM_BRAIN_ID };
const OTHER_BRAIN_ID = parseDeviceBrainId('6fa459ea-ee8a-4ca4-894e-db77e160355e');
if (OTHER_BRAIN_ID === undefined) throw new Error('the fixture id is a brain id');
const OTHER_BRAIN: BrainIdentity = { host: 'device', brainId: OTHER_BRAIN_ID };
const INSIDE_TEAM: BrainCreateCheckAnswer = {
  kind: 'nested-project',
  brain: TEAM_BRAIN,
  folder: `${PARENT}/team-wiki`,
};

const ASKED: BrainCreateCheckRequest = { parent: PARENT, name: 'Drafts' };

type Check = (request: BrainCreateCheckRequest) => Promise<BrainCreateCheckAnswer>;

const CHECK_PAUSE_MS = 180;

interface Dialog {
  readonly checks: BrainCreateCheckRequest[];
  readonly answered: string[];
  readonly creates: NewLocalBrainInput[];
  readonly opened: InsideBrain[];
  readonly openChanges: boolean[];
  readonly foldersAsked: unknown[];
  readonly bannersRecorded: string[];
  answerWith(next: Check): void;
  createWith(next: () => Promise<void>): void;
  pick(folder: string): void;
}

async function renderDialog(
  options: {
    readonly shownBrain?: BrainIdentity;
    readonly check?: Check;
    readonly noDefaultLocation?: boolean;
    readonly pauseNoticeTimers?: boolean;
  } = {},
): Promise<Dialog> {
  let check: Check = options.check ?? (() => Promise.resolve({ kind: 'free' }));
  let create = () => Promise.resolve();
  let picked: string | null = null;
  const dialog: Dialog = {
    checks: [],
    answered: [],
    creates: [],
    opened: [],
    openChanges: [],
    foldersAsked: [],
    bannersRecorded: [],
    answerWith: (next) => {
      check = next;
    },
    createWith: (next) => {
      create = next;
    },
    pick: (folder) => {
      picked = folder;
    },
  };
  if (options.pauseNoticeTimers) {
    const visibility = vi.spyOn(document, 'visibilityState', 'get').mockReturnValue('hidden');
    onTestFinished(() => {
      visibility.mockRestore();
    });
  }
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'], shouldAdvanceTime: true });
  onTestFinished(() => {
    vi.useRealTimers();
  });
  const bridge: Pick<OkDesktopBridge, 'platform'> &
    Pick<OkDesktopBridge['project'], 'recordCreateNewBannerShown'> & {
      readonly fs: Pick<OkDesktopBridge['fs'], 'defaultProjectsRoot'>;
      readonly dialog: Pick<OkDesktopBridge['dialog'], 'openFolder'>;
    } = {
    platform: 'darwin',
    recordCreateNewBannerShown: async (banner) => {
      dialog.bannersRecorded.push(banner);
    },
    fs: {
      defaultProjectsRoot: async () => {
        if (options.noDefaultLocation) throw new Error('no default root');
        return PARENT;
      },
    },
    dialog: {
      openFolder: async (asked) => {
        dialog.foldersAsked.push(asked);
        return picked;
      },
    },
  };
  renderWithI18n(
    <>
      <CreateBrainDialog
        open
        onOpenChange={(open) => dialog.openChanges.push(open)}
        bridge={{ ...bridge, project: bridge } as unknown as OkDesktopBridge}
        checkCreate={(request) => {
          dialog.checks.push(request);
          const answer = check(request);
          const note = () => {
            dialog.answered.push(request.name);
          };
          void answer.then(note, note);
          return answer;
        }}
        createBrain={(input) => {
          dialog.creates.push(input);
          return create();
        }}
        shownBrain={options.shownBrain ?? null}
        brainName={(brain) => (brain.host === 'device' ? 'Team Wiki' : null)}
        openBrain={(inside) => dialog.opened.push(inside)}
      />
      <BaseToaster />
    </>,
  );
  await waitFor(() =>
    expect(screen.getByTestId('create-location-display')).toMatchTextContent(
      options.noDefaultLocation ? 'No location selected.' : PARENT,
    ),
  );
  return dialog;
}

async function typeName(value: string) {
  fireEvent.change(nameField(), { target: { value } });
  await advanceTime(CHECK_PAUSE_MS);
}

async function returnToWindow() {
  fireEvent(window, new Event('focus'));
  await advanceTime(CHECK_PAUSE_MS);
}

const nameField = () => screen.getByRole('textbox', { name: 'Brain name' });
const createButton = () => screen.getByRole<HTMLButtonElement>('button', { name: /^Creat/ });
const caption = () => screen.getByTestId('create-target-caption');
const fieldSays = () =>
  (nameField().getAttribute('aria-describedby') ?? '')
    .split(' ')
    .map((id) => document.getElementById(id)?.textContent)
    .join(' ');

async function typeCheckedName(dialog: Dialog, value: string) {
  await typeName(value);
  await waitFor(() => expect(dialog.answered.at(-1)).toBe(value));
  await act(async () => {});
}

async function expectCreateAvailable(available: boolean) {
  await waitFor(() => expect(createButton().disabled).toBe(!available));
}

const OUTSIDE_IT = "This location is inside Team Wiki. A brain can't be made inside another brain.";
const IN_THIS_WINDOW =
  'This location is inside Team Wiki, the brain this window shows. Choose a location outside it.';
const REFUSED_INSIDE = 'A brain already exists at this location. Pick a different parent folder.';

const refusedInside = () =>
  Promise.reject(
    new CreateBrainError({
      kind: 'refused',
      reason: 'nested-project',
      message: 'Cannot create a brain inside an existing brain: /Users/ada/Projects/team-wiki',
    }),
  );

const failedCheck: Check = () => Promise.reject(new Error('the window lost its bridge'));

function bannerText(): string {
  return (screen.getByTestId('create-banner-nested').querySelector('p')?.textContent ?? '').replace(
    /\s+/g,
    ' ',
  );
}

function toastTexts(): string[] {
  return shownNotices().map(({ title }) => title ?? '');
}

afterEach(() => {
  cleanup();
  toast.clearAll();
});

describe('the New brain form', () => {
  test('creates a brain with the cleaned name at the location it names, then closes', async () => {
    const dialog = await renderDialog();
    expect(caption()).toHaveTextContent('');
    await typeName('.hidden-notes');
    expect(caption()).toMatchTextContent(`${PARENT}/hidden-notes`);
    const savedAs = screen.getByTestId('create-name-hint-diverged');
    expect(savedAs).toMatchTextContent('Its folder will be named hidden-notes.');
    expect(savedAs.getAttribute('role')).toBe('status');
    expect(fieldSays()).toMatch(/Will be created at.*Its folder will be named/);
    await expectCreateAvailable(true);
    fireEvent.click(createButton());
    await waitFor(() => expect(dialog.openChanges).toEqual([false]));

    expect(dialog.checks.at(-1)).toEqual({ parent: PARENT, name: 'hidden-notes' });
    expect(dialog.creates).toEqual([
      { parent: PARENT, name: 'hidden-notes', initialName: '.hidden-notes', editors: [] },
    ]);
  });

  test.each(['Cancel', 'Close'])('%s closes it and creates nothing', async (name) => {
    const dialog = await renderDialog();
    fireEvent.click(screen.getByRole('button', { name }));
    expect(dialog.openChanges).toEqual([false]);
    expect(dialog.creates).toEqual([]);
  });

  test('Create without a name asks for one and creates nothing', async () => {
    const dialog = await renderDialog();
    const name = page.getByRole('textbox', { name: 'Brain name' });
    await expect.element(name).toHaveFocus();
    for (let attempt = 0; attempt < 2; attempt++) {
      await page.getByRole('button', { name: 'Create', exact: true }).click();
      await expect.element(name).toHaveFocus();
      await expect.element(name).toHaveAccessibleDescription('Enter a brain name.');
    }
    const alert = page.getByRole('alert');
    const earlier = alert.element();
    await userEvent.keyboard('{Enter}');
    await expect.poll(() => earlier.isConnected).toBe(false);
    await expect.element(alert).toHaveTextContent('Enter a brain name.');
    expect(dialog.creates).toEqual([]);
    expect(dialog.openChanges).toEqual([]);
    await name.fill('Drafts');
    await expect.element(name).toBeValid();
  });

  test('Browse starts at the location shown, which stays when no folder is picked, and moves the brain to the folder picked', async () => {
    const dialog = await renderDialog();
    await typeName('Drafts');
    const browse = () => act(async () => screen.getByRole('button', { name: 'Browse' }).click());
    await browse();
    expect(caption()).toMatchTextContent(`${PARENT}/Drafts`);
    dialog.pick('/Users/ada/Other');
    await browse();
    await waitFor(() => expect(caption()).toMatchTextContent('/Users/ada/Other/Drafts'));
    expect(dialog.foldersAsked).toEqual([{ defaultPath: PARENT }, { defaultPath: PARENT }]);
    await advanceTime(CHECK_PAUSE_MS);
    expect(dialog.checks.at(-1)).toEqual({ parent: '/Users/ada/Other', name: 'Drafts' });
  });

  test('with no default location it says to use Browse, which still works', async () => {
    const dialog = await renderDialog({ noDefaultLocation: true });
    dialog.pick('/Users/ada/Other');
    fireEvent.click(screen.getByRole('button', { name: 'Browse' }));
    await waitFor(() =>
      expect(screen.getByTestId('create-location-display')).toMatchTextContent('/Users/ada/Other'),
    );
  });

  test('a name that cannot be used says why beside the field and holds Create, until it is changed', async () => {
    const dialog = await renderDialog({
      check: async ({ name }) => ({ kind: name === 'Taken' ? 'target-not-empty' : 'free' }),
    });
    const expectRefused = async (name: string, why: RegExp) => {
      await typeName(name);
      await waitFor(() => expect(fieldSays()).toMatch(why));
      expect(nameField()).toBeInvalid();
      expect(screen.getByRole('alert').textContent).toMatch(why);
      await expectCreateAvailable(false);
    };
    await expectRefused('Taken', /A folder named Taken already has files here\./);
    expect(dialog.bannersRecorded).toEqual(['nonempty']);
    await expectRefused('....', /Add at least one letter or number\./);
    await expectRefused('a'.repeat(121), /Keep the name to 120 characters or fewer\./);
    await typeName('a'.repeat(120));
    await expectCreateAvailable(true);
    expect(nameField()).toBeValid();
    expect(screen.queryByRole('alert')).toBeNull();
    expect(fieldSays()).not.toMatch(/Its folder will be named/);
  });

  test('a double click on Create asks for one brain, and the dialog cannot be dismissed until that create settles', async () => {
    const dialog = await renderDialog();
    await typeCheckedName(dialog, 'Drafts');
    const pending = Promise.withResolvers<void>();
    dialog.createWith(() => pending.promise);
    expect(createButton()).toHaveTextContent('Create');
    await page.getByTestId('create-submit').dblClick();
    expect(createButton()).toHaveFocus();
    expect(createButton()).toHaveAttribute('aria-disabled', 'true');
    expect(createButton()).toHaveTextContent('Creating');
    await expect
      .element(page.getByRole('status').filter({ hasText: 'Creating the brain' }))
      .toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: 'Close' }));
    await userEvent.keyboard('{Escape}');
    expect(dialog.openChanges).toEqual([]);

    pending.resolve();
    await waitFor(() => expect(dialog.openChanges).toEqual([false]));
    expect(dialog.creates).toHaveLength(1);
  });

  test('a refused Create keeps the dialog open with its reason in a line and a toast, and can be pressed again', async () => {
    const dialog = await renderDialog();
    await typeCheckedName(dialog, 'Drafts');
    dialog.createWith(() =>
      Promise.reject(
        new CreateBrainError({ kind: 'refused', reason: 'mkdir-failed', message: 'EACCES' }),
      ),
    );
    fireEvent.click(createButton());

    const line = 'Could not create the brain folder. Pick a different folder.';
    await waitFor(() => expect(screen.getByRole('alert')).toHaveTextContent(line));
    await waitFor(() => expect(toastTexts()).toEqual([line]));
    expect(dialog.openChanges).toEqual([]);
    await advanceTime(CHECK_PAUSE_MS);
    await expectCreateAvailable(true);
  });
});

describe('the location check before Create', () => {
  test('inside a brain the window does not show, Create is unavailable and the banner offers to open that brain', async () => {
    const dialog = await renderDialog({
      shownBrain: OTHER_BRAIN,
      check: () => Promise.resolve(INSIDE_TEAM),
    });
    await typeName('Drafts');

    await waitFor(() => expect(bannerText()).toBe(OUTSIDE_IT));
    await expectCreateAvailable(false);
    await userEvent.click(screen.getByRole('button', { name: 'Open Team Wiki' }));
    expect(dialog.opened).toEqual([
      { kind: 'nested-project', brain: INSIDE_TEAM.brain, folder: `${PARENT}/team-wiki` },
    ]);
    expect(dialog.openChanges).toEqual([false]);
  });

  test('inside the brain the window shows, the banner says so and offers no button', async () => {
    await renderDialog({ shownBrain: TEAM_BRAIN, check: () => Promise.resolve(INSIDE_TEAM) });
    await typeName('Drafts');

    await waitFor(() => expect(bannerText()).toBe(IN_THIS_WINDOW));
    await expectCreateAvailable(false);
    expect(screen.queryByRole('button', { name: /^Open / })).toBeNull();
  });

  test('a changed caption is announced alone, while a banner that changes in place, here to a Cloud brain named by its folder, is announced whole', async () => {
    const server = parseCloudServer('https://cloud.example');
    const brainId = parseCloudBrainId('0b8e7f6a-2a52-4d49-9a4e-5d9e3c6c7f10');
    if (server === undefined || brainId === undefined) throw new Error('a fixture was refused');
    const dialog = await renderDialog({ check: () => Promise.resolve(INSIDE_TEAM) });
    const region = caption().closest('[role="status"]');
    expect(region?.getAttribute('aria-atomic')).toBe('false');
    await typeName('Drafts');
    const banner = await screen.findByTestId('create-banner-nested');
    expect(region?.contains(banner)).toBe(true);

    dialog.answerWith(() =>
      Promise.resolve({
        kind: 'nested-project',
        brain: { host: 'cloud', server, brainId },
        folder: `${PARENT}/Atlas`,
      }),
    );
    await typeName('Drafts two');
    await waitFor(() => expect(banner.textContent).toContain('This location is inside Atlas.'));
    expect(screen.getByTestId('create-banner-nested')).toBe(banner);

    for (const changed of within(banner).getAllByText('Atlas')) {
      const announced = changed.closest('[aria-atomic]');
      expect(announced?.getAttribute('aria-atomic')).toBe('true');
      expect(announced?.textContent).toContain(
        "This location is inside Atlas. A brain can't be made inside another brain.",
      );
      expect(announced?.textContent).toContain('Open Atlas');
    }
  });

  test('changing the name or coming back to the window asks again, and the banner follows the new answer', async () => {
    const dialog = await renderDialog({ check: () => Promise.resolve(INSIDE_TEAM) });
    await typeName('Drafts');
    await screen.findByTestId('create-banner-nested');

    dialog.answerWith(() => Promise.resolve({ kind: 'free' }));
    await typeName('Drafts two');
    await waitFor(() => expect(screen.queryByTestId('create-banner-nested')).toBeNull());
    await expectCreateAvailable(true);
    expect(dialog.checks.at(-1)).toEqual({ parent: PARENT, name: 'Drafts two' });

    dialog.answerWith(() => Promise.resolve(INSIDE_TEAM));
    await returnToWindow();
    await screen.findByTestId('create-banner-nested');
    await expectCreateAvailable(false);
  });

  test('while Create is pending, the window coming back into focus asks nothing, and a failed Create asks again', async () => {
    const dialog = await renderDialog();
    await typeCheckedName(dialog, 'Drafts');
    await expectCreateAvailable(true);
    const pending = Promise.withResolvers<void>();
    dialog.createWith(() => pending.promise);
    dialog.answerWith(() => Promise.resolve(INSIDE_TEAM));
    fireEvent.click(createButton());
    await waitFor(() => expect(dialog.creates).toHaveLength(1));
    const asked = dialog.checks.length;

    await returnToWindow();
    expect(dialog.checks).toHaveLength(asked);
    expect(screen.queryByTestId('create-banner-nested')).toBeNull();

    pending.reject(new CreateBrainError({ kind: 'not-opened', message: null }));
    await act(async () => {});
    await advanceTime(CHECK_PAUSE_MS);
    await waitFor(() => expect(dialog.checks.length).toBeGreaterThan(asked));
    expect(dialog.checks.at(-1)).toEqual({ parent: PARENT, name: 'Drafts' });
    await waitFor(() => expect(bannerText()).toBe(OUTSIDE_IT));
  });

  test('a read that fails leaves Create available, and the next change of the name asks again', async () => {
    const dialog = await renderDialog({ check: failedCheck });
    await typeCheckedName(dialog, 'Drafts');
    await expectCreateAvailable(true);
    expect(dialog.checks.at(-1)).toEqual({ parent: PARENT, name: 'Drafts' });

    dialog.answerWith(() => Promise.resolve(INSIDE_TEAM));
    await typeName('Drafts two');
    await waitFor(() => expect(bannerText()).toBe(OUTSIDE_IT));
    await expectCreateAvailable(false);
    expect(dialog.checks.at(-1)).toEqual({ parent: PARENT, name: 'Drafts two' });
  });

  test.each<{ answer: string; check: Check; created: string[] }>([
    { answer: 'is free', check: () => Promise.resolve({ kind: 'free' }), created: ['Drafts'] },
    { answer: 'is inside a brain', check: () => Promise.resolve(INSIDE_TEAM), created: [] },
    {
      answer: 'cannot be checked',
      check: failedCheck,
      created: ['Drafts'],
    },
  ])(
    'Enter pressed before the location is checked creates only if it may be: $answer',
    async ({ check, created }) => {
      const awaited = Promise.withResolvers<void>();
      const dialog = await renderDialog({ check: () => awaited.promise.then(() => check(ASKED)) });
      const field = screen.getByRole('textbox', { name: 'Brain name' });
      await userEvent.fill(field, 'Drafts');
      await userEvent.keyboard('{Enter}');
      await advanceTime(CHECK_PAUSE_MS);
      await waitFor(() => expect(dialog.checks).toEqual([ASKED]));
      expect(dialog.creates).toEqual([]);

      awaited.resolve();
      if (created.length === 0) {
        await screen.findByTestId('create-banner-nested');
        await expectCreateAvailable(false);
      } else {
        await waitFor(() => expect(dialog.creates).not.toEqual([]));
      }
      expect(dialog.creates.map(({ name }) => name)).toEqual(created);
    },
  );

  test('an early Enter whose create is refused at once still says why', async () => {
    const dialog = await renderDialog();
    dialog.createWith(refusedInside);
    await userEvent.click(screen.getByRole('textbox', { name: 'Brain name' }));
    await userEvent.keyboard('Drafts{Enter}');
    await vi.advanceTimersByTimeAsync(CHECK_PAUSE_MS);
    await waitFor(() => expect(dialog.creates).toHaveLength(1));
    await advanceTime(CHECK_PAUSE_MS);

    await waitFor(() =>
      expect(screen.queryByTestId('create-submit-error')?.textContent).toBe(REFUSED_INSIDE),
    );
    expect(dialog.creates).toHaveLength(1);
  });

  test('changing the name after an early Enter creates nothing until Create is pressed again', async () => {
    const awaited = Promise.withResolvers<BrainCreateCheckAnswer>();
    const dialog = await renderDialog({ check: () => awaited.promise });
    await userEvent.fill(screen.getByRole('textbox', { name: 'Brain name' }), 'Drafts');
    await userEvent.keyboard('{Enter}');
    await advanceTime(CHECK_PAUSE_MS);
    await waitFor(() => expect(dialog.checks).toHaveLength(1));

    await userEvent.keyboard(' two');
    await advanceTime(CHECK_PAUSE_MS);
    awaited.resolve({ kind: 'free' });
    await waitFor(() =>
      expect(dialog.checks.at(-1)).toEqual({ parent: PARENT, name: 'Drafts two' }),
    );
    await expectCreateAvailable(true);
    await waitFor(() => expect(createButton().getAttribute('aria-busy')).toBeNull());
    expect(dialog.creates).toEqual([]);

    await userEvent.keyboard('{Enter}');
    await waitFor(() => expect(dialog.creates.map(({ name }) => name)).toEqual(['Drafts two']));
  });

  test('an answer for an older name never shows over the answer for a newer one', async () => {
    const older = Promise.withResolvers<BrainCreateCheckAnswer>();
    const check = vi.fn<Check>().mockReturnValueOnce(older.promise).mockResolvedValue(INSIDE_TEAM);
    const dialog = await renderDialog({ check });
    await typeName('Old name');
    await waitFor(() => expect(dialog.checks).toHaveLength(1));

    await typeName('New name');
    await screen.findByTestId('create-banner-nested');
    older.resolve({ kind: 'free' });
    await older.promise;

    await expectCreateAvailable(false);
    expect(screen.getByTestId('create-banner-nested')).toBeTruthy();
  });

  test.each<[string, BrainCreateCheckAnswer, string]>([
    [
      'the folder question cannot read',
      { kind: 'discovery-failed' },
      'Could not finalize brain setup. Try again.',
    ],
    [
      'that no brain may be in',
      { kind: 'unsafe-location' },
      "This folder can't become a brain. Use Browse to choose another folder.",
    ],
  ])('a location %s says so before Create, once, with no toast', async (_label, answer, line) => {
    await renderDialog({ check: () => Promise.resolve(answer) });
    await typeName('Drafts');

    expect((await screen.findByTestId('create-location-problem')).textContent).toBe(line);
    await expectCreateAvailable(false);
    expect(toastTexts()).toEqual([]);
  });

  test('on a Mac, a name that ends in .app is refused at the name, not at the location', async () => {
    await renderDialog({ check: () => Promise.resolve({ kind: 'unsafe-location' }) });
    await typeName('Notes.App');

    expect((await screen.findByTestId('create-name-error-mac-app')).textContent).toBe(
      'A Mac treats a folder whose name ends in .app as an app. Pick a different name.',
    );
    expect(nameField()).toBeInvalid();
    expect(screen.queryByTestId('create-location-problem')).toBeNull();
    await expectCreateAvailable(false);
  });

  test('Create refused because the location turned out to be inside a brain shows the banner, not a failure line', async () => {
    const dialog = await renderDialog();
    await typeCheckedName(dialog, 'Drafts');
    await expectCreateAvailable(true);
    dialog.createWith(refusedInside);
    dialog.answerWith(() => Promise.resolve(INSIDE_TEAM));

    fireEvent.click(createButton());
    await act(async () => {});
    await advanceTime(CHECK_PAUSE_MS);

    await waitFor(() => expect(bannerText()).toBe(OUTSIDE_IT));
    await expectCreateAvailable(false);
    expect(screen.queryByTestId('create-submit-error')).toBeNull();
    expect(toastTexts()).toEqual([]);
  });

  test.each<{ outcome: string; recheck: Check }>([
    { outcome: 'fails', recheck: failedCheck },
    { outcome: 'reports a free location', recheck: () => Promise.resolve({ kind: 'free' }) },
  ])(
    'Create refused inside a brain shows a failure line and toast when checking again $outcome',
    async ({ recheck }) => {
      const dialog = await renderDialog();
      await typeCheckedName(dialog, 'Drafts');
      await expectCreateAvailable(true);

      dialog.createWith(refusedInside);
      const asked = dialog.checks.length;
      fireEvent.click(createButton());
      dialog.answerWith(recheck);
      await act(async () => {});
      await advanceTime(CHECK_PAUSE_MS);
      await waitFor(() => expect(dialog.checks.length).toBeGreaterThan(asked));
      await expectCreateAvailable(true);
      const form = within(screen.getByRole('dialog', { name: 'Create new brain' }));
      await waitFor(() => {
        expect(form.queryByRole('alert')?.textContent).toBe(REFUSED_INSIDE);
        expect(toastTexts()).toEqual([REFUSED_INSIDE]);
      });
    },
  );

  test('a focus recheck that finds an enclosing brain replaces the refusal line and toast with the banner', async () => {
    const dialog = await renderDialog({ pauseNoticeTimers: true });
    await typeCheckedName(dialog, 'Drafts');
    await expectCreateAvailable(true);
    dialog.createWith(refusedInside);
    dialog.answerWith(failedCheck);
    fireEvent.click(createButton());
    await act(async () => {});
    await advanceTime(CHECK_PAUSE_MS);

    const form = within(screen.getByRole('dialog', { name: 'Create new brain' }));
    await waitFor(() => {
      expect(form.queryByRole('alert')?.textContent).toBe(REFUSED_INSIDE);
      expect(toastTexts()).toEqual([REFUSED_INSIDE]);
    });

    dialog.answerWith(() => Promise.resolve(INSIDE_TEAM));
    await returnToWindow();

    await waitFor(() => expect(bannerText()).toBe(OUTSIDE_IT));
    await waitFor(() =>
      expect({
        line: form.queryByRole('alert')?.textContent,
        toasts: toastTexts(),
      }).toEqual({ line: undefined, toasts: [] }),
    );
  });
});

describe('the banner for a location inside a brain, as a person reaches it', () => {
  withAppStylesheet();

  test('Open is the next stop after Browse when tabbing', async ({ signal }) => {
    await renderDialog({ check: () => Promise.resolve(INSIDE_TEAM) });
    await expect.element(page.getByRole('textbox', { name: 'Brain name' })).toHaveFocus();
    await framesPassed(signal);
    await typeName('Drafts');
    const open = await screen.findByRole('button', { name: 'Open Team Wiki' });

    screen.getByTestId('create-browse').focus();
    await userEvent.keyboard('{Tab}');

    expect(document.activeElement).toBe(open);
  });

  test('right to left, the banner mirrors and the path stays left to right', async () => {
    document.documentElement.dir = 'rtl';
    onTestFinished(() => document.documentElement.removeAttribute('dir'));
    await renderDialog({ check: () => Promise.resolve(INSIDE_TEAM) });
    await typeName('Drafts');
    const banner = await screen.findByTestId('create-banner-nested');

    const icon = banner.querySelector('svg');
    const message = banner.querySelector('p');
    if (icon === null || message === null) throw new Error('the banner has no icon or message');
    expect(icon.getBoundingClientRect().left).toBeGreaterThan(message.getBoundingClientRect().left);
    const path = screen.getByTestId('create-target-caption').querySelector('code');
    if (path === null) throw new Error('the caption shows no path');
    expect(getComputedStyle(path).direction).toBe('ltr');
    expect(getComputedStyle(banner).direction).toBe('rtl');
  });
});
