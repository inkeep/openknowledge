import type { Meta, StoryObj } from '@storybook/react-vite';
import { useEffect, useEffectEvent } from 'react';
import { UpdateBlob } from '@/components/UpdateBlob';
import { type Notice, showQuietFailure, toast } from '@/lib/toast';
import { Button } from './base-button';
import { BaseToaster } from './base-toast';

const stays = { kind: 'until-closed' } as const;

const LONG_DESCRIPTION =
  'The folder on this computer has files the brain does not. Choose which copy to keep before syncing starts again, or the next change here waits until you do.';

function showEach(notices: readonly Notice[]) {
  for (const notice of notices) toast.show({ lifetime: stays, ...notice });
}

function Toasts({ show }: { readonly show: () => void }) {
  const start = useEffectEvent(show);
  useEffect(() => {
    start();
    return () => toast.clearAll();
  }, []);
  return (
    <>
      <Button
        variant="outline"
        onClick={() => {
          toast.clearAll();
          show();
        }}
      >
        Show again
      </Button>
      <BaseToaster />
    </>
  );
}

const meta = {
  title: 'Base UI/Toast',
  component: Toasts,
  tags: ['!autodocs'],
  argTypes: { show: { control: false } },
} satisfies Meta<typeof Toasts>;

export default meta;
type Story = StoryObj<typeof meta>;

export const Tones: Story = {
  args: {
    show: () =>
      showEach([
        { title: 'Link copied' },
        { title: 'Word wrap turned off', tone: 'success' },
        { title: 'Syncing 12 files', tone: 'info' },
        { title: 'Storage is almost full', tone: 'warning' },
        { title: "Couldn't rename the page", tone: 'error' },
      ]),
  },
};

export const LongText: Story = {
  args: {
    show: () =>
      showEach([
        { title: 'Folder sync is paused', description: LONG_DESCRIPTION, tone: 'warning' },
      ]),
  },
};

export const Actions: Story = {
  args: {
    show: () =>
      showEach([
        {
          title: "Couldn't rename the page",
          description: 'The service is busy. Try again shortly.',
          tone: 'error',
          actions: {
            main: { kind: 'retry', onSelect: () => {}, completion: 'keep' },
            others: [
              {
                key: 'open',
                kind: 'page',
                label: 'Open page',
                onSelect: () => {},
                completion: 'keep',
              },
            ],
          },
        },
      ]),
  },
};

export const QuietFailure: Story = {
  args: { show: () => void showQuietFailure({ title: "Couldn't load the preview" }) },
};

export const WithMascot: Story = {
  args: {
    show: () =>
      showEach([
        {
          title: 'OpenKnowledge is up to date',
          tone: 'success',
          leading: { mascot: <UpdateBlob mood="done" size={28} bounds="body-and-sides" /> },
        },
      ]),
  },
};

export const RepeatedFailure: Story = {
  args: {
    show: () => {
      for (const page of ['planning.md', 'budget.md', 'roadmap.md'])
        toast.show({
          title: `Couldn't save ${page}`,
          tone: 'error',
          lifetime: stays,
          group: { kind: 'story-save', summary: (count) => `Couldn't save ${count} pages` },
        });
    },
  },
};
