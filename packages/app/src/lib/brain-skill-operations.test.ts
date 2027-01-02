import { CLOUD_REQUEST_HEADER } from '@inkeep/openknowledge-core/cloud-request-headers';
import { LOCAL_ENDPOINT_CAPABILITY_HEADER } from '@inkeep/openknowledge-core/local-api';
import {
  parseCloudBrainId,
  parseCloudServer,
  parseDeviceBrainId,
} from '@inkeep/openknowledge-core/names';
import {
  createPublicApiClient,
  listPublicApiProcedures,
  PUBLIC_API_ERROR_STATUS_MAP,
  type PublicApiClient,
  publicApiContract,
} from '@inkeep/openknowledge-core/public-api';
import { generateResourceId } from '@inkeep/openknowledge-core/resource-ids';
import {
  afterEach,
  beforeEach,
  describe,
  expect,
  it,
  type MockInstance,
  onTestFinished,
  vi,
} from 'vitest';
import { __resetPageListCacheForTests } from '@/editor/page-list-cache';
import { createDesktopClients } from '@/lib/data/clients/desktop-clients';
import { installClients } from '@/lib/data/clients/installed-clients';
import { createLocalEndpointStandIn } from '@/lib/data/clients/local-endpoint-stand-in.test-helper';
import { serverActionRefusal } from '@/test-utils/brain-action-refusal.test-helper';
import { linkedAssetItem } from '@/test-utils/file-items.test-helper';
import { publishListedDocuments } from '@/test-utils/listed-documents.test-helper';

const PLAN_ID = generateResourceId('document');
const FOLDER_ID = generateResourceId('folder');

const planMetadata = (path: string) => ({
  kind: 'document',
  id: PLAN_ID,
  brainId: 'brn_01jcx3r7m8e9fq2v5w6yz0brn1',
  path,
  title: 'plan',
  documentType: 'markdown',
  size: 0,
  version: 'e1.1',
  executable: false,
  createdAt: '2026-12-06T00:00:00.000Z',
  updatedAt: '2026-12-06T00:00:00.000Z',
});

const NO_LINKS = { rewritten: [], skipped: [], incomplete: null };

const brains = {
  documents: {
    create: vi.fn(),
    get: vi.fn(),
    content: { lookup: vi.fn(), write: vi.fn() },
    lookup: vi.fn(async ({ path }: { path: string }) => planMetadata(path)),
    versions: { restore: vi.fn() },
    move: vi.fn(
      async ({ body }: { body: { path: string } }): Promise<unknown> => ({
        document: planMetadata(body.path),
        links: NO_LINKS,
      }),
    ),
    duplicate: vi.fn(),
    delete: vi.fn(),
  },
  folders: {
    create: vi.fn(),
    lookup: vi.fn(),
    move: vi.fn(),
    duplicate: vi.fn(),
    delete: vi.fn(),
  },
  assets: { lookup: vi.fn(), move: vi.fn(), duplicate: vi.fn(), delete: vi.fn() },
  symlinks: { delete: vi.fn() },
  files: { list: vi.fn() },
  skills: {
    list: vi.fn(),
    get: vi.fn(),
    update: vi.fn(),
    rename: vi.fn(),
    delete: vi.fn(),
    replace: vi.fn(),
    moveToAgents: vi.fn(),
    resolveFork: vi.fn(),
    upstream: { get: vi.fn() },
    import: vi.fn(),
    reimport: vi.fn(),
    duplicate: vi.fn(),
  },
};

const brainSkill = (name: string, fields: Record<string, unknown> = {}) => ({
  name,
  description: null,
  path: `.agents/skills/${name}/SKILL.md`,
  hosts: ['agents'],
  symlinkedHosts: [],
  forks: [],
  filePaths: [],
  size: null,
  unservableReason: null,
  managed: false,
  origin: null,
  modified: false,
  revertable: false,
  plugin: null,
  ...fields,
});
const imported = (name: string) => ({ ...brainSkill(name), outcome: 'created' });
const reimported = (name: string, source: string, fields: Record<string, unknown> = {}) => ({
  ...brainSkill(name, {
    origin: {
      source,
      publisher: null,
      skill: null,
      marketplaceUrl: null,
      importedAt: '2026-12-06T00:00:00.000Z',
      autoUpdate: null,
    },
  }),
  source,
  ...fields,
});

const connection = vi.hoisted(() => ({ failure: undefined as unknown }));
const accountConnection = vi.hoisted(() => ({
  real: false,
  failure: undefined as unknown,
}));

vi.mock('@/lib/public-api-client', async (importOriginal) => {
  const original = await importOriginal<typeof import('@/lib/public-api-client')>();
  return {
    ...original,
    connectPublicApi: async (...args: Parameters<typeof original.connectPublicApi>) => {
      if (accountConnection.real) return original.connectPublicApi(...args);
      if (accountConnection.failure !== undefined) throw accountConnection.failure;
      return undefined;
    },
  };
});

vi.mock('@/lib/brain-api-support', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/brain-api-support')>()),
  connectBrainApi: async () => {
    if (connection.failure !== undefined) throw connection.failure;
    return { brainId: 'p1', api: { brains: brains } };
  },
}));

const stored = vi.hoisted(() => ({ cloud: false, runUpload: vi.fn() }));
vi.mock('@/lib/cloud-connection-copy', async (importOriginal) => {
  const original = await importOriginal<typeof import('@/lib/cloud-connection-copy')>();
  return { ...original, isCloudBrain: () => stored.cloud || original.isCloudBrain() };
});
vi.mock('@inkeep/openknowledge-core/uploads', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@inkeep/openknowledge-core/uploads')>()),
  runUpload: stored.runUpload,
}));
vi.mock('@/editor/image-upload/cloud-upload-queue', () => ({ cloudUploadClient: {} }));
const runtime = vi.hoisted(() => ({ brainRuntime: true }));
vi.mock('@/lib/runtime-profile', () => ({ hasBrainRuntime: () => runtime.brainRuntime }));

const {
  createSkill,
  deleteSkill,
  deleteSkillFile,
  discoverSkillsInSource,
  duplicateSkill,
  fetchInstalledSkillPreview,
  fetchSkillDetail,
  fetchSkillPreview,
  importSkill,
  importSkillsBulk,
  installSkill,
  loadSkillFileText,
  moveSkill,
  reimportSkillsBulk,
  renameSkillFile,
  resolveSkillRef,
  searchSkills,
  writeSkillFile,
} = await import('./skills-api');
const { readSkillList } = await import('./data/skill-lists');
const { queryClient } = await import('./data/query-client');
const { i18n } = await import('./i18n');
const { BrainApiUnavailableError, resetBrainApiReportsForTests } = await import(
  './brain-api-support'
);
const { presentPendingBrain } = await import('./pending-brain-presentation');
const { enterBrain, switchBrainScope } = await import('./brain-scope');
const { takeBrainRequestScope } = await import('./public-api-client');

const procedures = listPublicApiProcedures(publicApiContract);
const contractInputs = new Map(procedures.map(({ path, input }) => [path.join('.'), input]));
const operationIds = new Map(
  procedures.map(({ path, route }) => [path.join('.'), route.operationId]),
);

const CODE_BY_STATUS = new Map(
  Object.entries(PUBLIC_API_ERROR_STATUS_MAP).map(([code, status]) => [status as number, code]),
);

async function refused(
  status: number,
  message: string,
  data?: unknown,
  call: (client: PublicApiClient) => Promise<unknown> = (client) =>
    client.brains.skills.list({ brainId: 'p1' }),
): Promise<unknown> {
  const client = createPublicApiClient({
    connection: { connectionType: 'cli' },
    validation: 'except-outputs',
    origin: 'https://project.example',
    fetch: async () =>
      Response.json({ code: CODE_BY_STATUS.get(status), message, data }, { status }),
  });
  return call(client).then(
    () => expect.unreachable('the refused call resolved'),
    (error: unknown) => error,
  );
}

async function serverRefused(...refusal: Parameters<typeof serverActionRefusal>): Promise<unknown> {
  const client = createPublicApiClient({
    connection: { connectionType: 'cli' },
    validation: 'except-outputs',
    origin: 'https://project.example',
    fetch: async () => serverActionRefusal(...refusal),
  });
  return client.brains.skills.list({ brainId: 'p1' }).then(
    () => expect.unreachable('the refused call resolved'),
    (error: unknown) => error,
  );
}

const EDIT_ACCESS_COPY =
  'You can view this brain but not change it. Ask a brain Owner or Editor for edit access.';

function reimportRefused(status: number, message: string, data: unknown) {
  return refused(status, message, data, (client) =>
    client.brains.skills.reimport({ params: { brainId: 'p1', name: 'refused' } }),
  );
}

function recorded(path: string, node: object): (readonly [string, unknown])[] {
  return vi.isMockFunction(node)
    ? node.mock.calls.map(([input]) => [path, input] as const)
    : Object.entries(node).flatMap(([name, child]) => recorded(`${path}.${name}`, child));
}

function doubles(node: object): MockInstance[] {
  return vi.isMockFunction(node) ? [node] : Object.values(node).flatMap(doubles);
}

