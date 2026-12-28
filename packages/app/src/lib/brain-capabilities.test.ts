import {
  LAUNCHER_SHELL_META_CONTENT,
  LAUNCHER_SHELL_META_NAME,
} from '@inkeep/openknowledge-core/launcher-shell';
import {
  loneFileDigest,
  parseCloudBrainId,
  parseCloudServer,
  parseDeviceBrainId,
} from '@inkeep/openknowledge-core/names';
import { documentCapabilities } from '@inkeep/openknowledge-core/public-api';
import type { PrincipalSuccess as Principal } from '@inkeep/openknowledge-core/schemas/api';
import { afterEach, describe, expect, test, vi } from 'vitest';
import type { AccountLinks } from '@/lib/account-links';
import { enterListedBrain } from '@/lib/shown-brain-listing.test-helper';
import {
  accessWithoutHold,
  type BrainEditAccess,
  bindBrowserBrainPrincipal,
  bindPendingBrainPrincipal,
  brainCapabilities,
  classifyBrainEditAccess,
  classifyDocumentEditAccess,
  type DocumentEditAccessInputs,
  editsNow,
  fileViewAccess,
  getControlPlane,
  hasBrainServer,
  hasLinkGraph,
  hasLocalFs,
  publicApiBrainId,
  resolveStorageNamespace,
  serverServesAgentThreads,
  serverServesSearch,
  setBrowserBrainId,
  setControlPlaneLinks,
  subscribeBrowserBrain,
} from './brain-capabilities';
import {
  brainPrincipalFor,
  brainPrincipalInReadOnlyWorkspace,
} from './brain-role-principal.test-helper';
import { enterBrain, enterLoneFile, switchBrainScope } from './brain-scope';
import {
  __resetServerCapabilitiesStoreForTests,
  setAdvertisedServerCapabilities,
  subscribeToServerCapabilities,
} from './server-capabilities-store';

const BRAIN_ID = '12345678-1234-4234-8234-123456789012';
const BRAIN_URL = `https://ok.example.com/projects/${BRAIN_ID}`;

afterEach(() => {
  vi.unstubAllGlobals();
  switchBrainScope({ brainPath: null });
  setControlPlaneLinks(null);
  __resetServerCapabilitiesStoreForTests();
});

describe('what a page takes its brain server to serve', () => {
  test.each([
    ['desktopFolder', [true, true, true, true, true]],
    ['desktopLoneFile', [true, true, true, false, true]],
    ['desktopCloud', [true, false, false, false, true]],
    ['desktopNoBrain', [false, false, false, false, false]],
    ['browserLocal', [true, true, true, true, true]],
    ['browserCloud', [true, false, false, false, true]],
    ['browserCloudLauncher', [false, false, false, false, true]],
  ] as const)(
    'on %s, before an answer and from a server that names none of it: server, files, links, agents, search %j',
    (host, expected) => {
      const taken = () => {
        const page = HOSTS[host]();
        return [
          hasBrainServer(page),
          hasLocalFs(page),
          hasLinkGraph(page),
          serverServesAgentThreads(page),
          serverServesSearch(page),
        ];
      };
      expect(taken()).toEqual(expected);
      setAdvertisedServerCapabilities({});
      expect(taken()).toEqual(expected);
    },
  );

  test('a browser tab reads local files from what its server advertises', () => {
    setAdvertisedServerCapabilities({ brainCapabilities: { localFs: true } });
    expect(hasLocalFs(HOSTS.browserCloud())).toBe(true);
    setAdvertisedServerCapabilities({ brainCapabilities: { localFs: false } });
    expect(hasLocalFs(HOSTS.browserLocal())).toBe(false);
  });

  test('a Desktop window has local files exactly when it shows a brain on this computer, over any advertisement', () => {
    setAdvertisedServerCapabilities({ brainCapabilities: { localFs: true } });
    expect(hasLocalFs(HOSTS.desktopNoBrain())).toBe(false);
    expect(hasLocalFs(HOSTS.desktopCloud())).toBe(false);
    setAdvertisedServerCapabilities({ brainCapabilities: { localFs: false } });
    expect(hasLocalFs(HOSTS.desktopFolder())).toBe(true);
    expect(hasLocalFs(HOSTS.desktopLoneFile())).toBe(true);
  });

  test('links, agents and search follow what the server advertises, in a browser and in Desktop', () => {
    setAdvertisedServerCapabilities({ linkGraph: true, agentThreads: true });
    for (const host of ['browserCloud', 'desktopCloud'] as const) {
      const page = HOSTS[host]();
      expect(hasLinkGraph(page)).toBe(true);
      expect(serverServesAgentThreads(page)).toBe(true);
    }
    setAdvertisedServerCapabilities({
      linkGraph: false,
      agentThreads: false,
      search: { query: false },
    });
    for (const host of ['browserLocal', 'desktopFolder'] as const) {
      const page = HOSTS[host]();
      expect(hasLinkGraph(page)).toBe(false);
      expect(serverServesAgentThreads(page)).toBe(false);
      expect(serverServesSearch(page)).toBe(false);
    }
  });

  test('a change in the search bit notifies subscribers', () => {
    const heard: string[] = [];
    const stop = subscribeToServerCapabilities(() => heard.push('changed'));
    setAdvertisedServerCapabilities({ search: { query: true } });
    setAdvertisedServerCapabilities({ search: { query: true } });
    expect(heard).toEqual(['changed']);
    setAdvertisedServerCapabilities({ search: { query: false } });
    expect(heard).toEqual(['changed', 'changed']);
    stop();
  });
});

