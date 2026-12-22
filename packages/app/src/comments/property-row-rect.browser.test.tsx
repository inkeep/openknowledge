import { render, screen } from '@testing-library/react';
import { describe, expect, test } from 'vitest';
import { findPropertyRow, propertyRowRect } from './property-row-rect';

function Rows({ keys, hiddenKey }: { keys: readonly string[]; hiddenKey?: string }) {
  return (
    <>
      {keys.map((key, index) => (
        <div
          key={key}
          data-testid="property-row"
          data-key={key}
          hidden={key === hiddenKey}
          style={{ position: 'fixed', top: (index + 1) * 50, width: 300, height: 24 }}
        />
      ))}
    </>
  );
}

describe('locating a property row', () => {
  test('finds the row for its key', () => {
    render(<Rows keys={['title', 'tags']} />);
    expect(findPropertyRow('tags')).toBe(screen.getAllByTestId('property-row')[1]);
    expect(propertyRowRect('tags')).toMatchObject({ top: 100, height: 24, width: 300 });
  });

  test('a key with no row has no position', () => {
    render(<Rows keys={['tags']} />);
    expect(propertyRowRect('tags')).not.toBeNull();
    expect(propertyRowRect('date')).toBeNull();
  });

  test('a zero-size row counts as absent', () => {
    render(<Rows keys={['tags']} hiddenKey="tags" />);
    const row = screen.getByTestId('property-row');
    expect(findPropertyRow('tags')).toBe(row);
    expect(row.getBoundingClientRect()).toMatchObject({ height: 0, width: 0 });
    expect(propertyRowRect('tags')).toBeNull();
  });

  test('does not match a row belonging to a different key', () => {
    render(<Rows keys={['tags']} />);
    expect(findPropertyRow('tags')).toBe(screen.getByTestId('property-row'));
    expect(findPropertyRow('tag')).toBeNull();
  });

  test('two open documents with the same property each find their own row', () => {
    render(
      <>
        <section data-testid="first">
          <Rows keys={['owner']} />
        </section>
        <section data-testid="second">
          <Rows keys={['title', 'owner']} />
        </section>
      </>,
    );
    expect(propertyRowRect('owner', screen.getByTestId('first'))?.top).toBe(50);
    expect(propertyRowRect('owner', screen.getByTestId('second'))?.top).toBe(100);
  });

  test('a row held away from its place by a drag is located at its place', () => {
    render(<Rows keys={['title', 'tags']} />);
    const row = findPropertyRow('tags');
    if (row === null) throw new Error('the tags row is not rendered');
    row.style.transform = 'translate3d(0, 13px, 0)';
    expect(row.getBoundingClientRect().top).toBe(113);
    expect(propertyRowRect('tags')?.top).toBe(100);
  });

  test('an empty key never matches', () => {
    render(<Rows keys={['tags', '']} />);
    expect(screen.getAllByTestId('property-row')[1]?.getAttribute('data-key')).toBe('');
    expect(findPropertyRow('')).toBeNull();
  });
});
