import type { User, WriterCredit } from '@inkeep/openknowledge-core/public-api/schemas';
import type { TimelineEntry } from '@inkeep/openknowledge-core/types/timeline';
import { cleanup, screen, within } from '@testing-library/react';
import { afterEach, beforeEach, expect, onTestFinished, test, vi } from 'vitest';
import { markPageAsCloudWeb } from '@/cloud-web/cloud-web-shell.test-helper';
import { TimelineContent } from '@/components/TimelinePanel';
import { setBrowserBrainId } from '@/lib/brain-capabilities';
import { queryClient } from '@/lib/data/query-client';
import {
  documentMetadataAnswer,
  listsDocumentVersions,
} from '@/test-utils/document-versions-fetch.test-helper';
import { publishListedDocuments } from '@/test-utils/listed-documents.test-helper';
import { renderWithI18n } from '../../tests/foundation/render-with-i18n.test-helper';

function person(userId: string, name: string): User {
  return { id: userId, name, image: null, email: `${userId}@example.com` };
}

const ALICE = person('usr_a', 'Alice Adams');
const NAMED_LIKE_AN_AGENT = person('usr_codex', 'codex');

function credit(createdBy: User | null, actorName: string | null = null): WriterCredit {
  return { createdBy, actor: actorName === null ? null : { name: actorName } };
}

function entry(
  version: string,
  contributors: TimelineEntry['contributors'],
  summaries: string[] = [],
): TimelineEntry {
  return {
    version,
    previousVersion: null,
    startedAt: '2026-11-04T09:58:12.000Z',
    endedAt: '2026-11-04T10:00:41.000Z',
    rename: null,
    contributors,
    summaries,
  };
}

async function rowsOf(...items: readonly TimelineEntry[]): Promise<HTMLElement[]> {
  vi.stubGlobal('fetch', async (input: RequestInfo | URL) => {
    const metadata = documentMetadataAnswer(input);
    if (metadata !== null) return metadata;
    return listsDocumentVersions(input)
      ? Response.json({ items, nextCursor: null })
      : new Response(null, { status: 404 });
  });
  renderWithI18n(<TimelineContent documentPath="notes.md" onScreen />);
  return screen.findAllByTestId('timeline-entry');
}

function contributorsOf(row: HTMLElement) {
  return within(row)
    .getAllByTestId('timeline-entry-contributor')
    .map((line) => {
      const icon = within(line).getByTestId('timeline-entry-contributor-icon').querySelector('svg');
      return {
        name: within(line).getByTestId('timeline-entry-contributor-name').textContent,
        icon:
          icon?.querySelector('title')?.textContent ??
          [...(icon?.classList ?? [])].find((name) => /^lucide-(?!icon$)/.test(name)),
      };
    });
}

beforeEach(() => {
  publishListedDocuments(['notes.md']);
});

afterEach(() => {
  cleanup();
  queryClient.clear();
  vi.unstubAllGlobals();
});

test('each contributor to a version gets a line of its own with its name and icon, two chats in one client and a person named like an agent included', async () => {
  const errors = vi.spyOn(console, 'error');
  const [shared, solo] = await rowsOf(
    entry('a', [
      credit(NAMED_LIKE_AN_AGENT),
      credit(ALICE, 'Claude'),
      credit(ALICE, 'Claude'),
      credit(ALICE, 'Codex'),
      credit(ALICE, 'Agent'),
      credit(null, 'OpenKnowledge'),
    ]),
    entry('b', [credit(ALICE)]),
  );

  expect(contributorsOf(shared)).toEqual([
    { name: 'codex', icon: 'lucide-user' },
    { name: 'Claude', icon: 'Claude icon' },
    { name: 'Claude', icon: 'Claude icon' },
    { name: 'Codex', icon: 'Codex icon' },
    { name: 'An agent', icon: 'lucide-sparkles' },
    { name: 'OpenKnowledge', icon: 'lucide-arrow-down-to-line' },
  ]);
  expect(contributorsOf(solo)).toEqual([{ name: 'Alice Adams', icon: 'lucide-user' }]);
  expect(within(solo).queryAllByRole('listitem')).toEqual([]);
  expect(errors.mock.calls.flat().join('\n')).not.toMatch(/same key/);
});

test('a row is read out as its time, its contributors and what they said, without its icons or its restore control', async () => {
  const [row] = await rowsOf(
    entry('a', [credit(NAMED_LIKE_AN_AGENT), credit(ALICE, 'Claude')], ['Fix typo']),
  );
  const time = row.querySelector('time')?.textContent ?? '';
  expect(time).not.toBe('');

  expect(within(row).getByTestId('timeline-entry-open')).toHaveAccessibleName(
    `${time} codex Claude Fix typo`,
  );
  expect(within(row).getAllByRole('listitem')).toHaveLength(1);
});

test('a change from the folder is an outside change beside the person, once each, for the eye and for a screen reader, and an unknown source is the person’s own', async () => {
  const fromFolder = { ...credit(ALICE), source: 'synced_folder' } as const;
  const fromFolderByNobody = { ...credit(null), source: 'synced_folder' } as const;
  const [alone, afterImport, afterTyping, withAgent, unrecorded, partlyRecorded, unknown] =
    await rowsOf(
      entry('a', [fromFolder]),
      entry('b', [fromFolder, credit(ALICE)]),
      entry('c', [credit(ALICE), fromFolder, credit(ALICE, 'Claude')]),
      entry('d', [fromFolder, credit(ALICE, 'Claude')]),
      entry('e', [fromFolderByNobody]),
      entry('f', [fromFolderByNobody, fromFolder]),
      entry('g', [{ ...credit(ALICE), source: 'later_source' as 'synced_folder' }]),
    );

  const outside = { name: 'Outside change', icon: 'lucide-hard-drive' };
  const alice = { name: 'Alice Adams', icon: 'lucide-user' };
  const claude = { name: 'Claude', icon: 'Claude icon' };
  expect(contributorsOf(alone)).toEqual([outside, alice]);
  expect(contributorsOf(afterImport)).toEqual([outside, alice]);
  expect(contributorsOf(afterTyping)).toEqual([alice, outside, claude]);
  expect(contributorsOf(withAgent)).toEqual([outside, alice, claude]);
  expect(contributorsOf(unrecorded)).toEqual([outside]);
  expect(contributorsOf(partlyRecorded)).toEqual([outside, alice]);
  expect(contributorsOf(unknown)).toEqual([alice]);
  expect(within(alone).getByTestId('timeline-entry-open')).toHaveAccessibleName(
    `${alone.querySelector('time')?.textContent} Outside change Alice Adams`,
  );
});

test('on a Cloud brain, an agent is named with the member it acted for', async () => {
  const cloudPage = markPageAsCloudWeb();
  setBrowserBrainId('11111111-2222-4333-8444-555555555555');
  publishListedDocuments(['notes.md']);
  onTestFinished(() => {
    cloudPage.remove();
    setBrowserBrainId(null);
  });
  const [row] = await rowsOf(entry('a', [credit(ALICE, 'Claude'), credit(ALICE, 'Agent')]));

  expect(contributorsOf(row).map(({ name }) => name)).toEqual([
    "Alice Adams's Claude",
    "Alice Adams's agent",
  ]);
});
