import { act, cleanup, render, renderHook } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { page } from 'vitest/browser';
import { ParkingActivity } from '@/lib/activity-park';
import {
  __resetPropertiesCollapsedForTests,
  usePropertiesCollapsed,
} from './properties-collapsed-store';

const STORAGE_KEY = 'ok-properties-collapsed-v1';

function PropertiesOf({ title }: { title: string }) {
  const [collapsed, setCollapsed] = usePropertiesCollapsed();
  return (
    <section aria-label={title}>
      <button type="button" aria-expanded={!collapsed} onClick={() => setCollapsed(!collapsed)}>
        Properties
      </button>
    </section>
  );
}

describe('usePropertiesCollapsed (live shared state)', () => {
  beforeEach(() => {
    localStorage.removeItem(STORAGE_KEY);
    __resetPropertiesCollapsedForTests();
  });
  afterEach(() => {
    cleanup();
    localStorage.removeItem(STORAGE_KEY);
    __resetPropertiesCollapsedForTests();
  });

  it('opens two mounted panels as they were left, and keeps them in lockstep', () => {
    localStorage.setItem(STORAGE_KEY, 'true');
    const a = renderHook(() => usePropertiesCollapsed());
    const b = renderHook(() => usePropertiesCollapsed());
    expect(a.result.current[0]).toBe(true);
    expect(b.result.current[0]).toBe(true);

    act(() => a.result.current[1](false));
    expect(a.result.current[0]).toBe(false);
    expect(b.result.current[0]).toBe(false);
    expect(localStorage.getItem(STORAGE_KEY)).toBe('false');

    act(() => a.result.current[1](true));
    expect(b.result.current[0]).toBe(true);
    expect(localStorage.getItem(STORAGE_KEY)).toBe('true');
  });

  it.each(['false', 'garbage'])('opens a panel whose saved state is %s', (saved) => {
    localStorage.setItem(STORAGE_KEY, saved);
    const { result } = renderHook(() => usePropertiesCollapsed());
    expect(result.current[0]).toBe(false);
  });

  it('a renamed page left in the background returns with the section as last set on another page, and one click changes it', async () => {
    const recipe = <PropertiesOf title="Recipe" />;
    const renamed = <PropertiesOf title="Meeting note" />;
    const showing = (shown: 'note' | 'recipe', note = renamed) => (
      <>
        <ParkingActivity visible={shown === 'note'}>{note}</ParkingActivity>
        <ParkingActivity visible={shown === 'recipe'}>{recipe}</ParkingActivity>
      </>
    );
    const propertiesOf = (title: string) =>
      page.getByRole('region', { name: title }).getByRole('button', { name: 'Properties' });

    const view = render(showing('note', <PropertiesOf title="Note" />));
    await propertiesOf('Note').click();
    view.rerender(showing('note'));
    await expect.element(propertiesOf('Meeting note')).toHaveAttribute('aria-expanded', 'false');

    view.rerender(showing('recipe'));
    await propertiesOf('Recipe').click();
    await expect.element(propertiesOf('Recipe')).toHaveAttribute('aria-expanded', 'true');

    view.rerender(showing('note'));
    await expect.element(propertiesOf('Meeting note')).toHaveAttribute('aria-expanded', 'true');
    await propertiesOf('Meeting note').click();
    await expect.element(propertiesOf('Meeting note')).toHaveAttribute('aria-expanded', 'false');
  });
});