describe('resolveStorageNamespace', () => {
  test('a cloud window addressed under /brains/ keeps the storage scope earlier builds wrote its offline edits under', () => {
    expect(resolveStorageNamespace(HOSTS.desktopCloud())).toBe(BRAIN_URL);
  });

  test('a local window is named by its brain, not its folder', () => {
    expect(resolveStorageNamespace(HOSTS.desktopFolder())).toBe(`local/${BRAIN_ID}`);
  });

  test('a lone-file window keeps the file path', () => {
    expect(resolveStorageNamespace(HOSTS.desktopLoneFile())).toBe(LONE_FILE_PATH);
  });

  test('a window showing no brain yields no namespace', () => {
    expect(resolveStorageNamespace(HOSTS.desktopNoBrain())).toBeNull();
  });

  test('a browser host has no namespace', () => {
    expect(resolveStorageNamespace({})).toBeNull();
  });
});

const LINKS: AccountLinks = {
  workspaceId: 'ws-1',
  signOutUrl: '/auth/sign-out',
  loginUrl: '/login',
};

type HostWindow = Parameters<typeof brainCapabilities>[0];

const LONE_FILE_PATH = '/Users/tester/notes.md';
const LONE_FILE_DIGEST = await loneFileDigest(LONE_FILE_PATH);

function issued<T>(value: T | undefined): T {
  if (value === undefined) throw new Error('a fixture value was refused');
  return value;
}

const HOSTS = {
  desktopNoBrain: (): HostWindow => {
    switchBrainScope({ brainPath: null });
    return { okDesktop: {} };
  },
  desktopFolder: (): HostWindow => {
    enterListedBrain({
      brain: { host: 'device', brainId: issued(parseDeviceBrainId(BRAIN_ID)) },
      server: 'http://127.0.0.1:5173',
      name: 'repo',
      folder: '/Users/tester/repo',
    });
    return { okDesktop: {} };
  },
  desktopCloud: (): HostWindow => {
    enterBrain({
      brain: {
        host: 'cloud',
        account: { server: issued(parseCloudServer('https://ok.example.com')), accountId: 'a-1' },
        workspaceId: 'ws-1',
        brainId: issued(parseCloudBrainId(BRAIN_ID)),
      },
      name: 'Cloud project',
    });
    return { okDesktop: {} };
  },
  desktopLoneFile: (): HostWindow => {
    enterLoneFile(
      {
        origin: 'http://127.0.0.1:52012',
        documentName: 'notes',
        fileName: 'notes.md',
        path: LONE_FILE_PATH,
      },
      LONE_FILE_DIGEST,
    );
    return { okDesktop: {} };
  },
  browserCloud: (): HostWindow => ({ location: { pathname: `/projects/${BRAIN_ID}/` } }),
  browserCloudAlias: (): HostWindow => ({ location: { pathname: '/acme/handbook/' } }),
  browserLocal: (): HostWindow => ({ location: { pathname: '/' } }),
  browserCloudLauncher: (): HostWindow => ({
    location: { pathname: '/welcome' },
    document: {
      querySelector: (selector: string) =>
        selector === `meta[name="${LAUNCHER_SHELL_META_NAME}"]`
          ? { getAttribute: () => LAUNCHER_SHELL_META_CONTENT }
          : null,
    } as unknown as Document,
  }),
};

