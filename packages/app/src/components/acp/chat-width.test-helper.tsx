import type { ThreadEvent } from '@inkeep/openknowledge-core/acp/thread-protocol';
import { I18nProvider } from '@lingui/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { render, screen } from '@testing-library/react';
import { expect, vi } from 'vitest';
import { userEvent } from 'vitest/browser';
import { getAgentThreadClient } from '@/lib/acp/thread-client';
import { i18n } from '@/lib/i18n';
import { ChatWidthMenu } from './ChatWidthMenu';
import { saveChatWidth } from './chat-width';
import { ThreadView } from './ThreadView';
import { connectThreads, echoThread, resetThreadView } from './thread-view-socket.test-helper';

export const CHAT_WIDTH_KEY = 'ok-acp-chat-width-v1';

export const ONE_MESSAGE: ThreadEvent[] = [
  { kind: 'user_message', content: 'Update the notes', ts: 1 },
];

let query: QueryClient | null = null;

export function resetChatWidthPane(): void {
  resetThreadView();
  query?.clear();
  query = null;
  saveChatWidth('wide');
  localStorage.removeItem(CHAT_WIDTH_KEY);
  vi.restoreAllMocks();
}

export function mountChatPane(paneWidth: number, events: ThreadEvent[] = ONE_MESSAGE): () => void {
  const info = echoThread({ lastSeq: 0 });
  connectThreads([info]);
  getAgentThreadClient().receiveServerFrame(
    JSON.stringify({ op: 'events', threadId: info.threadId, fromSeq: 0, events }),
  );
  query = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const tree = () => (
    <I18nProvider i18n={i18n}>
      <QueryClientProvider client={query ?? new QueryClient()}>
        <ChatWidthMenu />
        <section
          aria-label="Pane"
          className="flex flex-col"
          style={{ width: `${paneWidth}px`, height: '30rem' }}
        >
          <ThreadView info={info} />
        </section>
      </QueryClientProvider>
    </I18nProvider>
  );
  const view = render(tree());
  return () => {
    view.unmount();
    render(tree());
  };
}

export function box(element: Element): { left: number; width: number } {
  const pane = screen.getByRole('region', { name: 'Pane' }).getBoundingClientRect();
  const rect = element.getBoundingClientRect();
  return { left: Math.round(rect.left - pane.left), width: Math.round(rect.width) };
}

export function transcriptColumn(): Element {
  const transcript = screen.getByTestId('agent-thread-transcript');
  const column = transcript.firstElementChild;
  if (column === null) throw new Error('the transcript has no content');
  return column;
}

export function composer(): Element {
  return screen.getByTestId('agent-thread-composer-region');
}

export async function pickWidth(name: string): Promise<void> {
  await userEvent.click(screen.getByTestId('agent-thread-width-menu'));
  await userEvent.click(await screen.findByRole('menuitemradio', { name }));
  await expect.poll(() => screen.queryByRole('menu')).toBeNull();
}
