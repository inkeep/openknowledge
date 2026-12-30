import type { FrontmatterDelta, PropertyChange } from '@inkeep/openknowledge-core';
import { screen } from '@testing-library/react';
import { describe, expect, test } from 'vitest';
import { emulateComputerLocale } from '../../tests/foundation/computer-locale.test-helper';
import { renderWithI18n as render } from '../../tests/foundation/render-with-i18n.test-helper';
import { PropertyDiffBlock } from './PropertyDiffBlock';

function delta(changes: PropertyChange[]): FrontmatterDelta {
  return { changes, unparseable: null };
}

function rows(): HTMLElement[] {
  return screen.queryAllByTestId('property-diff-row');
}

describe('PropertyDiffBlock', () => {
  test('renders nothing when there are no changes', () => {
    const { container } = render(<PropertyDiffBlock delta={delta([])} />);
    expect(container.firstChild).toBeNull();
  });

  test('renders one row per change, keyed by property name', () => {
    render(
      <PropertyDiffBlock
        delta={delta([
          { key: 'status', kind: 'changed', before: 'draft', after: 'ready' },
          { key: 'reviewer', kind: 'added', after: 'shelby' },
          { key: 'due', kind: 'removed', before: '2026-08-01' },
        ])}
      />,
    );
    expect(rows()).toHaveLength(3);
    expect(rows().map((row) => row.getAttribute('data-key'))).toEqual([
      'status',
      'reviewer',
      'due',
    ]);
  });

  test('shows both sides of a changed scalar', () => {
    render(
      <PropertyDiffBlock
        delta={delta([{ key: 'status', kind: 'changed', before: 'draft', after: 'ready' }])}
      />,
    );
    expect(screen.getByText('draft')).toBeTruthy();
    expect(screen.getByText('ready')).toBeTruthy();
  });

  test('shows numbers with the decimal sign of the computer, and text as it stands', async () => {
    await emulateComputerLocale('de-DE');
    render(
      <PropertyDiffBlock
        delta={delta([
          { key: 'weight', kind: 'changed', before: 5.275, after: 72.125 },
          { key: 'version', kind: 'added', after: '1.5' },
        ])}
      />,
    );
    const values = screen.getAllByTestId('property-diff-value');
    expect(values.map((value) => value.textContent)).toEqual(['5,275', '72,125', '1.5']);
  });

  test('conveys change kind as text, not only as color', () => {
    render(
      <PropertyDiffBlock
        delta={delta([
          { key: 'reviewer', kind: 'added', after: 'shelby' },
          { key: 'due', kind: 'removed', before: '2026-08-01' },
          { key: 'status', kind: 'changed', before: 'draft', after: 'ready' },
        ])}
      />,
    );
    expect(screen.getByText('Added')).toBeTruthy();
    expect(screen.getByText('Removed')).toBeTruthy();
    expect(screen.getByText('Changed')).toBeTruthy();
  });

  test('marks every row as a change-stepper anchor', () => {
    const { container } = render(
      <PropertyDiffBlock
        delta={delta([
          { key: 'status', kind: 'changed', before: 'draft', after: 'ready' },
          { key: 'reviewer', kind: 'added', after: 'shelby' },
        ])}
      />,
    );
    expect(container.querySelectorAll('[data-property-change]')).toHaveLength(2);
  });

  test('renders a list value as its entries, not as [object Object]', () => {
    render(
      <PropertyDiffBlock
        delta={delta([{ key: 'tags', kind: 'added', after: ['alpha', 'beta'] }])}
      />,
    );
    expect(screen.getByText('alpha, beta')).toBeTruthy();
    expect(screen.queryByText(/\[object Object\]/)).toBeNull();
  });

  test('routes a nested object through the shared complex-value preview', () => {
    render(
      <PropertyDiffBlock
        delta={delta([
          {
            key: 'meta',
            kind: 'changed',
            before: { owner: 'shelby', tier: '1' },
            after: { owner: 'shelby', tier: '2' },
          },
        ])}
      />,
    );
    expect(rows()).toHaveLength(1);
    expect(screen.queryByText(/\[object Object\]/)).toBeNull();
    expect(screen.getByTestId('property-diff-change-pair')).toBeTruthy();
  });

  test('truncates a very long value but keeps the full text reachable', () => {
    const long = 'x'.repeat(500);
    render(<PropertyDiffBlock delta={delta([{ key: 'note', kind: 'added', after: long }])} />);
    const value = screen.getByTestId('property-diff-value');
    expect(value.textContent?.length).toBeLessThan(long.length);
    expect(value.getAttribute('title')).toBe(long);
  });

  test('summarizes changes past the render cap instead of listing all of them', () => {
    const many: PropertyChange[] = Array.from({ length: 60 }, (_, i) => ({
      key: `key${i}`,
      kind: 'added',
      after: String(i),
    }));
    render(<PropertyDiffBlock delta={delta(many)} />);
    expect(rows()).toHaveLength(50);
    expect(screen.getByText('10 more property changes not shown')).toBeTruthy();
  });

  test('wraps a long unbroken note instead of leaving its end out of reach', () => {
    const long = `---\nlink: a # ${'x'.repeat(500)}`;
    const { container } = render(
      <PropertyDiffBlock
        delta={{ ...delta([]), sourceOnly: { before: `${long}1\n---`, after: `${long}2\n---` } }}
      />,
    );
    const ends = screen.getAllByText(/^---/).map((region) => {
      const text = region.firstChild as Text;
      const at = text.data.lastIndexOf('x') + 1;
      const end = new Range();
      end.setStart(text, at);
      end.setEnd(text, at + 1);
      const shown = end.getBoundingClientRect();
      expect(shown.width).toBeGreaterThan(0);
      for (const box of [region.getBoundingClientRect(), container.getBoundingClientRect()]) {
        expect(shown.right).toBeLessThanOrEqual(box.right);
        expect(shown.bottom).toBeLessThanOrEqual(box.bottom);
      }
      return end.toString();
    });
    expect(ends).toEqual(['1', '2']);
  });

  test.each([
    { change: 'that could not be compared', after: 'status: [oops', region: 'unparseable' },
    { change: 'of a note', after: 'status: draft # signed off', region: 'sourceOnly' },
  ])('folded away, a change $change still says what it is and where it is', ({ after, region }) => {
    const regions = { before: '---\nstatus: draft\n---\n', after: `---\n${after}\n---\n` };
    const { container } = render(
      <PropertyDiffBlock
        delta={{ changes: [], unparseable: null, [region]: regions }}
        open={false}
      />,
    );
    expect(screen.queryByText(/status:/)).toBeNull();
    expect(screen.queryAllByText(/could not be compared/)).toHaveLength(
      region === 'unparseable' ? 1 : 0,
    );
    expect(container.querySelector('[data-property-change]')).toContainElement(
      screen.getByRole('button', { name: 'Properties' }),
    );
  });

  test('says so when the region could not be parsed, and shows both raw sides', () => {
    render(
      <PropertyDiffBlock
        delta={{
          changes: [],
          unparseable: { before: '---\nstatus: draft\n---\n', after: '---\nstatus: [oops\n---\n' },
        }}
      />,
    );
    expect(screen.getByTestId('property-diff-unparseable')).toBeTruthy();
    expect(screen.getByText(/could not be compared/)).toBeTruthy();
    expect(screen.getByText(/status: draft/)).toBeTruthy();
    expect(screen.getByText(/status: \[oops/)).toBeTruthy();
  });
});
