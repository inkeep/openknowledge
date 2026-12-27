import { UNREADABLE_WARNINGS_TEXT } from '@inkeep/openknowledge-core/schemas/api';
import { afterEach, beforeEach, describe, expect, onTestFinished, test, vi } from 'vitest';
import { attachToastHost, isNoticeActive, toast, toastId } from '@/lib/toast';
import { renderedMessageText } from '@/test-utils/rendered-message.test-helper';
import { setBrowserBrainId } from './brain-capabilities';
import { switchBrainScope } from './brain-scope';
import { subscribeToSkillsChanged } from './documents-events';
import { setServerSkillMoves } from './server-skill-moves';
import {
  deleteSkill,
  installSkill,
  moveSkillScope,
  skillMoveMayHaveApplied,
  skillMoveRetainedBatchToast,
  skillMoveRetainedCopyToast,
} from './skills-api';

const RETAINED_INTACT = {
  kind: 'coherent',
  moveState: 'destination_retained',
  sourceState: 'intact',
} as const;
const RETAINED_LOSSY = { ...RETAINED_INTACT, sourceState: 'lossy' } as const;

const answer = vi.fn<typeof fetch>();

beforeEach(() => {
  vi.stubGlobal(
    'window',
    Object.assign(new EventTarget(), { location: new URL('http://localhost:5173/') }),
  );
  vi.stubGlobal('fetch', answer);
  setServerSkillMoves(true);
  setBrowserBrainId('brain-1');
});

afterEach(() => {
  setBrowserBrainId(null);
  setServerSkillMoves(false);
  answer.mockReset();
  vi.unstubAllGlobals();
});

function sent() {
  return answer.mock.calls.map(([url, init]) => ({
    request: `${init?.method} ${new URL(String(url)).pathname}`,
    body: JSON.parse(String(init?.body)),
  }));
}

function countSkillsChanged(): () => number {
  let seen = 0;
  subscribeToSkillsChanged(() => {
    seen += 1;
  });
  return () => seen;
}

describe('a skill move the local server makes', () => {
  test.each([
    {
      name: 'to Global with a warning',
      scopes: { fromScope: 'project', toScope: 'global' },
      asked: { fromScope: 'brain', toScope: 'global' },
      answered: {
        path: null,
        warnings: [{ code: 'incomplete', detail: 'cursor already holds another "example" skill.' }],
      },
      shown: { warnings: ['cursor already holds another "example" skill.'] },
    },
    {
      name: 'to the brain',
      scopes: { fromScope: 'global', toScope: 'project' },
      asked: { fromScope: 'global', toScope: 'brain' },
      answered: { path: '.agents/skills/example', warnings: [] },
      shown: { path: '.agents/skills/example' },
    },
    {
      name: 'with warnings this build cannot read',
      scopes: { fromScope: 'project', toScope: 'global' },
      asked: { fromScope: 'brain', toScope: 'global' },
      answered: { path: null, warnings: 'disk full' },
      shown: { warnings: [UNREADABLE_WARNINGS_TEXT] },
    },
  ] as const)(
    '$name is one request and one refresh',
    async ({ scopes, asked, answered, shown }) => {
      answer.mockResolvedValue(Response.json({ droppedLocations: [], ...answered }));
      const refreshes = countSkillsChanged();

      expect(await moveSkillScope({ name: 'example', ...scopes })).toEqual({
        ok: true,
        scope: scopes.toScope,
        droppedLocations: [],
        ...shown,
      });

      expect(sent()).toEqual([
        { request: 'POST /v1/local/skills/move-scope', body: { name: 'example', ...asked } },
      ]);
      expect(refreshes()).toBe(1);
    },
  );

  test.each([
    {
      name: 'a copy left at the destination',
      refusal: {
        code: 'STORAGE_ERROR',
        status: 503,
        data: { moveState: 'destination_retained', sourceState: 'intact' },
      },
      outcome: RETAINED_INTACT,
      mayHaveApplied: true,
    },
    {
      name: 'an occupant nobody could identify',
      refusal: {
        code: 'DOCUMENT_ALREADY_EXISTS',
        status: 409,
        data: { moveState: 'nothing_written', retentionLedger: 'occupant_unverifiable' },
      },
      outcome: {
        kind: 'coherent',
        moveState: 'nothing_written',
        retentionLedger: 'occupant_unverifiable',
      },
      mayHaveApplied: false,
    },
    {
      name: 'a code for its detail, which is not shown',
      refusal: {
        code: 'BAD_REQUEST',
        status: 400,
        data: { moveState: 'nothing_written', detail: 'SAME_STORAGE' },
      },
      outcome: { kind: 'coherent', moveState: 'nothing_written' },
      mayHaveApplied: false,
    },
    {
      name: 'an answer lost on the way',
      refusal: null,
      outcome: { kind: 'coherent' },
      mayHaveApplied: true,
    },
  ] as const)(
    'a failed move reports $name and refreshes the list',
    async ({ refusal, outcome, mayHaveApplied }) => {
      const message = 'The source could not be removed.';
      if (refusal === null) answer.mockRejectedValue(new Error(message));
      else {
        const { status, code, data } = refusal;
        answer.mockResolvedValue(
          Response.json({ code, message, data: { droppedLocations: [], ...data } }, { status }),
        );
      }
      const refreshes = countSkillsChanged();

      const moved = await moveSkillScope({
        name: 'example',
        fromScope: 'project',
        toScope: 'global',
      });

      expect(moved).toEqual({
        ok: false,
        error: message,
        outcome,
        droppedLocations: [],
        ...(refusal === null ? { unconfirmed: true } : {}),
      });
      expect(skillMoveMayHaveApplied(moved)).toBe(mayHaveApplied);
      expect(refreshes()).toBe(1);
    },
  );
});

