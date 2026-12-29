import { describe, expect, test } from 'vitest';

import { buildGraphLabelDescriptors, pickGraphLabelText } from './graph-label-utils';
import type { GraphNode } from './graph-view-utils';

function page(id: string, label: string): GraphNode {
  return { kind: 'doc', linkKind: 'document', id, label, documentPath: id, anchor: null };
}

describe('graph label clamp helpers', () => {
  test('keeps the full cleaned label when it fits', () => {
    const descriptors = buildGraphLabelDescriptors([
      page('docs/meeting-notes', 'Meeting Notes (draft)'),
    ]);

    const label = pickGraphLabelText(
      descriptors.get('docs/meeting-notes'),
      40,
      (text) => text.length,
    );

    expect(label).toBe('Meeting Notes');
  });

  test.each([
    { width: 60, label: 'Research Summary: Database comparison for offline sync' },
    { width: 40, label: '… Database comparison for offline sync' },
    { width: 32, label: '… Database comparison … sync' },
    { width: 18, label: '… Database … sync' },
  ])(
    'at a width of $width prefers the topic to a clamped generic prefix, and says that the beginning is missing',
    ({ width, label }) => {
      const descriptors = buildGraphLabelDescriptors([
        page('docs/db-sync', 'Research Summary: Database comparison for offline sync'),
      ]);

      expect(
        pickGraphLabelText(descriptors.get('docs/db-sync'), width, (text) => text.length),
      ).toBe(label);
    },
  );

  test.each([
    { topic: 'Configuration', label: '… Conf…' },
    { topic: 'abc𠮷de', label: '… abc…' },
    { topic: 'cafe\u0301s', label: '… caf…' },
  ])(
    'keeps the beginning of the one-word topic $topic, in whole characters',
    ({ topic, label }) => {
      const descriptors = buildGraphLabelDescriptors([page('docs/topic', `Notes: ${topic}`)]);

      expect(pickGraphLabelText(descriptors.get('docs/topic'), 7, (text) => text.length)).toBe(
        label,
      );
    },
  );

  test('falls back to compressed path labels for path-like titles', () => {
    const descriptors = buildGraphLabelDescriptors([
      page('notes/2026/architecture/review', 'notes/2026/architecture/review'),
    ]);

    const label = pickGraphLabelText(
      descriptors.get('notes/2026/architecture/review'),
      28,
      (text) => text.length,
    );

    expect(label).toBe('architecture / review');
  });

  test('falls back to word-boundary end-truncation when no candidate with full topic fits', () => {
    const descriptors = buildGraphLabelDescriptors([
      page('docs/guide', 'Installation and configuration guide'),
    ]);

    const label = pickGraphLabelText(descriptors.get('docs/guide'), 16, (text) => text.length);

    expect(label).toBe('Installation…');
  });

  test('uses word-boundary middle-clamp when symmetric word boundaries fit (tier 1)', () => {
    const descriptors = buildGraphLabelDescriptors([page('docs/sym', 'abc xyz xyz abc')]);

    const label = pickGraphLabelText(descriptors.get('docs/sym'), 7, (text) => text.length);

    expect(label).toBe('abc…abc');
  });

  test('falls back to character end-truncation when no word boundary exists (tier 3)', () => {
    const descriptors = buildGraphLabelDescriptors([page('docs/long', 'aaaaaa')]);

    const label = pickGraphLabelText(descriptors.get('docs/long'), 3, (text) => text.length);

    expect(label).toBe('aa…');
  });
});
