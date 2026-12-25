import { act, cleanup, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, onTestFinished, test, vi } from 'vitest';
import { Button } from '@/components/ui/base-button';
import { getBrainScope, switchBrainScope } from '@/lib/brain-scope';
import { retryReadsAtOnce } from '@/lib/data/retry-reads-at-once.test-helper';
import {
  type DeviceSkill,
  hideDeviceSkills,
  serveDeviceSkills,
} from '@/lib/device-skills.test-helper';
import {
  beginOptimisticSkillMove,
  emitDocumentsChanged,
  emitSkillsChanged,
  endOptimisticSkillMove,
} from '@/lib/documents-events';
import { setBrainRuntime } from '@/lib/runtime-profile';
import { noteServerContentChanged } from '@/lib/server-content-changes';
import { startServerSkillsRevisionRead } from '@/lib/server-skills-revision';
import {
  brainSkill,
  refuse,
  serveBrain,
  settleRequests,
  skillsPage,
} from '@/test-utils/brain-stand-in.test-helper';
import { isSkillsListCurrent, useSkills } from './use-skills';

const fetchMock = vi.fn<typeof fetch>();

function skillsBody(names: readonly string[]) {
  return skillsPage(names.map((name) => brainSkill(name)));
}

function listed(name: string) {
  return Response.json(skillsBody([name]));
}

let refreshFirst: () => void = () => {};

function SkillNames({ id }: { id: string }) {
  const skills = useSkills();
  if (id === 'first') refreshFirst = skills.refresh;
  return (
    <div data-testid={id}>
      {skills.status === 'ready' ? skills.data.map((skill) => skill.name).join(',') : skills.status}
    </div>
  );
}

const skillReads = () =>
  fetchMock.mock.calls.filter(([input]) => String(input) === 'brain:list').length;

const GLOBAL_LIST = 'device:list';

const globalReads = () =>
  fetchMock.mock.calls.filter(([input]) => String(input) === GLOBAL_LIST).length;

const globalListed = listed;

function serveGlobal(): void {
  serveDeviceSkills().answerLocal('device.skills.list', () => fetchMock(GLOBAL_LIST));
}

function SkillsWithGlobal({ id = 'with-global' }: { id?: string }) {
  const skills = useSkills();
  return (
    <div data-testid={id}>
      {skills.status === 'ready'
        ? `${skills.data.map((skill) => skill.name).join(',')}|${skills.machinePending ? 'global pending' : 'global answered'}`
        : skills.status}
    </div>
  );
}

function serve(name: string): void {
  fetchMock.mockImplementation(async () => listed(name));
}

async function settlePendingWork(): Promise<void> {
  await act(settleRequests);
}

beforeEach(() => {
  switchBrainScope(getBrainScope());
  fetchMock.mockReset();
  retryReadsAtOnce();
  serveBrain().answer('brains.skills.list', () => fetchMock('brain:list'));
});

afterEach(() => {
  cleanup();
  vi.useRealTimers();
  vi.restoreAllMocks();
  switchBrainScope(getBrainScope());
});