test('a move whose brain changes before it is sent reaches neither brain', async () => {
  vi.stubGlobal('requestAnimationFrame', (run: () => void) => setTimeout(run, 0));
  onTestFinished(() => switchBrainScope({ brainPath: null }));

  const moving = moveSkillScope({ name: 'example', fromScope: 'project', toScope: 'global' });
  switchBrainScope({ brainPath: '/projects/another-brain' });
  const moved = await moving;

  expect(moved.ok).toBe(false);
  expect(skillMoveMayHaveApplied(moved)).toBe(false);
  expect(answer).not.toHaveBeenCalled();
});

describe('the notice about a copy a failed move left behind', () => {
  test.each([
    [
      'an occupant the server could not identify',
      {
        kind: 'coherent',
        moveState: 'nothing_written',
        retentionLedger: 'occupant_unverifiable',
      },
      "couldn't confirm what it is",
    ],
    [
      'an occupant whose record the server could not read',
      { kind: 'coherent', moveState: 'nothing_written', retentionLedger: 'unreadable' },
      "couldn't confirm what it is",
    ],
    ['a source verified intact', RETAINED_INTACT, 'Remove that copy, then retry the move.'],
    [
      'a source that lost files',
      RETAINED_LOSSY,
      "Don't delete it before comparing it with the original",
    ],
    [
      'a report that contradicts itself while it claims an intact source',
      { ...RETAINED_INTACT, kind: 'unverified' },
      "Don't delete anything there before comparing it with the original",
    ],
    [
      'a report this build cannot read at all',
      { kind: 'unverified' },
      "Don't delete anything there before comparing it with the original",
    ],
  ] as const)('%s stays until closed and says what is safe', (_name, outcome, advice) => {
    const notice = skillMoveRetainedCopyToast({ outcome, name: 'example', toScope: 'project' });

    const text = renderedMessageText(notice?.description);
    expect(text).toContain(advice);
    expect(text).toMatch(/\bexample\b.*\bBrain\b|\bBrain\b.*\bexample\b/);
    expect(notice).toMatchObject({ scope: 'brain', lifetime: { kind: 'until-closed' } });
  });

  test('is not shown when the server accounted for everything', () => {
    expect(
      skillMoveRetainedCopyToast({
        outcome: { kind: 'coherent', moveState: 'nothing_written' },
        name: 'example',
        toScope: 'project',
      }),
    ).toBeUndefined();
  });

  test('has its own id for each skill, so one does not replace another', () => {
    const [alpha, beta] = ['alpha', 'beta'].map(
      (name) =>
        skillMoveRetainedCopyToast({ outcome: RETAINED_INTACT, name, toScope: 'project' })?.id,
    );

    expect(alpha).not.toBe(beta);
  });
});

