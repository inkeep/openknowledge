import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { clearSignedOutAccount } from '@inkeep/openknowledge-core/cloud-constants';
import { describe, expect, test, vi } from 'vitest';

const ORIGIN = 'https://cloud.example.com';
const BRAIN_ID = '0f8fad5b-d9cb-469f-a165-70867728950e';
const SCRIPT = readFileSync(join(import.meta.dirname, '../../public/offline-sw.js'), 'utf8');

type Listener = (event: unknown) => void;

const START_SCRIPT = '/assets/index.js';

function brainPage(body: string) {
  return `<html><script src="${START_SCRIPT}"></script>${body}</html>`;
}

function htmlResponse(body: string) {
  return new Response(body, { headers: { 'content-type': 'text/html' } });
}

interface OpenPage {
  readonly saved?: Readonly<Record<string, string>>;
  readonly frameType?: 'top-level' | 'nested';
  readonly answers?: boolean;
}

function loadWorker(
  network: (url: string) => Promise<Response>,
  pages: Readonly<Record<string, OpenPage>> = {},
  keptByBrowser: Readonly<Record<string, Response>> = {},
) {
  const asked: string[] = [];
  const listeners = new Map<string, Listener>();
  const stores = new Map<string, Map<string, Response>>();
  let savedFileReadsFail = false;
  const failingWrites = new Set<string>();
  const keyOf = (key: string | Request) =>
    new URL(typeof key === 'string' ? key : key.url, ORIGIN).href;
  const caches = {
    match: async (key: string | Request, options: { cacheName: string }) =>
      stores.get(options.cacheName)?.get(keyOf(key))?.clone(),
    open: async (name: string) => {
      const store = stores.get(name) ?? new Map<string, Response>();
      stores.set(name, store);
      return {
        match: async (key: string | Request) => {
          if (savedFileReadsFail) throw new DOMException('Internal error', 'UnknownError');
          return store.get(keyOf(key))?.clone();
        },
        put: async (key: string | Request, response: Response) => {
          if (failingWrites.has(name))
            throw new DOMException('Quota exceeded', 'QuotaExceededError');
          store.set(keyOf(key), response);
        },
        delete: async (key: string | Request) => store.delete(keyOf(key)),
        keys: async () => [...store.keys()],
      };
    },
    has: async (name: string) => stores.has(name),
    keys: async () => [...stores.keys()],
    delete: async (name: string) => stores.delete(name),
  };
  const self = {
    location: { origin: ORIGIN },
    addEventListener: (type: string, listener: Listener) => listeners.set(type, listener),
    skipWaiting: () => {},
    clients: {
      claim: async () => {},
      get: async (id: string) => {
        const page = pages[id];
        if (page === undefined) return undefined;
        return {
          id,
          frameType: page.frameType ?? 'top-level',
          postMessage: ({ url }: { url: string }, [port]: [MessagePort]) => {
            asked.push(id);
            if (page.answers === false) return;
            const text = page.saved?.[url.slice(ORIGIN.length)];
            const bytes = text === undefined ? null : new TextEncoder().encode(text).buffer;
            port.postMessage(bytes === null ? null : { bytes, type: 'image/png' });
          },
        };
      },
    },
  };
  const requested: string[] = [];
  const browserFetch = async (
    url: string,
    redirect: RequestRedirect,
    cache?: RequestCache,
  ): Promise<Response> => {
    const kept = cache === 'force-cache' ? keptByBrowser[new URL(url).pathname] : undefined;
    if (kept !== undefined) return kept.clone();
    requested.push(new URL(url).pathname);
    const response = await network(url);
    const location = response.headers.get('location');
    if (response.status < 300 || response.status >= 400 || location === null) return response;
    if (redirect === 'error') throw new TypeError('Failed to fetch');
    if (redirect === 'manual')
      return Object.defineProperty(Response.error(), 'type', { value: 'opaqueredirect' });
    return redirected(await browserFetch(new URL(location, url).href, redirect));
  };
  const fetchImpl = vi.fn(async (input: string | Request, init?: RequestInit) =>
    typeof input === 'string'
      ? browserFetch(new URL(input, ORIGIN).href, init?.redirect ?? 'follow', init?.cache)
      : browserFetch(input.url, init?.redirect ?? input.redirect, init?.cache ?? input.cache),
  );
  new Function('self', 'caches', 'fetch', SCRIPT)(self, caches, fetchImpl);

  async function dispatchFetch(
    path: string,
    mode: RequestMode,
    redirect: RequestRedirect,
    destination: RequestDestination = '',
    clientId = '',
  ): Promise<Response | 'passed-through'> {
    let responded: Promise<Response> | undefined;
    const pending: Promise<unknown>[] = [];
    listeners.get('fetch')?.({
      clientId,
      request: { method: 'GET', url: `${ORIGIN}${path}`, mode, redirect, destination },
      respondWith: (response: Promise<Response>) => {
        responded = response;
      },
      waitUntil: (work: Promise<unknown>) => pending.push(work),
    });
    if (responded === undefined) return 'passed-through';
    const response = await responded;
    await Promise.all(pending);
    return response;
  }

  const navigate = (path: string) => dispatchFetch(path, 'navigate', 'manual');
  const load = (path: string, destination?: RequestDestination) =>
    dispatchFetch(path, 'cors', 'follow', destination);

  const draw = (path: string, page: string, destination: RequestDestination = 'image') =>
    dispatchFetch(path, 'no-cors', 'follow', destination, page);

  async function register(shell: string, urls = [`${ORIGIN}${START_SCRIPT}`]) {
    const pending: Promise<unknown>[] = [];
    listeners.get('message')?.({
      data: { type: 'warm', shell, urls },
      waitUntil: (work: Promise<unknown>) => pending.push(work),
    });
    await Promise.all(pending);
  }

  async function visit(path: string, loadedLater: string[] = []) {
    const page = await navigate(path);
    if (page === 'passed-through') throw new Error('the worker did not handle the page');
    const scripts = Array.from((await page.text()).matchAll(/src="([^"]+)"/g), ([, src]) => src);
    await register(
      `${path}/`,
      [...scripts, ...loadedLater].map((file) => `${ORIGIN}${file}`),
    );
  }

  async function activate() {
    const pending: Promise<unknown>[] = [];
    listeners.get('activate')?.({
      waitUntil: (work: Promise<unknown>) => pending.push(work),
    });
    await Promise.all(pending);
  }

  async function install(addRoutes?: (route: unknown) => Promise<void>) {
    const lifetime: Promise<unknown>[] = [];
    listeners.get('install')?.({
      ...(addRoutes === undefined ? {} : { addRoutes }),
      waitUntil: (work: Promise<unknown>) => lifetime.push(work),
    });
    await Promise.all(lifetime);
    return lifetime.length;
  }

  async function signOutInAPage() {
    vi.stubGlobal('caches', caches);
    try {
      await clearSignedOutAccount(undefined);
    } finally {
      vi.unstubAllGlobals();
    }
  }

  const savedAssets = () =>
    [...(stores.get('ok-offline-assets-v1')?.keys() ?? [])].map((href) => new URL(href).pathname);

  const seedSavedAsset = (path: string, response: Response) => {
    const store = stores.get('ok-offline-assets-v1') ?? new Map<string, Response>();
    stores.set('ok-offline-assets-v1', store);
    store.set(`${ORIGIN}${path}`, response);
  };

  const cacheNames = () => [...stores.keys()];

  const failSavedFileReads = () => {
    savedFileReadsFail = true;
  };

  const failWritesTo = (cacheName: string) => failingWrites.add(cacheName);

  return {
    navigate,
    load,
    draw,
    asked,
    register,
    visit,
    activate,
    install,
    signOutInAPage,
    savedAssets,
    seedSavedAsset,
    failSavedFileReads,
    failWritesTo,
    cacheNames,
    requested,
  };
}

