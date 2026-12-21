import type { Meta, StoryObj } from '@storybook/react-vite';
import { expect, fn, waitFor, within } from 'storybook/test';
import { z } from 'zod';
import { AttachmentPathExample } from '@/components/settings/AttachmentPathExample';
import {
  attachmentFolderProblemText,
  editedAttachmentFolderPathProblem,
  editedAttachmentPath,
} from '@/components/settings/attachment-placement';
import type { SettingsWriteFailure } from '@/lib/data/settings-write';
import { useCommittedText } from '@/lib/data/use-settings-write';
import { BRAIN_NAME_RULE, BRAIN_SLUG_RULE, brainNameIssue } from './brain-name';
import { SettingsActionGroup, SettingsReadOnlyRow } from './settings-action-row';
import {
  DETAILS_STORY_OUTCOMES,
  expectSavedNotice,
  type StoryOutcome,
  useStorySettings,
  withSettingsKit,
} from './settings-kit-story';
import { SettingsSectionLayout } from './settings-section-layout';
import { SettingsTextEditRow } from './settings-text-edit-row';
import { SettingsUrlValue } from './settings-url-value';

const SAVED = { name: 'Atwater Vineyards', alias: 'atwater-vineyards' };

const WORKSPACE = { name: 'Wine notes', alias: 'wine-notes' };

const HOST = 'app.openknowledge.com';

const URL_MAXIMUM = BRAIN_SLUG_RULE.maxLength;

const DETAILS_FAILURE_WORDS = {
  refused: "You don't have permission to change this brain's details.",
  hidden: 'This brain is unavailable. Reload the page.',
  unconfirmed: "Couldn't confirm the change. Check the brain's details before trying again.",
  failed: "Couldn't save the changes. Try again.",
};

const STORED_FOLDER = 'assets';

const FOLDER_MODE = 'content-root-folder';

const FOLDER_RULE = z.string().superRefine((folder, context) => {
  const problem = editedAttachmentFolderPathProblem(
    editedAttachmentPath(STORED_FOLDER, FOLDER_MODE, folder),
  );
  if (problem !== null)
    context.addIssue({ code: 'custom', message: attachmentFolderProblemText(problem) });
});

const FOLDER_FAILURE_WORDS = {
  refused: "You don't have permission to change these settings.",
  hidden: 'This brain is no longer available.',
  unconfirmed: "Couldn't confirm the change. Check the folder before trying again.",
  failed: "Couldn't save the changes. Try again.",
};

function aliasTaken(failure: SettingsWriteFailure): boolean {
  return failure.kind === 'declined' && failure.refusal.reason === 'alias_taken';
}

interface EditRowStoryProps {
  readonly outcome: StoryOutcome;
  readonly readOnly: boolean;
  readonly open: () => void;
}

async function expectFailureNotice(
  canvasElement: HTMLElement,
  title: string,
  description: string,
  timeout: number,
) {
  const preview = within(canvasElement.ownerDocument.body);
  await waitFor(
    () => {
      const tray = preview.getByRole('region', { name: 'Notifications' });
      const notice = within(tray).getByRole('dialog', { name: title });
      expect(within(notice).getByText(description)).toBeVisible();
    },
    { timeout },
  );
}

function BrainDetails({ outcome, readOnly, open }: EditRowStoryProps) {
  const { binding, read } = useStorySettings(SAVED, outcome);
  const name = useCommittedText(binding.write, binding.scope, 'name', read.name);
  const brainPath = `${WORKSPACE.alias}/${read.alias}`;
  return (
    <div className="max-w-xl">
      <SettingsSectionLayout entry="brainGeneral.details">
        <SettingsActionGroup>
          <SettingsTextEditRow
            entry="brainGeneral.name"
            value={name}
            editLabel="Edit name"
            readOnly={readOnly}
            binding={binding}
            location="Brain settings"
            open={open}
            rule={BRAIN_NAME_RULE}
            issueMessage={brainNameIssue}
            intent={(typed) => ({ name: typed })}
            confirmation={(shown) => `Name set to ${shown}`}
            failureWords={DETAILS_FAILURE_WORDS}
          />
          <SettingsTextEditRow
            entry="brainGeneral.url"
            value={read.alias}
            shownValue={<SettingsUrlValue path={brainPath} copyLabel="Copy brain URL" />}
            editLabel="Edit URL"
            readOnly={readOnly}
            binding={binding}
            location="Brain settings"
            open={open}
            rule={BRAIN_SLUG_RULE}
            issueMessage={() =>
              `Use lowercase letters and numbers, with single hyphens between them, up to ${URL_MAXIMUM} characters.`
            }
            intent={(typed) => ({ alias: typed })}
            confirmation={(typed) => `URL set to ${HOST}/${WORKSPACE.alias}/${typed}`}
            failureWords={DETAILS_FAILURE_WORDS}
            fieldDescription={`Lowercase letters, numbers and hyphens, up to ${URL_MAXIMUM} characters`}
            fieldFailure={(failure) =>
              aliasTaken(failure) ? `Another brain in ${WORKSPACE.name} uses this URL.` : null
            }
            prefix={`${HOST}/${WORKSPACE.alias}/`}
          />
          <SettingsReadOnlyRow entry="brainGeneral.mcpAddress">
            <SettingsUrlValue path="mcp" copyLabel="Copy MCP address" />
          </SettingsReadOnlyRow>
        </SettingsActionGroup>
      </SettingsSectionLayout>
    </div>
  );
}

