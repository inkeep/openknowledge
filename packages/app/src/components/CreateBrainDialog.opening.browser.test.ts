import { type BrainIdentity, parseDeviceBrainId } from '@inkeep/openknowledge-core/names';
import type {
  BrainCreateCheckAnswer,
  BrainCreateCheckRequest,
} from '@inkeep/openknowledge-core/shell-bridge';
import { expect, test } from 'vitest';
import { page, userEvent } from 'vitest/browser';
import type { OkDesktopBridge } from '@/lib/desktop-bridge-types';
import { openBrainWindow } from './brain-window.test-helper';

const PARENT = '/Users/ada/Documents';
const dialog = page.getByRole('dialog', { name: 'Create new brain' });
const nameField = dialog.getByRole('textbox', { name: 'Brain name' });

function deviceBrain(id: string): BrainIdentity {
  const brainId = parseDeviceBrainId(id);
  if (brainId === undefined) throw new Error(`${id} is not a brain id`);
  return { host: 'device', brainId };
}

async function openNewBrain(
  checkCreate: (
    request: BrainCreateCheckRequest,
  ) => BrainCreateCheckAnswer | Promise<BrainCreateCheckAnswer>,
  picks: string[] = [],
) {
  const bridge = {
    fs: { defaultProjectsRoot: async () => PARENT },
    dialog: { openFolder: async () => picks.shift() ?? null },
    project: { recordCreateNewBannerShown: async () => {} },
  } as unknown as Partial<OkDesktopBridge>;
  const opened = await openBrainWindow({
    viewport: { width: 1280, height: 800 },
    documents: ['note.md'],
    answers: { checkCreate },
    members: bridge,
  });
  const open = async () => {
    opened.sendMenuAction('new-project');
    await expect.element(dialog.getByTestId('create-location-display')).toHaveTextContent(PARENT);
  };
  await open();
  return { open };
}

async function cancel() {
  await dialog.getByRole('button', { name: 'Cancel' }).click();
  await expect.element(dialog).not.toBeInTheDocument();
}

test('New brain opens ready for a name to be typed, and opens empty again after Cancel', async () => {
  const { open } = await openNewBrain(() => ({ kind: 'free' }));
  const caption = dialog.getByTestId('create-target-caption');
  await expect.element(nameField).toHaveFocus();
  await userEvent.keyboard('Drafts');
  await expect.element(caption).toMatchTextContent(`${PARENT}/Drafts`);

  await cancel();
  await open();

  await expect.element(nameField).toHaveValue('');
  await expect.element(nameField).toHaveFocus();
  await expect.element(caption).toHaveTextContent('');
  await cancel();
});

test('choosing a location inside another brain keeps the notice in place while it is checked, then names the other brain', async () => {
  const atlasChecked = Promise.withResolvers<void>();
  let atlasAsked = false;
  const inside = (folder: string, id: string): BrainCreateCheckAnswer => ({
    kind: 'nested-project',
    brain: deviceBrain(id),
    folder,
  });
  await openNewBrain(
    async ({ parent }) => {
      if (!parent.startsWith('/brains/atlas'))
        return inside('/brains/team', '3f2504e0-4f89-41d3-9a0c-0305e82c3301');
      atlasAsked = true;
      await atlasChecked.promise;
      return inside('/brains/atlas', '5f3b2a1c-0d9e-4c8b-a7f6-1e2d3c4b5a69');
    },
    ['/brains/team/notes', '/brains/atlas/notes'],
  );
  const browse = dialog.getByRole('button', { name: 'Browse' });
  await nameField.fill('Drafts');
  await browse.click();
  const notice = dialog.getByTestId('create-banner-nested');
  await expect.element(notice).toMatchTextContent('This location is inside team.');
  const shown = notice.element();

  await browse.click();
  await expect.poll(() => atlasAsked).toBe(true);
  expect(notice.element()).toBe(shown);
  atlasChecked.resolve();

  await expect.element(notice).toMatchTextContent('This location is inside atlas.');
  await expect.element(notice).not.toMatchTextContent('team');
  expect(notice.element()).toBe(shown);
  await cancel();
});
