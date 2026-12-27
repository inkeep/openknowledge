import { CloudBrainIdSchema, CloudServerSchema } from '@inkeep/openknowledge-core/names';
import { afterEach, beforeAll, describe, expect, onTestFinished, test, vi } from 'vitest';
import { brainSkill, refuse, serveBrain } from '@/test-utils/brain-stand-in.test-helper';
import { assetItem, documentItem } from '@/test-utils/file-items.test-helper';
import { enterBrain, switchBrainScope } from './brain-scope';
import { createDesktopClients } from './data/clients/desktop-clients';
import { installClients } from './data/clients/installed-clients';
import { createLocalEndpointStandIn } from './data/clients/local-endpoint-stand-in.test-helper';
import { readSkillList } from './data/skill-lists';
import { deviceSkill, hideDeviceSkills, serveDeviceSkills } from './device-skills.test-helper';
import { subscribeToSkillsChanged } from './documents-events';
import { i18n } from './i18n';
import { setServerSkillMoves } from './server-skill-moves';
import {
  createSkill,
  deleteSkill,
  deleteSkillFile,
  duplicateSkill,
  fetchInstalledSkillPreview,
  importSkill,
  importSkillsBulk,
  installSkill,
  loadSkillFileText,
  moveSkill,
  moveSkillScope,
  reimportSkill,
  reimportSkillsBulk,
  renameSkillFile,
  resolveGlobalSkillFork,
  resolveSkillRef,
  revertSkill,
  SkillsListResponseSchema,
  skillMoveMayHaveApplied,
  skillWriteMayHaveApplied,
  writeSkillFile,
} from './skills-api';

const local = vi.hoisted(() => ({ connectLocalApi: vi.fn() }));

const uploads = vi.hoisted(() => ({ runUpload: vi.fn() }));

vi.mock('@inkeep/openknowledge-core/uploads', async (importOriginal) => {
  const original = await importOriginal<typeof import('@inkeep/openknowledge-core/uploads')>();
  uploads.runUpload.mockImplementation(original.runUpload);
  return { ...original, runUpload: uploads.runUpload };
});

vi.mock('@/lib/local-api-client', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/local-api-client')>()),
  connectLocalApi: local.connectLocalApi,
}));

const BRAIN_ID = CloudBrainIdSchema.parse('b1058f9d-ef68-4ce4-88f1-02eab6d09ae4');
const CLOUD_SERVER = CloudServerSchema.parse('https://cloud.test');

const DEMO = { scope: 'project', name: 'demo', host: undefined } as const;

afterEach(() => {
  vi.unstubAllGlobals();
  local.connectLocalApi.mockReset();
});

test('updating Global skills from their source updates the Global skill, not the brain skill of the same name', async () => {
  const brain = serveBrain([brainSkill('notes')]);
  const endpoint = serveDeviceSkills();
  const notes = deviceSkill('notes', {
    origin: {
      source: 'owner/repo',
      publisher: null,
      skill: null,
      marketplaceUrl: null,
      importedAt: '2026-12-06T00:00:00.000Z',
      autoUpdate: null,
    },
  });
  endpoint.answerLocal('device.skills.get', () => notes);
  endpoint.answerLocal('device.skills.reimport', () => ({
    ...notes,
    updated: true,
    source: 'owner/repo',
  }));

  expect(await reimportSkillsBulk({ names: ['notes'], scope: 'global' })).toMatchObject({
    ok: true,
    updated: 1,
    results: [{ requested: 'notes', status: 'updated' }],
  });
  expect(endpoint.requests.map(({ method, url }) => `${method} ${url.pathname}`)).toEqual([
    'GET /v1/local/device/skills/notes',
    'POST /v1/local/device/skills/notes/reimport',
  ]);
  expect(brain.requests).toEqual([]);
});

test('updating Global skills with no local server refuses instead of touching the brain', async () => {
  const brain = serveBrain([brainSkill('notes')]);
  local.connectLocalApi.mockResolvedValue(undefined);

  expect(await reimportSkillsBulk({ names: ['notes'], scope: 'global' })).toEqual({
    ok: false,
    error: 'This action is unavailable on this server',
  });
  expect(brain.requests).toEqual([]);
});

