import type { Meta, StoryObj } from '@storybook/react-vite';
import { fn } from 'storybook/test';
import { Confirmation } from '@/components/confirmation/confirmation';
import { DeletionDialog } from './deletion-dialog';

const meta = {
  title: 'Settings kit/Deletion dialog',
  component: DeletionDialog,
  parameters: {
    docs: {
      description: {
        component:
          'Confirms deleting a brain or workspace by typing its name. Delete stays unavailable until the name matches; a failure stays inside the open dialog.',
      },
      story: { inline: false, iframeHeight: 420 },
    },
  },
  args: {
    name: 'Atwater Vineyards',
    description:
      "Everyone loses access, and its published pages come down. People who sync it to a folder keep their files. This can't be undone.",
    actionLabel: 'Delete brain',
    copyLabel: 'Copy brain name',
    pending: false,
    failure: null,
    onConfirm: fn(),
  },
  argTypes: { description: { control: false } },
  render: (args) => (
    <Confirmation open onOpenChange={fn()} pending={args.pending}>
      <DeletionDialog {...args} />
    </Confirmation>
  ),
} satisfies Meta<typeof DeletionDialog>;

export default meta;
type Story = StoryObj<typeof meta>;

export const Default: Story = {};

export const Deleting: Story = { args: { pending: true } };

export const Failed: Story = {
  args: { failure: "The brain couldn't be deleted. Try again." },
};