function redirected(response: Response): Response {
  const clone = response.clone.bind(response);
  Object.defineProperty(response, 'redirected', { value: true });
  Object.defineProperty(response, 'clone', { value: () => redirected(clone()) });
  return response;
}

const offline = async (): Promise<Response> => {
  throw new TypeError('Failed to fetch');
};

const DAY_MS = 24 * 60 * 60 * 1000;
const SERVER_RETENTION_MS = 3 * DAY_MS;
const FIRST_DEPLOY = Date.parse('2026-10-01T00:00:00Z');

const buildFiles = (build: number) => [`index-build00${build}.js`, `lazy-build00${build}.js`];
const savedBuildFiles = (...builds: number[]) =>
  builds.flatMap((build) => buildFiles(build).map((file) => `/assets/${file}`)).sort();

function deployedCloud({ listVersion = 1 } = {}) {
  const deployedAt: number[] = [];
  let listsBuilds = true;
  const live = () => deployedAt.length;
  const retainedBuilds = () => {
    const generations = [];
    for (let build = live(); build >= 1; build--) {
      const replacedAt = build === live() ? Date.now() : (deployedAt[build] ?? 0);
      if (Date.now() - replacedAt > SERVER_RETENTION_MS) break;
      generations.push({
        commit: `commit-${build}`,
        deployedAt: new Date(deployedAt[build - 1] ?? 0).toISOString(),
        files: buildFiles(build),
      });
    }
    return { version: listVersion, generations };
  };
  let online = true;
  const network = async (url: string): Promise<Response> => {
    if (!online) return offline();
    const { pathname } = new URL(url);
    if (pathname === '/assets/deploy-retention.json')
      return listsBuilds ? Response.json(retainedBuilds()) : htmlResponse('<html>app page</html>');
    if (pathname.startsWith('/assets/') || pathname.startsWith('/excalidraw-assets/'))
      return new Response('chunk', { headers: { 'content-type': 'text/javascript' } });
    return htmlResponse(`<html><script src="/assets/index-build00${live()}.js"></script></html>`);
  };
  return {
    network,
    deploy: () => deployedAt.push(Date.now()),
    listBuilds: (lists: boolean) => {
      listsBuilds = lists;
    },
    goOffline: () => {
      online = false;
    },
    goOnline: () => {
      online = true;
    },
  };
}

const atDay = (day: number) => vi.setSystemTime(FIRST_DEPLOY + day * DAY_MS);