test('a link inside a Global skill resolves to the Global skill before a brain skill of the same name', async () => {
  const brain = serveBrain([brainSkill('notes')]);
  serveDeviceSkills().answerLocal('device.skills.get', () =>
    deviceSkill('notes', { path: '.claude/skills/notes/SKILL.md' }),
  );

  expect(await resolveSkillRef({ ref: 'notes', scope: 'global' })).toEqual({
    ok: true,
    kind: 'local',
    scope: 'global',
    name: 'notes',
    dir: '.claude/skills/notes',
  });
  expect(brain.requests).toEqual([]);
});

test('a link inside a Global skill to a name only the brain has resolves to the brain skill', async () => {
  serveBrain([brainSkill('notes')]);
  serveDeviceSkills().answerLocal('device.skills.get', () =>
    refuse('NOT_FOUND', 'Skill not found.'),
  );

  expect(await resolveSkillRef({ ref: 'notes', scope: 'global' })).toEqual({
    ok: true,
    kind: 'local',
    scope: 'project',
    name: 'notes',
    dir: '.agents/skills/notes',
  });
});

test.each([
  {
    answered: 'an answer that was cut off',
    answer: () =>
      new Response('{"name":"notes","descri', { headers: { 'content-type': 'application/json' } }),
    error: "The server's answer couldn't be read. Try again.",
  },
  {
    answered: 'a sign-in page',
    answer: () =>
      new Response('<p>Sign in</p>', { headers: { 'content-type': 'text/html; charset=utf-8' } }),
    error:
      'Something other than the OpenKnowledge server answered. A proxy, firewall or sign-in page may be in the way. Check your network and try again.',
  },
  {
    answered: 'a refusal',
    answer: () => refuse('NOT_FOUND', 'Skill not found.'),
    error: 'Skill not found.',
  },
  {
    answered: 'a lost connection to a brain on this computer',
    answer: () => Promise.reject(new TypeError('Failed to fetch')),
    error: 'The server is unavailable right now. Try again in a moment.',
  },
])('previewing an installed skill after $answered says "$error"', async ({ answer, error }) => {
  serveBrain().answer('brains.skills.get', answer);

  expect(await fetchInstalledSkillPreview({ scope: 'project', name: 'notes' })).toEqual({
    ok: false,
    error,
  });
});

describe('a file the brain keeps as bytes rather than as a document', () => {
  function serveStoredFile(path: string, bytes: BodyInit) {
    const brain = serveBrain([brainSkill('demo')]);
    brain.answer('brains.documents.content.lookup', () => refuse('NOT_FOUND', 'Not a document.'));
    brain.serveFile(`.agents/skills/demo/${path}`, bytes);
    return loadSkillFileText({ ...DEMO, path });
  }

  test('opens as text when it is text', async () => {
    expect(await serveStoredFile('assets/logo.svg', '<svg/>')).toEqual({
      ok: true,
      text: '<svg/>',
    });
  });

  test('opens as empty text when it is empty', async () => {
    expect(await serveStoredFile('assets/logo.svg', '')).toEqual({ ok: true, text: '' });
  });

  test('opens by its brain path when it is not text, whatever its name encodes to', async () => {
    expect(await serveStoredFile('assets/my logo.png', new Uint8Array([0xff, 0xfe, 0]))).toEqual({
      ok: true,
      text: '',
      storedFile: { assetPath: '.agents/skills/demo/assets/my logo.png' },
    });
  });
});

function serveSkillFile() {
  const brain = serveBrain([brainSkill('demo')]);
  brain.answer('brains.documents.lookup', () => documentItem('.agents/skills/demo/a.md'));
  brain.answer('brains.documents.content.lookup', () => ({
    document: documentItem('.agents/skills/demo/a.md'),
    content: 'one',
    etag: '"one"',
  }));
  return brain;
}

test.each([
  ['TIMEOUT', 408, true],
  ['CONFLICT', 409, false],
  ['BAD_GATEWAY', 502, true],
  ['GATEWAY_TIMEOUT', 504, true],
] as const)(
  'skill file deletion reports an uncertain outcome only for a lost answer (%s)',
  async (code, status, unconfirmed) => {
    serveSkillFile().answer('brains.documents.delete', () =>
      Response.json({ code, message: 'No answer.' }, { status }),
    );
    expect(await deleteSkillFile({ ...DEMO, path: 'a.md' })).toEqual({
      ok: false,
      error: 'No answer.',
      ...(unconfirmed ? { unconfirmed } : {}),
    });
  },
);