function takeCalls(): string[] {
  const calls = recorded('brains', brains);
  vi.clearAllMocks();
  for (const [operation, input] of calls) {
    const schema = contractInputs.get(operation);
    expect(schema, operation).toBeDefined();
    expect(() => schema?.parse(input), operation).not.toThrow();
  }
  return calls.map(([operation]) => operation);
}

const DEMO = { scope: 'project', name: 'demo', host: undefined } as const;

const SKILL_REQUESTS: Readonly<
  Record<
    string,
    readonly [send: () => Promise<{ readonly ok: boolean }>, reaches: readonly string[]]
  >
> = {
  list: [() => listedSkills().then(() => ({ ok: true })), ['brains_skills_list']],
  preview: [
    () => fetchInstalledSkillPreview({ scope: 'project', name: 'demo' }),
    ['brains_skills_get'],
  ],
  create: [
    () => createSkill({ scope: 'project', name: 'demo', description: 'Demo skill.' }),
    ['brains_skills_replace'],
  ],
  rename: [
    () => moveSkill({ scope: 'project', fromName: 'demo', toName: 'demo-2', host: undefined }),
    ['brains_skills_rename'],
  ],
  delete: [
    () => deleteSkill('project', 'demo', { host: undefined, path: '.agents/skills/demo/SKILL.md' }),
    ['brains_folders_lookup', 'brains_skills_delete'],
  ],
  readFile: [
    () => loadSkillFileText({ ...DEMO, path: 'notes.md' }),
    ['brains_documents_content_lookup', 'brains_skills_get'],
  ],
  saveFile: [
    () => writeSkillFile({ ...DEMO, path: 'notes.md', content: 'Notes.' }),
    ['brains_documents_content_lookup', 'brains_documents_content_write', 'brains_skills_get'],
  ],
  deleteFile: [
    () => deleteSkillFile({ ...DEMO, path: 'notes.md' }),
    ['brains_documents_lookup', 'brains_documents_delete', 'brains_skills_get'],
  ],
  moveFile: [
    () => renameSkillFile({ ...DEMO, from: 'a.md', to: 'b.md' }),
    ['brains_documents_lookup', 'brains_documents_move', 'brains_skills_get'],
  ],
  moveToAgents: [
    () => installSkill({ scope: 'project', name: 'demo' }),
    ['brains_skills_moveToAgents'],
  ],
  duplicate: [
    () => duplicateSkill({ ...DEMO, existingNames: new Set(['demo']) }),
    ['brains_skills_duplicate'],
  ],
  import: [
    () => importSkill({ scope: 'project', source: 'acme/tools', skill: 'demo' }),
    ['brains_skills_import'],
  ],
  importSeveral: [
    () => importSkillsBulk({ scope: 'project', source: 'acme/tools', skills: ['demo'] }),
    ['brains_skills_import'],
  ],
  updateSeveral: [
    () => reimportSkillsBulk({ scope: 'project', names: ['demo'] }),
    ['brains_skills_get', 'brains_skills_reimport'],
  ],
  followLink: [() => resolveSkillRef({ ref: 'demo', scope: 'project' }), ['brains_skills_get']],
};

const FOUND = {
  items: [{ name: 'demo', source: 'acme/tools', description: null, installs: 3 }],
  degraded: false,
};
const CARD = { title: 'Demo', description: null, image: null, listingUrl: null };
const QUOTED_SKILL_MD =
  '---\nname: "pdf"\ndescription: >-\n  Fills PDF\n  forms.\n---\nname: body-line\n';

const listedSkills = () => readSkillList('project', { fresh: true });