describe('the offline service worker', () => {
  test('leaves login, sign-in and other non-brain pages to the browser', async () => {
    const worker = loadWorker(async () => htmlResponse('page'));
    for (const path of [
      '/',
      '/login',
      '/auth/callback',
      '/invitations/abc',
      '/projects/not-a-project-id',
      `/projects/${BRAIN_ID}`,
      `/projects/${BRAIN_ID}/`,
      '/acme/handbook/extra',
      '/Acme/Handbook',
    ]) {
      expect(await worker.navigate(path), path).toBe('passed-through');
    }
  });

  test('a browser that takes routes starts each brain page load on the network while the worker starts', async () => {
    const routes: unknown[] = [];
    const worker = loadWorker(async () => htmlResponse(brainPage('project')));
    await worker.install(async (route) => {
      routes.push(route);
    });

    const [registered] = routes;
    const pageLoad = {
      condition: {
        urlPattern: expect.any(String),
        requestMode: 'navigate',
        requestMethod: 'GET',
      },
      source: 'race-network-and-fetch-handler',
    };
    expect(registered).toEqual([pageLoad, pageLoad]);
    const patterns = (registered as { condition: { urlPattern: string } }[]).map(
      (route) => new URLPattern(route.condition.urlPattern, `${ORIGIN}/offline-sw.js`),
    );
    const routed = (path: string) => patterns.some((pattern) => pattern.test(`${ORIGIN}${path}`));
    for (const path of [
      '/acme/notes',
      '/acme/handbook/',
      '/acme/handbook?from=link',
      '/acme/handbook/~',
      '/acme/handbook/~/notes/plan',
    ]) {
      expect(await worker.navigate(path), path).not.toBe('passed-through');
      expect(routed(path), path).toBe(true);
    }
    for (const path of ['/', '/login', '/acme/handbook/extra', '/auth/callback/google']) {
      expect(routed(path), path).toBe(false);
    }
  });

  test('a browser that refuses the page load route says so in a warning', async () => {
    const warned = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      const worker = loadWorker(async () => htmlResponse(brainPage('project')));

      await worker.install(async () => {
        throw new TypeError('Failed to execute addRoutes');
      });

      await vi.waitFor(() =>
        expect(warned).toHaveBeenCalledWith(
          '[offline] could not route project page loads to the network',
          expect.any(TypeError),
        ),
      );
    } finally {
      warned.mockRestore();
    }
  });

  test('a browser without routes installs the worker and still serves brain pages online and offline', async () => {
    let version = 1;
    let online = true;
    const worker = loadWorker(async () => {
      if (!online) return offline();
      return htmlResponse(brainPage(`v${version}`));
    });

    expect(await worker.install()).toBe(0);

    await worker.visit('/acme/handbook');
    version = 2;
    expect(await text(worker.navigate('/acme/handbook'))).toBe(brainPage('v2'));
    await worker.visit('/acme/handbook');
    online = false;
    expect(await text(worker.navigate('/acme/handbook'))).toBe(brainPage('v2'));
  });

  test('opens a registered brain page offline by its readable address', async () => {
    let online = true;
    const worker = loadWorker(async (url) => {
      if (!online) return offline();
      return htmlResponse(brainPage(new URL(url).pathname));
    });
    await worker.register('/acme/notes/');
    await worker.register('/acme/handbook/');
    online = false;

    expect(await text(worker.navigate('/acme/notes'))).toBe(brainPage('/acme/notes/'));
    expect(await text(worker.navigate('/acme/handbook'))).toBe(brainPage('/acme/handbook/'));
    expect(await text(worker.navigate('/acme/handbook/~/docs/onboarding'))).toBe(
      brainPage('/acme/handbook/'),
    );
  });

  test('keeps a registered page current when it is opened online', async () => {
    let version = 1;
    let online = true;
    const worker = loadWorker(async () => {
      if (!online) return offline();
      return htmlResponse(brainPage(`v${version}`));
    });
    await worker.visit('/acme/handbook');
    version = 2;
    await worker.visit('/acme/handbook');
    online = false;

    expect(await text(worker.navigate('/acme/handbook'))).toBe(brainPage('v2'));
  });

  test('a first page is saved only once every file it names is', async () => {
    let online = true;
    let styleReachable = false;
    const worker = loadWorker(async (url) => {
      if (!online) return offline();
      if (url.endsWith('/assets/index.css') && !styleReachable) return offline();
      if (url.includes('/assets/')) return new Response('file');
      return htmlResponse(brainPage('<link rel="stylesheet" href="/assets/index.css">'));
    });
    await worker.visit('/acme/handbook');
    online = false;
    await expect(worker.navigate('/acme/handbook')).rejects.toThrow('Failed to fetch');

    online = true;
    styleReachable = true;
    await worker.visit('/acme/handbook');
    online = false;
    expect(await text(worker.navigate('/acme/handbook'))).toContain('/assets/index.css');
  });

  test('a new version of a saved page is used offline only once its files are saved', async () => {
    let version = 1;
    let online = true;
    let newFilesReachable = false;
    const worker = loadWorker(async (url) => {
      if (!online) return offline();
      if (url.endsWith('/assets/v2.js') && !newFilesReachable) return offline();
      if (url.includes('/assets/')) return new Response('chunk');
      return htmlResponse(`<html><script src="/assets/v${version}.js"></script></html>`);
    });
    await worker.visit('/acme/handbook');
    version = 2;
    await worker.visit('/acme/handbook');
    online = false;
    expect(await text(worker.navigate('/acme/handbook'))).toContain('/assets/v1.js');

    online = true;
    newFilesReachable = true;
    await worker.visit('/acme/handbook');
    online = false;
    expect(await text(worker.navigate('/acme/handbook'))).toContain('/assets/v2.js');
  });

  test('after a new version comes out, a saved brain page stays until a page of that version has loaded its editor', async () => {
    const cloud = deployedCloud();
    const worker = loadWorker(cloud.network);
    cloud.deploy();
    await worker.visit('/acme/notes', ['/assets/lazy-build001.js']);
    cloud.deploy();

    expect(await text(worker.navigate('/acme/notes'))).toContain('/assets/index-build002.js');
    cloud.goOffline();

    expect(await text(worker.navigate('/acme/notes'))).toContain('/assets/index-build001.js');
    expect(await text(worker.load('/assets/lazy-build001.js'))).toBe('chunk');
  });

  test('a page still open from before a new version never saves the page of the new version', async () => {
    const cloud = deployedCloud();
    const worker = loadWorker(cloud.network);
    cloud.deploy();
    await worker.visit('/acme/notes', ['/assets/lazy-build001.js']);
    cloud.deploy();

    const loadedByTheOpenPage = savedBuildFiles(1).map((file) => `${ORIGIN}${file}`);
    await worker.register('/acme/notes/', loadedByTheOpenPage);
    await worker.register('/acme/handbook/', loadedByTheOpenPage);
    cloud.goOffline();

    expect(await text(worker.navigate('/acme/notes'))).toContain('/assets/index-build001.js');
    await expect(worker.navigate('/acme/handbook')).rejects.toThrow('Failed to fetch');
  });

  test('a saved brain page stays until every file of the new version is saved, and a first one is saved without waiting for them', async () => {
    const cloud = deployedCloud();
    const lost = new Set<string>();
    const worker = loadWorker(async (url) =>
      lost.has(new URL(url).pathname) ? new Response(null, { status: 503 }) : cloud.network(url),
    );
    cloud.deploy();
    await worker.visit('/acme/notes', ['/assets/lazy-build001.js']);
    cloud.deploy();
    lost.add('/assets/lazy-build002.js');
    await worker.visit('/acme/notes', ['/assets/lazy-build002.js']);
    await worker.visit('/acme/handbook', ['/assets/lazy-build002.js']);

    const savedPages = async () => {
      cloud.goOffline();
      const pages = [
        await text(worker.navigate('/acme/notes')),
        await text(worker.navigate('/acme/handbook')),
      ];
      cloud.goOnline();
      return pages;
    };
    expect(await savedPages()).toEqual([
      expect.stringContaining('/assets/index-build001.js'),
      expect.stringContaining('/assets/index-build002.js'),
    ]);

    lost.clear();
    await worker.visit('/acme/notes', ['/assets/lazy-build002.js']);
    expect(await savedPages()).toEqual([
      expect.stringContaining('/assets/index-build002.js'),
      expect.stringContaining('/assets/index-build002.js'),
    ]);
  });

  test('a brain opens offline only once the files its page loads later are saved', async () => {
    let online = true;
    let editor = Promise.withResolvers<Response>();
    const worker = loadWorker(async (url) => {
      if (!online) return offline();
      const { pathname } = new URL(url);
      if (pathname === '/assets/App.js') return editor.promise;
      if (pathname.startsWith('/assets/')) return new Response('chunk');
      return htmlResponse(brainPage('project'));
    });
    const saveBrain = () => worker.visit('/acme/notes', ['/assets/App.js']);
    const interrupted = saveBrain();
    await vi.waitFor(() => expect(worker.requested).toContain('/assets/App.js'));
    online = false;
    editor.reject(new TypeError('Failed to fetch'));
    await interrupted;
    await expect(worker.navigate('/acme/notes')).rejects.toThrow('Failed to fetch');

    online = true;
    editor = Promise.withResolvers<Response>();
    editor.resolve(new Response('editor'));
    await saveBrain();
    online = false;
    expect(await text(worker.navigate('/acme/notes'))).toContain('/assets/index.js');
    expect(await text(worker.load('/assets/App.js'))).toBe('editor');
  });

  test('a first visit saves the files its page has just loaded without asking the server for them again', async () => {
    const cloud = deployedCloud();
    cloud.deploy();
    const [startFile = '', laterFile = ''] = savedBuildFiles(1);
    const worker = loadWorker(
      cloud.network,
      {},
      {
        [startFile]: new Response('chunk'),
        [laterFile]: new Response('chunk'),
      },
    );
    await worker.visit('/acme/notes', [laterFile]);
    expect(worker.requested).not.toContain(startFile);
    expect(worker.requested).not.toContain(laterFile);
    cloud.goOffline();

    expect(await text(worker.navigate('/acme/notes'))).toContain(startFile);
    expect(await text(worker.load(startFile))).toBe('chunk');
    expect(await text(worker.load(laterFile))).toBe('chunk');
  });

  test('an app page the browser kept in place of a hashed file is not saved, the file from the server is', async () => {
    const cloud = deployedCloud();
    cloud.deploy();
    const [startFile = ''] = savedBuildFiles(1);
    const worker = loadWorker(
      cloud.network,
      {},
      {
        [startFile]: htmlResponse('<html>app page</html>'),
      },
    );
    await worker.visit('/acme/notes');
    cloud.goOffline();

    expect(await text(worker.navigate('/acme/notes'))).toContain(startFile);
    expect(await text(worker.load(startFile))).toBe('chunk');
  });

  test('a file without a content hash in its name is saved as the server has it now, not as the browser kept it', async () => {
    let online = true;
    const worker = loadWorker(
      async () => (online ? new Response('new') : offline()),
      {},
      {
        '/favicon.svg': new Response('old'),
      },
    );
    await worker.register('/acme/notes/', [`${ORIGIN}/favicon.svg`]);
    online = false;

    expect(await text(worker.load('/favicon.svg'))).toBe('new');
  });

  test('files no saved page has needed for two weeks are removed', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    try {
      vi.setSystemTime(new Date('2026-10-01T00:00:00Z'));
      let version = 1;
      const worker = loadWorker(async (url) => {
        if (url.includes('/assets/')) return new Response('chunk');
        return htmlResponse(`<html><script src="/assets/v${version}.js"></script></html>`);
      });
      await worker.visit('/acme/handbook');
      expect(worker.savedAssets()).toEqual(['/assets/v1.js']);

      version = 2;
      vi.setSystemTime(new Date('2026-10-16T00:00:00Z'));
      await worker.visit('/acme/handbook');

      expect(worker.savedAssets()).toEqual(['/assets/v2.js']);
    } finally {
      vi.useRealTimers();
    }
  });

  test('after daily deploys the saved files are the current build and recent ones, its lazy chunks included', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    try {
      atDay(0);
      const cloud = deployedCloud();
      const worker = loadWorker(cloud.network);
      cloud.deploy();
      await worker.visit('/acme/handbook');
      await worker.load('/assets/lazy-build001.js');
      for (let day = 1; day <= 5; day++) {
        atDay(day);
        cloud.deploy();
        await worker.visit('/acme/handbook');
        await worker.load(`/assets/lazy-build00${day + 1}.js`);
      }

      atDay(5.5);
      await worker.visit('/acme/handbook');
      expect(worker.savedAssets().sort()).toEqual(savedBuildFiles(4, 5, 6));

      atDay(9);
      await worker.visit('/acme/handbook');
      expect(worker.savedAssets().sort()).toEqual(savedBuildFiles(6));
    } finally {
      vi.useRealTimers();
    }
  });

  test('a saved brain page keeps every file of its build after the server stops listing that build', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    try {
      atDay(0);
      const cloud = deployedCloud();
      const worker = loadWorker(cloud.network);
      cloud.deploy();
      await worker.visit('/acme/notes');
      await worker.visit('/acme/handbook');
      await worker.load('/assets/lazy-build001.js');
      for (let day = 1; day <= 5; day++) {
        atDay(day);
        cloud.deploy();
        await worker.visit('/acme/handbook');
        await worker.load(`/assets/lazy-build00${day + 1}.js`);
      }

      atDay(9);
      await worker.visit('/acme/handbook');
      expect(worker.savedAssets().sort()).toEqual(savedBuildFiles(1, 6));

      cloud.goOffline();
      expect(await text(worker.navigate('/acme/notes'))).toContain('/assets/index-build001.js');
      expect(await text(worker.load('/assets/lazy-build001.js'))).toBe('chunk');
    } finally {
      vi.useRealTimers();
    }
  });

  test('when the server lists no builds, a file a saved page may load later is kept for two weeks', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    try {
      atDay(0);
      const worker = loadWorker(async (url) =>
        new URL(url).pathname.startsWith('/assets/index-')
          ? new Response('entry', { headers: { 'content-type': 'text/javascript' } })
          : new URL(url).pathname.startsWith('/assets/lazy-')
            ? new Response('chunk', { headers: { 'content-type': 'text/javascript' } })
            : htmlResponse('<html><script src="/assets/index-build001.js"></script></html>'),
      );
      await worker.visit('/acme/handbook');
      await worker.load('/assets/lazy-build001.js');

      atDay(10);
      await worker.visit('/acme/handbook');

      expect(worker.savedAssets().sort()).toEqual(savedBuildFiles(1));
    } finally {
      vi.useRealTimers();
    }
  });

  test('a saved brain page keeps its build after the worker updates and the server stops listing that build', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    try {
      atDay(0);
      const cloud = deployedCloud();
      const worker = loadWorker(cloud.network);
      cloud.deploy();
      await worker.visit('/acme/notes');
      await worker.load('/assets/lazy-build001.js');
      await worker.activate();
      atDay(1);
      cloud.deploy();

      atDay(15);
      await worker.visit('/acme/handbook');

      expect(worker.savedAssets()).toContain('/assets/lazy-build001.js');
    } finally {
      vi.useRealTimers();
    }
  });

  test('a saved brain page whose build is unknown keeps two weeks for every file while another page is known', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    try {
      atDay(0);
      const cloud = deployedCloud();
      const worker = loadWorker(cloud.network);
      cloud.deploy();
      cloud.listBuilds(false);
      await worker.visit('/acme/notes');
      await worker.load('/assets/lazy-build001.js');
      for (let day = 1; day <= 5; day++) {
        atDay(day);
        cloud.listBuilds(day === 5);
        cloud.deploy();
        await worker.visit('/acme/handbook');
        await worker.load(`/assets/lazy-build00${day + 1}.js`);
      }

      atDay(5.5);
      await worker.visit('/acme/handbook');
      expect(worker.savedAssets()).toContain('/assets/lazy-build001.js');

      cloud.goOffline();
      expect(await text(worker.navigate('/acme/notes'))).toContain('/assets/index-build001.js');
      expect(await text(worker.load('/assets/lazy-build001.js'))).toBe('chunk');
    } finally {
      vi.useRealTimers();
    }
  });

  test('a build list of a version the worker does not know counts as no list', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    try {
      atDay(0);
      const cloud = deployedCloud({ listVersion: 2 });
      const worker = loadWorker(cloud.network);
      cloud.deploy();
      await worker.visit('/acme/handbook');
      await worker.load('/assets/lazy-build001.js');
      atDay(1);
      cloud.deploy();
      await worker.visit('/acme/handbook');

      atDay(5);
      await worker.visit('/acme/handbook');

      expect(worker.savedAssets().sort()).toEqual(
        [...savedBuildFiles(1), '/assets/index-build002.js'].sort(),
      );
    } finally {
      vi.useRealTimers();
    }
  });

  test('a drawing font a saved page loads later keeps two weeks when older builds go after three days', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    try {
      atDay(0);
      const font = '/excalidraw-assets/fonts/Excalifont/Excalifont-Regular.woff2';
      const cloud = deployedCloud();
      const worker = loadWorker(cloud.network);
      cloud.deploy();
      await worker.visit('/acme/handbook', [font]);
      await worker.load('/assets/lazy-build001.js');
      atDay(1);
      cloud.deploy();
      await worker.visit('/acme/handbook');

      atDay(5);
      await worker.visit('/acme/handbook');
      expect(worker.savedAssets().sort()).toEqual([font, '/assets/index-build002.js'].sort());

      cloud.goOffline();
      expect(await text(worker.load(font))).toBe('chunk');
    } finally {
      vi.useRealTimers();
    }
  });

  test('files of older builds still go when the builds of saved pages cannot be recorded', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    const warned = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      atDay(0);
      const cloud = deployedCloud();
      const worker = loadWorker(cloud.network);
      worker.failWritesTo('ok-offline-builds-v1');
      cloud.deploy();
      await worker.visit('/acme/handbook');
      await worker.load('/assets/lazy-build001.js');
      atDay(1);
      cloud.deploy();
      await worker.visit('/acme/handbook');
      await worker.load('/assets/lazy-build002.js');

      atDay(5);
      await worker.visit('/acme/handbook');

      expect(worker.savedAssets().sort()).toEqual(savedBuildFiles(2));
      expect(warned).toHaveBeenCalledWith(
        '[offline] could not save the builds of saved pages',
        expect.any(DOMException),
      );
    } finally {
      warned.mockRestore();
      vi.useRealTimers();
    }
  });

  test('a saved file with a content hash in its name is served again without the network', async () => {
    const worker = loadWorker(async () => new Response('chunk'));
    expect(await text(worker.load('/assets/editor-Ab3_d-9Z.js'))).toBe('chunk');

    expect(await text(worker.load('/assets/editor-Ab3_d-9Z.js'))).toBe('chunk');
    expect(worker.requested).toEqual(['/assets/editor-Ab3_d-9Z.js']);
  });

  test.for([
    { destination: 'script', ext: 'js', type: 'text/javascript', delivery: 'buffered' },
    { destination: 'video', ext: 'mp4', type: 'video/mp4', delivery: 'streamed' },
  ] as const)(
    'a fresh cached $destination is $delivery without cloning the cache match',
    async (asset, ctx) => {
      const clock = vi.spyOn(Date, 'now').mockReturnValue(FIRST_DEPLOY + DAY_MS - 1);
      ctx.onTestFinished(() => clock.mockRestore());
      const worker = loadWorker(offline);
      const path = `/assets/editor-Ab3_d-9Z.${asset.ext}`;
      const cached = new Response('chunk', {
        status: 203,
        statusText: 'Non-Authoritative Information',
        headers: {
          'content-type': asset.type,
          'openknowledge-offline-cached-at': String(FIRST_DEPLOY),
        },
      });
      const stored = cached.clone();
      vi.spyOn(stored, 'clone').mockReturnValueOnce(cached);
      worker.seedSavedAsset(path, stored);
      const clone = vi.spyOn(cached, 'clone');

      const response = await worker.load(path, asset.destination);
      if (response === 'passed-through') throw new Error('the worker did not serve the file');
      expect(cached.bodyUsed).toBe(asset.delivery === 'buffered');
      expect(response.status).toBe(cached.status);
      expect(response.statusText).toBe(cached.statusText);
      expect(response.headers.get('content-type')).toBe(asset.type);
      expect(response.headers.get('openknowledge-offline-cached-at')).toBe(String(FIRST_DEPLOY));
      expect(await response.text()).toBe('chunk');
      expect(clone).not.toHaveBeenCalled();
    },
  );

  test('a file without a content hash in its name comes from the network while online', async () => {
    let version = 1;
    const worker = loadWorker(async () => new Response(`v${version}`));
    for (const path of [
      '/excalidraw-assets/fonts.css',
      '/favicon.svg',
      '/assets/preview-frame.html',
    ]) {
      version = 1;
      await worker.load(path);
      version = 2;
      expect(await text(worker.load(path)), path).toBe('v2');
    }
  });

  test('the app page answered in place of a missing hashed file is never served as that file', async () => {
    let deployed = false;
    const worker = loadWorker(async () =>
      deployed ? new Response('chunk') : htmlResponse('<html>app page</html>'),
    );
    await worker.load('/assets/editor-Ab3_d-9Z.js');
    expect(worker.savedAssets()).toEqual([]);

    deployed = true;
    expect(await text(worker.load('/assets/editor-Ab3_d-9Z.js'))).toBe('chunk');
  });

  test('an app page that an earlier worker saved as a hashed file is replaced from the network', async () => {
    const worker = loadWorker(async () => new Response('chunk'));
    worker.seedSavedAsset('/assets/editor-Ab3_d-9Z.js', htmlResponse('<html>app page</html>'));

    expect(await text(worker.load('/assets/editor-Ab3_d-9Z.js'))).toBe('chunk');
    expect(await text(worker.load('/assets/editor-Ab3_d-9Z.js'))).toBe('chunk');
    expect(worker.requested).toEqual(['/assets/editor-Ab3_d-9Z.js']);
  });

  test('a hashed file still loads online when the saved files cannot be read', async () => {
    const warned = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      const worker = loadWorker(async () => new Response('chunk'));
      await worker.load('/assets/editor-Ab3_d-9Z.js');
      worker.failSavedFileReads();

      expect(await text(worker.load('/assets/editor-Ab3_d-9Z.js'))).toBe('chunk');
      expect(worker.requested).toHaveLength(2);
      expect(warned).toHaveBeenCalledWith(
        '[offline] could not read a saved file',
        expect.any(DOMException),
      );
    } finally {
      warned.mockRestore();
    }
  });

  test('a hashed file in regular use is kept past two weeks', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    try {
      vi.setSystemTime(new Date('2026-10-01T00:00:00Z'));
      const worker = loadWorker(async (url) =>
        url.includes('/assets/') ? new Response('chunk') : htmlResponse(brainPage('project')),
      );
      await worker.register('/acme/handbook/');
      await worker.load('/assets/editor-Ab3_d-9Z.js');

      vi.setSystemTime(new Date('2026-10-10T00:00:00Z'));
      expect(await text(worker.load('/assets/editor-Ab3_d-9Z.js'))).toBe('chunk');
      vi.setSystemTime(new Date('2026-10-18T00:00:00Z'));
      await worker.navigate('/acme/handbook');

      expect(worker.savedAssets()).toEqual([START_SCRIPT, '/assets/editor-Ab3_d-9Z.js']);
    } finally {
      vi.useRealTimers();
    }
  });

  test('signing out in a page forgets every saved brain page', async () => {
    let online = true;
    const worker = loadWorker(async () => {
      if (!online) return offline();
      return htmlResponse(brainPage('project'));
    });
    await worker.register('/acme/notes/');
    await worker.register('/acme/handbook/');
    await worker.signOutInAPage();
    online = false;

    await expect(worker.navigate('/acme/notes')).rejects.toThrow('Failed to fetch');
    await expect(worker.navigate('/acme/handbook')).rejects.toThrow('Failed to fetch');
    expect(worker.cacheNames()).not.toContain('ok-offline-shell-v1');
  });

  test('a page outside a brain open after sign-out leaves no saved page store behind', async () => {
    const worker = loadWorker(async () => htmlResponse(brainPage('project')));
    await worker.register('/acme/notes/');
    await worker.signOutInAPage();

    await worker.register('/brains/b1/', [`${ORIGIN}/assets/editor-AAAAAAAA.js`]);

    expect(worker.cacheNames()).not.toContain('ok-offline-shell-v1');
  });

  test('a brain page still downloading at sign-out is not saved', async () => {
    const held = Promise.withResolvers<void>();
    const worker = loadWorker(async (url) => {
      if (url.includes('/assets/')) return new Response('chunk');
      await held.promise;
      return htmlResponse(brainPage('project'));
    });
    const saving = worker.register('/acme/notes/');
    await vi.waitFor(() => expect(worker.requested).toContain('/acme/notes/'));

    await worker.signOutInAPage();
    held.resolve();
    await saving;

    expect(worker.cacheNames()).not.toContain('ok-offline-shell-v1');
  });

  test('a visit still loading at sign-out does not save its brain page again', async () => {
    let held: Promise<void> | null = null;
    const worker = loadWorker(async () => {
      await held;
      return htmlResponse(brainPage('project'));
    });
    await worker.register('/acme/notes/');
    const release = Promise.withResolvers<void>();
    held = release.promise;
    const visiting = worker.navigate('/acme/notes');
    await vi.waitFor(() => expect(worker.requested).toContain('/acme/notes'));

    await worker.signOutInAPage();
    release.resolve();
    await visiting;

    expect(worker.cacheNames()).not.toContain('ok-offline-shell-v1');
  });

  test('a save that finishes after signing out leaves no saved page store behind', async () => {
    const held = Promise.withResolvers<void>();
    const worker = loadWorker(async (url) => {
      if (new URL(url).pathname === '/assets/editor-AAAAAAAA.js') {
        await held.promise;
        return new Response('editor', { headers: { 'content-type': 'text/javascript' } });
      }
      return htmlResponse(brainPage('project'));
    });
    await worker.register('/acme/notes/');
    const saving = worker.register('/acme/notes/', [
      `${ORIGIN}${START_SCRIPT}`,
      `${ORIGIN}/assets/editor-AAAAAAAA.js`,
    ]);
    await vi.waitFor(() => expect(worker.requested).toContain('/assets/editor-AAAAAAAA.js'));

    await worker.signOutInAPage();
    held.resolve();
    await saving;

    expect(worker.cacheNames()).not.toContain('ok-offline-shell-v1');
  });

  test.each([
    {
      answer: 'a sign-in page',
      respond: () =>
        new Response(brainPage('sign in'), {
          status: 401,
          headers: { 'content-type': 'text/html' },
        }),
    },
    { answer: 'a redirect', respond: () => redirected(htmlResponse(brainPage('login'))) },
    {
      answer: 'a page with no script of ours',
      respond: () => htmlResponse('<html>blocked by your network</html>'),
    },
  ])('$answer seen online never replaces the saved brain page', async ({ respond }) => {
    let answer = () => htmlResponse(brainPage('project'));
    let online = true;
    const worker = loadWorker(async (url) => {
      if (!online) return offline();
      return url.includes('/assets/') ? new Response('chunk') : answer();
    });
    await worker.register('/acme/handbook/');
    answer = respond;
    await worker.navigate('/acme/handbook');
    worker.requested.length = 0;
    await worker.register('/acme/handbook/');
    expect(worker.requested).toContain('/acme/handbook/');
    online = false;

    expect(await text(worker.navigate('/acme/handbook'))).toBe(brainPage('project'));
  });

  test('saving the page of a brain the browser is not signed in to never starts a brain sign-in', async () => {
    const shell = '/acme/notes/';
    const login = `${shell}login`;
    let online = true;
    const worker = loadWorker(async (url) => {
      if (!online) return offline();
      const { pathname } = new URL(url);
      if (pathname === shell)
        return new Response(null, { status: 302, headers: { location: `${ORIGIN}${login}` } });
      if (pathname === login)
        return new Response(null, {
          status: 302,
          headers: {
            location: 'https://issuer.example.com/authorize',
            'set-cookie': `ok-project-${BRAIN_ID}.login_state=background`,
          },
        });
      return htmlResponse('<html>issuer</html>');
    });
    await worker.register(shell);
    online = false;

    expect(worker.requested).toEqual([START_SCRIPT, shell]);
    await expect(worker.navigate(shell)).rejects.toThrow('Failed to fetch');
  });

  test('does not save a named-link page the app never registered', async () => {
    let online = true;
    const worker = loadWorker(async () => {
      if (!online) return offline();
      return htmlResponse(brainPage('some page'));
    });
    await worker.navigate('/acme/handbook');
    online = false;

    await expect(worker.navigate('/acme/handbook')).rejects.toThrow('Failed to fetch');
  });
});