test('a delete that committed before its receipt failed still removes the file', async () => {
  serveSkillFile().answer('brains.documents.delete', () =>
    refuse('STORAGE_ERROR', 'A later step failed.', undefined, { committed: true }),
  );
  expect(await deleteSkillFile({ ...DEMO, path: 'a.md' })).toMatchObject({
    ok: true,
    existed: true,
  });
});

beforeAll(() => i18n.activate('en'));

const DEMO_PATH = '.agents/skills/demo/SKILL.md';

const SKILL_WRITES = [
  {
    write: 'creating a skill',
    operation: 'brains.skills.replace',
    send: () => createSkill({ scope: 'project', name: 'demo', description: '' }),
  },
  {
    write: 'importing a skill',
    operation: 'brains.skills.import',
    send: () => importSkill({ scope: 'project', source: 'acme/skills', skill: 'demo' }),
  },
  {
    write: 'duplicating a skill',
    operation: 'brains.skills.duplicate',
    send: () => duplicateSkill({ ...DEMO, existingNames: new Set() }),
  },
  {
    write: 'renaming a skill',
    operation: 'brains.skills.rename',
    send: () => moveSkill({ ...DEMO, fromName: 'demo', toName: 'show' }),
  },
  {
    write: 'deleting a skill',
    operation: 'brains.skills.delete',
    send: () => deleteSkill('project', 'demo', { host: undefined, path: DEMO_PATH }),
  },
  {
    write: 'moving a skill to .agents',
    operation: 'brains.skills.moveToAgents',
    send: () => installSkill(DEMO),
  },
  { write: 'saving a skill file', operation: 'brains.documents.content.write', send: save },
  {
    write: 'renaming a skill file',
    operation: 'brains.documents.move',
    send: () => renameSkillFile({ ...DEMO, from: 'a.md', to: 'b.md' }),
  },
  {
    write: 'deleting a skill file',
    operation: 'brains.documents.delete',
    send: () => deleteSkillFile({ ...DEMO, path: 'a.md' }),
  },
] as const;

function countSkillReads() {
  const reread = vi.fn();
  subscribeToSkillsChanged(reread);
  return reread;
}

const droppedConnection = () => Promise.reject(new TypeError('Failed to fetch'));

describe.each(SKILL_WRITES)('$write', ({ operation, send }) => {
  test.each([
    ['the connection drops', droppedConnection],
    ['a proxy gives up waiting', () => refuse('GATEWAY_TIMEOUT', 'No answer.')],
  ])('is unconfirmed and reads the skills again when %s', async (_cause, answer) => {
    serveSkillFile().answer(operation, answer);
    const reread = countSkillReads();

    expect(await send()).toMatchObject({ ok: false, unconfirmed: true });
    expect(reread).toHaveBeenCalled();
  });

  test('is refused, not unconfirmed, when the server says no', async () => {
    serveSkillFile().answer(operation, () => refuse('FORBIDDEN', 'You can only read here.'));
    const reread = countSkillReads();

    const refused = await send();
    expect(refused).toMatchObject({ ok: false });
    expect(refused).not.toHaveProperty('unconfirmed');
    expect(reread).not.toHaveBeenCalled();
  });
});

test.each([
  ['updating', 'brains.skills.reimport', reimportSkill],
  ['reverting', 'brains.skills.revert', revertSkill],
] as const)(
  '%s a skill reads the skills again only when it may have applied',
  async (_write, operation, send) => {
    const brain = serveBrain([brainSkill('demo')]);
    const reread = countSkillReads();
    brain.answer(operation, () => refuse('FORBIDDEN', 'You can only read here.'));
    await expect(send({ name: 'demo' })).rejects.toThrow();
    expect(reread).not.toHaveBeenCalled();

    brain.answer(operation, droppedConnection);
    const lost = await send({ name: 'demo' }).catch((error: unknown) => error);
    expect(skillWriteMayHaveApplied(lost)).toBe(true);
    expect(reread).toHaveBeenCalledTimes(1);
  },
);

