import { screen } from '@testing-library/react';
import type { ReactNode } from 'react';
import { expect, test } from 'vitest';
import { userEvent } from 'vitest/browser';
import { CommentMentionInput } from '@/comments/CommentMentionInput';
import { PropertyInlineLinks } from '@/components/PropertyInlineLinks';
import { InboxRow } from '@/notifications/InboxRow';
import { inboxEntries } from '@/notifications/inbox-entries';
import { inboxRow, personCredit } from '@/notifications/notifications-api.test-helper';
import { emulateForcedColors } from '../../../tests/foundation/forced-colors.test-helper';
import { renderWithI18n } from '../../../tests/foundation/render-with-i18n.test-helper';
import { fillContrast, rgba } from '../../../tests/foundation/theme-contrast.test-helper';
import { Button } from './base-button';
import { CollapsibleCard, CollapsibleCardTrigger } from './base-collapsible';
import { Dialog, DialogContent, DialogTitle } from './base-dialog';
import {
  RadioGroup,
  RadioGroupItem,
  SegmentedRadioGroup,
  SegmentedRadioItem,
} from './base-radio-group';
import { Switch } from './base-switch';
import { Toggle } from './base-toggle';
import { CommandDialog, CommandInput } from './command';
import { expectFocusMark } from './focus-mark.test-helper';
import { Input } from './input';

const NOW = Date.now();

function AnInboxRow() {
  const [entry] = inboxEntries(
    inboxRow({
      subject: { kind: 'comment_thread', id: 'thread' },
      actors: [personCredit({ userId: 'user_alex', name: 'Alex' })],
    }),
  );
  if (entry === undefined) throw new Error('the row has no notification');
  return (
    <InboxRow
      entry={entry}
      entryKey="thread"
      now={NOW}
      target={{ kind: 'link', href: '#/roadmap.md' }}
      onMarkRead={() => {}}
    />
  );
}

interface FocusCase {
  readonly control: string;
  readonly show: ReactNode;
  readonly find: () => HTMLElement | Promise<HTMLElement>;
  readonly before?: () => Promise<void>;
  readonly reach?: () => Promise<void>;
}

const CASES: readonly FocusCase[] = [
  {
    control: 'a button',
    show: <Button>Save</Button>,
    find: () => screen.getByRole('button', { name: 'Save' }),
  },
  {
    control: 'the header of a card that opens',
    show: (
      <CollapsibleCard>
        <CollapsibleCardTrigger>Advanced</CollapsibleCardTrigger>
      </CollapsibleCard>
    ),
    find: () => screen.getByRole('button', { name: 'Advanced' }),
  },
  {
    control: 'an inbox row',
    show: <AnInboxRow />,
    find: () => screen.getByRole('link'),
  },
  {
    control: 'a link in a property',
    show: <PropertyInlineLinks text="See [the site](https://example.com)" />,
    find: () => screen.getByRole('link', { name: 'the site' }),
  },
  {
    control: 'a text field',
    show: <Input aria-label="Name" />,
    find: () => screen.getByRole('textbox', { name: 'Name' }),
  },
  {
    control: 'a comment field',
    show: (
      <CommentMentionInput
        value=""
        mentions={[]}
        onChange={() => {}}
        onSubmit={() => {}}
        ariaLabel="Comment"
        placeholder="Comment"
      />
    ),
    find: () => screen.findByRole('textbox', { name: 'Comment' }),
  },
  {
    control: 'the search field of the palette',
    show: (
      <CommandDialog
        open
        title="Search"
        description="Search files"
        label="Search files"
        query=""
        onQueryChange={() => {}}
        resetHighlightKey=""
      >
        <CommandInput />
      </CommandDialog>
    ),
    find: () => screen.findByRole('combobox', { name: 'Search files' }),
    before: () => userEvent.tab(),
    reach: () => userEvent.tab({ shift: true }),
  },
  {
    control: 'a dialog that takes focus itself',
    show: (
      <Dialog open>
        <DialogContent>
          <DialogTitle>Moving the brain</DialogTitle>
        </DialogContent>
      </Dialog>
    ),
    find: () => screen.findByRole('dialog', { name: 'Moving the brain' }),
    before: () => userEvent.tab(),
    reach: async () => screen.getByRole('dialog').focus(),
  },
];

test.for(CASES)(
  'in forced colors, keyboard focus outlines $control',
  async ({ show, find, before, reach = () => userEvent.tab() }) => {
    await emulateForcedColors('light');
    renderWithI18n(<div className="p-8">{show}</div>);
    const control = await find();
    await before?.();
    await expectFocusMark(control, reach);
  },
);

const fillOf = (element: Element) => rgba(getComputedStyle(element).backgroundColor);

test.for(['light', 'dark'] as const)(
  'in forced colors, a control shows which choice is on (%s)',
  async (scheme) => {
    await emulateForcedColors(scheme);
    renderWithI18n(
      <div>
        <Switch aria-label="Sync" checked />
        <RadioGroup aria-label="Plan" value="team">
          <RadioGroupItem aria-label="Team" value="team" />
        </RadioGroup>
        <SegmentedRadioGroup aria-label="Size" value="large">
          <SegmentedRadioItem value="large">Large</SegmentedRadioItem>
          <SegmentedRadioItem value="small">Small</SegmentedRadioItem>
        </SegmentedRadioGroup>
        <Toggle pressed>Wrap</Toggle>
        <Toggle variant="segmented" pressed>
          Split
        </Toggle>
      </div>,
    );
    const page = fillOf(document.body).slice(0, 3);
    const onMark = {
      switch: screen.getByRole('switch').firstElementChild,
      radio: screen.getByRole('radio', { name: 'Team' }).querySelector('span > span > span'),
      segment: screen.getByRole('radio', { name: 'Large' }),
      toggle: screen.getByRole('button', { name: 'Wrap' }),
      'segmented toggle': screen.getByRole('button', { name: 'Split' }),
    };
    for (const [control, mark] of Object.entries(onMark)) {
      if (mark === null) throw new Error(`the ${control} has no mark`);
      expect(fillContrast(fillOf(mark).slice(0, 3), page), control).toBeGreaterThanOrEqual(3);
    }
  },
);
