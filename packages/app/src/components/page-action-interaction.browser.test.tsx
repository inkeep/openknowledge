import { render, screen } from '@testing-library/react';
import { expect, test } from 'vitest';
import {
  PageActionPopupContext,
  usePageActionLayout,
  usePageActionPopup,
} from './page-action-interaction';

function Dialog({ open }: { open: boolean }) {
  usePageActionPopup(open);
  return null;
}

function Workspace({ panel, dialogOpen }: { panel: string | null; dialogOpen: boolean }) {
  const { begin, held } = usePageActionLayout(panel, panel !== null);
  return (
    <PageActionPopupContext value={() => begin('pane')}>
      <Dialog open={dialogOpen} />
      <output>{held && `holds ${held.panel ?? 'no panel'}`}</output>
    </PageActionPopupContext>
  );
}

test('a dialog that opens together with another page holds the layout of that page', () => {
  const { rerender } = render(<Workspace panel={null} dialogOpen={false} />);
  rerender(<Workspace panel="Outline" dialogOpen />);
  expect(screen.getByRole('status')).toHaveTextContent('holds Outline');
});