async function text(result: Promise<Response | 'passed-through'>): Promise<string> {
  const response = await result;
  if (response === 'passed-through') throw new Error('the worker did not handle the page');
  return response.text();
}

describe('a picture of a brain', () => {
  const PICTURE = `/v1/brains/${BRAIN_ID}/assets/download?path=%2Fmap.png&etag=%22v1%22`;
  const fromCloud = async () => new Response('from the Cloud');
  const textOf = async (response: Response | 'passed-through') =>
    response === 'passed-through' ? response : response.text();

  test('is answered with the copy the page saved, and the Cloud is not asked', async () => {
    const worker = loadWorker(fromCloud, { page: { saved: { [PICTURE]: 'saved' } } });

    const response = await worker.draw(PICTURE, 'page');

    expect(await textOf(response)).toBe('saved');
    expect(response).toHaveProperty('headers', new Headers({ 'content-type': 'image/png' }));
    expect(worker.requested).toEqual([]);
  });

  test('comes from the Cloud when the page that shows it has no copy, whatever another page saved', async () => {
    const worker = loadWorker(fromCloud, {
      page: {},
      other: { saved: { [PICTURE]: 'saved in the other page' } },
    });

    expect(await textOf(await worker.draw(PICTURE, 'page'))).toBe('from the Cloud');
    expect(worker.asked).toEqual(['page']);
  });

  test('comes from the Cloud after one wait when the page does not answer, and that page is not asked again', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    try {
      const worker = loadWorker(fromCloud, { old: { answers: false } });

      const first = worker.draw(PICTURE, 'old');
      await vi.waitFor(() => expect(worker.asked).toEqual(['old']));
      expect(worker.requested).toEqual([]);
      vi.runAllTimers();

      expect(await textOf(await first)).toBe('from the Cloud');
      expect(await textOf(await worker.draw(PICTURE, 'old'))).toBe('from the Cloud');
      expect(worker.asked).toEqual(['old']);
    } finally {
      vi.useRealTimers();
    }
  });

  test('comes from the Cloud when a frame inside a page shows it, or no page is known', async () => {
    const worker = loadWorker(fromCloud, { frame: { frameType: 'nested', answers: false } });

    expect(await textOf(await worker.draw(PICTURE, 'frame'))).toBe('from the Cloud');
    expect(await textOf(await worker.draw(PICTURE, ''))).toBe('from the Cloud');
    expect(worker.asked).toEqual([]);
  });

  test("is left to the browser when its address names no version, and so are a brain's other files", async () => {
    const worker = loadWorker(fromCloud, { page: { saved: { [PICTURE]: 'saved' } } });
    const [unversioned = ''] = PICTURE.split('&etag');

    expect(await worker.draw(unversioned, 'page')).toBe('passed-through');
    expect(await worker.draw(PICTURE, 'page', 'video')).toBe('passed-through');
    expect(await worker.draw(PICTURE, 'page', '')).toBe('passed-through');
  });
});
