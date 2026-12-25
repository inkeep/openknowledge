import type { ThreadInfo } from '@inkeep/openknowledge-core/acp/thread-protocol';
import { render } from '@testing-library/react';
import type { ReactNode } from 'react';
import { expect, test, vi } from 'vitest';
import { page } from 'vitest/browser';
import { ChatThreadView } from './lazy-thread-view';

const chatViewCode = vi.hoisted(() =>
  Promise.withResolvers<{ readonly ThreadView: () => ReactNode }>(),
);
vi.mock('./ThreadView', () => chatViewCode.promise);

const chat: ThreadInfo = {
  threadId: 'opened-early',
  agent: { source: 'registry', id: 'acme-agent', name: 'Acme' },
  title: 'Opened early',
  status: 'ready',
  createdAt: 1,
  lastActivityAt: 1,
  lastSeq: -1,
};

test('a chat that opened before its view code arrived shows once the code arrives', async () => {
  render(<ChatThreadView info={chat} loading={<p role="status">Loading</p>} />);
  await expect.element(page.getByRole('status')).toBeVisible();

  chatViewCode.resolve({ ThreadView: () => <textarea aria-label="Message" /> });

  await expect.element(page.getByRole('textbox', { name: 'Message' })).toBeVisible();
  await expect.element(page.getByRole('status')).not.toBeInTheDocument();
});