describe('the control-plane descriptor', () => {
  test('repeating the same links preserves the external-store snapshot', () => {
    setControlPlaneLinks(LINKS);
    const before = getControlPlane(HOSTS.browserCloud());
    setControlPlaneLinks({ ...LINKS });
    expect(getControlPlane(HOSTS.browserCloud())).toBe(before);
  });

  test('a workspace id that changes reaches the control-plane descriptor', () => {
    setControlPlaneLinks(LINKS);
    setControlPlaneLinks({ ...LINKS, workspaceId: 'ws-2' });
    expect(getControlPlane(HOSTS.browserCloud())).toEqual({
      kind: 'cloud',
      links: { ...LINKS, workspaceId: 'ws-2' },
    });
  });

  test('a desktop cloud window and a browser on a cloud brain report the same control plane', () => {
    setControlPlaneLinks(LINKS);
    const cloud = { kind: 'cloud', links: LINKS };
    expect(getControlPlane(HOSTS.desktopCloud())).toEqual(cloud);
    expect(getControlPlane(HOSTS.browserCloud())).toEqual(cloud);
    expect(getControlPlane(HOSTS.browserCloudAlias())).toEqual(cloud);
  });

  test('a desktop folder brain and a local browser tab have no control plane', () => {
    setControlPlaneLinks(LINKS);
    expect(getControlPlane(HOSTS.desktopFolder())).toEqual({ kind: 'none' });
    expect(getControlPlane(HOSTS.browserLocal())).toEqual({ kind: 'none' });
  });

  test('a cloud brain whose links have not arrived is still a cloud brain', () => {
    expect(getControlPlane(HOSTS.browserCloud())).toEqual({ kind: 'cloud', links: null });
  });

  const inABrowser = {
    cloudFolderMirror: false,
    rendererVersionDrift: false,
    restartServer: false,
    desktopLogsOnly: false,
    mentionPeopleAtLaunch: false,
    hostSavesDownloads: false,
  };
  const inDesktopForCloud = {
    cloudFolderMirror: true,
    rendererVersionDrift: true,
    restartServer: false,
    desktopLogsOnly: true,
    mentionPeopleAtLaunch: true,
    hostSavesDownloads: true,
  };
  const local = {
    textDocuments: 'by-name',
    oversizePages: 'read-only',
    cloudAssetUploads: false,
    releaseReplacedPreviewPages: false,
  };
  const cloud = {
    textDocuments: 'catalog',
    oversizePages: 'refused',
    cloudAssetUploads: true,
    releaseReplacedPreviewPages: true,
  };

  test.each([
    ['desktopFolder', { ...inABrowser, ...local, restartServer: true, slideDecks: 'preview' }],
    [
      'desktopLoneFile',
      { ...inABrowser, ...local, restartServer: true, slideDecks: 'source-only' },
    ],
    ['desktopCloud', { ...inDesktopForCloud, ...cloud, slideDecks: 'preview' }],
    ['browserLocal', { ...inABrowser, ...local, slideDecks: 'source-only' }],
    ['browserCloud', { ...inABrowser, ...cloud, slideDecks: 'source-only' }],
    ['browserCloudAlias', { ...inABrowser, ...cloud, slideDecks: 'source-only' }],
  ] as const)('%s offers %o', (host, offered) => {
    expect(brainCapabilities(HOSTS[host]())).toMatchObject(offered);
  });
});