describe('the skills list', () => {
  test('a read stopped because its brain is no longer shown shows no error and warns of nothing', async () => {
    serveGlobal();
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    onTestFinished(() => warn.mockRestore());
    fetchMock.mockImplementation(() => new Promise(() => {}));

    render(<SkillNames id="first" />);
    await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(2));
    act(() => switchBrainScope(getBrainScope()));
    await settlePendingWork();

    expect(screen.getByTestId('first').textContent).toBe('loading');
    expect(warn).not.toHaveBeenCalled();
  });

  test('brain skills show while the Global skills list is still loading, and Global skills join when it answers', async () => {
    serveGlobal();
    const machine = Promise.withResolvers<Response>();
    fetchMock.mockImplementation(async (input) =>
      String(input) === GLOBAL_LIST ? machine.promise : listed('brain-skill'),
    );

    render(<SkillNames id="first" />);
    await waitFor(() => expect(screen.getByTestId('first').textContent).toBe('brain-skill'));

    await act(async () => {
      machine.resolve(globalListed('global-skill'));
      await machine.promise;
    });
    await waitFor(() =>
      expect(screen.getByTestId('first').textContent).toBe('brain-skill,global-skill'),
    );
  });

  test('the list says its Global part is pending until Global answers for the list it belongs to, and holds one Global request at a time', async () => {
    serveGlobal();
    let globalGate: PromiseWithResolvers<Response> | null = Promise.withResolvers<Response>();
    let globalName = 'global-first';
    fetchMock.mockImplementation(async (input) => {
      if (String(input) !== GLOBAL_LIST) return listed('brain-skill');
      return globalGate === null ? globalListed(globalName) : globalGate.promise;
    });
    const view = () => screen.getByTestId('with-global').textContent;

    render(<SkillsWithGlobal />);
    await waitFor(() => expect(view()).toBe('brain-skill|global pending'));

    await act(async () => {
      globalGate?.resolve(globalListed('global-first'));
      await settlePendingWork();
    });
    await waitFor(() => expect(view()).toBe('brain-skill,global-first|global answered'));
    expect(globalReads()).toBe(1);

    globalGate = Promise.withResolvers<Response>();
    act(() => noteServerContentChanged(undefined));
    await waitFor(() => expect(globalReads()).toBe(2));
    await waitFor(() => expect(view()).toBe('brain-skill,global-first|global pending'));

    await waitFor(() => expect(skillReads()).toBe(2));
    act(() => noteServerContentChanged(undefined));
    await waitFor(() => expect(skillReads()).toBe(3));
    await settlePendingWork();
    expect(view()).toBe('brain-skill,global-first|global pending');
    expect(globalReads()).toBe(2);

    globalName = 'global-moved';
    const held = globalGate;
    globalGate = null;
    await act(async () => {
      held.resolve(globalListed('global-stale'));
      await settlePendingWork();
    });
    await waitFor(() => expect(view()).toBe('brain-skill,global-moved|global answered'));
  });

  test('a list that opens while Global is still pending shows what the first one has and reads nothing', async () => {
    serveGlobal();
    const globalGate = Promise.withResolvers<void>();
    onTestFinished(() => globalGate.resolve());
    fetchMock.mockImplementation(async (input) => {
      if (String(input) === GLOBAL_LIST) {
        await globalGate.promise;
        return globalListed('global-skill');
      }
      return listed('brain-skill');
    });
    render(<SkillsWithGlobal />);
    await waitFor(() =>
      expect(screen.getByTestId('with-global').textContent).toBe('brain-skill|global pending'),
    );

    render(<SkillsWithGlobal id="late" />);
    expect(screen.getByTestId('late').textContent).toBe('brain-skill|global pending');
    await settlePendingWork();
    expect(skillReads()).toBe(1);
  });

  test('a Global read still out when its brain closes leaves the next brain free to load its own Global skills', async () => {
    serveGlobal();
    const previousGlobal = Promise.withResolvers<Response>();
    fetchMock.mockImplementation(async (input) =>
      String(input) === GLOBAL_LIST ? previousGlobal.promise : listed('previous-brain'),
    );
    const previous = render(<SkillsWithGlobal />);
    await waitFor(() => expect(globalReads()).toBe(1));
    previous.unmount();
    switchBrainScope(getBrainScope());
    fetchMock.mockImplementation(async (input) =>
      String(input) === GLOBAL_LIST ? globalListed('next-global') : listed('next-brain'),
    );

    render(<SkillsWithGlobal />);
    await waitFor(() => expect(globalReads()).toBe(2));
    previousGlobal.resolve(globalListed('previous-global'));

    await waitFor(() =>
      expect(screen.getByTestId('with-global').textContent).toBe(
        'next-brain,next-global|global answered',
      ),
    );
    await settlePendingWork();
    expect(screen.getByTestId('with-global').textContent).toBe(
      'next-brain,next-global|global answered',
    );
  });

  test('a reconnect reads Global again, and the brain list only once its server names another revision', async () => {
    serveGlobal();
    fetchMock.mockImplementation(async (input) =>
      String(input) === GLOBAL_LIST
        ? globalListed('global-skill')
        : Response.json(skillsPage([brainSkill('brain-skill')], 'rev-1')),
    );
    render(<SkillsWithGlobal />);
    await waitFor(() =>
      expect(screen.getByTestId('with-global').textContent).toBe(
        'brain-skill,global-skill|global answered',
      ),
    );

    act(() => emitDocumentsChanged(['files'], { reconnect: true }));
    act(() => startServerSkillsRevisionRead()('rev-1'));
    await waitFor(() => expect(globalReads()).toBe(2));
    await settlePendingWork();
    expect(skillReads()).toBe(1);

    act(() => emitDocumentsChanged(['files'], { reconnect: true }));
    act(() => startServerSkillsRevisionRead()('rev-2'));
    await waitFor(() => expect(skillReads()).toBe(2));
  });

  test('a skill on the move leaves the list at once and is back at once, without waiting for a read', async () => {
    serve('drafting');
    render(<SkillNames id="first" />);
    await waitFor(() => expect(screen.getByTestId('first').textContent).toBe('drafting'));
    fetchMock.mockImplementation(() => new Promise(() => {}));
    onTestFinished(() => endOptimisticSkillMove('project', 'drafting'));

    act(() => beginOptimisticSkillMove('project', 'drafting'));
    expect(screen.getByTestId('first').textContent).toBe('');

    act(() => endOptimisticSkillMove('project', 'drafting'));
    expect(screen.getByTestId('first').textContent).toBe('drafting');
  });

  test('a list that opens after a failed Global read asks for Global again', async () => {
    serveGlobal();
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    onTestFinished(() => warn.mockRestore());
    let globalUp = false;
    fetchMock.mockImplementation(async (input) => {
      if (String(input) !== GLOBAL_LIST) return listed('brain-skill');
      return globalUp
        ? globalListed('global-skill')
        : refuse('INTERNAL_SERVER_ERROR', 'The skills could not be read.');
    });
    const first = render(<SkillsWithGlobal />);
    await waitFor(() =>
      expect(screen.getByTestId('with-global').textContent).toBe('brain-skill|global answered'),
    );
    first.unmount();
    globalUp = true;

    render(<SkillsWithGlobal />);
    await waitFor(() =>
      expect(screen.getByTestId('with-global').textContent).toBe(
        'brain-skill,global-skill|global answered',
      ),
    );
  });

  test('a read that fails for any other reason shows its error', async () => {
    serveGlobal();
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    onTestFinished(() => warn.mockRestore());
    fetchMock.mockRejectedValue(new Error('the skills server failed'));

    render(<SkillNames id="first" />);
    await waitFor(() => expect(screen.getByTestId('first').textContent).toBe('error'));
  });

  test('a list that opens after another has read the skills shows that read without asking again', async () => {
    serve('drafting');
    render(<SkillNames id="first" />);
    await waitFor(() => expect(screen.getByTestId('first').textContent).toBe('drafting'));

    render(<SkillNames id="second" />);
    await waitFor(() => expect(screen.getByTestId('second').textContent).toBe('drafting'));
    expect(skillReads()).toBe(1);
  });

  test('refreshing a list reads the skills again', async () => {
    serve('outline');
    render(<SkillNames id="first" />);
    await waitFor(() => expect(screen.getByTestId('first').textContent).toBe('outline'));
    expect(skillReads()).toBe(1);
    serve('review');

    act(() => refreshFirst());

    await waitFor(() => expect(screen.getByTestId('first').textContent).toBe('review'));
    expect(skillReads()).toBe(2);
  });

  test('a read started in one brain never fills the list of the brain opened after it', async () => {
    const previousBrain = Promise.withResolvers<Response>();
    fetchMock.mockImplementationOnce(() => previousBrain.promise);
    const previous = render(<SkillNames id="first" />);
    await waitFor(() => expect(skillReads()).toBe(1));
    previous.unmount();

    switchBrainScope(getBrainScope());
    serve('next-brain');
    await act(async () => {
      previousBrain.resolve(listed('previous-brain'));
      await previousBrain.promise;
    });

    render(<SkillNames id="second" />);
    await waitFor(() => expect(screen.getByTestId('second').textContent).toBe('next-brain'));
    render(<SkillNames id="third" />);
    await waitFor(() => expect(screen.getByTestId('third').textContent).toBe('next-brain'));
    expect(skillReads()).toBe(2);
  });
});