describe('the one notice for a batch of failed moves', () => {
  function summary(failures: Parameters<typeof skillMoveRetainedBatchToast>[0]['failures']) {
    const notice = skillMoveRetainedBatchToast({
      failures,
      moved: 1,
      total: failures.length + 1,
      toScope: 'project',
    });
    return (
      notice && {
        title: renderedMessageText(notice.title),
        description: renderedMessageText(notice.description),
      }
    );
  }

  test('names each skill that left a copy, and one doubtful copy forbids removing any', () => {
    expect(
      summary([
        { name: 'alpha', outcome: RETAINED_INTACT },
        { name: 'beta', outcome: RETAINED_LOSSY },
        { name: 'beta', outcome: RETAINED_INTACT },
        { name: 'delta', outcome: RETAINED_INTACT },
        { name: 'gamma', outcome: { kind: 'coherent', moveState: 'destination_removed' } },
      ]),
    ).toEqual({
      title: 'Moved 1 of 6 skills to Brain',
      description: expect.stringContaining(
        "in Brain for: alpha, beta, delta. Don't delete anything there before comparing it",
      ),
    });
  });

  test('offers to remove the copies when every original is intact, and names at most three', () => {
    expect(
      summary(
        ['alpha', 'beta', 'gamma', 'delta', 'epsilon'].map((name) => ({
          name,
          outcome: RETAINED_INTACT,
        })),
      )?.description,
    ).toMatch(/for: alpha, beta, gamma and 2 more\..*remove those copies/);
  });

  test('is not shown when no copy was left', () => {
    expect(
      summary([{ name: 'gamma', outcome: { kind: 'coherent', moveState: 'destination_removed' } }]),
    ).toBeUndefined();
  });
});