describe('publicApiBrainId', () => {
  const PUBLISHED_ID = '87654321-4321-4321-8321-210987654321';

  afterEach(() => {
    setBrowserBrainId(null);
  });

  test('a Desktop cloud window addresses its cloud brain ahead of any published id', () => {
    setBrowserBrainId(PUBLISHED_ID);
    expect(publicApiBrainId(HOSTS.desktopCloud())).toBe(BRAIN_ID);
  });

  test('a Desktop local window addresses the local brain', () => {
    expect(publicApiBrainId(HOSTS.desktopFolder())).toBe('local');
  });

  test('a browser tab addresses the brain id its server published', () => {
    setBrowserBrainId(PUBLISHED_ID);
    expect(publicApiBrainId(HOSTS.browserLocal())).toBe(PUBLISHED_ID);
    expect(publicApiBrainId(HOSTS.browserCloud())).toBe(PUBLISHED_ID);
  });

  test('a local browser tab without a published id addresses the local brain', () => {
    expect(publicApiBrainId(HOSTS.browserLocal())).toBe('local');
  });

  test('a cloud browser tab without a published id has no brain to address', () => {
    expect(publicApiBrainId(HOSTS.browserCloud())).toBeNull();
    expect(publicApiBrainId(HOSTS.browserCloudAlias())).toBeNull();
  });

  test('outside a window there is no brain to address', () => {
    expect(publicApiBrainId()).toBeNull();
  });
});

describe('whether the open brain is editable', () => {
  const editorHint = brainPrincipalFor('editor').capabilities;
  const viewerHint = brainPrincipalFor('viewer').capabilities;
  const readOnlyEditorHint = brainPrincipalInReadOnlyWorkspace('editor').capabilities;

  test.each([
    {
      case: "the brain's viewer answer over an entry answer that allows editing",
      entry: { canEdit: true, canComment: true },
      capabilities: viewerHint,
      kind: 'view-only',
    },
    {
      case: "the brain's editor answer over a view-only entry answer",
      entry: { canEdit: false, canComment: false },
      capabilities: editorHint,
      kind: 'editable',
    },
    {
      case: "the brain's read-only answer for an editor over an entry answer that allows editing",
      entry: { canEdit: true, canComment: true },
      capabilities: readOnlyEditorHint,
      kind: 'view-only',
    },
    {
      case: 'a viewer hint with no entry answer',
      entry: null,
      capabilities: viewerHint,
      kind: 'view-only',
    },
  ] as const)('on Cloud, $case is $kind', ({ entry, capabilities, kind }) => {
    expect(
      classifyBrainEditAccess({ entryAccess: entry, capabilities, accessControlled: true }).kind,
    ).toBe(kind);
  });

  test('a host without access control is editable before any answer', () => {
    expect(
      classifyBrainEditAccess({
        entryAccess: null,
        capabilities: null,
        accessControlled: false,
      }),
    ).toEqual({ kind: 'editable', canComment: true });
  });

  test('a Cloud brain whose access has not loaded yet takes no edits or comments', () => {
    const loading = classifyBrainEditAccess({
      entryAccess: null,
      capabilities: null,
      accessControlled: true,
    });
    expect(loading).toEqual({ kind: 'loading' });
    expect(accessWithoutHold(loading)).toEqual({ canEdit: false, canComment: false });
  });

  test('an answer can allow comments without edits, or edits without comments', () => {
    expect(
      classifyBrainEditAccess({
        entryAccess: { canEdit: false, canComment: true },
        capabilities: null,
        accessControlled: true,
      }),
    ).toEqual({ kind: 'view-only', canComment: true });
    expect(
      classifyBrainEditAccess({
        entryAccess: { canEdit: true, canComment: false },
        capabilities: null,
        accessControlled: true,
      }),
    ).toEqual({ kind: 'editable', canComment: false });
  });

  const editable: BrainEditAccess = { kind: 'editable', canComment: true };
  const open: DocumentEditAccessInputs = {
    brain: editable,
    file: null,
    sessionEnded: false,
    updateRequired: false,
    phase: 'open',
  };
  const shareOnly = fileViewAccess(
    documentCapabilities({ kind: 'file_share', workspaceReadOnly: false }).capabilities,
  );
  const brainEditorFile = documentCapabilities({
    kind: 'brain_role',
    standing: 'member',
    role: 'editor',
    workspaceReadOnly: false,
  }).capabilities;
  const editsWithoutComments = { canEdit: true, canComment: false };

  test.each([
    { case: 'an ended session', inputs: { sessionEnded: true, phase: 'checking' } },
    { case: 'an app that needs an update', inputs: { updateRequired: true, phase: 'checking' } },
    { case: 'a file a share lets you only view', inputs: { file: shareOnly, phase: 'checking' } },
    {
      case: 'a read-only file connection with no file answer',
      inputs: { file: fileViewAccess(undefined), phase: 'checking' },
    },
  ] as const)('$case makes the page view-only, ahead of any open check', ({ inputs }) => {
    const access = classifyDocumentEditAccess({ ...open, ...inputs });
    expect(access.kind).toBe('view-only');
    expect(accessWithoutHold(access)).toEqual({ canEdit: false, canComment: false });
  });

  test('a shared file is never editable, whatever its answer says, and takes comments from its answer, not from the brain access held for its brain', () => {
    const viewer: BrainEditAccess = { kind: 'view-only', canComment: false };
    expect(
      classifyDocumentEditAccess({
        ...open,
        brain: editable,
        file: editsWithoutComments,
      }),
    ).toEqual({ kind: 'view-only', canComment: false });
    expect(
      classifyDocumentEditAccess({
        ...open,
        brain: viewer,
        file: fileViewAccess(brainEditorFile),
      }),
    ).toEqual({ kind: 'view-only', canComment: true });
    expect(fileViewAccess(brainEditorFile)).toEqual({
      canEdit: false,
      canComment: true,
    });
  });

  test.each(['checking', 'failed'] as const)(
    'a %s open check holds writing and keeps the access it holds back',
    (phase) => {
      const access = classifyDocumentEditAccess({ ...open, phase });
      expect(access).toEqual({ kind: 'write-held', phase, brain: editable });
      expect(editsNow(access)).toBe(false);
      expect(accessWithoutHold(access)).toEqual({ canEdit: true, canComment: true });
    },
  );

  test('with nothing holding the page, the brain access decides', () => {
    expect(classifyDocumentEditAccess(open)).toBe(editable);
    expect(editsNow(classifyDocumentEditAccess(open))).toBe(true);
    const viewer: BrainEditAccess = { kind: 'view-only', canComment: false };
    expect(editsNow(classifyDocumentEditAccess({ ...open, brain: viewer }))).toBe(false);
  });
});