function AttachmentFolder({ outcome, readOnly, open }: EditRowStoryProps) {
  const { binding, read } = useStorySettings({ folder: STORED_FOLDER }, outcome);
  const folder = useCommittedText(binding.write, binding.scope, 'folder', read.folder);
  return (
    <div className="max-w-xl">
      <SettingsSectionLayout entry="filesAndLinks.attachments">
        <SettingsActionGroup>
          <SettingsTextEditRow
            entry="filesAndLinks.attachmentFolder"
            value={folder}
            editLabel="Edit folder"
            kind="path"
            readOnly={readOnly}
            binding={binding}
            location="Brain settings"
            open={open}
            rule={FOLDER_RULE}
            issueMessage={(issue) => issue.message}
            intent={(folder) => ({ folder })}
            confirmation={(folder) => `Attachment folder set to ${folder}`}
            failureWords={FOLDER_FAILURE_WORDS}
            fieldExample={(typed) =>
              FOLDER_RULE.safeParse(typed).success ? (
                <AttachmentPathExample
                  path={editedAttachmentPath(STORED_FOLDER, FOLDER_MODE, typed)}
                />
              ) : null
            }
          />
        </SettingsActionGroup>
      </SettingsSectionLayout>
    </div>
  );
}

const meta = {
  title: 'Settings kit/Text edit row',
  component: BrainDetails,
  subcomponents: { SettingsTextEditRow, SettingsUrlValue },
  decorators: [withSettingsKit],
  parameters: {
    layout: 'padded',
    docs: {
      description: {
        component:
          'A text setting shown as its value with an edit button. The button opens a dialog with one field. A rule error stays on the field. Otherwise Save closes the dialog at once and the row shows the value being saved, while its edit button says it is saving and opens nothing until the save settles; if the save fails, the row goes back to the saved value, a notice names the setting, and the dialog opens on the refused text. A row the server can refuse on the field, like the URL, keeps its dialog open until the save settles and shows the refusal there. Pick what the story server does under Controls.',
      },
      story: { inline: false, iframeHeight: 420 },
    },
  },
  args: { outcome: 'saves', readOnly: false, open: fn() },
  argTypes: {
    outcome: { control: 'inline-radio', options: DETAILS_STORY_OUTCOMES },
    open: { control: false },
  },
} satisfies Meta<typeof BrainDetails>;

export default meta;
type Story = StoryObj<typeof meta>;

export const Default: Story = {};

export const Renames: Story = {
  play: async ({ canvas, canvasElement, userEvent }) => {
    await userEvent.click(canvas.getByRole('button', { name: 'Edit name' }));
    const page = within(canvasElement.ownerDocument.body);
    const dialog = within(await page.findByRole('dialog'));
    const field = dialog.getByRole('textbox', { name: 'Name' });
    await userEvent.clear(field);
    await userEvent.type(field, 'Cellar notes');
    await userEvent.click(dialog.getByRole('button', { name: 'Save' }));
    await expectSavedNotice(canvasElement, 'Name set to Cellar notes');
  },
};

export const NotSaved: Story = {
  args: { outcome: 'fails' },
  play: async ({ canvas, canvasElement, userEvent }) => {
    await userEvent.click(canvas.getByRole('button', { name: 'Edit name' }));
    const page = within(canvasElement.ownerDocument.body);
    const dialog = within(await page.findByRole('dialog'));
    const field = dialog.getByRole('textbox', { name: 'Name' });
    await userEvent.clear(field);
    await userEvent.type(field, 'Cellar notes');
    await userEvent.click(dialog.getByRole('button', { name: 'Save' }));
    await expectFailureNotice(
      canvasElement,
      'Not saved',
      "Name: Couldn't save the changes. Try again.",
      4000,
    );
  },
};

export const NoAnswer: Story = {
  args: { outcome: 'never answers' },
  play: async ({ canvas, canvasElement, userEvent }) => {
    await userEvent.click(canvas.getByRole('button', { name: 'Edit name' }));
    const page = within(canvasElement.ownerDocument.body);
    const dialog = within(await page.findByRole('dialog'));
    const field = dialog.getByRole('textbox', { name: 'Name' });
    await userEvent.clear(field);
    await userEvent.type(field, 'Cellar notes');
    await userEvent.click(dialog.getByRole('button', { name: 'Save' }));
    await expectFailureNotice(
      canvasElement,
      'There was a problem',
      "Name: Couldn't confirm the change. Check the brain's details before trying again.",
      6000,
    );
  },
};

export const UrlTaken: Story = {
  args: { outcome: 'declines' },
  play: async ({ canvas, canvasElement, userEvent }) => {
    await userEvent.click(canvas.getByRole('button', { name: 'Edit URL' }));
    const page = within(canvasElement.ownerDocument.body);
    const dialog = within(await page.findByRole('dialog'));
    const field = dialog.getByRole('textbox', { name: /^URL/ });
    await userEvent.clear(field);
    await userEvent.type(field, 'cellar-log');
    await userEvent.click(dialog.getByRole('button', { name: 'Save' }));
    await expect(
      await dialog.findByText('Another brain in Wine notes uses this URL.', {}, { timeout: 4000 }),
    ).toBeVisible();
  },
};

export const RuleFailed: Story = {
  play: async ({ canvas, canvasElement, userEvent }) => {
    await userEvent.click(canvas.getByRole('button', { name: 'Edit name' }));
    const page = within(canvasElement.ownerDocument.body);
    const dialog = within(await page.findByRole('dialog'));
    await userEvent.clear(dialog.getByRole('textbox', { name: 'Name' }));
    await userEvent.click(dialog.getByRole('button', { name: 'Save' }));
    await expect(await dialog.findByText('Enter a brain name.')).toBeVisible();
  },
};

export const ReadOnly: Story = { args: { readOnly: true } };

export const PathValue: Story = {
  render: (args) => <AttachmentFolder {...args} />,
};
