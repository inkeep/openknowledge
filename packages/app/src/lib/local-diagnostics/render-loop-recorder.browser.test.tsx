import { cleanup, render, waitFor } from '@testing-library/react';
import { Component, useEffect, useLayoutEffect, useState, useSyncExternalStore } from 'react';
import { flushSync } from 'react-dom';
import { ErrorBoundary } from 'react-error-boundary';
import { afterEach, beforeEach, expect, onTestFinished, test } from 'vitest';
import {
  chooseRecording,
  installBrowserRecorder,
} from '@/settings/root/browser-device-settings.test-helper';
import type { LocalDiagnosticEntry } from './diagnostic-entry';
import { localDiagnosticRecording } from './recorder';
import { leaveSignedInCloudPage, showSignedInCloudPage } from './signed-in-cloud-page.test-helper';

type RenderLoopEntry = Extract<LocalDiagnosticEntry, { kind: 'render-loop' }>;

const PRIVATE_TITLE = 'Quarterly plan for Zoë';

let uninstall: () => void = () => {};

beforeEach(async () => {
  showSignedInCloudPage();
  await chooseRecording(true);
  uninstall = installBrowserRecorder();
  const environment = globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean };
  environment.IS_REACT_ACT_ENVIRONMENT = false;
  onTestFinished(() => {
    environment.IS_REACT_ACT_ENVIRONMENT = true;
  });
});

afterEach(async () => {
  cleanup();
  uninstall();
  await localDiagnosticRecording.clear();
  leaveSignedInCloudPage();
});

async function recording(): Promise<{ text: string; loops: RenderLoopEntry[] }> {
  const text = await (await localDiagnosticRecording.export()).text();
  const { entries }: { entries: LocalDiagnosticEntry[] } = JSON.parse(text);
  return {
    text,
    loops: entries.filter((entry): entry is RenderLoopEntry => entry.kind === 'render-loop'),
  };
}

function Bystander() {
  const [title] = useState(PRIVATE_TITLE);
  return <p>{title}</p>;
}

const subscribeToNothing = () => () => {};
const readUnchanged = () => 'unchanged';

function LayoutLoop({ rounds }: { readonly rounds: number }) {
  useSyncExternalStore(subscribeToNothing, readUnchanged);
  const [title] = useState(PRIVATE_TITLE);
  const [round, setRound] = useState(0);
  useLayoutEffect(() => {
    if (round < rounds) setRound(round + 1);
  }, [round, rounds]);
  return (
    <output data-slot="layout-loop" title={title}>
      {round}
    </output>
  );
}

class ClassLoop extends Component<{ readonly rounds: number }, { readonly round: number }> {
  override state = { round: 0 };
  override componentDidMount() {
    this.advance();
  }
  override componentDidUpdate() {
    this.advance();
  }
  private advance() {
    if (this.state.round < this.props.rounds) this.setState({ round: this.state.round + 1 });
  }
  override render() {
    return <output data-slot="class-loop">{this.state.round}</output>;
  }
}

function StoreLoop({ rounds }: { readonly rounds: number }) {
  const [store] = useState(() => {
    let round = 0;
    const listeners = new Set<() => void>();
    return {
      read: () => round,
      subscribe: (listener: () => void) => {
        listeners.add(listener);
        return () => listeners.delete(listener);
      },
      advance: () => {
        round += 1;
        for (const listener of listeners) listener();
      },
    };
  });
  const round = useSyncExternalStore(store.subscribe, store.read);
  useEffect(() => {
    if (round < rounds) store.advance();
  }, [round, rounds, store]);
  return <output data-slot="store-loop">{round}</output>;
}

