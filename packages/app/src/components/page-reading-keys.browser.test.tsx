import { render, screen } from '@testing-library/react';
import { expect, test } from 'vitest';
import { userEvent } from 'vitest/browser';
import { ScrollPreservingContainer } from './EditorActivityPool';

const lines = (what: string) =>
  Array.from({ length: 60 }, (_, line) => `${what} ${line}`).map((text) => (
    <p key={text}>{text}</p>
  ));

test('the first Home leaves the place that the page was returning to', async () => {
  render(
    <div style={{ height: 200 }}>
      <ScrollPreservingContainer
        isActive
        documentPath="journal.md"
        mode="wysiwyg"
        initialScrollTop={300}
        takesReadingKeys
      >
        {lines('Journal entry')}
      </ScrollPreservingContainer>
    </div>,
  );
  const journal = screen.getByRole('region', { name: 'journal.md' });
  await expect.poll(() => journal.scrollTop).toBe(300);

  await userEvent.keyboard('{Home}');
  await expect.poll(() => journal.scrollTop).toBe(0);
  await new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)));
  expect(journal.scrollTop).toBe(0);
});

test('Page Down stays with a list beside the page once one has pressed there', async () => {
  render(
    <>
      <div style={{ height: 200 }}>
        <ScrollPreservingContainer
          isActive
          documentPath="journal.md"
          mode="wysiwyg"
          takesReadingKeys
        >
          {lines('Journal entry')}
        </ScrollPreservingContainer>
      </div>
      <div data-testid="messages" style={{ height: 200, overflowY: 'auto' }}>
        {lines('Message')}
      </div>
    </>,
  );
  const journal = screen.getByRole('region', { name: 'journal.md' });
  const messages = screen.getByTestId('messages');

  await userEvent.click(screen.getByText('Message 2'));
  await userEvent.keyboard('{PageDown}');
  await expect.poll(() => messages.scrollTop).toBeGreaterThan(0);
  expect(journal.scrollTop).toBe(0);
});