describe('brain API operations', () => {
  const fetchSpy = vi.fn<typeof fetch>(async () => Response.json({}));

  beforeEach(() => {
    runtime.brainRuntime = true;
    vi.stubGlobal('fetch', fetchSpy);
    vi.stubGlobal('window', new EventTarget());
    publishListedDocuments([
      'plan.md',
      'a.md',
      'notes/a.md',
      'Untitled.md',
      'notes/index.md',
      'notes/huge.md',
    ]);
  });

  afterEach(() => {
    queryClient.clear();
    __resetPageListCacheForTests();
    presentPendingBrain(null);
    vi.unstubAllGlobals();
    connection.failure = undefined;
    accountConnection.real = false;
    accountConnection.failure = undefined;
    takeCalls();
    for (const double of doubles(brains)) double.mockReset();
    fetchSpy.mockReset();
    stored.runUpload.mockReset();
  });

  function answerEveryOperation() {
    const all = doubles(brains);
    for (const double of all)
      double.mockResolvedValue({
        ...reimported('demo', 'acme/tools', { files: [] }),
        skill: brainSkill('demo'),
        items: [],
        nextCursor: null,
        etag: null,
        hostAliases: {},
        outcome: 'created',
        created: false,
        existed: true,
        document: planMetadata('notes/a.md'),
        folder: { kind: 'folder', id: FOLDER_ID, path: 'notes' },
        links: NO_LINKS,
        trashEntry: null,
        moved: false,
        symlinkedHosts: [],
      });
    brains.documents.lookup.mockImplementation(async ({ path }) => planMetadata(path));
    brains.folders.lookup.mockImplementation(async ({ path }) => ({
      kind: 'folder',
      id: FOLDER_ID,
      path,
    }));
  }

  it('sends each brain skill operation to the /v1 operations that carry it', async () => {
    answerEveryOperation();
    const reached: Record<string, (string | undefined)[]> = {};
    for (const [operation, [send]] of Object.entries(SKILL_REQUESTS)) {
      expect(await send(), operation).toMatchObject({ ok: true });
      expect(fetchSpy, operation).not.toHaveBeenCalled();
      reached[operation] = takeCalls()
        .map((called) => operationIds.get(called))
        .sort();
    }
    expect(reached).toEqual(
      Object.fromEntries(
        Object.entries(SKILL_REQUESTS).map(([operation, [, reaches]]) => [
          operation,
          [...reaches].sort(),
        ]),
      ),
    );
  });

  it.each([
    [
      'search',
      () => searchSkills('demo'),
      '/v1/skill-registry/search?query=demo&limit=50',
      FOUND,
      {
        items: [
          {
            id: 'acme/tools/demo',
            name: 'demo',
            source: 'acme/tools',
            description: '',
            installs: 3,
            publisher: 'acme',
          },
        ],
        backend: 'skills.sh',
        degraded: false,
      },
    ],
    [
      'card',
      () => fetchSkillDetail({ source: 'acme/tools', name: 'demo' }),
      '/v1/skill-registry/skill?source=acme%2Ftools&name=demo',
      CARD,
      CARD,
    ],
    [
      'content',
      () => fetchSkillPreview({ source: 'acme/tools', name: 'demo' }),
      '/v1/skill-registry/skill?source=acme%2Ftools&name=demo&includeContent=true',
      { ...CARD, files: [{ path: 'SKILL.md', text: '---\nname: demo\n---\n' }] },
      { name: 'demo', description: null, skillMd: '---\nname: demo\n---\n', files: [] },
    ],
    [
      'search',
      () => searchSkills('docs'),
      '/v1/skill-registry/search?query=docs&limit=50',
      {
        items: [{ name: 'guide', source: 'docs.example.com', description: null, installs: null }],
        degraded: false,
      },
      {
        items: [
          {
            id: 'docs.example.com/guide',
            name: 'guide',
            source: 'docs.example.com',
            description: '',
            installs: null,
            publisher: null,
          },
        ],
        backend: 'skills.sh',
        degraded: false,
      },
    ],
    [
      'content',
      () => fetchSkillPreview({ source: 'acme/tools', name: 'pdf' }),
      '/v1/skill-registry/skill?source=acme%2Ftools&name=pdf&includeContent=true',
      {
        ...CARD,
        description: 'A listing blurb.',
        files: [
          { path: 'SKILL.md', text: QUOTED_SKILL_MD },
          { path: 'references/guide.md', text: 'Guide.' },
        ],
      },
      {
        name: 'pdf',
        description: 'Fills PDF forms.',
        skillMd: QUOTED_SKILL_MD,
        files: [{ relPath: 'references/guide.md', content: 'Guide.' }],
      },
    ],
    [
      'discover',
      () => discoverSkillsInSource('acme/tools'),
      '/v1/skill-registry/discover?source=acme%2Ftools',
      { items: [] },
      { skills: [] },
    ],
  ] as const)(
    'browses the registry %s read with account authentication without opening a brain',
    async (_read, send, expected, reply, answer) => {
      accountConnection.real = true;
      vi.stubGlobal('window', {
        location: { origin: 'https://cloud.test', protocol: 'https:', pathname: '/projects/p1/' },
      });
      connection.failure = new BrainApiUnavailableError('no-project-id');
      fetchSpy.mockResolvedValueOnce(Response.json(reply));
      expect(await send()).toEqual({ ok: true, ...answer });
      expect(fetchSpy).toHaveBeenCalledExactlyOnceWith(
        `https://cloud.test${expected}`,
        expect.objectContaining({ method: 'GET', credentials: 'same-origin' }),
      );
    },
  );

  it("browses the global registry from a Desktop Cloud brain window as the brain's account, through the local endpoint", async () => {
    accountConnection.real = true;
    connection.failure = new BrainApiUnavailableError('no-project-id');
    const server = parseCloudServer('https://cloud.test') ?? expect.unreachable('server parses');
    const endpoint = createLocalEndpointStandIn();
    installClients(
      createDesktopClients({
        cloudServer: server,
        ...endpoint.inputs,
        fetch: fetchSpy,
        backgroundHost: { status: async () => null, onStatus: () => () => undefined },
      }),
    );
    vi.stubGlobal('window', {
      location: { protocol: 'file:', origin: 'file://', pathname: '/index.html' },
      okDesktop: {},
    });
    enterBrain({
      brain: {
        host: 'cloud',
        account: { server, accountId: 'account-a' },
        workspaceId: 'wsp_atlas',
        brainId:
          parseCloudBrainId('abcdef01-2345-4234-8234-123456789012') ??
          expect.unreachable('brain id parses'),
      },
      name: 'Atlas',
    });
    onTestFinished(() => switchBrainScope({ brainPath: null }));
    fetchSpy.mockResolvedValueOnce(Response.json(FOUND));
    expect(await searchSkills('demo')).toMatchObject({ ok: true });
    expect(fetchSpy).toHaveBeenCalledExactlyOnceWith(
      `${endpoint.address?.origin}/v1/skill-registry/search?query=demo&limit=50`,
      expect.objectContaining({ credentials: 'omit', headers: expect.any(Headers) }),
    );
    const [, init] = fetchSpy.mock.calls[0];
    const headers = new Headers(init?.headers);
    expect(headers.get(CLOUD_REQUEST_HEADER.expectedPrincipalId)).toBe('account-a');
    expect(headers.get(LOCAL_ENDPOINT_CAPABILITY_HEADER)).toBe(endpoint.address?.capability);
  });

  it('browses the registry on a local host through its own account API', async () => {
    accountConnection.real = true;
    vi.stubGlobal('window', {
      location: { origin: 'http://localhost:5173', protocol: 'http:', pathname: '/' },
    });
    fetchSpy.mockResolvedValueOnce(Response.json(FOUND));
    expect(await searchSkills('demo')).toMatchObject({ ok: true });
    expect(fetchSpy).toHaveBeenCalledExactlyOnceWith(
      'http://localhost:5173/v1/skill-registry/search?query=demo&limit=50',
      expect.objectContaining({ method: 'GET', credentials: 'same-origin' }),
    );
  });

  it('maps a missing account client to the standard offline failure and logs the missing client once', async () => {
    resetBrainApiReportsForTests();
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    onTestFinished(() => warn.mockRestore());
    vi.stubGlobal('window', {
      location: { origin: 'https://cloud.test', protocol: 'https:', pathname: '/projects/p1/' },
    });

    for (let attempt = 0; attempt < 2; attempt++) {
      expect(await searchSkills('demo')).toEqual({
        ok: false,
        error: "You're offline or can't reach the cloud. Reconnect and try again.",
      });
    }
    expect(warn).toHaveBeenCalledExactlyOnceWith(
      JSON.stringify({ event: 'brain-api-unavailable', reason: 'no-client' }),
    );
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it('preserves unexpected account connection errors instead of treating them as missing credentials', async () => {
    vi.stubGlobal('window', {
      location: { origin: 'https://cloud.test', protocol: 'https:', pathname: '/projects/p1/' },
    });
    accountConnection.failure = new RangeError('A client implementation defect');
    expect(await searchSkills('demo')).toEqual({
      ok: false,
      error: 'A client implementation defect',
    });
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it.each([
    ['UNAUTHORIZED', 401, 'Sign in required.'],
    ['TOO_MANY_REQUESTS', 429, 'Skill registry read limit reached. Retry shortly.'],
  ])('shows the words of a registry refusal (%s) and asks once', async (code, status, message) => {
    accountConnection.real = true;
    vi.stubGlobal('window', {
      location: { origin: 'https://cloud.test', protocol: 'https:', pathname: '/projects/p1/' },
    });
    fetchSpy.mockResolvedValueOnce(Response.json({ code, message }, { status }));

    expect(await searchSkills('demo')).toEqual({ ok: false, error: message });
    expect(fetchSpy).toHaveBeenCalledTimes(1);
  });

  it('creates a blank brain skill only where the name is free', async () => {
    brains.skills.replace.mockResolvedValueOnce(brainSkill('demo'));
    const skill = { name: 'demo', description: 'Demo skill.' };

    expect(await createSkill({ scope: 'project', ...skill })).toEqual({
      ok: true,
      path: '.agents/skills/demo/SKILL.md',
    });
    expect(brains.skills.replace).toHaveBeenCalledWith(
      { brainId: 'p1', name: 'demo', createOnly: true, frontmatter: skill, body: '' },
      {},
    );
  });

  it('lists each brain skill and each of its forks at the internal project level, and previews one from its raw SKILL.md', async () => {
    brains.skills.list.mockResolvedValue({
      items: [
        brainSkill('demo'),
        brainSkill('forked', {
          forks: [{ host: 'claude', path: '.claude/skills/forked/SKILL.md', description: null }],
        }),
      ],
      nextCursor: null,
      etag: null,
      hostAliases: {},
    });
    brains.skills.get.mockResolvedValue(
      brainSkill('demo', {
        description: 'Demo skill',
        files: [
          { path: 'SKILL.md', text: '---\nname: demo\ndescription: Demo skill\n---\nUse it.' },
          { path: 'guide.md', text: 'Guide.' },
        ],
      }),
    );

    const listed = await listedSkills();
    expect(listed.skills.map(({ name, scope, path }) => [name, scope, path])).toEqual([
      ['demo', 'project', '.agents/skills/demo/SKILL.md'],
      ['forked', 'project', '.agents/skills/forked/SKILL.md'],
      ['forked', 'project', '.claude/skills/forked/SKILL.md'],
    ]);
    expect(await fetchInstalledSkillPreview({ scope: 'project', name: 'demo' })).toEqual({
      ok: true,
      name: 'demo',
      description: 'Demo skill',
      skillMd: '---\nname: demo\ndescription: Demo skill\n---\nUse it.',
      files: [{ relPath: 'guide.md', content: 'Guide.' }],
    });
    expect(brains.skills.get).toHaveBeenCalledWith(
      { brainId: 'p1', name: 'demo', includeContent: true },
      {},
    );
  });

  it('lists every page of the brain skills, a hundred at a time, and reads them again when the skills change between pages', async () => {
    const page = (names: string[], nextCursor: string | null, etag: string) => ({
      items: names.map((name) => brainSkill(name)),
      nextCursor,
      etag,
      hostAliases: {},
    });
    brains.skills.list
      .mockResolvedValueOnce(page(['alpha'], 'after-alpha', 'v1'))
      .mockResolvedValueOnce(page(['beta'], null, 'v2'))
      .mockResolvedValueOnce(page(['alpha'], 'after-alpha', 'v2'))
      .mockResolvedValueOnce(page(['beta', 'gamma'], null, 'v2'));

    const listed = await listedSkills();
    expect(listed.skills.map(({ name }) => name)).toEqual(['alpha', 'beta', 'gamma']);
    expect(listed.revision).toBe('v2');
    expect(brains.skills.list.mock.calls.map(([input]) => input)).toEqual([
      { brainId: 'p1', cursor: undefined, limit: 100 },
      { brainId: 'p1', cursor: 'after-alpha', limit: 100 },
      { brainId: 'p1', cursor: undefined, limit: 100 },
      { brainId: 'p1', cursor: 'after-alpha', limit: 100 },
    ]);
  });

  it('stops reading the skills again once they keep changing between pages, and answers them with no revision', async () => {
    let reads = 0;
    brains.skills.list.mockImplementation(async () => {
      reads += 1;
      if (reads > 20) throw new Error('the skill list was read again without end');
      return {
        items: [brainSkill(reads % 2 === 1 ? 'alpha' : 'beta')],
        nextCursor: reads % 2 === 1 ? 'after-alpha' : null,
        etag: `v${reads}`,
        hostAliases: {},
      };
    });

    const listed = await listedSkills();
    expect(listed.skills.map(({ name }) => name)).toEqual(['alpha', 'beta']);
    expect(listed.revision).toBeUndefined();
  });

  it('refuses a skill list page that carries no nextCursor rather than reading it as the last page', async () => {
    brains.skills.list.mockResolvedValue({
      items: [brainSkill('alpha')],
      etag: null,
      hostAliases: {},
    });

    await expect(listedSkills()).rejects.toThrow(
      "This version of OpenKnowledge cannot read the server's answer.",
    );
  });

  it('reports a skill file delete whose read before the write failed as never sent, with nothing written', async () => {
    brains.skills.get.mockResolvedValue(brainSkill('demo'));
    brains.documents.lookup.mockRejectedValueOnce(new TypeError('Failed to fetch'));
    const skillFileDelete = await deleteSkillFile({ ...DEMO, path: 'a.md' });

    expect(skillFileDelete).toMatchObject({ ok: false });
    expect(skillFileDelete).not.toHaveProperty('unconfirmed');
    expect(brains.documents.delete).not.toHaveBeenCalled();
    expect(brains.assets.delete).not.toHaveBeenCalled();
  });

  it('answers a move of a skill file that is gone as not found, naming it', async () => {
    const emptyFolder = { status: 200, headers: {}, body: { items: [], nextCursor: null } };
    brains.files.list.mockResolvedValue(emptyFolder);
    brains.skills.get.mockResolvedValue(brainSkill('demo'));
    brains.documents.lookup.mockRejectedValueOnce(
      await refused(404, 'Document not found.', { resource: 'document' }),
    );
    const skillFileMove = await renameSkillFile({ ...DEMO, from: 'a.md', to: 'b.md' });

    expect(skillFileMove).toEqual({ ok: false, error: 'a.md is no longer in this skill' });
    expect(brains.assets.delete).not.toHaveBeenCalled();
    expect(brains.documents.move).not.toHaveBeenCalled();
    expect(brains.assets.move).not.toHaveBeenCalled();
  });

  it('answers that a skill file was not there when the folder that held it is gone too', async () => {
    brains.skills.get.mockResolvedValue(brainSkill('demo'));
    brains.documents.lookup.mockRejectedValueOnce(
      await refused(404, 'Document not found.', { resource: 'document' }),
    );
    brains.files.list.mockRejectedValueOnce(
      await refused(404, 'Folder not found', { resource: 'folder' }),
    );

    expect(await deleteSkillFile({ ...DEMO, path: 'gone/a.md' })).toEqual({
      ok: true,
      existed: false,
    });
    expect(brains.documents.delete).not.toHaveBeenCalled();
    expect(brains.assets.delete).not.toHaveBeenCalled();
  });

  it('passes on a refusal for the whole brain rather than answering that a skill file was not there', async () => {
    brains.skills.get.mockResolvedValue(brainSkill('demo'));
    brains.documents.lookup.mockRejectedValueOnce(
      await refused(404, 'Document not found.', { resource: 'document' }),
    );
    brains.files.list.mockRejectedValueOnce(
      await refused(404, 'Brain not found', { resource: 'brain' }),
    );

    expect(await deleteSkillFile({ ...DEMO, path: 'gone/a.md' })).toEqual({
      ok: false,
      error: 'Brain not found',
    });
    expect(brains.documents.delete).not.toHaveBeenCalled();
    expect(brains.assets.delete).not.toHaveBeenCalled();
  });

  it('moves a skill into .agents by its name alone', async () => {
    brains.skills.moveToAgents.mockResolvedValue({
      path: '.agents/skills/demo',
      moved: true,
      symlinkedHosts: ['claude'],
    });
    expect(await installSkill({ scope: 'project', name: 'demo' })).toEqual({
      ok: true,
      hosts: ['agents', 'claude'],
    });
    expect(brains.skills.moveToAgents.mock.calls).toEqual([[{ brainId: 'p1', name: 'demo' }, {}]]);
  });

  describe('a skill action the app sends for one tool folder', () => {
    const forked = brainSkill('demo', {
      forks: [{ host: 'claude', path: '.claude/skills/demo/SKILL.md', description: null }],
    });
    const SHOWN = { host: undefined, path: '.agents/skills/demo/SKILL.md' };

    it('deletes a differing copy the caller names by its path', async () => {
      brains.skills.get.mockResolvedValue(forked);
      brains.folders.lookup.mockResolvedValueOnce({
        kind: 'folder',
        id: FOLDER_ID,
        path: '.claude/skills/demo',
      });
      brains.skills.delete.mockResolvedValue({ existed: true, skill: null, trashEntry: null });

      const deleted = await deleteSkill('project', 'demo', {
        host: 'claude',
        path: '.claude/skills/demo/SKILL.md',
      });

      expect(deleted).toMatchObject({ ok: true, existed: true });
      expect(brains.folders.lookup.mock.calls.map(([input]) => input)).toEqual([
        { brainId: 'p1', path: '.claude/skills/demo' },
      ]);
      expect(brains.skills.delete.mock.calls.map(([input]) => input)).toEqual([
        { params: { brainId: 'p1', name: 'demo' }, query: { folderId: FOLDER_ID } },
      ]);
    });

    it('deletes nothing when the shown path now resolves through a link to another folder', async () => {
      brains.folders.lookup.mockResolvedValueOnce({
        kind: 'folder',
        id: FOLDER_ID,
        path: '.agents/skills/demo',
      });

      const answered = await deleteSkill('project', 'demo', {
        host: undefined,
        path: '.claude/skills/demo/SKILL.md',
      });

      expect(answered).toMatchObject({ ok: true, existed: false });
      expect(brains.skills.delete).not.toHaveBeenCalled();
    });

    it('reports a missing brain instead of answering that the copy is gone', async () => {
      brains.folders.lookup.mockRejectedValueOnce(
        await refused(404, 'Brain not found', { resource: 'brain' }),
      );

      const answered = await deleteSkill('project', 'demo', SHOWN);

      expect(answered).toEqual({ ok: false, error: 'Brain not found' });
      expect(brains.skills.delete).not.toHaveBeenCalled();
    });

    it('deletes the copy the caller names, and a resend after that folder is gone deletes nothing', async () => {
      brains.skills.get.mockResolvedValue(forked);
      brains.folders.lookup.mockResolvedValueOnce({
        kind: 'folder',
        id: FOLDER_ID,
        path: '.agents/skills/demo',
      });
      brains.skills.delete.mockResolvedValue({
        existed: true,
        skill: brainSkill('demo'),
        trashEntry: null,
      });

      const first = await deleteSkill('project', 'demo', SHOWN);
      brains.skills.get.mockResolvedValue(
        brainSkill('demo', { path: '.claude/skills/demo/SKILL.md' }),
      );
      brains.folders.lookup.mockRejectedValueOnce(
        await refused(404, 'Folder not found', { resource: 'folder' }),
      );
      const resent = await deleteSkill('project', 'demo', SHOWN);

      expect([first, resent]).toMatchObject([{ existed: true }, { existed: false }]);
      expect(brains.folders.lookup.mock.calls.map(([input]) => input)).toEqual([
        { brainId: 'p1', path: '.agents/skills/demo' },
        { brainId: 'p1', path: '.agents/skills/demo' },
      ]);
      expect(brains.skills.delete).toHaveBeenCalledTimes(1);
    });

    it('deletes the copy it shows by its folder ID, and passes on what the server kept', async () => {
      brains.skills.get.mockResolvedValue(forked);
      brains.folders.lookup.mockResolvedValue({
        kind: 'folder',
        id: FOLDER_ID,
        path: '.agents/skills/demo',
      });
      brains.skills.delete.mockResolvedValue({
        existed: true,
        skill: brainSkill('demo'),
        trashEntry: null,
        warnings: [{ code: 'skill_copy_kept', detail: 'The copy in .claude/skills was kept.' }],
      });

      expect(await deleteSkill('project', 'demo', { ...SHOWN, host: 'agents' })).toEqual({
        ok: true,
        existed: true,
        warnings: ['The copy in .claude/skills was kept.'],
      });
      expect(brains.folders.lookup.mock.calls).toEqual([
        [{ brainId: 'p1', path: '.agents/skills/demo' }, {}],
      ]);
      expect(brains.skills.delete.mock.calls).toEqual([
        [{ params: { brainId: 'p1', name: 'demo' }, query: { folderId: FOLDER_ID } }, {}],
      ]);
    });

    it("renames the differing copy it shows by that copy's folder ID", async () => {
      brains.skills.get.mockResolvedValue(forked);
      brains.folders.lookup.mockResolvedValue({
        kind: 'folder',
        id: FOLDER_ID,
        path: '.claude/skills/demo',
      });
      brains.skills.rename.mockResolvedValue(
        brainSkill('demo-2', { path: '.claude/skills/demo-2/SKILL.md' }),
      );

      const renamed = await moveSkill({
        scope: 'project',
        host: 'claude',
        fromName: 'demo',
        toName: 'demo-2',
      });

      expect(renamed).toMatchObject({ ok: true, to: '.claude/skills/demo-2' });
      expect(brains.folders.lookup.mock.calls).toEqual([
        [{ brainId: 'p1', path: '.claude/skills/demo' }, {}],
      ]);
      expect(brains.skills.rename.mock.calls).toEqual([
        [{ brainId: 'p1', name: 'demo', toName: 'demo-2', folderId: FOLDER_ID }, {}],
      ]);
    });

    it("duplicates the differing copy it shows by that copy's folder ID", async () => {
      brains.skills.get.mockResolvedValue(forked);
      brains.folders.lookup.mockResolvedValue({
        kind: 'folder',
        id: FOLDER_ID,
        path: '.claude/skills/demo',
      });
      brains.skills.duplicate.mockResolvedValue(
        brainSkill('demo-copy', { path: '.agents/skills/demo-copy/SKILL.md' }),
      );

      const duplicated = await duplicateSkill({
        ...DEMO,
        host: 'claude',
        existingNames: new Set(['demo']),
      });

      expect(duplicated).toEqual({
        ok: true,
        name: 'demo-copy',
        path: '.agents/skills/demo-copy/SKILL.md',
      });
      expect(brains.folders.lookup.mock.calls).toEqual([
        [{ brainId: 'p1', path: '.claude/skills/demo' }, {}],
      ]);
      expect(brains.skills.duplicate.mock.calls).toEqual([
        [{ brainId: 'p1', name: 'demo', toName: 'demo-copy', folderId: FOLDER_ID }, {}],
      ]);
    });

    it('refuses a rename for a tool folder that holds no copy, with no rename sent', async () => {
      i18n.activate('en');
      brains.skills.get.mockResolvedValue(forked);

      const refusedRename = await moveSkill({
        scope: 'project',
        host: 'cursor',
        fromName: 'demo',
        toName: 'demo-2',
      });

      expect(refusedRename).toMatchObject({
        ok: false,
        error: "Couldn't rename demo to demo-2.",
      });
      expect(brains.skills.rename).not.toHaveBeenCalled();
    });

    it('refuses to change a file in a differing copy, with no write sent', async () => {
      brains.skills.get.mockResolvedValue(forked);

      const copy = { ...DEMO, host: 'claude' };
      const answers = [
        await writeSkillFile({ ...copy, path: 'a.md', content: '' }),
        await renameSkillFile({ ...copy, from: 'a.md', to: 'b.md' }),
        await deleteSkillFile({ ...copy, path: 'a.md' }),
      ];

      const error =
        'This skill has a different copy in .agents/skills. Rename or delete that copy first.';
      expect(answers).toMatchObject(Array(3).fill({ ok: false, error }));
      expect(brains.documents.create).not.toHaveBeenCalled();
      expect(brains.documents.content.write).not.toHaveBeenCalled();
      expect(brains.documents.move).not.toHaveBeenCalled();
      expect(brains.documents.delete).not.toHaveBeenCalled();
      expect(brains.assets.move).not.toHaveBeenCalled();
      expect(brains.assets.delete).not.toHaveBeenCalled();
    });

    it('opens a file from the copy the screen shows, not from the listed one', async () => {
      brains.skills.get.mockResolvedValue(forked);
      brains.documents.content.lookup.mockImplementation(async ({ path }) => ({ content: path }));

      const opened = await Promise.all(
        [undefined, 'agents', 'claude', 'cursor'].map((host) =>
          loadSkillFileText({ ...DEMO, host, path: 'a.md' }),
        ),
      );

      expect(opened).toEqual([
        { ok: true, text: '.agents/skills/demo/a.md' },
        { ok: true, text: '.agents/skills/demo/a.md' },
        { ok: true, text: '.claude/skills/demo/a.md' },
        { ok: false, status: 409 },
      ]);
    });

    it('reports a failed skill or target lookup as unsent and checks the copy again', async () => {
      const fileAttempt = { idempotencyKey: crypto.randomUUID() };
      const input = {
        ...DEMO,
        host: 'agents',
        path: 'a.md',
        content: 'two',
        base: 'one',
        fileAttempt,
      };
      brains.skills.get.mockRejectedValueOnce(new TypeError('Failed to fetch'));
      expect(await writeSkillFile(input)).toMatchObject({ ok: false, unsent: true });
      brains.skills.get.mockResolvedValue(forked);
      brains.documents.content.lookup.mockRejectedValueOnce(await refused(503, 'Busy.'));
      expect(await writeSkillFile(input)).toMatchObject({ ok: false, unsent: true });
      brains.skills.get.mockResolvedValue(
        brainSkill('demo', { path: '.claude/skills/demo/SKILL.md' }),
      );
      expect(await writeSkillFile(input)).toMatchObject({ ok: false, unsent: true });
      expect(brains.documents.content.lookup).toHaveBeenCalledTimes(1);
      expect(brains.documents.content.write).not.toHaveBeenCalled();
    });

    it('does not recreate a renamed skill after a capacity refusal', async () => {
      brains.skills.get.mockResolvedValue(forked);
      brains.documents.create.mockRejectedValueOnce(
        await refused(503, 'Busy.', { reason: 'busy', committed: false }),
      );
      const input = {
        ...DEMO,
        path: 'a.md',
        content: '',
        createOnly: true as const,
        fileAttempt: { idempotencyKey: crypto.randomUUID() },
      };
      expect(await writeSkillFile(input)).toMatchObject({ ok: false, error: 'Busy.' });
      brains.skills.get.mockRejectedValue(await refused(404, 'Skill not found.'));
      expect(await writeSkillFile(input)).toMatchObject({ ok: false, error: 'Skill not found.' });
      expect(brains.documents.create).toHaveBeenCalledTimes(1);
    });

    it('does not retry a refused save on a replacement file with the same text', async () => {
      brains.skills.get.mockResolvedValue(forked);
      const original = { document: { id: PLAN_ID }, content: 'one', etag: '"one"' };
      brains.documents.content.lookup
        .mockResolvedValueOnce(original)
        .mockResolvedValueOnce({ ...original, document: { id: generateResourceId('document') } });
      brains.documents.content.write.mockRejectedValueOnce(
        await refused(503, 'Busy.', { reason: 'busy', committed: false }),
      );
      const input = {
        ...DEMO,
        path: 'a.md',
        base: 'one',
        content: 'two',
        fileAttempt: { idempotencyKey: crypto.randomUUID() },
      };
      expect(await writeSkillFile(input)).toMatchObject({ ok: false });
      expect(await writeSkillFile(input)).toMatchObject({ ok: false, conflict: true });
      expect(brains.documents.content.write).toHaveBeenCalledTimes(1);
    });

    it('will only retry a refused move on the selected source, even after a failed lookup', async () => {
      brains.skills.get.mockResolvedValue(forked);
      const original = planMetadata('.agents/skills/demo/a.md');
      brains.documents.lookup
        .mockResolvedValueOnce(original)
        .mockRejectedValueOnce(new TypeError('Failed to fetch'))
        .mockResolvedValueOnce({ ...original, id: generateResourceId('document') })
        .mockResolvedValueOnce(original);
      brains.documents.move.mockRejectedValueOnce(
        await refused(503, 'Busy.', { reason: 'busy', committed: false }),
      );
      const input = {
        ...DEMO,
        from: 'a.md',
        to: 'b.md',
        fileAttempt: { idempotencyKey: crypto.randomUUID() },
      };
      expect(await renameSkillFile(input)).toMatchObject({ ok: false });
      expect(await renameSkillFile(input)).toMatchObject({ ok: false, unsent: true });
      expect(await renameSkillFile(input)).toEqual({
        ok: false,
        error: expect.stringMatching(/^This file changed since the edit started/),
      });
      expect(brains.documents.move).toHaveBeenCalledTimes(1);
      expect(await renameSkillFile(input)).toMatchObject({ ok: true });
      expect(brains.documents.move.mock.calls).toEqual(
        Array(2).fill([
          {
            params: { brainId: 'p1', documentId: PLAN_ID },
            body: {
              path: '.agents/skills/demo/b.md',
              idempotencyKey: input.fileAttempt.idempotencyKey,
            },
          },
          {},
        ]),
      );
    });

    it('replays the original move even after the source path has been reused', async () => {
      brains.skills.get.mockResolvedValue(forked);
      let source = PLAN_ID;
      brains.documents.lookup.mockImplementation(async ({ path }) => ({
        ...planMetadata(path),
        id: source,
      }));
      brains.documents.move.mockImplementationOnce(async () => {
        source = generateResourceId('document');
        throw new TypeError('Failed to fetch');
      });
      const fileAttempt = { idempotencyKey: crypto.randomUUID() };
      const input = {
        ...DEMO,
        host: 'agents',
        from: 'a.md',
        to: 'b.md',
        fileAttempt,
      };
      expect(await renameSkillFile(input)).toMatchObject({ ok: false });
      brains.skills.get.mockRejectedValue(await refused(404, 'Skill not found.'));
      expect(await renameSkillFile({ ...input })).toMatchObject({ ok: true });
      expect(brains.documents.move.mock.calls).toEqual(
        Array(2).fill([
          {
            params: { brainId: 'p1', documentId: PLAN_ID },
            body: { path: '.agents/skills/demo/b.md', idempotencyKey: fileAttempt.idempotencyKey },
          },
          {},
        ]),
      );
    });

    it('retries a lost save with the original document ID and etag after the write took effect', async () => {
      brains.skills.get.mockResolvedValue(forked);
      let content = 'one';
      brains.documents.content.lookup.mockImplementation(async () => ({
        document: { id: PLAN_ID },
        content,
        etag: JSON.stringify(content),
      }));
      brains.documents.content.write
        .mockImplementationOnce(async () => {
          content = 'two';
          throw new TypeError('Failed to fetch');
        })
        .mockResolvedValueOnce({});
      const fileAttempt = { idempotencyKey: crypto.randomUUID() };
      const input = {
        ...DEMO,
        host: 'agents',
        path: 'a.md',
        content: 'two',
        base: 'one',
        fileAttempt,
      };
      expect(await writeSkillFile(input)).toMatchObject({ ok: false });
      brains.skills.get.mockRejectedValue(await refused(404, 'Skill not found.'));
      expect(await writeSkillFile({ ...input })).toMatchObject({ ok: true });
      expect(brains.documents.content.write.mock.calls).toEqual(
        Array(2).fill([
          {
            brainId: 'p1',
            documentId: PLAN_ID,
            mode: 'replace',
            content: 'two',
            ifMatch: '"one"',
            idempotencyKey: fileAttempt.idempotencyKey,
          },
          {},
        ]),
      );
    });

    it('creates, saves and renames a file by skill name alone when the folder holds no differing copy', async () => {
      brains.skills.get.mockResolvedValue(forked);
      brains.documents.create.mockResolvedValue({ documentPath: '.agents/skills/demo/a.md' });
      const etag = `"sha256-${'a'.repeat(64)}"`;
      brains.documents.content.lookup.mockResolvedValue({
        document: { id: PLAN_ID },
        content: '',
        etag,
      });
      brains.documents.content.write.mockResolvedValue({});
      const createKey = crypto.randomUUID();
      const saveKey = crypto.randomUUID();
      const moveKey = crypto.randomUUID();
      const copy = { ...DEMO, host: 'agents' };

      await writeSkillFile({
        ...copy,
        path: 'a.md',
        content: '',
        createOnly: true,
        fileAttempt: { idempotencyKey: createKey },
      });
      await writeSkillFile({
        ...copy,
        path: 'a.md',
        content: 'two',
        base: '',
        fileAttempt: { idempotencyKey: saveKey },
      });
      await renameSkillFile({
        ...copy,
        from: 'a.md',
        to: 'b.md',
        fileAttempt: { idempotencyKey: moveKey },
      });

      expect(brains.documents.create.mock.calls).toEqual([
        [
          {
            brainId: 'p1',
            path: '.agents/skills/demo/a.md',
            content: '',
            idempotencyKey: createKey,
          },
          {},
        ],
      ]);
      expect(brains.documents.content.write.mock.calls).toEqual([
        [
          {
            brainId: 'p1',
            documentId: PLAN_ID,
            content: 'two',
            idempotencyKey: saveKey,
            mode: 'replace',
            ifMatch: etag,
          },
          {},
        ],
      ]);
      expect(brains.documents.lookup).toHaveBeenCalledWith(
        { brainId: 'p1', path: '.agents/skills/demo/a.md' },
        {},
      );
      expect(brains.documents.move.mock.calls).toEqual([
        [
          {
            params: { brainId: 'p1', documentId: PLAN_ID },
            body: { path: '.agents/skills/demo/b.md', idempotencyKey: moveKey },
          },
          {},
        ],
      ]);
    });
  });

  describe('a file inside a skill folder', () => {
    const file = (path: string) => `.agents/skills/demo/${path}`;
    const ETAG = `"sha256-${'a'.repeat(64)}"`;
    const missing = (path: string) =>
      refused(404, 'Document not found.', { resource: 'document' }, (client) =>
        client.brains.documents.content.lookup({ brainId: 'p1', path: file(path) }),
      );

    beforeEach(() => {
      brains.skills.get.mockResolvedValue(brainSkill('demo'));
    });

    it('is created through the document create, which refuses a path already taken', async () => {
      brains.documents.create.mockResolvedValueOnce({ documentPath: file('scripts/run.sh') });
      const created = await writeSkillFile({
        ...DEMO,
        path: 'scripts/run.sh',
        content: '',
        createOnly: true,
      });
      expect(created).toEqual({ ok: true, path: 'scripts/run.sh' });
      expect(brains.documents.create).toHaveBeenCalledWith(
        { brainId: 'p1', path: file('scripts/run.sh'), content: '' },
        {},
      );
      expect(takeCalls().sort()).toEqual(['brains.documents.create', 'brains.skills.get']);

      brains.skills.get.mockResolvedValue(brainSkill('demo'));
      brains.documents.create.mockRejectedValueOnce(
        await refused(409, 'A document already exists at that path.', undefined, (client) =>
          client.brains.documents.create({
            brainId: 'p1',
            path: file('references/guide.md'),
            content: '',
          }),
        ),
      );
      const taken = await writeSkillFile({
        ...DEMO,
        path: 'references/guide.md',
        content: '',
        createOnly: true,
      });
      expect(taken).toEqual({
        ok: false,
        error: 'A file named references/guide.md already exists in this skill.',
        exists: true,
      });
    });

    it('kept as a stored file on a brain on this computer is saved in place by an upload that replaces it', async () => {
      brains.documents.content.lookup.mockRejectedValueOnce(await missing('assets/logo.svg'));
      brains.assets.lookup.mockResolvedValueOnce(
        linkedAssetItem('assets/logo.svg', 'https://files.example/logo.svg', {
          id: 'ast_1',
          etag: ETAG,
        }),
      );
      stored.runUpload.mockResolvedValueOnce({ kind: 'completed' });
      const idempotencyKey = crypto.randomUUID();
      const saved = await writeSkillFile({
        ...DEMO,
        fileAttempt: { idempotencyKey },
        path: 'assets/logo.svg',
        content: '<svg/>\n',
      });
      expect(saved).toEqual({ ok: true, path: 'assets/logo.svg' });
      expect(brains.assets.lookup).toHaveBeenCalledWith(
        { brainId: 'p1', path: file('assets/logo.svg'), includeDownloadLink: false },
        {},
      );
      expect(stored.runUpload).toHaveBeenCalledWith(
        expect.objectContaining({
          idempotencyKey,
          request: {
            target: { kind: 'replace', assetId: 'ast_1', ifMatch: ETAG },
            size: 7,
            contentType: '',
          },
        }),
      );
      expect(brains.documents.create).not.toHaveBeenCalled();
    });

    it('checks the skill again when an upload was refused before completion', async () => {
      brains.documents.content.lookup.mockRejectedValueOnce(await missing('assets/logo.svg'));
      brains.assets.lookup.mockResolvedValueOnce(
        linkedAssetItem('assets/logo.svg', 'https://files.example/logo.svg', {
          id: 'ast_1',
          etag: ETAG,
        }),
      );
      stored.runUpload.mockResolvedValueOnce({
        kind: 'refused',
        phase: 'create',
        failure: {
          kind: 'problem',
          status: 503,
          problem: { type: 'urn:openknowledge:error:brain-busy' },
        },
      });
      const input = {
        ...DEMO,
        path: 'assets/logo.svg',
        content: '<svg/>',
        fileAttempt: { idempotencyKey: crypto.randomUUID() },
      };
      expect(await writeSkillFile(input)).toMatchObject({ ok: false, error: 'HTTP 503' });
      brains.skills.get.mockRejectedValueOnce(await refused(404, 'Skill not found.'));
      expect(await writeSkillFile(input)).toMatchObject({ ok: false, error: 'Skill not found.' });
      expect(stored.runUpload).toHaveBeenCalledTimes(1);
    });

    it('kept as a stored file says folder sync is paused when that refuses the replacement', async () => {
      brains.documents.content.lookup.mockRejectedValueOnce(await missing('assets/logo.svg'));
      brains.assets.lookup.mockResolvedValueOnce(
        linkedAssetItem('assets/logo.svg', 'https://files.example/logo.svg', {
          id: 'ast_1',
          etag: ETAG,
        }),
      );
      stored.runUpload.mockResolvedValueOnce({
        kind: 'refused',
        phase: 'complete',
        uploadId: 'upl_1',
        failure: {
          kind: 'problem',
          status: 409,
          problem: { type: 'urn:openknowledge:error:sync-not-active' },
        },
      });
      const saved = await writeSkillFile({
        ...DEMO,
        path: 'assets/logo.svg',
        content: '<svg/>\n',
      });
      expect(saved).toEqual({ ok: false, error: 'Folder sync is paused.' });
    });

    it('kept as a stored file stops its replacement when the window shows another brain', async () => {
      brains.documents.content.lookup.mockRejectedValueOnce(await missing('assets/logo.svg'));
      brains.assets.lookup.mockResolvedValueOnce(
        linkedAssetItem('assets/logo.svg', 'https://files.example/logo.svg', {
          id: 'ast_1',
          etag: ETAG,
        }),
      );
      const sending = Promise.withResolvers<AbortSignal>();
      stored.runUpload.mockImplementationOnce(({ signal }: { signal: AbortSignal }) => {
        sending.resolve(signal);
        return new Promise((resolve) =>
          signal.addEventListener('abort', () => resolve({ kind: 'aborted' })),
        );
      });
      const ended = new AbortController();
      const saving = writeSkillFile(
        { ...DEMO, path: 'assets/logo.svg', content: '<svg/>\n' },
        { ...takeBrainRequestScope(), signal: ended.signal },
      );
      const signal = await sending.promise;
      expect(signal.aborted).toBe(false);
      ended.abort();
      expect(await saving).toMatchObject({ ok: false, cut: 'in-flight' });
      expect(signal.aborted).toBe(true);
    });

    it('kept as a stored file is replaced only while it holds the text the edit started from', async () => {
      const save = async () => {
        brains.documents.content.lookup.mockRejectedValueOnce(await missing('assets/logo.svg'));
        brains.assets.lookup.mockResolvedValueOnce(
          linkedAssetItem('assets/logo.svg', 'https://files.example/logo.svg', {
            id: 'ast_1',
            etag: ETAG,
          }),
        );
        return writeSkillFile({
          ...DEMO,
          path: 'assets/logo.svg',
          content: '<svg/>\n',
          base: '<svg>one</svg>\n',
        });
      };

      fetchSpy.mockResolvedValueOnce(new Response('<svg>one</svg>\n'));
      stored.runUpload.mockResolvedValueOnce({ kind: 'completed' });
      expect(await save()).toMatchObject({ ok: true });
      expect(fetchSpy).toHaveBeenCalledWith('/.agents/skills/demo/assets/logo.svg', {});
      expect(stored.runUpload).toHaveBeenCalledTimes(1);

      fetchSpy.mockResolvedValueOnce(new Response('<svg>other</svg>\n'));
      expect(await save()).toMatchObject({ ok: false, conflict: true });

      fetchSpy.mockResolvedValueOnce(new Response(null, { status: 404 }));
      expect(await save()).toEqual({ ok: false, error: 'HTTP 404' });
      expect(stored.runUpload).toHaveBeenCalledTimes(1);
    });

    it('is saved only when it still holds the text the edit started from', async () => {
      const save = () =>
        writeSkillFile({
          ...DEMO,
          path: 'scripts/run.sh',
          content: 'echo two\n',
          base: 'echo one\n',
        });
      brains.documents.content.lookup.mockResolvedValueOnce({
        document: { id: PLAN_ID },
        content: 'echo one\n',
        etag: ETAG,
      });
      brains.documents.content.write.mockResolvedValueOnce({});
      expect(await save()).toMatchObject({ ok: true });
      expect(brains.documents.content.write).toHaveBeenCalledWith(
        {
          brainId: 'p1',
          documentId: PLAN_ID,
          content: 'echo two\n',
          mode: 'replace',
          ifMatch: ETAG,
        },
        {},
      );
      expect(takeCalls().sort()).toEqual([
        'brains.documents.content.lookup',
        'brains.documents.content.write',
        'brains.skills.get',
      ]);

      brains.skills.get.mockResolvedValue(brainSkill('demo'));
      brains.documents.content.lookup.mockResolvedValueOnce({
        content: 'echo other\n',
        etag: 'e2',
      });
      expect(await save()).toMatchObject({ ok: false, conflict: true });
      expect(brains.documents.content.write).not.toHaveBeenCalled();
    });

    it('a file renamed without its ending is named as the server stored it', async () => {
      brains.documents.move.mockResolvedValueOnce({
        document: planMetadata(file('references/plan.md')),
        links: NO_LINKS,
      });

      expect(
        await renameSkillFile({ ...DEMO, from: 'references/a.md', to: 'references/plan' }),
      ).toEqual({
        ok: true,
        from: 'references/a.md',
        to: 'references/plan.md',
        fromDocumentPath: file('references/a.md'),
        toDocumentPath: file('references/plan.md'),
      });

      brains.documents.move.mockResolvedValueOnce({
        document: planMetadata('shared/skills/demo/references/plan.md'),
        links: NO_LINKS,
      });
      expect(
        await renameSkillFile({ ...DEMO, from: 'references/a.md', to: 'references/plan' }),
      ).toMatchObject({ to: 'references/plan.md' });
    });

    it('a renamed picture of a skill moves as a stored file', async () => {
      brains.documents.lookup.mockRejectedValueOnce(await missing('assets/logo.svg'));
      brains.files.list.mockResolvedValueOnce({
        status: 200,
        body: { items: [{ kind: 'asset', id: 'ast_1', path: file('assets/logo.svg') }] },
      });
      brains.assets.move.mockResolvedValueOnce({
        asset: { id: 'ast_1', path: file('assets/mark.svg') },
        links: NO_LINKS,
      });

      expect(
        await renameSkillFile({ ...DEMO, from: 'assets/logo.svg', to: 'assets/mark.svg' }),
      ).toEqual({ ok: true, from: 'assets/logo.svg', to: 'assets/mark.svg' });
      expect(brains.assets.move).toHaveBeenCalledWith(
        { params: { brainId: 'p1', assetId: 'ast_1' }, body: { path: file('assets/mark.svg') } },
        {},
      );
      expect(brains.documents.move).not.toHaveBeenCalled();
    });

    it('a renamed markdown reference reports the documents its open tabs move between', async () => {
      const renamed = await renameSkillFile({
        ...DEMO,
        from: 'references/a.md',
        to: 'references/b.md',
      });

      expect(renamed).toEqual({
        ok: true,
        from: 'references/a.md',
        to: 'references/b.md',
        fromDocumentPath: file('references/a.md'),
        toDocumentPath: file('references/b.md'),
      });
    });

    it('a file renamed on Cloud reports no documents to move open tabs between', async () => {
      stored.cloud = true;
      onTestFinished(() => {
        stored.cloud = false;
      });

      expect(
        await renameSkillFile({ ...DEMO, from: 'references/a.md', to: 'references/b.md' }),
      ).toEqual({ ok: true, from: 'references/a.md', to: 'references/b.md' });
    });

    it('reports a replace another writer refused as a changed file, the same as a stale etag', async () => {
      const write = (status: number, data: Record<string, unknown>) =>
        refused(status, 'Refused.', data, (client) =>
          client.brains.documents.content.write({
            brainId: 'p1',
            documentId: PLAN_ID,
            content: 'echo two\n',
            mode: 'replace',
          }),
        );
      const outcomes = [];
      for (const refusal of [
        await write(409, { reason: 'conflict', retryAfterSeconds: 3 }),
        await write(412, { etag: ETAG }),
      ]) {
        brains.documents.content.lookup.mockResolvedValueOnce({
          document: { id: PLAN_ID },
          content: 'echo one\n',
          etag: ETAG,
        });
        brains.documents.content.write.mockRejectedValueOnce(refusal);
        outcomes.push(
          await writeSkillFile({
            ...DEMO,
            path: 'scripts/run.sh',
            content: 'echo two\n',
            base: 'echo one\n',
          }),
        );
      }
      expect(outcomes).toMatchObject(Array(2).fill({ ok: false, conflict: true }));
    });

    it('is read as a document, and as a stored file when no document holds it', async () => {
      brains.documents.content.lookup.mockResolvedValueOnce({ content: '# Guide\n', etag: 'e1' });
      expect(await loadSkillFileText({ ...DEMO, path: 'guide.md' })).toEqual({
        ok: true,
        text: '# Guide\n',
      });

      brains.documents.content.lookup.mockRejectedValueOnce(await missing('logo.bin'));
      fetchSpy.mockResolvedValueOnce(new Response(new Uint8Array([0xff, 0xfe, 0x00])));
      expect(await loadSkillFileText({ ...DEMO, path: 'logo.bin' })).toEqual({
        ok: true,
        text: '',
        storedFile: { assetPath: file('logo.bin') },
      });
      expect(fetchSpy).toHaveBeenCalledWith('/.agents/skills/demo/logo.bin', {});
    });

    it('kept as a stored file is opened and compared in the desktop app at the server of the brain on this computer', async () => {
      const server = 'http://127.0.0.1:4321';
      vi.stubGlobal('window', Object.assign(new EventTarget(), { okDesktop: {} }));
      const brainId =
        parseDeviceBrainId(generateResourceId('brain')) ?? expect.unreachable('brain id parses');
      enterBrain({ brain: { host: 'device', brainId }, server });
      onTestFinished(() => switchBrainScope({ brainPath: null }));
      const askedAt = () => {
        const { origin, searchParams } = new URL(String(fetchSpy.mock.lastCall?.[0]), 'file://');
        return [origin, searchParams.get('path')];
      };

      brains.documents.content.lookup.mockRejectedValueOnce(await missing('dot.png'));
      fetchSpy.mockResolvedValueOnce(new Response(new Uint8Array([0x89, 0x50, 0x4e, 0x47])));
      expect(await loadSkillFileText({ ...DEMO, path: 'dot.png' })).toMatchObject({
        ok: true,
        storedFile: { assetPath: file('dot.png') },
      });
      expect(askedAt()).toEqual([server, file('dot.png')]);

      brains.documents.content.lookup.mockRejectedValueOnce(await missing('mark.svg'));
      brains.assets.lookup.mockResolvedValueOnce(
        linkedAssetItem('mark.svg', 'https://files.example/mark.svg', { id: 'ast_1', etag: ETAG }),
      );
      fetchSpy.mockResolvedValueOnce(new Response('<svg>one</svg>\n'));
      stored.runUpload.mockResolvedValueOnce({ kind: 'completed' });
      const edit = { path: 'mark.svg', content: '<svg>two</svg>\n', base: '<svg>one</svg>\n' };
      const saved = await writeSkillFile({ ...DEMO, ...edit }, takeBrainRequestScope());
      expect(saved).toMatchObject({ ok: true });
      expect(askedAt()).toEqual([server, file('mark.svg')]);
    });

    it('is deleted and moved under the document ID its path looks up', async () => {
      brains.documents.delete.mockResolvedValueOnce({
        document: planMetadata(file('guide.md')),
        trashEntry: null,
      });
      const deleted = await deleteSkillFile({ ...DEMO, path: 'guide.md' });
      expect(deleted).toEqual({ ok: true, existed: true });
      expect(brains.documents.lookup).toHaveBeenCalledWith(
        { brainId: 'p1', path: file('guide.md') },
        {},
      );
      expect(brains.documents.delete).toHaveBeenCalledWith(
        { params: { brainId: 'p1', documentId: PLAN_ID } },
        {},
      );

      const moved = await renameSkillFile({
        ...DEMO,
        from: 'guide.md',
        to: 'references/guide.md',
      });
      expect(moved).toEqual({
        ok: true,
        from: 'guide.md',
        to: 'references/guide.md',
        toDocumentPath: file('references/guide.md'),
      });
      expect(brains.documents.move).toHaveBeenCalledWith(
        {
          params: { brainId: 'p1', documentId: PLAN_ID },
          body: { path: file('references/guide.md') },
        },
        {},
      );
      expect(takeCalls().sort()).toEqual([
        'brains.documents.delete',
        'brains.documents.lookup',
        'brains.documents.lookup',
        'brains.documents.move',
        'brains.skills.get',
        'brains.skills.get',
      ]);
    });

    it('kept as a stored file on Cloud is compared through its download link before it is replaced', async () => {
      stored.cloud = true;
      onTestFinished(() => {
        stored.cloud = false;
      });
      brains.documents.content.lookup.mockRejectedValueOnce(await missing('scripts/run.sh'));
      brains.assets.lookup.mockResolvedValueOnce(
        linkedAssetItem('scripts/run.sh', 'https://files.example/run.sh', {
          id: 'ast_1',
          etag: ETAG,
        }),
      );
      fetchSpy.mockResolvedValueOnce(new Response('echo one\n'));
      stored.runUpload.mockResolvedValueOnce({ kind: 'completed' });
      const saved = await writeSkillFile({
        ...DEMO,
        path: 'scripts/run.sh',
        content: 'echo two\n',
        base: 'echo one\n',
      });
      expect(saved).toEqual({ ok: true, path: 'scripts/run.sh' });
      expect(brains.assets.lookup).toHaveBeenCalledWith(
        { brainId: 'p1', path: file('scripts/run.sh'), includeDownloadLink: true },
        {},
      );
      expect(fetchSpy).toHaveBeenCalledExactlyOnceWith('https://files.example/run.sh', {});
      expect(stored.runUpload).toHaveBeenCalledExactlyOnceWith(
        expect.objectContaining({
          request: {
            target: { kind: 'replace', assetId: 'ast_1', ifMatch: ETAG },
            size: 9,
            contentType: '',
          },
        }),
      );
      expect(brains.documents.content.write).not.toHaveBeenCalled();
    });
  });

  it('follows a skill link to the skill, and nowhere when the skill is missing', async () => {
    brains.skills.get.mockResolvedValueOnce(brainSkill('x'));
    expect(await resolveSkillRef({ ref: 'x', scope: 'project' })).toEqual({
      ok: true,
      kind: 'local',
      scope: 'project',
      name: 'x',
      dir: '.agents/skills/x',
    });
    brains.skills.get.mockRejectedValueOnce(await refused(404, 'Skill not found.'));
    expect(await resolveSkillRef({ ref: 'y', scope: 'project' })).toEqual({
      ok: true,
      kind: 'none',
    });
  });

  it('reports each failed skill in a bulk import and imports the rest', async () => {
    brains.skills.import
      .mockResolvedValueOnce(imported('a'))
      .mockRejectedValueOnce(await refused(404, 'Not in source.'))
      .mockResolvedValueOnce(imported('c'));
    const added = await importSkillsBulk({
      scope: 'project',
      source: 'o/r',
      skills: ['a', 'b', 'c'],
    });
    expect(added).toEqual({
      ok: true,
      imported: 2,
      failed: 1,
      results: [
        { requested: 'a', status: 'imported', warnings: [] },
        { requested: 'b', status: 'failed', error: 'Not in source.', warnings: [] },
        { requested: 'c', status: 'imported', warnings: [] },
      ],
    });
  });

  it.each([
    [
      'a refusal for the whole request',
      () => refused(503, 'skills.sh is unreachable.', { reason: 'registry_unreachable' }),
      'skills.sh is unreachable.',
    ],
    [
      'an authorization refusal',
      () => serverRefused('permission', { permission: 'can_edit' }),
      EDIT_ACCESS_COPY,
    ],
    [
      'an upgrade refusal',
      () =>
        refused(409, 'Update required.', {
          reason: 'client-outdated',
          minAppVersion: '2.0.0',
          appVersion: '1.0.0',
        }),
      'Reload the page to keep working with this brain.',
    ],
  ])(
    'stops a bulk import at %s and says why each later skill did not run',
    async (_label, failure, reason) => {
      brains.skills.import
        .mockResolvedValueOnce(imported('a'))
        .mockRejectedValueOnce(await failure())
        .mockResolvedValue(imported('unexpected'));
      const added = await importSkillsBulk({
        scope: 'project',
        source: 'o/r',
        skills: ['a', 'b', 'c', 'd'],
      });
      expect(brains.skills.import).toHaveBeenCalledTimes(2);
      const skipped = `Not attempted after b failed: ${reason}`;
      expect(added).toMatchObject({
        imported: 1,
        failed: 3,
        results: [
          { requested: 'a', status: 'imported' },
          { requested: 'b', status: 'failed', error: reason },
          { requested: 'c', status: 'failed', error: skipped },
          { requested: 'd', status: 'failed', error: skipped },
        ],
      });
    },
  );

  it('updates each named skill through the brain API and counts the missing and source-gone ones as not found', async () => {
    brains.skills.get.mockImplementation(async ({ name }) => reimported(name, 'o/r'));
    const reimport = brains.skills.reimport;
    reimport
      .mockResolvedValueOnce(
        reimported('a', 'o/r', {
          updated: true,
          warnings: [{ code: 'skill_body_too_long', detail: 'w' }],
        }),
      )
      .mockResolvedValueOnce(reimported('b', 'o/r', { updated: false }))
      .mockRejectedValueOnce(
        await reimportRefused(400, 'This skill has no recorded import source to update from.', {
          reason: 'invalid_request',
          type: 'urn:openknowledge:error:invalid-request',
          detail: 'NOT_IMPORTED',
        }),
      )
      .mockRejectedValueOnce(
        await reimportRefused(404, 'Skill is not installed.', {
          type: 'urn:openknowledge:error:not-found',
        }),
      )
      .mockRejectedValueOnce(
        await reimportRefused(404, 'Could not locate this skill in its source anymore.', {
          type: 'urn:openknowledge:error:not-found',
        }),
      )
      .mockResolvedValueOnce(reimported('f', 'x/y', { updated: true }));
    const updated = await reimportSkillsBulk({
      scope: 'project',
      names: ['a', 'b', 'c', 'd', 'e', 'a', 'f'],
    });
    expect(reimport.mock.calls.map(([input]) => input)).toEqual(
      ['a', 'b', 'c', 'd', 'e', 'f'].map((name) => ({ params: { brainId: 'p1', name } })),
    );
    expect(fetchSpy).not.toHaveBeenCalled();
    expect(updated).toEqual({
      ok: true,
      updated: 2,
      upToDate: 1,
      results: [
        { requested: 'a', status: 'updated', warnings: ['w'] },
        { requested: 'b', status: 'up-to-date', warnings: [] },
        {
          requested: 'c',
          status: 'failed',
          error: 'This skill has no recorded import source to update from.',
          warnings: [],
        },
        { requested: 'd', status: 'not-found', warnings: [] },
        { requested: 'e', status: 'not-found', warnings: [] },
        { requested: 'f', status: 'updated', warnings: [] },
      ],
    });
  });

  it('stops a bulk update at a refusal for the whole request and says why each later skill did not run', async () => {
    brains.skills.get.mockImplementation(async ({ name }) => reimported(name, 'o/r'));
    const reimport = brains.skills.reimport;
    reimport
      .mockResolvedValueOnce(reimported('a', 'o/r', { updated: true }))
      .mockRejectedValueOnce(await serverRefused('permission', { permission: 'can_edit' }))
      .mockResolvedValue(reimported('unexpected', 'o/r', { updated: true }));
    const updated = await reimportSkillsBulk({ scope: 'project', names: ['a', 'b', 'c'] });
    expect(reimport).toHaveBeenCalledTimes(2);
    expect(updated).toMatchObject({
      updated: 1,
      upToDate: 0,
      results: [
        { requested: 'a', status: 'updated' },
        { requested: 'b', status: 'failed', error: EDIT_ACCESS_COPY },
        {
          requested: 'c',
          status: 'failed',
          error: `Not attempted after b failed: ${EDIT_ACCESS_COPY}`,
        },
      ],
    });
  });
});