test('settling the copies of a Global skill is unconfirmed when the answer is lost', async () => {
  vi.stubGlobal('window', new EventTarget());
  serveDeviceSkills([deviceSkill('demo')]).answerLocal(
    'device.skills.resolveFork',
    droppedConnection,
  );
  const reread = countSkillReads();

  expect(await resolveGlobalSkillFork({ name: 'demo', keep: 'agents' })).toMatchObject({
    ok: false,
    unconfirmed: true,
  });
  expect(reread).toHaveBeenCalled();
});

test('a delete that removed only some copies says so and reads the skills again', async () => {
  serveBrain([brainSkill('demo')]).answer('brains.skills.delete', () =>
    refuse('STORAGE_ERROR', 'The copy in .claude/skills was already deleted.', undefined, {
      committed: true,
    }),
  );
  const reread = countSkillReads();

  expect(await deleteSkill('project', 'demo', { host: undefined, path: DEMO_PATH })).toEqual({
    ok: false,
    error: 'The copy in .claude/skills was already deleted.',
  });
  expect(reread).toHaveBeenCalled();
});

test.each([
  {
    lookup: 'lost its connection',
    answer: droppedConnection,
    error: 'The server is unavailable right now. Try again in a moment.',
  },
  {
    lookup: 'got no answer in time',
    answer: () =>
      Promise.reject(new DOMException('Request timed out after 30000ms', 'TimeoutError')),
    error: 'The server is unavailable right now. Try again in a moment.',
  },
  {
    lookup: 'was cut off',
    answer: () =>
      new Response('{"kind":"folder","id":"', { headers: { 'content-type': 'application/json' } }),
    error: "The server's answer couldn't be read. Try again.",
  },
])(
  'a delete whose folder lookup $lookup sent nothing, so it is not unconfirmed',
  async ({ answer, error }) => {
    const brain = serveBrain([brainSkill('demo')]);
    brain.answer('brains.folders.lookup', answer);

    const failed = await deleteSkill('project', 'demo', { host: undefined, path: DEMO_PATH });

    expect(failed).toEqual({ ok: false, error });
    expect(brain.sent('brains.skills.delete')).toEqual([]);
  },
);

const GLOBAL_COPY = { ...DEMO, scope: 'global', host: 'claude' } as const;

test.each([
  {
    change: 'a save',
    lookup: 'device.skills.files.get',
    write: () =>
      writeSkillFile({ ...DEMO, scope: 'global', path: 'a.md', content: 'two', base: 'one' }),
  },
  {
    change: 'a deletion in one copy',
    lookup: 'device.skills.get',
    write: () => deleteSkillFile({ ...GLOBAL_COPY, path: 'a.md' }),
  },
  {
    change: 'the preview',
    lookup: 'device.skills.get',
    write: () => fetchInstalledSkillPreview({ scope: 'global', name: 'demo' }),
  },
] as const)(
  '$change of a Global skill whose lookup loses its connection does not blame the cloud, though a Cloud brain is open',
  async ({ lookup, write }) => {
    vi.stubGlobal(
      'window',
      Object.assign(new EventTarget(), { location: { pathname: '/acme/handbook' } }),
    );
    serveDeviceSkills([deviceSkill('demo')]).answerLocal(lookup, droppedConnection);

    expect(await write()).toMatchObject({
      ok: false,
      error: 'The server is unavailable right now. Try again in a moment.',
    });
  },
);

test('a Global skill file whose read loses its connection says so, though a Cloud brain is open', async () => {
  vi.stubGlobal(
    'window',
    Object.assign(new EventTarget(), { location: { pathname: '/acme/handbook' } }),
  );
  serveDeviceSkills([deviceSkill('demo')]).answerLocal(
    'device.skills.files.get',
    droppedConnection,
  );

  expect(await loadSkillFileText({ ...DEMO, scope: 'global', path: 'a.md' })).toEqual({
    ok: false,
    message: 'The server is unavailable right now. Try again in a moment.',
  });
});

