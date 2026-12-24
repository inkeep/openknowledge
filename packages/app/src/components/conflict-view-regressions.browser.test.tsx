import { act, cleanup, fireEvent, screen } from '@testing-library/react';
import { afterEach, expect, test, vi } from 'vitest';
import { dynamicActivate } from '@/lib/activate-locale';
import { pierreShadow } from '@/test-utils/pierre-shadow';
import { renderWithI18n } from '../../tests/foundation/render-with-i18n.test-helper';
import { withAppStylesheet } from '../../tests/foundation/theme-cases.test-helper';
import { ConflictView } from './ConflictView';

withAppStylesheet();

afterEach(async () => {
  cleanup();
  await dynamicActivate('en');
});

async function mount(props: {
  ours: string;
  base: string;
  theirs: string;
  onResolve?: (content: string) => void | Promise<void>;
}) {
  const onResolve = props.onResolve ?? vi.fn();
  renderWithI18n(
    <ConflictView
      fileName="notes/plan.md"
      ours={props.ours}
      base={props.base}
      theirs={props.theirs}
      onResolve={onResolve}
    />,
  );
  return onResolve;
}

const IDENTICAL_WITH_MARKERS = 'intro\n<<<<<<< OURS\na\n=======\nb\n>>>>>>> THEIRS\ntail\n';

