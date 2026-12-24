import type { Meta, StoryObj } from '@storybook/react-vite';
import { fn } from 'storybook/test';
import { BrainIcon } from '@/components/icons/BrainIcon';
import { Skeleton } from '@/components/ui/skeleton';
import {
  SettingsActionGroup,
  SettingsActionRowSkeleton,
  SettingsRowLabel,
  SettingsRowTruncatedText,
} from './settings-action-row';
import { SettingsEmpty } from './settings-empty';
import {
  SettingsListFinder,
  SettingsListFinderResults,
  SettingsListFinderSearch,
  useSettingsListFinderMatch,
} from './settings-list-finder';
import { SettingsLinkRow, SettingsList } from './settings-list-row';
import { SettingsSectionLayout } from './settings-section-layout';

interface StoryBrain {
  readonly name: string;
  readonly alias: string;
  readonly role: string;
}

const BRAINS: readonly StoryBrain[] = [
  { name: 'Atwater Vineyards', alias: 'atwater-vineyards', role: 'Owner' },
  { name: 'Cellar log', alias: 'cellar-log', role: 'Editor' },
  { name: 'Tasting notes', alias: 'tasting-notes', role: 'Viewer' },
];

function BrainResults({ onOpen }: { readonly onOpen: (name: string) => void }) {
  const matches = useSettingsListFinderMatch();
  const shown = BRAINS.filter((brain) => matches(brain.name));
  return (
    <SettingsListFinderResults found={shown.length > 0} emptyLabel="No matching brains">
      <SettingsList label="Brains">
        {shown.map((brain) => (
          <SettingsLinkRow
            key={brain.alias}
            value={brain.role}
            render={
              <a // oxlint-disable-line jsx-a11y/anchor-has-content -- Base UI's render merges the row's children into this anchor.
                href={`/wine-notes/${brain.alias}/~/settings/general`}
                onClick={(event) => {
                  event.preventDefault();
                  onOpen(brain.name);
                }}
              />
            }
          >
            <SettingsRowLabel
              label={<SettingsRowTruncatedText>{brain.name}</SettingsRowTruncatedText>}
            />
          </SettingsLinkRow>
        ))}
      </SettingsList>
    </SettingsListFinderResults>
  );
}

function BrainList({ onOpen }: { readonly onOpen: (name: string) => void }) {
  return (
    <div className="max-w-xl">
      <SettingsSectionLayout entry="storage.byBrain" hideTitle>
        <SettingsListFinder>
          <SettingsListFinderSearch label="Find a brain" />
          <BrainResults onOpen={onOpen} />
        </SettingsListFinder>
      </SettingsSectionLayout>
    </div>
  );
}

const meta = {
  title: 'Settings kit/List',
  component: BrainList,
  subcomponents: {
    SettingsList,
    SettingsLinkRow,
    SettingsListFinder,
    SettingsListFinderSearch,
    SettingsListFinderResults,
  },
  parameters: {
    layout: 'padded',
    docs: {
      description: {
        component:
          'A list of things in a workspace, such as its brains, with a search box that filters it. Each row is a link with a chevron. When nothing matches, the list gives way to a message.',
      },
    },
  },
  args: { onOpen: fn() },
} satisfies Meta<typeof BrainList>;

export default meta;
type Story = StoryObj<typeof meta>;

export const Default: Story = {};

export const Empty: Story = {
  render: () => (
    <div className="max-w-xl">
      <SettingsEmpty
        icon={BrainIcon}
        title="No brains yet"
        description="Brains in this workspace show up here."
      />
    </div>
  ),
};

export const Loading: Story = {
  render: () => (
    <div aria-busy="true" className="flex max-w-xl flex-col gap-6">
      <Skeleton className="h-8 w-full" />
      <SettingsActionGroup>
        <SettingsActionRowSkeleton value="short" />
        <SettingsActionRowSkeleton value="short" />
        <SettingsActionRowSkeleton value="short" />
      </SettingsActionGroup>
    </div>
  ),
};