describe('the skills list after an editor edit to a skill file', () => {
  const identicalCopies = [brainSkill('twin', { hosts: ['agents', 'claude'] })];
  const editedApart = [
    brainSkill('twin', {
      forks: [{ host: 'claude', path: '.claude/skills/twin/SKILL.md', description: null }],
    }),
  ];

  function serveSkills(skills: readonly DeviceSkill[]): void {
    fetchMock.mockImplementation(async () => Response.json(skillsPage(skills)));
  }

  function SkillCopies() {
    const skills = useSkills();
    return (
      <div data-testid="copies">
        {skills.status === 'ready'
          ? skills.data.map((skill) => `${skill.path}:${skill.hosts.join('+')}`).join(' | ')
          : skills.status}
      </div>
    );
  }

  test.each([
    { signal: 'names the edited SKILL.md', docs: ['.agents/skills/twin/SKILL'] },
    {
      signal: 'names an edited reference file of the skill',
      docs: ['.claude/skills/twin/references/guide'],
    },
    { signal: 'names no documents because too many changed at once', docs: undefined },
  ])(
    'two identical copies split by an edit show as two skills without a reload when the content signal $signal',
    async ({ docs }) => {
      serveSkills(identicalCopies);
      render(<SkillCopies />);
      await waitFor(() =>
        expect(screen.getByTestId('copies').textContent).toBe(
          '.agents/skills/twin/SKILL.md:agents+claude',
        ),
      );
      serveSkills(editedApart);

      act(() => noteServerContentChanged(docs));

      await waitFor(
        () =>
          expect(screen.getByTestId('copies').textContent).toBe(
            '.agents/skills/twin/SKILL.md:agents | .claude/skills/twin/SKILL.md:claude',
          ),
        { timeout: 10_000 },
      );
    },
  );

  test('a content signal naming only pages outside skill folders reads no skills again', async () => {
    serveSkills(identicalCopies);
    render(<SkillNames id="first" />);
    await waitFor(() => expect(screen.getByTestId('first').textContent).toBe('twin'));
    expect(skillReads()).toBe(1);
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });

    act(() => {
      noteServerContentChanged(['notes/plan', 'guides/agents/SKILL']);
      vi.advanceTimersByTime(5_000);
    });
    await settlePendingWork();
    expect(skillReads()).toBe(1);

    act(() => refreshFirst());
    await settlePendingWork();
    expect(skillReads()).toBe(2);
  });
});