test('a conflict the three-way merge resolves cleanly still offers Apply', async () => {
  await mount({
    base: 'alpha\nbeta\ngamma\n',
    ours: 'alpha\nThe rollout plan is ready.\nbeta\ngamma\n',
    theirs: 'alpha\nbeta\nThe rollout plan is ready.\ngamma\n',
  });

  expect(screen.queryByRole('button', { name: /^Use this computer's change/ })).toBeNull();
  expect(screen.getByRole('button', { name: 'Apply changes' })).toBeTruthy();
});

test('a file with no trailing newline does not gain one', async () => {
  // Byte-exact round-tripping is the write-path contract (precedent #fidelity-bar-at-intake).
  const onResolve = vi.fn();
  await mount({
    base: 'intro\n\nBASE',
    ours: 'intro\n\nOURS',
    theirs: 'intro\n\nTHEIRS',
    onResolve,
  });

  fireEvent.click(await screen.findByRole('button', { name: /^Use this computer's change/ }));
  await act(async () => screen.getByRole('button', { name: 'Apply changes' }).click());

  expect(onResolve).toHaveBeenCalledTimes(1);
  expect(onResolve.mock.calls[0][0]).toBe('intro\n\nOURS');
});

test('Show original stays shut while a redo stack is standing', async () => {
  await mount({
    base: 'intro\n\nBASE\n',
    ours: 'intro\n\nOURS\n',
    theirs: 'intro\n\nTHEIRS\n',
  });

  fireEvent.click(await screen.findByRole('button', { name: /^Use this computer's change/ }));
  await act(async () => screen.getByRole('button', { name: 'Undo' }).click());

  const redo = screen.getByRole('button', { name: 'Redo' }) as HTMLButtonElement;
  expect(redo.disabled).toBe(false);
  const toggle = screen.getByRole('button', { name: 'Show original' }) as HTMLButtonElement;
  expect(toggle.disabled).toBe(true);
});

test('Apply commits once however many times it is clicked', async () => {
  const onResolve = vi.fn();
  await mount({
    base: 'intro\n\nBASE\n',
    ours: 'intro\n\nOURS\n',
    theirs: 'intro\n\nTHEIRS\n',
    onResolve,
  });

  fireEvent.click(await screen.findByRole('button', { name: /^Use this computer's change/ }));

  const apply = screen.getByRole('button', { name: 'Apply changes' });
  apply.click();
  apply.click();
  await act(async () => apply.click());

  expect(onResolve).toHaveBeenCalledTimes(1);
});

test('the Apply latch is held until the resolve settles, not until the next tick', async () => {
  const { promise: inFlight, resolve: release } = Promise.withResolvers<void>();
  const onResolve = vi.fn(() => inFlight);

  await mount({
    base: 'intro\n\nBASE\n',
    ours: 'intro\n\nOURS\n',
    theirs: 'intro\n\nTHEIRS\n',
    onResolve,
  });
  fireEvent.click(await screen.findByRole('button', { name: /^Use this computer's change/ }));

  const apply = screen.getByRole('button', { name: 'Apply changes' });
  await act(async () => apply.click());
  await act(async () => apply.click());
  expect(onResolve).toHaveBeenCalledTimes(1);

  release();
  await act(async () => {});
});

test('a marker-lookalike line in the content withholds every control', async () => {
  const onResolve = vi.fn();
  await mount({
    base: 'intro\n\ntail\n',
    ours: 'intro\n\nOurs Section\n\nours body\n\ntail\n',
    theirs: 'intro\n\nNew Section\n=======\n\ntheirs body\n\ntail\n',
    onResolve,
  });

  expect(await screen.findByText(/look like conflict markers/)).toBeTruthy();
  expect(screen.queryByRole('button', { name: /^Use this computer's change/ })).toBeNull();
  expect(screen.queryByRole('button', { name: /^Use the cloud change/ })).toBeNull();
  expect(screen.queryByRole('button', { name: 'Apply changes' })).toBeNull();
  expect(onResolve).not.toHaveBeenCalled();
});

test('two equal versions that hold marker lines offer nothing to apply', async () => {
  const onResolve = vi.fn();
  await mount({
    base: '',
    ours: IDENTICAL_WITH_MARKERS,
    theirs: IDENTICAL_WITH_MARKERS,
    onResolve,
  });

  expect(await screen.findByText(/look like conflict markers/)).toBeTruthy();
  expect(screen.queryByRole('button', { name: /^Use this computer's change/ })).toBeNull();
  expect(screen.queryByRole('button', { name: /^Use the cloud change/ })).toBeNull();
  expect(screen.queryByRole('button', { name: 'Apply changes' })).toBeNull();
  expect(onResolve).not.toHaveBeenCalled();
});

test('an ordinary conflict is unaffected by the parse check', async () => {
  await mount({
    base: 'intro\n\nBASE\n',
    ours: 'intro\n\nOURS\n',
    theirs: 'intro\n\nTHEIRS\n',
  });

  expect(screen.queryByText(/look like conflict markers/)).toBeNull();
  expect(await screen.findByRole('button', { name: /^Use this computer's change/ })).toBeTruthy();
});

test('resolving one conflict does not make the others look misparsed', async () => {
  await mount({
    base: 'intro\n\nBASE ONE\n\nmiddle\n\nBASE TWO\n\ntail\n',
    ours: 'intro\n\nOURS ONE\n\nmiddle\n\nOURS TWO\n\ntail\n',
    theirs: 'intro\n\nTHEIRS ONE\n\nmiddle\n\nTHEIRS TWO\n\ntail\n',
  });

  expect(
    await screen.findAllByRole('button', { name: /^Use this computer's change/ }),
  ).toHaveLength(2);

  const [first] = await screen.findAllByRole('button', { name: /^Use this computer's change/ });
  fireEvent.click(first);

  expect(screen.queryByText(/look like conflict markers/)).toBeNull();
  expect(screen.getAllByRole('button', { name: /^Use this computer's change/ })).toHaveLength(1);
});

test('the unreadable-conflict message announces itself to screen readers', async () => {
  await mount({
    base: 'intro\n\ntail\n',
    ours: 'intro\n\nOurs Section\n\nours body\n\ntail\n',
    theirs: 'intro\n\nNew Section\n=======\n\ntheirs body\n\ntail\n',
  });
  expect(await screen.findByRole('status')).toHaveProperty(
    'textContent',
    expect.stringContaining('look like conflict markers'),
  );
});

test('each conflict has distinguishable control names', async () => {
  await mount({
    base: 'intro\n\nBASE ONE\n\nmiddle\n\nBASE TWO\n\ntail\n',
    ours: 'intro\n\nOURS ONE\n\nmiddle\n\nOURS TWO\n\ntail\n',
    theirs: 'intro\n\nTHEIRS ONE\n\nmiddle\n\nTHEIRS TWO\n\ntail\n',
  });

  expect(
    await screen.findByRole('button', { name: "Use this computer's change for conflict 1" }),
  ).toBeTruthy();
  expect(
    screen.getByRole('button', { name: "Use this computer's change for conflict 2" }),
  ).toBeTruthy();
  expect(screen.getByRole('button', { name: 'Use the cloud change for conflict 2' })).toBeTruthy();
  expect(screen.getByRole('button', { name: 'Combine both changes for conflict 1' })).toBeTruthy();
});

test('resolving, undoing and redoing are announced', async () => {
  await mount({
    base: 'intro\n\nBASE ONE\n\nmiddle\n\nBASE TWO\n\ntail\n',
    ours: 'intro\n\nOURS ONE\n\nmiddle\n\nOURS TWO\n\ntail\n',
    theirs: 'intro\n\nTHEIRS ONE\n\nmiddle\n\nTHEIRS TWO\n\ntail\n',
  });
  const live = () => document.querySelector('[aria-live="polite"]')?.textContent ?? '';

  expect(live()).toBe('');

  const [first] = await screen.findAllByRole('button', { name: /^Use this computer's change/ });
  fireEvent.click(first);
  expect(live()).toBe('Conflicts remaining: 1.');

  fireEvent.click(await screen.findByRole('button', { name: /^Use this computer's change/ }));
  expect(live()).toBe('All conflicts resolved. Apply changes to save.');

  await act(async () => screen.getByRole('button', { name: 'Undo' }).click());
  expect(live()).toBe('Conflicts remaining: 1.');
});

test('a refusal never renders alongside live controls', async () => {
  await mount({
    base: 'intro\n\nBASE ONE\n\nmiddle\n\nBASE TWO\n\ntail\n',
    ours: 'intro\n\nOurs One\n\nours body\n\nmiddle\n\nOURS TWO\n\ntail\n',
    theirs: 'intro\n\nNew Section\n=======\n\ntheirs body\n\nmiddle\n\nTHEIRS TWO\n\ntail\n',
  });

  expect(await screen.findByText(/look like conflict markers/)).toBeTruthy();
  expect(screen.queryByRole('button', { name: /^Use this computer's change/ })).toBeNull();
  expect(screen.queryByRole('button', { name: /^Use the cloud change/ })).toBeNull();
  expect(screen.queryByRole('button', { name: /^Combine both changes/ })).toBeNull();
  expect(screen.queryByRole('button', { name: 'Apply changes' })).toBeNull();
});

test('accepting the side that has a trailing newline keeps exactly one', async () => {
  const onResolve = vi.fn();
  await mount({
    base: 'intro\n\nBASE',
    ours: 'intro\n\nOURS\n',
    theirs: 'intro\n\nTHEIRS',
    onResolve,
  });

  fireEvent.click(await screen.findByRole('button', { name: /^Use this computer's change/ }));
  await act(async () => screen.getByRole('button', { name: 'Apply changes' }).click());

  expect(onResolve.mock.calls[0][0]).toBe('intro\n\nOURS\n');
});

test('a language change does not discard accepted resolutions', async () => {
  const onResolve = vi.fn();
  const props = {
    fileName: 'notes/plan.md',
    base: 'intro\n\nBASE ONE\n\nmiddle\n\nBASE TWO\n\nlate\n\nBASE THREE\n\nend\n\nBASE FOUR\n\ntail\n',
    ours: 'intro\n\nOURS ONE\n\nmiddle\n\nOURS TWO\n\nlate\n\nOURS THREE\n\nend\n\nOURS FOUR\n\ntail\n',
    theirs:
      'intro\n\nTHEIRS ONE\n\nmiddle\n\nTHEIRS TWO\n\nlate\n\nTHEIRS THREE\n\nend\n\nTHEIRS FOUR\n\ntail\n',
    onResolve,
  };
  renderWithI18n(<ConflictView {...props} />);
  const [first] = await screen.findAllByRole('button', { name: /^Use this computer's change/ });
  fireEvent.click(first);
  expect(screen.getAllByRole('button', { name: /^Use this computer's change/ })).toHaveLength(3);

  const markers = async (side: 'start' | 'end') =>
    [
      ...(await pierreShadow(document.body)).querySelectorAll(
        `[data-merge-conflict="marker-${side}"]`,
      ),
    ].map((marker) => marker.textContent);

  await act(() => dynamicActivate('es'));
  expect(await markers('start')).toEqual(Array(3).fill('<<<<<<< En este equipo'));
  expect(await markers('end')).toEqual(Array(3).fill('>>>>>>> En la nube'));
  const [second] = screen.getAllByRole('button', { name: /^Usar el cambio de este equipo/ });
  fireEvent.click(second);
  expect(await markers('start')).toEqual(Array(2).fill('<<<<<<< En este equipo'));
  expect(await markers('end')).toEqual(Array(2).fill('>>>>>>> En la nube'));
  await act(() => dynamicActivate('en'));

  expect(screen.getAllByRole('button', { name: /^Use this computer's change/ })).toHaveLength(2);
});

test('the diff region is a named, keyboard-reachable landmark', async () => {
  await mount({
    base: 'intro\n\nBASE\n',
    ours: 'intro\n\nOURS\n',
    theirs: 'intro\n\nTHEIRS\n',
  });
  const region = screen.getByRole('region', { name: /Conflict diff for/ });
  expect(region.getAttribute('tabindex')).toBe('0');
  expect(region.tagName).toBe('SECTION');
});