describe('re-binding the same person', () => {
  const person = 'principal-rebound';
  const editor = brainPrincipalFor('editor', person);

  function notificationsAfter(bindFirst: () => void, next: Principal): number {
    setBrowserBrainId(BRAIN_ID);
    bindFirst();
    let heard = 0;
    const unsubscribe = subscribeBrowserBrain(() => {
      heard += 1;
    });
    try {
      bindBrowserBrainPrincipal(next);
    } finally {
      unsubscribe();
      setBrowserBrainId(null);
    }
    return heard;
  }

  function reversedKeys<T extends object>(value: T): T {
    return Object.fromEntries(
      Object.entries(value)
        .reverse()
        .map(([key, entry]) => [
          key,
          entry !== null && typeof entry === 'object' && !Array.isArray(entry)
            ? reversedKeys(entry)
            : entry,
        ]),
    ) as T;
  }

  test('notifies no one when only the time the server read it changes', () => {
    const later = { ...editor, createdAt: '2026-11-16T09:30:00.000Z' };
    expect(notificationsAfter(() => bindBrowserBrainPrincipal(editor), later)).toBe(0);
  });

  test('notifies no one when the same decision arrives with its fields in another order', () => {
    expect(notificationsAfter(() => bindBrowserBrainPrincipal(editor), reversedKeys(editor))).toBe(
      0,
    );
  });

  test('notifies no one when a principal saved with a role is re-read without one', () => {
    const saved = { ...editor, role: 'viewer' };
    expect(notificationsAfter(() => bindBrowserBrainPrincipal(saved), editor)).toBe(0);
  });

  const { capabilities: _capabilities, ...settingUp } = editor;

  test.each([
    {
      case: 'a Brain being set up to an editor',
      bindFirst: () => bindPendingBrainPrincipal(settingUp),
      next: editor,
    },
    {
      case: 'an editor to a viewer',
      bindFirst: () => bindBrowserBrainPrincipal(editor),
      next: brainPrincipalFor('viewer', person),
    },
    {
      case: 'a viewer to a viewer whose workspace turned read-only',
      bindFirst: () => bindBrowserBrainPrincipal(brainPrincipalFor('viewer', person)),
      next: brainPrincipalInReadOnlyWorkspace('viewer', person),
    },
  ])('notifies when what the brain reports changes from $case', ({ bindFirst, next }) => {
    expect(notificationsAfter(bindFirst, next)).toBe(1);
  });
});