describe('useSkills', () => {
  for (const trigger of ['local skills-changed', 'cross-client CC1 files'] as const) {
    test(`a mutation mid-flight is not served pre-write data (${trigger})`, async () => {
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });

      const { promise: first, resolve: release } =
        Promise.withResolvers<ReturnType<typeof skillsBody>>();

      let live = 0;
      let maxLive = 0;
      fetchMock
        .mockImplementationOnce(async () => {
          live++;
          maxLive = Math.max(maxLive, live);
          try {
            return Response.json(await first);
          } finally {
            live--;
          }
        })
        .mockImplementation(async () => {
          live++;
          maxLive = Math.max(maxLive, live);
          try {
            return Response.json(skillsBody(['kept']));
          } finally {
            live--;
          }
        });

      render(<SkillNames id="names" />);
      expect(screen.getByTestId('names').textContent).toBe('loading');
      await vi.waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(1));

      if (trigger === 'local skills-changed') emitSkillsChanged();
      else emitDocumentsChanged(['files']);
      await act(() => vi.advanceTimersByTimeAsync(400));

      expect(fetchMock).toHaveBeenCalledTimes(1);

      await act(async () => release(skillsBody(['kept', 'removed'])));

      await vi.waitFor(() => expect(screen.getByTestId('names').textContent).toBe('kept'));
      expect(fetchMock).toHaveBeenCalledTimes(2);
      expect(maxLive).toBe(1);
    });
  }

  test('a change signal that lands mid-request costs one more request, not two', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });

    const { promise: first, resolve: release } =
      Promise.withResolvers<ReturnType<typeof skillsBody>>();
    fetchMock
      .mockImplementationOnce(async () => Response.json(await first))
      .mockImplementation(async () => Response.json(skillsBody(['kept'])));

    const rendered: string[] = [];
    function Probe() {
      const state = useSkills();
      const names =
        state.status === 'ready' ? state.data.map((s) => s.name).join(',') : state.status;
      rendered.push(names);
      return <div data-testid="names">{names}</div>;
    }

    render(<Probe />);
    await vi.waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(1));

    emitDocumentsChanged(['files']);
    await act(async () => release(skillsBody(['kept', 'removed'])));
    await vi.waitFor(() => expect(screen.getByTestId('names').textContent).toBe('kept'));
    await act(() => vi.advanceTimersByTimeAsync(400));

    expect(screen.getByTestId('names').textContent).toBe('kept');
    expect(rendered).not.toContain('kept,removed');
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  test('the list reads as stale from a files signal until the refetch lands', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });

    fetchMock.mockImplementation(async () => Response.json(skillsBody(['kept'])));

    function Probe() {
      const state = useSkills();
      return <div data-testid="names">{`${state.status}:${state.generation}`}</div>;
    }
    const shownGeneration = () =>
      Number(screen.getByTestId('names').textContent?.split(':')[1] ?? Number.NaN);

    render(<Probe />);
    await vi.waitFor(() => expect(screen.getByTestId('names').textContent).toMatch(/^ready:/));
    expect(isSkillsListCurrent(shownGeneration())).toBe(true);

    emitDocumentsChanged(['files']);
    expect(isSkillsListCurrent(shownGeneration())).toBe(false);

    await act(() => vi.advanceTimersByTimeAsync(400));
    await vi.waitFor(() => expect(isSkillsListCurrent(shownGeneration())).toBe(true));
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  function SkillHosts() {
    const state = useSkills();
    return (
      <div data-testid="hosts" data-generation={state.generation}>
        {state.status === 'ready'
          ? state.data.map((skill) => skill.hosts.join('+')).join('|')
          : state.status}
      </div>
    );
  }

  async function splitInstalledCopies(otherHosts: string[]) {
    const canonical = brainSkill('speak-spanish', { hosts: ['agents', ...otherHosts] });
    const serveCopies = (skills: DeviceSkill[]) =>
      fetchMock.mockImplementation(async () => Response.json(skillsPage(skills)));
    serveCopies([canonical]);
    render(<SkillHosts />);
    const hosts = screen.getByTestId('hosts');
    await waitFor(() => expect(hosts.textContent).toBe(canonical.hosts.join('+')));
    vi.useFakeTimers({
      toFake: ['Date', 'setTimeout', 'clearTimeout', 'setInterval', 'clearInterval'],
    });
    serveCopies([
      {
        ...canonical,
        hosts: ['agents'],
        forks: otherHosts.map((host) => ({
          host,
          path: `.${host}/skills/speak-spanish/SKILL.md`,
          description: null,
        })),
      },
    ]);
    const generation = hosts.dataset.generation;
    emitDocumentsChanged(['files']);
    await act(() => vi.advanceTimersByTimeAsync(200));
    await vi.waitFor(() => expect(hosts.dataset.generation).not.toBe(generation));
    expect(fetchMock).toHaveBeenCalledTimes(2);
    return { hosts, reunite: () => serveCopies([canonical]) };
  }

  test('an installed skill stays combined while edited copies catch up', async () => {
    const { hosts, reunite } = await splitInstalledCopies(['claude', 'cursor', 'codex']);
    await act(() => vi.advanceTimersByTimeAsync(100));
    expect(hosts.textContent).toBe('agents+claude+cursor+codex');
    reunite();
    await act(() => vi.advanceTimersByTimeAsync(300));
    await vi.waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(3));
    await act(settleRequests);
    expect(hosts.textContent).toBe('agents+claude+cursor+codex');
  });

  test('copies that split just before reads start failing are not asked for again until a change', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    await splitInstalledCopies(['claude']);
    fetchMock.mockImplementation(async () => refuse('INTERNAL_SERVER_ERROR', 'Down.'));
    await act(() => vi.advanceTimersByTimeAsync(400));
    await vi.waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(3));
    await act(settleRequests);
    for (let wait = 0; wait < 5; wait += 1) {
      await act(() => vi.advanceTimersByTimeAsync(400));
      await act(settleRequests);
    }
    expect(fetchMock).toHaveBeenCalledTimes(3);
  });

  test('a persistently edited installed copy becomes a separate fork', async () => {
    const { hosts } = await splitInstalledCopies(['claude']);
    expect(hosts.textContent).toBe('agents+claude');
    for (let retry = 0; retry < 5; retry++) await act(() => vi.advanceTimersByTimeAsync(400));
    await vi.waitFor(() => expect(hosts.textContent).toBe('agents|claude'));
  });

  test('machine skills appear when the runtime capability resolves after the first list', async () => {
    setBrainRuntime(false);
    hideDeviceSkills();
    fetchMock.mockImplementation(async (url) =>
      listed(url === 'brain:list' ? 'project-skill' : 'machine-skill'),
    );
    function Probe() {
      const state = useSkills();
      return (
        <div data-testid="names">
          {state.status === 'ready'
            ? state.data.map((skill) => skill.name).join(',')
            : state.status}
        </div>
      );
    }
    render(<Probe />);
    await waitFor(() => expect(screen.getByTestId('names').textContent).toBe('project-skill'));
    act(() => {
      serveGlobal();
      setBrainRuntime(true);
    });
    await waitFor(() =>
      expect(screen.getByTestId('names').textContent).toBe('project-skill,machine-skill'),
    );
  });

  test('a failed machine source keeps project rows and exposes a retry that reloads Global', async () => {
    setBrainRuntime(true);
    serveGlobal();
    let machineAvailable = false;
    fetchMock.mockImplementation(async (url) => {
      if (url === 'brain:list') return Response.json(skillsBody(['project-skill']));
      return machineAvailable
        ? globalListed('machine-skill')
        : refuse('INTERNAL_SERVER_ERROR', 'Machine unavailable');
    });
    function Probe() {
      const state = useSkills();
      return (
        <div>
          <div data-testid="names">
            {state.status === 'ready'
              ? state.data.map((skill) => skill.name).join(',')
              : state.status}
          </div>
          {state.machineError ? (
            <Button type="button" onClick={state.refresh}>
              Retry Global
            </Button>
          ) : null}
        </div>
      );
    }
    render(<Probe />);
    await waitFor(() => expect(screen.getByTestId('names').textContent).toBe('project-skill'));
    const retry = await screen.findByRole('button', { name: 'Retry Global' });
    machineAvailable = true;
    act(() => retry.click());
    await waitFor(() =>
      expect(screen.getByTestId('names').textContent).toBe('project-skill,machine-skill'),
    );
  });
});

