import { screen, within } from '@testing-library/react';
import { afterEach, expect, test, vi } from 'vitest';
import { routeHref } from '@/lib/app-route';
import { hashFromAssetPath, hashFromFolderPath } from '@/lib/doc-hash';
import { echoThread, mountThread, resetThreadView } from './thread-view-socket.test-helper';

vi.mock('@/editor/DocumentContext', () => ({
  useDocumentContext: () => ({ systemProvider: null, activePath: null }),
  useOptionalDocumentContext: () => ({ systemProvider: null, activePath: null }),
}));

afterEach(resetThreadView);

test('a sent message links the files and folders it mentions, as the composer showed them', async () => {
  mountThread(echoThread({}), [
    {
      kind: 'user_message',
      content: 'Make a skill from @file3.assets/giraffe.png and @handbook, not @other.png.',
      attachments: [
        { kind: 'project-file', path: 'file3.assets/giraffe.png', name: 'giraffe.png' },
        { kind: 'folder', path: 'handbook', name: 'handbook' },
      ],
      ts: 1,
    },
  ]);
  const message = await screen.findByTestId('agent-thread-user-message');

  expect(within(message).getByRole('link', { name: '@file3.assets/giraffe.png' })).toHaveAttribute(
    'href',
    routeHref(hashFromAssetPath('file3.assets/giraffe.png')),
  );
  expect(within(message).getByRole('link', { name: '@handbook' })).toHaveAttribute(
    'href',
    routeHref(hashFromFolderPath('handbook')),
  );
  expect(within(message).queryByRole('link', { name: '@other.png' })).toBeNull();
});

test('a sent message shows the page that was open as the current page, not as a mention', async () => {
  mountThread(echoThread({}), [
    {
      kind: 'user_message',
      content: "What's on this page?",
      attachments: [{ kind: 'project-file', path: 'notes/index.md', name: 'index', open: true }],
      ts: 1,
    },
  ]);
  const message = await screen.findByTestId('agent-thread-user-message');

  expect(within(message).getByText('index · Current page')).toBeInTheDocument();
  expect(within(message).queryByText('@index')).toBeNull();
});
