import type { HocuspocusProvider } from '@hocuspocus/provider';
import { act, cleanup, screen } from '@testing-library/react';
import type { ReactNode } from 'react';
import { afterEach, expect, onTestFinished, test, vi } from 'vitest';
import { userEvent } from 'vitest/browser';
import * as Y from 'yjs';
import { Button } from '@/components/ui/base-button';
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuTrigger,
} from '@/components/ui/base-dropdown-menu';
import { BRAIN_OPEN, setBrainOpenState } from '@/lib/brain-open-store';
import { presentPendingBrain } from '@/lib/pending-brain-presentation';
import { renderWithI18n } from '../../tests/foundation/render-with-i18n.test-helper';
import { applyTheme, THEME_CASES } from '../../tests/foundation/theme-cases.test-helper';
import {
  settleAnimations,
  textMeasurement,
} from '../../tests/foundation/theme-contrast.test-helper';

vi.mock('@/hooks/use-mention-name', () => ({ useMentionName: () => () => 'Jane Doe' }));

const { AddPropertiesButton } = await import('./AddPropertiesButton');
const { DocumentExport } = await import('./publish/PageExportActions');

afterEach(() => {
  cleanup();
  act(() => {
    presentPendingBrain(null);
    setBrainOpenState(BRAIN_OPEN);
  });
});

function inMenu(children: ReactNode) {
  return (
    <DropdownMenu>
      <DropdownMenuTrigger render={<Button>More</Button>} />
      <DropdownMenuContent>{children}</DropdownMenuContent>
    </DropdownMenu>
  );
}

const HELD_ITEMS = [
  {
    name: 'Copy as Markdown',
    reason: 'Available when setup finishes.',
    hold: () => presentPendingBrain('brain-being-set-up'),
    menu: (
      <DocumentExport
        documentPath="launch-plan"
        provider={{ document: new Y.Doc() } as unknown as HocuspocusProvider}
        printable={false}
      />
    ),
    open: async () => {
      await userEvent.click(screen.getByRole('button', { name: 'Copy page' }));
    },
  },
  {
    name: 'Add properties',
    reason: 'Finishing opening. You can edit in a few seconds.',
    hold: () => setBrainOpenState({ phase: 'checking', done: 1, total: 10 }),
    menu: inMenu(<AddPropertiesButton menu onAddProperty={() => {}} />),
    open: async () => {
      await userEvent.click(screen.getByRole('button', { name: 'More' }));
    },
  },
] as const;

test.each(HELD_ITEMS)(
  'the held $name menu item keeps its reason readable in every color theme',
  async ({ name, reason, hold, menu, open }) => {
    act(hold);
    renderWithI18n(menu);
    await open();
    await screen.findByRole('menuitem', { name });
    onTestFinished(() => {
      delete document.documentElement.dataset.colorTheme;
      document.documentElement.classList.remove('dark');
    });
    for (const theme of THEME_CASES) {
      applyTheme(theme);
      await settleAnimations();
      expect
        .soft(textMeasurement(screen.getByText(reason)).ratio, `${theme.id} ${theme.kind}`)
        .toBeGreaterThanOrEqual(4.5);
    }
  },
);