describe('a server newer than the renderer', () => {
  function Probe() {
    const state = useSkills();
    return (
      <div data-testid="s">
        {state.status === 'ready'
          ? state.data.map((s) => `${s.name}:${s.unservableReason ?? 'servable'}`).join(',')
          : state.status}
      </div>
    );
  }

  test('renders the list when entries and the payload carry keys it does not know', async () => {
    const body = skillsBody(['pdf', 'notes']);
    fetchMock.mockImplementation(async () =>
      Response.json({
        ...body,
        items: body.items.map((entry, i) =>
          i === 0 ? { ...entry, unservableReason: 'name_mismatch', addedLater: 1 } : entry,
        ),
        addedLater: true,
      }),
    );

    render(<Probe />);
    await waitFor(() =>
      expect(screen.getByTestId('s').textContent).toBe('pdf:name-mismatch,notes:servable'),
    );
  });

  test('still reports an error when an entry is missing a required field', async () => {
    const errors = vi.spyOn(console, 'error').mockImplementation(() => {});
    fetchMock.mockImplementation(async () =>
      Response.json({ ...skillsBody([]), items: [{ ...brainSkill('pdf'), hosts: 'claude' }] }),
    );

    render(<Probe />);
    await waitFor(() => expect(screen.getByTestId('s').textContent).toBe('error'));
    errors.mockRestore();
  });
});