test.each([
  { Loop: LayoutLoop, slot: 'layout-loop', stateHooks: [2], effectsEachCommit: 1 },
  { Loop: StoreLoop, slot: 'store-loop', stateHooks: [1], effectsEachCommit: 2 },
  { Loop: ClassLoop, slot: 'class-loop', stateHooks: [], effectsEachCommit: 1 },
])(
  'a loop that exceeds the React update depth is recorded with the component that drives it ($slot)',
  async ({ Loop, slot, stateHooks, effectsEachCommit }) => {
    const { findByText } = render(
      <ErrorBoundary fallbackRender={({ error }) => <p role="alert">{String(error)}</p>}>
        <Bystander />
        <Loop rounds={Number.POSITIVE_INFINITY} />
      </ErrorBoundary>,
    );
    await findByText(/Maximum update depth exceeded/);

    const { text, loops } = await recording();
    expect(loops).toHaveLength(1);
    const commits = loops[0]?.commits ?? Number.NaN;
    const [driver, ...others] = loops[0]?.components ?? [];
    expect(driver).toMatchObject({
      name: Loop.name,
      element: { tag: 'output', component: slot },
      instances: 1,
      updates: commits,
      stateHooks,
      effects: commits * effectsEachCommit,
      mounts: 0,
    });
    expect(driver?.source).toBe(Loop.toString().slice(0, 160));
    expect(others).toEqual([]);
    expect(text).not.toContain(PRIVATE_TITLE);
  },
);

test.each([
  { Loop: LayoutLoop, slot: 'layout-loop' },
  { Loop: StoreLoop, slot: 'store-loop' },
  { Loop: ClassLoop, slot: 'class-loop' },
])(
  'updates that settle well before the React update depth are not recorded ($slot)',
  async ({ Loop, slot }) => {
    render(<Loop rounds={30} />);
    await waitFor(() =>
      expect(document.querySelector(`[data-slot="${slot}"]`)?.textContent).toBe('30'),
    );

    expect((await recording()).loops).toEqual([]);
  },
);

test('a loop that remounts its content names both the component that updates and the remounted one that asks for it', async () => {
  function AsksOnMount({ onMount }: { readonly onMount: () => void }) {
    useLayoutEffect(() => {
      onMount();
    }, [onMount]);
    return <output data-slot="asks-on-mount" />;
  }
  function RemountLoop() {
    const [round, setRound] = useState(0);
    return (
      <div key={round}>
        <AsksOnMount onMount={() => setRound(round + 1)} />
      </div>
    );
  }
  const { findByText } = render(
    <ErrorBoundary fallbackRender={({ error }) => <p role="alert">{String(error)}</p>}>
      <RemountLoop />
    </ErrorBoundary>,
  );
  await findByText(/Maximum update depth exceeded/);

  const { loops } = await recording();
  const commits = loops[0]?.commits;
  expect(loops[0]?.components).toMatchObject([
    { name: RemountLoop.name, instances: 1, updates: commits, stateHooks: [0], mounts: 0 },
    { name: AsksOnMount.name, instances: commits, updates: 0, effects: commits, mounts: commits },
  ]);
});

test('a loop driven by a class that only asks its parent to update names that class', async () => {
  class AsksOnUpdate extends Component<{ readonly round: number; readonly onUpdate: () => void }> {
    override componentDidMount() {
      this.props.onUpdate();
    }
    override componentDidUpdate() {
      this.props.onUpdate();
    }
    override render() {
      return <output data-slot="asks-on-update">{this.props.round}</output>;
    }
  }
  function UpdatingParent() {
    const [round, setRound] = useState(0);
    return <AsksOnUpdate round={round} onUpdate={() => setRound(round + 1)} />;
  }
  const { findByText } = render(
    <ErrorBoundary fallbackRender={({ error }) => <p role="alert">{String(error)}</p>}>
      <UpdatingParent />
    </ErrorBoundary>,
  );
  await findByText(/Maximum update depth exceeded/);

  const { loops } = await recording();
  const commits = loops[0]?.commits;
  expect(loops[0]?.components).toMatchObject([
    { name: UpdatingParent.name, updates: commits, effects: 0 },
    { name: AsksOnUpdate.name, instances: 1, updates: 0, effects: commits, mounts: 0 },
  ]);
});

test('a long run of updates that each finish before the next is not recorded', async () => {
  let showRound: (round: number) => void = () => {};
  function Rounds() {
    const [round, setRound] = useState(0);
    const [seen, setSeen] = useState(0);
    showRound = setRound;
    useLayoutEffect(() => {
      setSeen(round);
    }, [round]);
    return <output>{seen}</output>;
  }
  const { getByText } = render(<Rounds />);
  for (let round = 1; round <= 60; round += 1) flushSync(() => showRound(round));

  expect(getByText('60')).toBeTruthy();
  expect((await recording()).loops).toEqual([]);
});