test('adding several skills stops at a lost answer without calling that skill failed', async () => {
  const brain = serveBrain();
  brain.answer('brains.skills.import', async (request) => {
    const { skill }: { skill: string } = await request.json();
    if (skill === 'b') return refuse('GATEWAY_TIMEOUT', 'No answer.');
    return skill === 'c' ? droppedConnection() : { ...brainSkill(skill), outcome: 'created' };
  });

  expect(
    await importSkillsBulk({
      source: 'acme/skills',
      skills: ['a', 'b', 'c', 'd'],
      scope: 'project',
    }),
  ).toMatchObject({
    ok: true,
    imported: 1,
    failed: 1,
    results: [
      { requested: 'a', status: 'imported' },
      { requested: 'b', status: 'unconfirmed' },
      { requested: 'c', status: 'unconfirmed' },
      {
        requested: 'd',
        status: 'failed',
        error: "Not attempted, because the change to c couldn't be confirmed.",
      },
    ],
  });
});

test('a save and a rename that did not reach the transport report they were unsent', async () => {
  serveBrain().answer('brains.skills.get', () => {
    throw new TypeError('Failed to fetch');
  });
  expect(await save()).toMatchObject({ ok: false, unsent: true });
  expect(await renameSkillFile({ ...DEMO, from: 'a.md', to: 'b.md' })).toMatchObject({
    ok: false,
    unsent: true,
  });
});

function save() {
  return writeSkillFile({ ...DEMO, path: 'a.md', content: 'two', base: 'one' });
}

test('a global create refused because the file exists reports it exists', async () => {
  const endpoint = serveDeviceSkills();
  const sent: unknown[] = [];
  endpoint.answerLocal('device.skills.files.replace', async (request) => {
    sent.push(await request.json());
    return refuse(
      'PRECONDITION_FAILED',
      'The file already exists, so nothing was written.',
      undefined,
      { etag: '"sha256-there"' },
    );
  });

  expect(
    await writeSkillFile({
      ...DEMO,
      scope: 'global',
      path: 'references/notes.md',
      content: '# notes\n',
      createOnly: true,
    }),
  ).toEqual({
    ok: false,
    error: 'A file named references/notes.md already exists in this skill.',
    exists: true,
  });
  expect(sent).toEqual([{ text: '# notes\n', ifNoneMatch: '*' }]);
});

test('a save refused while the file is busy is not a conflict', async () => {
  serveSkillFile().answer('brains.documents.content.write', () =>
    refuse('SERVICE_UNAVAILABLE', 'busy', undefined, {
      type: 'urn:openknowledge:error:concurrent-operation',
    }),
  );

  expect(await save()).toEqual({ ok: false, error: 'busy' });
});

test('a skill move to Global that is out when the brain changes reads as possibly applied', async () => {
  onTestFinished(() => switchBrainScope({ brainPath: null }));
  vi.stubGlobal('window', new EventTarget());
  vi.stubGlobal('requestAnimationFrame', (run: () => void) => setTimeout(run, 0));
  const endpoint = createLocalEndpointStandIn();
  onTestFinished(hideDeviceSkills);
  installClients(
    createDesktopClients({
      cloudServer: CLOUD_SERVER,
      ...endpoint.inputs,
      fetch: (url, init) => {
        const { signal } = init;
        return Promise.race([
          endpoint.inputs.fetch(url, init),
          new Promise<never>((_resolve, reject) => {
            signal?.addEventListener('abort', () => reject(signal.reason), { once: true });
          }),
        ]);
      },
    }),
  );
  enterBrain({
    brain: {
      host: 'cloud',
      account: { server: CLOUD_SERVER, accountId: 'account-a' },
      workspaceId: 'workspace-1',
      brainId: BRAIN_ID,
    },
    name: 'Field notes',
  });
  const moveSent = Promise.withResolvers<unknown>();
  endpoint.answerLocal('device.skills.moveScope', async (request) => {
    moveSent.resolve({ path: new URL(request.url).pathname, ...(await request.json()) });
    return new Promise<Response>(() => {});
  });

  const moving = moveSkillScope({ name: 'demo', fromScope: 'project', toScope: 'global' });
  expect(await moveSent.promise).toEqual({
    path: '/v1/local/device/skills/demo/move-scope',
    brainId: BRAIN_ID,
    fromScope: 'brain',
    toScope: 'global',
  });
  switchBrainScope({ brainPath: '/projects/another-brain' });
  const result = await moving;

  expect(result).toMatchObject({ ok: false, cut: 'in-flight' });
  expect(skillMoveMayHaveApplied(result)).toBe(true);
});