describe('a hung request cannot wedge the shared list', () => {
  test('a stalled fetch ends as an error when its deadline passes', async () => {
    const deadline = new AbortController();
    const timeout = vi.spyOn(AbortSignal, 'timeout').mockReturnValue(deadline.signal);
    const stalled = vi.fn();
    fetchMock.mockImplementation(() => {
      stalled();
      return new Promise(() => {});
    });

    function Probe() {
      const state = useSkills();
      return <div data-testid="s">{state.status}</div>;
    }
    render(<Probe />);
    await waitFor(() => expect(stalled).toHaveBeenCalled());
    expect(timeout.mock.calls[0]?.[0]).toBeGreaterThan(0);
    expect(screen.getByTestId('s').textContent).toBe('loading');

    act(() => deadline.abort(new DOMException('The read timed out.', 'TimeoutError')));
    await waitFor(() => expect(screen.getByTestId('s').textContent).toBe('error'));
  });

  test('a failed refresh keeps the last good list instead of blanking it', async () => {
    let calls = 0;
    fetchMock.mockImplementation(() => {
      calls += 1;
      return calls === 1
        ? Promise.resolve(Response.json(skillsBody(['kept'])))
        : Promise.reject(new Error('TimeoutError'));
    });

    function Probe() {
      const state = useSkills();
      return (
        <div data-testid="s">
          {state.status === 'ready' ? String(state.data.length) : state.status}
        </div>
      );
    }
    render(<Probe />);
    await waitFor(() => expect(screen.getByTestId('s').textContent).toBe('1'));

    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    emitSkillsChanged();
    await act(() => vi.advanceTimersByTimeAsync(400));
    await vi.waitFor(() => expect(calls).toBeGreaterThan(1));
    await act(settleRequests);
    expect(screen.getByTestId('s').textContent).toBe('1');
  });

  test('a failed request frees the slot — the next signal refetches for real', async () => {
    let calls = 0;
    fetchMock.mockImplementation(() => {
      calls += 1;
      return calls === 1
        ? Promise.resolve(refuse('INTERNAL_SERVER_ERROR', 'Broken.'))
        : Promise.resolve(Response.json(skillsBody(['recovered'])));
    });

    function Probe() {
      const state = useSkills();
      return (
        <div data-testid="s">
          {state.status === 'ready' ? String(state.data.length) : state.status}
        </div>
      );
    }
    render(<Probe />);
    await waitFor(() => expect(screen.getByTestId('s').textContent).toBe('error'));

    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    emitSkillsChanged();
    await act(() => vi.advanceTimersByTimeAsync(400));
    await vi.waitFor(() => expect(calls).toBeGreaterThan(1));
    await act(settleRequests);
    expect(screen.getByTestId('s').textContent).toBe('1');
  });
});
