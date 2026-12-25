import type { ThreadEvent } from '@inkeep/openknowledge-core/acp/thread-protocol';
import { screen, within } from '@testing-library/react';
import type { ReactNode } from 'react';
import { afterEach, expect, test, vi } from 'vitest';
import { installDesktop, uninstallDesktop } from '@/components/CloudFolderBadge.test-helper';
import { PageListProvider, usePageList } from '@/components/PageListContext';
import { listBrainEntries } from '@/lib/brain-listing';
import { switchBrainScope } from '@/lib/brain-scope';
import { listedEntriesOf } from '@/lib/listed-entry';
import { documentItem } from '@/test-utils/file-items.test-helper';
import { echoThread, mountThread, resetThreadView } from './thread-view-socket.test-helper';

vi.mock('@/lib/brain-listing', () => ({ listBrainEntries: vi.fn() }));

const brainPath = '/team/handbook';
const address = 'https://handbook.example/team/handbook/~/Guide/Day%20One';

function ListedThread({ children }: { children: ReactNode }) {
  const listing = usePageList();
  if (listing.error !== null) throw new Error(listing.error);
  return listing.listed && !listing.loading && listing.pages.has('Guide/Day One.md')
    ? children
    : null;
}

async function reply(shown: 'local' | 'cloud' = 'cloud') {
  switchBrainScope({ brainPath: shown === 'cloud' ? brainPath : null });
  installDesktop(null, { shown });
  vi.mocked(listBrainEntries).mockResolvedValue({
    entries: listedEntriesOf([
      documentItem('Guide/Day One.md'),
      documentItem('Guide/Examples.mdx'),
      documentItem('Guide/Agenda.md'),
      documentItem('Archive/Agenda.md'),
    ]),
  });
  const text = [
    '[Day One](Guide/Day%20One.md)',
    '[Examples](Guide/Examples.mdx)',
    '[Wrong extension](Guide/Examples.md)',
    '[Missing](Guide/Missing.md)',
    '[Agenda](Agenda.md)',
    '[Nested examples](Examples.mdx)',
    '`Guide/Day One.md`',
    `[Exact address](${address})`,
    `[Suffixed address](${address}.md)`,
  ].join('\n\n');
  const events: ThreadEvent[] = [
    { kind: 'user_message', content: 'Link to the pages.', ts: 1 },
    { kind: 'turn_started', ts: 2 },
    {
      kind: 'session_update',
      update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text } },
      ts: 3,
    },
    { kind: 'turn_ended', stopReason: 'end_turn', ts: 4 },
  ];
  mountThread(echoThread({ lastSeq: events.length - 1 }), events, true, (tree) => (
    <PageListProvider>
      <ListedThread>{tree}</ListedThread>
    </PageListProvider>
  ));
  const message = within(await screen.findByTestId('agent-thread-agent-message'));
  await message.findByRole('link', { name: 'Exact address' });
  return message;
}

afterEach(() => {
  resetThreadView();
  uninstallDesktop();
});

test('a folderless Cloud reply links the pages it names, keeps full addresses, and leaves other filenames as text', async () => {
  const message = await reply();
  const hrefOf = (name: string) => message.getByRole('link', { name }).getAttribute('href');
  expect(hrefOf('Day One')).toBe('/team/handbook/~/Guide/Day%20One.md');
  expect(hrefOf('Examples')).toBe('/team/handbook/~/Guide/Examples.mdx');
  expect(hrefOf('Exact address')).toBe(address);
  expect(hrefOf('Suffixed address')).toBe(`${address}.md`);
  for (const label of ['Wrong extension', 'Missing', 'Agenda', 'Nested examples']) {
    const reference = message.getByText(new RegExp(label));
    expect(reference, label).toBeVisible();
    expect(reference.closest('a, [role="link"]'), label).toBeNull();
  }
});

test('a local reply links a listed Markdown filename to its page', async () => {
  const message = await reply('local');
  expect(message.queryByRole('link', { name: 'Day One' })?.getAttribute('href')).toBe(
    '#/Guide/Day%20One.md',
  );
  expect(
    (await message.findByRole('link', { name: 'Guide/Day One.md' })).getAttribute('href'),
  ).toBe('#/Guide/Day%20One.md');
});
