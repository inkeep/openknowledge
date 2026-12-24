import type { Meta, StoryObj } from '@storybook/react-vite';
import { useState } from 'react';
import { z } from 'zod';
import { AttachmentPathExample } from '@/components/settings/AttachmentPathExample';
import type { SettingsWriteState } from '@/lib/data/use-settings-write';
import { BRAIN_NAME_RULE, BRAIN_SLUG_RULE, brainNameIssue } from './brain-name';
import { SettingsActionGroup } from './settings-action-row';
import { SettingsSectionLayout } from './settings-section-layout';
import { SettingsTextEditRowBody } from './settings-text-edit-row';
import { SettingsUrlValue } from './settings-url-value';

const SAVED = { name: 'Atwater Vineyards', alias: 'atwater-vineyards', folder: 'assets' };

type Details = typeof SAVED;

const FAILURE_WORDS = {
  refused: "You don't have permission to change this brain's details.",
  hidden: 'This brain is unavailable. Reload the page.',
  unconfirmed: "Couldn't confirm the change. Check the brain's details before trying again.",
  failed: "Couldn't save the changes. Try again.",
};

function BrainDetails({
  editing: startsEditing,
  fails,
  savePending,
  readOnly,
}: {
  readonly editing: keyof Details | null;
  readonly fails: boolean;
  readonly savePending: boolean;
  readonly readOnly: boolean;
}) {
  const [details, setDetails] = useState(SAVED);
  const [editing, setEditing] = useState(startsEditing);
  const write: SettingsWriteState<Partial<Details>, void> = {
    status: fails ? 'not-saved' : 'idle',
    failure: undefined,
    saving: false,
    showFailureInPlace: () => {},
    commit: (change, handlers) => {
      if (fails) return true;
      setDetails({ ...details, ...change });
      handlers?.onSaved?.();
      return true;
    },
  };
  const row = (field: keyof Details) => ({
    value: details[field],
    write,
    savePending,
    readOnly,
    editing: editing === field,
    onEditingChange: (open: boolean) => setEditing(open ? field : null),
    intent: (typed: string) => ({ [field]: typed }),
    confirmation: (typed: string) => typed,
    failureWords: FAILURE_WORDS,
  });
  return (
    <div className="max-w-xl">
      <SettingsSectionLayout entry="brainGeneral.details">
        <SettingsActionGroup>
          <SettingsTextEditRowBody
            {...row('name')}
            entry="brainGeneral.name"
            editLabel="Edit name"
            rule={BRAIN_NAME_RULE}
            issueMessage={brainNameIssue}
          />
          <SettingsTextEditRowBody
            {...row('alias')}
            entry="brainGeneral.url"
            editLabel="Edit URL"
            shownValue={
              <SettingsUrlValue path={`wine-notes/${details.alias}`} copyLabel="Copy brain URL" />
            }
            prefix="app.openknowledge.com/wine-notes/"
            rule={BRAIN_SLUG_RULE}
            issueMessage={() =>
              'Use lowercase letters and numbers, with single hyphens between them.'
            }
            fieldDescription="Lowercase letters, numbers and hyphens"
          />
          <SettingsTextEditRowBody
            {...row('folder')}
            entry="filesAndLinks.attachmentFolder"
            editLabel="Edit folder"
            kind="path"
            rule={z.string().min(1)}
            issueMessage={() => 'Enter a folder.'}
            fieldExample={(typed) => <AttachmentPathExample path={typed} />}
          />
        </SettingsActionGroup>
      </SettingsSectionLayout>
    </div>
  );
}

const meta = {
  title: 'Settings kit/Text edit row',
  component: BrainDetails,
  subcomponents: { SettingsTextEditRowBody, SettingsUrlValue },
  parameters: { layout: 'padded', docs: { story: { inline: false, iframeHeight: 420 } } },
  args: { editing: null, fails: false, savePending: false, readOnly: false },
  argTypes: { editing: { control: false } },
} satisfies Meta<typeof BrainDetails>;

export default meta;
type Story = StoryObj<typeof meta>;

export const Default: Story = {};

export const EditingName: Story = { args: { editing: 'name' } };

export const EditingUrl: Story = { args: { editing: 'alias' } };

export const EditingFolder: Story = { args: { editing: 'folder' } };

export const FailsOnSave: Story = { args: { editing: 'name', fails: true } };

export const Saving: Story = { args: { savePending: true } };

export const ReadOnly: Story = { args: { readOnly: true } };