describe('the batch notice as its skills are dealt with', () => {
  const batchId = (scope: 'project' | 'global') => toastId(`skill-move-retained-batch:${scope}`);

  async function openTray() {
    toast.clearAll();
    const shown = new Map<string, { readonly text: string; readonly closeByHand: () => void }>();
    const detach = attachToastHost({
      add: ({ id = '', data, onClose }) => {
        shown.set(id, {
          text: `${renderedMessageText(data?.title)}. ${renderedMessageText(data?.description)}`,
          closeByHand: () => {
            shown.delete(id);
            onClose?.();
          },
        });
        return id;
      },
      close: (id) => {
        if (id === undefined) shown.clear();
        else shown.delete(id);
      },
    });
    onTestFinished(() => {
      toast.clearAll();
      detach();
    });
    await Promise.resolve();
    return shown;
  }

  function showBatch(
    toScope: 'project' | 'global',
    failures: Parameters<typeof skillMoveRetainedBatchToast>[0]['failures'],
  ) {
    const notice = skillMoveRetainedBatchToast({
      failures,
      moved: 0,
      total: failures.length,
      toScope,
    });
    if (notice === undefined) throw new Error('Expected a retained warning');
    toast.show(notice);
  }

  const intact = (name: string) => ({ name, outcome: RETAINED_INTACT });

  function moveToGlobal(name: string) {
    answer.mockResolvedValueOnce(Response.json({ path: null, droppedLocations: [], warnings: [] }));
    return moveSkillScope({ name, fromScope: 'project', toScope: 'global' });
  }

  test('drops each skill whose retry succeeds and leaves with the last one', async () => {
    const tray = await openTray();
    showBatch('global', [intact('alpha'), intact('beta')]);
    expect(isNoticeActive(batchId('global'), 'until-closed')).toBe(true);
    const own = skillMoveRetainedCopyToast({
      outcome: RETAINED_INTACT,
      name: 'alpha',
      toScope: 'global',
    });
    if (own === undefined) throw new Error('Expected a retained warning');
    toast.show({ title: "Couldn't move alpha", ...own });

    await moveToGlobal('unrelated');
    expect(tray.get(batchId('global'))?.text).toContain('for: alpha, beta. Each original');

    await moveToGlobal('alpha');
    expect(tray.get(batchId('global'))?.text).toMatch(
      /^Moved 0 of 2 skills to Global\. .* for: beta\. Each original/,
    );
    expect(tray.has(own.id)).toBe(false);

    await moveToGlobal('beta');
    expect([...tray]).toEqual([]);
  });

  test('names an earlier batch behind the latest while it is open, a doubtful one doubtful, and starts afresh once it was closed', async () => {
    const tray = await openTray();
    showBatch('global', [{ name: 'alpha', outcome: RETAINED_LOSSY }, intact('beta')]);
    showBatch('global', [intact('delta'), intact('alpha')]);
    expect(tray.get(batchId('global'))?.text).toContain(
      "for: delta, alpha, beta. Don't delete anything there before comparing it",
    );

    tray.get(batchId('global'))?.closeByHand();
    showBatch('global', [intact('gamma')]);
    expect(tray.get(batchId('global'))?.text).toContain('for: gamma. Each original');
  });

  test('stays closed when the user closed it before a retry succeeds', async () => {
    const tray = await openTray();
    showBatch('global', [intact('alpha'), intact('beta')]);
    tray.get(batchId('global'))?.closeByHand();

    await moveToGlobal('alpha');

    expect([...tray]).toEqual([]);
    expect(isNoticeActive(batchId('global'))).toBe(false);
  });

  test('about Global outlives a change of brain, still following its skills, and one about the brain does not', async () => {
    const tray = await openTray();
    showBatch('global', [{ name: 'alpha', outcome: RETAINED_LOSSY }, intact('beta')]);
    showBatch('project', [intact('gamma'), intact('delta')]);
    expect([...tray.keys()]).toEqual([batchId('global'), batchId('project')]);

    switchBrainScope({ brainPath: '/projects/b1058f9d-ef68-4ce4-88f1-02eab6d09ae4/' });
    onTestFinished(() => switchBrainScope({ brainPath: null }));

    expect(tray.has(batchId('project'))).toBe(false);
    expect(isNoticeActive(batchId('global'), 'until-closed')).toBe(true);
    expect(tray.get(batchId('global'))?.text).toContain("for: alpha, beta. Don't delete");

    setBrowserBrainId('brain-1');
    await moveToGlobal('beta');
    expect(tray.get(batchId('global'))?.text).toContain("for: alpha. Don't delete");
  });

  test('drops a skill whose kept copy is deleted, but not for deleting one tool copy of it', async () => {
    const tray = await openTray();
    showBatch('project', [{ name: 'alpha', outcome: RETAINED_LOSSY }, intact('beta')]);
    const copyAt = (path: string) =>
      answer.mockImplementation(async (url, init) => {
        if (String(url).includes('/folders/lookup'))
          return Response.json({ kind: 'folder', id: 'fld_alpha', path: '.agents/skills/alpha' });
        return Response.json(
          init?.method === 'DELETE' ? { existed: true, warnings: [] } : { path, forks: [] },
        );
      });

    copyAt('.claude/skills/alpha/SKILL.md');
    expect(
      await deleteSkill('project', 'alpha', {
        host: 'claude',
        path: '.claude/skills/alpha/SKILL.md',
      }),
    ).toMatchObject({ ok: true });
    expect(tray.get(batchId('project'))?.text).toContain("for: alpha, beta. Don't delete");

    copyAt('.agents/skills/alpha/SKILL.md');
    await deleteSkill('project', 'alpha', {
      host: undefined,
      path: '.agents/skills/alpha/SKILL.md',
    });
    expect(tray.get(batchId('project'))?.text).toContain('for: beta. Each original');
  });
});

describe('a refused move of a brain skill to .agents', () => {
  test.each([
    [
      'a link that loops',
      { status: 400, code: 'BAD_REQUEST', data: { type: 'urn:openknowledge:error:symlink-loop' } },
      { error: 'That link would loop back on itself.' },
    ],
    [
      'a link that leaves the brain',
      { status: 400, code: 'PATH_ESCAPE' },
      { error: 'A link can only point to something inside this brain.' },
    ],
    [
      'a name something else holds',
      { status: 409, code: 'DOCUMENT_ALREADY_EXISTS', data: {} },
      { error: '.agents/skills/alpha already holds something else.', reason: 'name-taken' },
    ],
  ] as const)('for %s says so', async (_name, { status, ...problem }, refused) => {
    answer.mockResolvedValue(
      Response.json(
        { message: '.agents/skills/alpha already holds something else.', ...problem },
        { status },
      ),
    );

    expect(await installSkill({ scope: 'project', name: 'alpha' })).toMatchObject({
      ok: false,
      ...refused,
    });
  });
});
