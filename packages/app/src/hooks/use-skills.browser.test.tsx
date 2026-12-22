import { publicApiScopeEnded } from '@inkeep/openknowledge-core/public-api';
import type { SkillsListEntry } from '@inkeep/openknowledge-core/schemas/api';
import { act, cleanup, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, onTestFinished, test, vi } from 'vitest';
import { Button } from '@/components/ui/base-button';
import { getBrainScope, switchBrainScope } from '@/lib/brain-scope';
import { hideDeviceSkills, serveDeviceSkills } from '@/lib/device-skills.test-helper';
import { emitDocumentsChanged, emitSkillsChanged } from '@/lib/documents-events';
import { setBrainRuntime } from '@/lib/runtime-profile';
import { noteServerContentChanged } from '@/lib/server-content-changes';
import { isSkillsListCurrent, useSkills } from './use-skills';

vi.mock('@/lib/brain-api-fetch', () => ({
  callBrainSkills: (operation: string, init?: RequestInit) => fetch(`brain:${operation}`, init),
  callDeviceSkills: (operation: string, init?: RequestInit) => fetch(`device:${operation}`, init),
}));

const fetchMock = vi.fn<typeof fetch>();

function skillsBody(names: readonly string[]) {
  return {
    skills: names.map((name) => ({
      scope: 'project',
      name,
      path: `.agents/skills/${name}/SKILL.md`,
      installed: false,
      hosts: [],
    })),
    truncated: false,
  };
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

function globalListed(name: string): Response {
  return Response.json({
    skills: [
      {
        scope: 'global',
        name,
        path: `.agents/skills/${name}/SKILL.md`,
        installed: true,
        hosts: ['agents'],
      },
    ],
    truncated: false,
  });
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
  await act(async () => {
    for (let turn = 0; turn < 10; turn += 1) await Promise.resolve();
  });
}

beforeEach(() => {
  switchBrainScope(getBrainScope());
  fetchMock.mockReset();
  vi.stubGlobal('fetch', fetchMock);
});

afterEach(() => {
  cleanup();
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  switchBrainScope(getBrainScope());
});

describe('the skills list', () => {
  test('a read stopped because its brain is no longer shown leaves the list as it was, with no error or warning', async () => {
    serveDeviceSkills();
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    onTestFinished(() => warn.mockRestore());
    const scopeEnded = publicApiScopeEnded(
      new DOMException('The brain is no longer shown.', 'AbortError'),
    );
    fetchMock.mockRejectedValue(scopeEnded);

    render(<SkillNames id="first" />);
    await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(2));
    await settlePendingWork();

    expect(screen.getByTestId('first').textContent).toBe('loading');
    expect(warn).not.toHaveBeenCalled();
  });

  test('brain skills show while the Global skills list is still loading, and Global skills join when it answers', async () => {
    serveDeviceSkills();
    const machine = Promise.withResolvers<Response>();
    fetchMock.mockImplementation(async (input) =>
      String(input) === GLOBAL_LIST ? machine.promise : listed('brain-skill'),
    );

    render(<SkillNames id="first" />);
    await waitFor(() => expect(screen.getByTestId('first').textContent).toBe('brain-skill'));

    await act(async () => {
      machine.resolve(
        Response.json({
          skills: [
            {
              scope: 'global',
              name: 'global-skill',
              path: '.agents/skills/global-skill/SKILL.md',
              installed: true,
              hosts: ['agents'],
            },
          ],
          truncated: false,
        }),
      );
      await machine.promise;
    });
    await waitFor(() =>
      expect(screen.getByTestId('first').textContent).toBe('brain-skill,global-skill'),
    );
  });

  test('the list says its Global part is pending until Global answers for the list it belongs to, and holds one Global request at a time', async () => {
    serveDeviceSkills();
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

    const reads = skillReads();
    act(() => noteServerContentChanged(undefined));
    await waitFor(() => expect(skillReads()).toBeGreaterThan(reads));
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

  test('a list that opens while Global is still pending says so before its own read answers', async () => {
    serveDeviceSkills();
    const globalGate = Promise.withResolvers<void>();
    const brainGate = Promise.withResolvers<void>();
    onTestFinished(() => {
      globalGate.resolve();
      brainGate.resolve();
    });
    let brainHeld = false;
    fetchMock.mockImplementation(async (input) => {
      if (String(input) === GLOBAL_LIST) {
        await globalGate.promise;
        return globalListed('global-skill');
      }
      if (brainHeld) await brainGate.promise;
      return listed('brain-skill');
    });
    render(<SkillsWithGlobal />);
    await waitFor(() =>
      expect(screen.getByTestId('with-global').textContent).toBe('brain-skill|global pending'),
    );

    brainHeld = true;
    render(<SkillsWithGlobal id="late" />);
    await waitFor(() => expect(skillReads()).toBe(2));
    await settlePendingWork();
    expect(screen.getByTestId('late').textContent).toBe('brain-skill|global pending');
  });

  test('a Global read that ends with its brain leaves the next brain free to load its own Global skills', async () => {
    serveDeviceSkills();
    const scopeEnded = publicApiScopeEnded(
      new DOMException('The brain is no longer shown.', 'AbortError'),
    );
    const previousBrain = Promise.withResolvers<Response>();
    let shown: 'previous' | 'ended' | 'next' = 'previous';
    fetchMock.mockImplementation(async (input) => {
      const global = String(input) === GLOBAL_LIST;
      if (shown === 'ended') throw scopeEnded;
      if (shown === 'next') return global ? globalListed('next-global') : listed('next-brain');
      return global ? globalListed('previous-global') : previousBrain.promise;
    });
    const previous = render(<SkillsWithGlobal />);
    await waitFor(() => expect(skillReads()).toBe(1));
    act(() => noteServerContentChanged(undefined));
    previous.unmount();
    switchBrainScope(getBrainScope());
    shown = 'ended';

    await act(async () => {
      previousBrain.resolve(listed('previous-brain'));
      await settlePendingWork();
    });
    await waitFor(() => expect(globalReads()).toBe(2));
    await settlePendingWork();
    shown = 'next';

    render(<SkillsWithGlobal />);
    await waitFor(() =>
      expect(screen.getByTestId('with-global').textContent).toBe(
        'next-brain,next-global|global answered',
      ),
    );
  });

  test('a list that opens after a failed Global read asks for Global again', async () => {
    serveDeviceSkills();
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    onTestFinished(() => warn.mockRestore());
    let globalUp = false;
    fetchMock.mockImplementation(async (input) => {
      if (String(input) !== GLOBAL_LIST) return listed('brain-skill');
      return globalUp ? globalListed('global-skill') : new Response(null, { status: 503 });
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
    serveDeviceSkills();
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
  const identicalCopies: SkillsListEntry = {
    scope: 'project',
    name: 'twin',
    path: '.agents/skills/twin/SKILL.md',
    installed: true,
    hosts: ['agents', 'claude'],
  };
  const editedApart: SkillsListEntry[] = [
    { ...identicalCopies, hosts: ['agents'], conflictHosts: ['claude'] },
    {
      ...identicalCopies,
      path: '.claude/skills/twin/SKILL.md',
      hosts: ['claude'],
      conflictHosts: ['agents'],
    },
  ];

  function serveSkills(skills: readonly SkillsListEntry[]): void {
    fetchMock.mockImplementation(async () => Response.json({ skills, truncated: false }));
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
      serveSkills([identicalCopies]);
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
    serveSkills([identicalCopies]);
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
      expect(fetchMock).toHaveBeenCalledTimes(1);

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
    expect(fetchMock).toHaveBeenCalledTimes(1);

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
    expect(fetchMock).toHaveBeenCalledTimes(2);
    await vi.waitFor(() => expect(isSkillsListCurrent(shownGeneration())).toBe(true));
  });

  test('a list one consumer still shows is stale once another consumer fetched a newer one', async () => {
    fetchMock
      .mockImplementationOnce(async () => Response.json(skillsBody(['old-name'])))
      .mockImplementation(async () => Response.json(skillsBody(['new-name'])));

    function Probe({ id, enabled }: { id: string; enabled: boolean }) {
      const state = useSkills({ enabled });
      const names = state.status === 'ready' ? state.data.map((s) => s.name).join(',') : '';
      return <div data-testid={id}>{`${state.status}:${state.generation}:${names}`}</div>;
    }
    const shown = (id: string) => {
      const [status, generation, names] = (screen.getByTestId(id).textContent ?? '').split(':');
      return { status, generation: Number(generation), names };
    };

    const { rerender } = render(<Probe id="held" enabled />);
    await waitFor(() =>
      expect(shown('held')).toMatchObject({ status: 'ready', names: 'old-name' }),
    );
    rerender(<Probe id="held" enabled={false} />);

    emitDocumentsChanged(['files']);
    rerender(
      <>
        <Probe id="held" enabled={false} />
        <Probe id="fresh" enabled />
      </>,
    );
    await waitFor(() => expect(shown('fresh').names).toBe('new-name'));

    expect(shown('held').names).toBe('old-name');
    expect(isSkillsListCurrent(shown('fresh').generation)).toBe(true);
    expect(isSkillsListCurrent(shown('held').generation)).toBe(false);
  });

  test('a CC1 signal on an unrelated channel does not trigger a refetch', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });

    fetchMock.mockImplementation(async () => Response.json(skillsBody(['kept'])));

    render(<SkillNames id="names" />);
    expect(fetchMock).toHaveBeenCalledTimes(1);

    emitDocumentsChanged(['backlinks']);
    await act(() => vi.advanceTimersByTimeAsync(400));

    expect(fetchMock).toHaveBeenCalledTimes(1);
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
    const canonical: SkillsListEntry = {
      scope: 'project',
      name: 'speak-spanish',
      path: '.agents/skills/speak-spanish/SKILL.md',
      installed: true,
      hosts: ['agents', ...otherHosts],
    };
    const serveCopies = (skills: SkillsListEntry[]) =>
      fetchMock.mockImplementation(async () => Response.json({ skills, truncated: false }));
    serveCopies([canonical]);
    render(<SkillHosts />);
    const hosts = screen.getByTestId('hosts');
    await waitFor(() => expect(hosts.textContent).toBe(canonical.hosts.join('+')));
    vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout'] });
    serveCopies([
      { ...canonical, hosts: ['agents'] },
      { ...canonical, path: '.claude/skills/speak-spanish/SKILL.md', hosts: otherHosts },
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
    expect(fetchMock).toHaveBeenCalledTimes(3);
    expect(hosts.textContent).toBe('agents+claude+cursor+codex');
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
      Response.json(
        url === 'brain:list'
          ? skillsBody(['project-skill'])
          : {
              skills: [
                {
                  scope: 'global',
                  name: 'machine-skill',
                  path: '.claude/skills/machine-skill/SKILL.md',
                  installed: true,
                  hosts: ['claude'],
                },
              ],
              truncated: false,
            },
      ),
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
      serveDeviceSkills();
      setBrainRuntime(true);
    });
    await waitFor(() =>
      expect(screen.getByTestId('names').textContent).toBe('project-skill,machine-skill'),
    );
  });

  test('a failed machine source keeps project rows and exposes a retry that reloads Global', async () => {
    setBrainRuntime(true);
    serveDeviceSkills();
    let machineAvailable = false;
    fetchMock.mockImplementation(async (url) => {
      if (url === 'brain:list') return Response.json(skillsBody(['project-skill']));
      return machineAvailable
        ? Response.json({
            skills: [
              {
                scope: 'global',
                name: 'machine-skill',
                path: '.claude/skills/machine-skill/SKILL.md',
                installed: true,
                hosts: ['claude'],
              },
            ],
            truncated: false,
          })
        : new Response(JSON.stringify({ title: 'Machine unavailable' }), { status: 503 });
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
        skills: body.skills.map((entry, i) =>
          i === 0 ? { ...entry, unservableReason: 'name_mismatch', addedLater: 1 } : entry,
        ),
        addedLater: true,
      }),
    );

    render(<Probe />);
    await waitFor(() =>
      expect(screen.getByTestId('s').textContent).toBe('pdf:name_mismatch,notes:servable'),
    );
  });

  test('still reports an error when an entry is missing a required field', async () => {
    const errors = vi.spyOn(console, 'error').mockImplementation(() => {});
    fetchMock.mockImplementation(async () =>
      Response.json({ skills: [{ scope: 'project', name: 'pdf' }], truncated: false }),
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
    fetchMock.mockImplementation(
      (_url, init) =>
        new Promise((_resolve, reject) => {
          stalled();
          init?.signal?.addEventListener('abort', () => reject(init.signal?.reason));
        }),
    );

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
    expect(calls).toBeGreaterThan(1);
    await vi.waitFor(() => expect(screen.getByTestId('s').textContent).toBe('1'));
  });

  test('a failed request frees the slot — the next signal refetches for real', async () => {
    let calls = 0;
    fetchMock.mockImplementation(() => {
      calls += 1;
      return calls === 1
        ? Promise.reject(new Error('TimeoutError'))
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
    expect(calls).toBeGreaterThan(1);
    await vi.waitFor(() => expect(screen.getByTestId('s').textContent).toBe('1'));
  });
});