test('a move to Global whose answer is lost is unconfirmed', async () => {
  vi.stubGlobal(
    'window',
    Object.assign(new EventTarget(), {
      location: { origin: 'http://localhost:5173', protocol: 'http:', pathname: '/' },
    }),
  );
  vi.stubGlobal('requestAnimationFrame', (run: () => void) => setTimeout(run, 0));
  serveDeviceSkills().answerLocal('device.skills.moveScope', droppedConnection);
  enterBrain({
    brain: {
      host: 'cloud',
      account: { server: CLOUD_SERVER, accountId: 'account-a' },
      workspaceId: 'workspace-1',
      brainId: BRAIN_ID,
    },
    name: 'Field notes',
  });
  onTestFinished(() => switchBrainScope({ brainPath: null }));

  expect(
    await moveSkillScope({ name: 'demo', fromScope: 'project', toScope: 'global' }),
  ).toMatchObject({ ok: false, unconfirmed: true });
});

test('a server skill move whose brain changes while its client loads sends nothing to either brain', async () => {
  setServerSkillMoves(true);
  const actual =
    await vi.importActual<typeof import('@/lib/local-api-client')>('@/lib/local-api-client');
  await import('@inkeep/openknowledge-core/local-api');
  local.connectLocalApi.mockImplementation((options) => actual.connectLocalApi(options));
  onTestFinished(() => {
    setServerSkillMoves(false);
    switchBrainScope({ brainPath: null });
  });
  vi.stubGlobal(
    'window',
    Object.assign(new EventTarget(), {
      location: { origin: 'http://localhost:5173', protocol: 'http:', pathname: '/' },
    }),
  );
  vi.stubGlobal('requestAnimationFrame', (run: () => void) => setTimeout(run, 0));
  const sent: string[] = [];
  vi.stubGlobal(
    'fetch',
    vi.fn(async (input: string | URL | Request, init: RequestInit = {}) => {
      init.signal?.throwIfAborted();
      sent.push(String(input instanceof Request ? input.url : input));
      return Response.json({ path: '.agents/skills/demo' });
    }),
  );

  const moving = moveSkillScope({ name: 'demo', fromScope: 'project', toScope: 'global' });
  switchBrainScope({ brainPath: '/projects/another-brain' });
  const result = await moving;

  expect(sent).toEqual([]);
  expect(result.ok).toBe(false);
});

describe('the skills list', () => {
  test('ignores what a newer server adds to the list and to each skill', async () => {
    const listed = {
      ...brainSkill('pdf', { unservableReason: 'too_large', size: null }),
      fieldFromTheFuture: { nested: true },
    };
    serveBrain().answer('brains.skills.list', () =>
      Response.json({
        items: [{ ...listed, unservableReason: 'reason_from_the_future' }],
        nextCursor: null,
        etag: 'v1',
        hostAliases: {},
        fieldFromTheFuture: 'next',
      }),
    );

    const answered = await readSkillList('project');

    expect(answered).toMatchObject({
      revision: 'v1',
      skills: [{ scope: 'project', name: 'pdf', unservableReason: 'reason-from-the-future' }],
    });
    expect(JSON.stringify(answered)).not.toContain('fieldFromTheFuture');
  });

  test('refuses a list that no longer fits its schema', async () => {
    serveBrain().answer('brains.skills.list', () =>
      Response.json({
        items: [{ ...brainSkill('pdf'), hosts: 'claude' }],
        nextCursor: null,
        etag: null,
        hostAliases: {},
      }),
    );

    await expect(readSkillList('project')).rejects.toThrow(
      'Server returned an incomplete skills response.',
    );
  });
});

