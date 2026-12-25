import { cleanup, screen } from '@testing-library/react';
import { afterEach, expect, test, vi } from 'vitest';
import { renderWithI18n } from '../../tests/foundation/render-with-i18n.test-helper';
import { ConflictsSection } from './ConflictsSection';

vi.mock('@/hooks/use-conflicts', () => ({
  useConflicts: () => ({
    conflicts: [{ file: 'docs/notes.md', detectedAt: 't', documentPath: 'docs/notes.md' }],
    loading: false,
  }),
}));

afterEach(cleanup);

test('a conflicted file is as tall as the other rows on a touch screen, with its name in the middle', () => {
  expect(matchMedia('(pointer: coarse)').matches).toBe(true);
  renderWithI18n(<ConflictsSection />);

  const row = screen.getByTestId('conflicts-section-row').getBoundingClientRect();
  const name = screen.getByText('docs/notes.md').getBoundingClientRect();

  expect(row.height).toBeGreaterThanOrEqual(40);
  expect(Math.abs(name.top + name.height / 2 - (row.top + row.height / 2))).toBeLessThan(1);
});