test('a listed skill from a server that leaves unrecorded origin and plugin keys out reads them as null', () => {
  const listed = (entry: object) =>
    SkillsListResponseSchema.parse({
      skills: [
        {
          name: 'demo',
          scope: 'project',
          path: '.agents/skills/demo/SKILL.md',
          installed: true,
          hosts: ['agents'],
          ...entry,
        },
      ],
      truncated: false,
    }).skills[0];

  expect(
    listed({ origin: { source: 'acme/tools', importedAt: '2026-10-01T00:00:00.000Z' } })?.origin,
  ).toEqual({
    source: 'acme/tools',
    publisher: null,
    skill: null,
    importedAt: '2026-10-01T00:00:00.000Z',
    autoUpdate: null,
  });
  expect(
    listed({ plugin: { name: 'tools', marketplace: 'market', provider: 'claude' } })?.plugin,
  ).toEqual({ name: 'tools', marketplace: 'market', provider: 'claude', url: null });
});

describe('saving a stored skill file', () => {
  const LOGO = '.agents/skills/demo/assets/logo.svg';
  const gatewayAnswer = { ok: false, kind: 'unexpected', status: 502, body: '' };

  function serveLogo() {
    const brain = serveBrain([brainSkill('demo')]);
    brain.answer('brains.documents.content.lookup', () => refuse('NOT_FOUND', 'Not a document.'));
    brain.answer('brains.assets.lookup', () => assetItem(LOGO, { etag: '"sha256-a"' }));
  }

  const saveLogo = (base?: string, fileAttempt = { idempotencyKey: crypto.randomUUID() }) =>
    writeSkillFile({
      scope: 'project',
      name: 'demo',
      host: undefined,
      path: 'assets/logo.svg',
      content: '<svg/>',
      ...(base === undefined ? {} : { base }),
      fileAttempt,
    });

  test.each([
    { phase: 'complete', failure: { ok: false, kind: 'network', error: new TypeError('Lost') } },
    { phase: 'complete', failure: gatewayAnswer },
  ])('is unconfirmed when the $failure.kind answer to its last step is lost', async (refusal) => {
    serveLogo();
    uploads.runUpload.mockResolvedValueOnce({ kind: 'refused', ...refusal });

    expect(await saveLogo()).toMatchObject({ ok: false, unconfirmed: true });
  });

  test.each(['create', 'part'])('failed when a gateway answers its %s step', async (phase) => {
    serveLogo();
    uploads.runUpload.mockResolvedValueOnce({ kind: 'refused', phase, failure: gatewayAnswer });

    expect(await saveLogo()).toEqual({ ok: false, error: 'HTTP 502', unsent: true });
  });

  test('stays unconfirmed when a repeat of a lost save fails before its last step', async () => {
    serveLogo();
    const lost = { ok: false, kind: 'network', error: new TypeError('Lost') };
    uploads.runUpload
      .mockResolvedValueOnce({ kind: 'refused', phase: 'complete', failure: lost })
      .mockResolvedValueOnce({ kind: 'refused', phase: 'create', failure: gatewayAnswer });
    const attempt = { idempotencyKey: crypto.randomUUID() };
    await saveLogo(undefined, attempt);

    const repeated = await saveLogo(undefined, attempt);

    expect(repeated).toMatchObject({ ok: false, unconfirmed: true });
    expect(repeated).not.toHaveProperty('unsent');
  });

  test('failed when a gateway answers for the bytes it compares first', async () => {
    serveLogo();
    const brainServer = globalThis.fetch;
    vi.stubGlobal('fetch', (input: RequestInfo | URL, init?: RequestInit) =>
      String(input).endsWith(`/${LOGO}`)
        ? Promise.resolve(new Response(null, { status: 502 }))
        : brainServer(input, init),
    );

    expect(await saveLogo('<svg></svg>')).toEqual({ ok: false, error: 'HTTP 502', unsent: true });
  });
});

test('a file opened from a copy that has since become the same as the listed one still opens', async () => {
  const brain = serveBrain([
    brainSkill('demo', { hosts: ['agents', 'claude'], symlinkedHosts: ['claude'] }),
  ]);
  brain.answer('brains.documents.content.lookup', (request) => ({
    document: documentItem('.agents/skills/demo/scripts/run.sh'),
    content: new URL(request.url).searchParams.get('path') ?? '',
    etag: 'e',
  }));

  await expect(
    loadSkillFileText({ scope: 'project', name: 'demo', host: 'claude', path: 'scripts/run.sh' }),
  ).resolves.toEqual({ ok: true, text: '.agents/skills/demo/scripts/run.sh' });
});
