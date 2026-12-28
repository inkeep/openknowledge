import { afterEach, beforeEach, describe, expect, it, test, vi } from 'vitest';
import { installWebStorageInNode } from '@/editor/stored-names.test-helper';
import {
  createsPage,
  pageCreatedAnswer,
  publicApiError,
} from '@/test-utils/brain-api-fetch.test-helper';
import { showBrainWindowInNode } from '@/test-utils/brain-window.test-helper';
import { setBrowserBrainId } from './brain-capabilities';
import {
  createPageErrorMessage,
  createPageFromSeedAndUpdate,
  createPagePathFromSeed,
  nextFreePagePath,
  nextUntitledPagePath,
} from './create-page';

beforeEach(installWebStorageInNode);

const PAGE_MAY_EXIST = 'Your page may already be created. Check Files before trying again.';

describe('createPagePathFromSeed', () => {
  test.each([
    ['', 'new-note.md', 'new-note.md'],
    ['/docs/guides/', 'intro', 'docs/guides/intro.md'],
    ['docs', 'intro.mdx', 'docs/intro.mdx'],
    ['docs', 'Release v1.2', 'docs/Release v1.2.md'],
    ['docs', ' src/app.ts ', 'docs/src/app.ts'],
  ])('in folder "%s", a page named "%s" is created at %s', (initialDir, suggestedName, path) => {
    expect(createPagePathFromSeed({ initialDir, suggestedName })).toBe(path);
  });
});

describe('nextUntitledPagePath', () => {
  it('starts at untitled.md in its own folder, whatever other folders hold', () => {
    expect(nextUntitledPagePath('', new Set())).toBe('untitled.md');
    expect(nextUntitledPagePath('notes', new Set(['untitled.md']))).toBe('notes/untitled.md');
  });

  it('takes the first free number from 2', () => {
    expect(nextUntitledPagePath('', new Set(['untitled.md', 'untitled-2.md']))).toBe(
      'untitled-3.md',
    );
    expect(nextUntitledPagePath('', new Set(['untitled.md', 'untitled-3.md']))).toBe(
      'untitled-2.md',
    );
  });

  it('counts a page that differs only by letter case as taken, as the server does', () => {
    expect(nextUntitledPagePath('', new Set(['Untitled.md']))).toBe('untitled-2.md');
    expect(nextUntitledPagePath('Notes', new Set(['notes/UNTITLED.md']))).toBe(
      'Notes/untitled-2.md',
    );
  });

  it('counts a page with the other page extension as taken, since the server refuses the pair', () => {
    expect(nextUntitledPagePath('', new Set(['untitled.mdx']))).toBe('untitled-2.md');
  });
});

describe('nextFreePagePath', () => {
  it('numbers a typed name only when it is taken, keeping its page extension', () => {
    expect(nextFreePagePath('', new Set(['other.md']), 'Meeting notes.md')).toBe(
      'Meeting notes.md',
    );
    expect(nextFreePagePath('', new Set(['plan.mdx']), 'plan.mdx')).toBe('plan-2.mdx');
  });
});

describe('createPageFromSeedAndUpdate', () => {
  afterEach(() => {
    setBrowserBrainId(null);
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it('adds the server name, emits changes, then calls the UI callback without navigating itself', async () => {
    const calls: unknown[] = [];
    const shown = showBrainWindowInNode();
    shown.location.hash = '#/original';
    vi.spyOn(shown, 'dispatchEvent').mockImplementation((event) => {
      if (event instanceof CustomEvent) calls.push(event.detail);
      return true;
    });
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => pageCreatedAnswer('server/name.md')),
    );
    const result = await createPageFromSeedAndUpdate(
      { initialDir: '/notes/', suggestedName: 'new' },
      {
        addPage: (path) => calls.push(['add', path]),
        onCreated: (path) => calls.push(['created', path]),
      },
    );
    expect(result).toEqual({ path: 'server/name.md' });
    expect(calls).toEqual([
      ['add', 'server/name.md'],
      { channels: ['files', 'backlinks', 'graph'] },
      ['created', 'server/name.md'],
    ]);
    expect(shown.location.hash).toBe('#/original');
    expect(fetch).toHaveBeenCalledOnce();
    const [url, init] = vi.mocked(fetch).mock.calls[0] ?? expect.unreachable();
    expect(createsPage(url, init)).toBe(true);
    expect(JSON.parse(String(init?.body))).toEqual({
      path: 'notes/new.md',
      content: '',
      idempotencyKey: expect.any(String),
    });
  });

  it.each([200, 409])(
    'does not publish success effects for an unusable response with status %i',
    async (status) => {
      const addPage = vi.fn();
      const onCreated = vi.fn();
      const dispatchEvent = vi.spyOn(showBrainWindowInNode(), 'dispatchEvent');
      vi.stubGlobal(
        'fetch',
        vi.fn(async () =>
          status === 200
            ? Response.json({})
            : publicApiError(409, 'DOCUMENT_ALREADY_EXISTS', 'Already exists'),
        ),
      );
      await expect(
        createPageFromSeedAndUpdate(
          { initialDir: '', suggestedName: 'missing' },
          { addPage, onCreated },
        ),
      ).rejects.toThrow(status === 200 ? PAGE_MAY_EXIST : 'Already exists');
      expect(addPage).not.toHaveBeenCalled();
      expect(onCreated).not.toHaveBeenCalled();
      expect(dispatchEvent).not.toHaveBeenCalled();
      expect(fetch).toHaveBeenCalledTimes(1);
    },
  );

  it('formats boundary errors in the UI adapter', () => {
    expect(createPageErrorMessage({ kind: 'http', status: 503 })).toBe('Server error (HTTP 503)');
    expect(createPageErrorMessage({ kind: 'unconfirmed' })).toBe(PAGE_MAY_EXIST);
    expect(createPageErrorMessage({ kind: 'network' })).toBe('Network error — please try again');
  });

  it('says a Cloud brain is out of reach when a create gets no answer', () => {
    vi.stubGlobal('window', {
      location: new URL('http://localhost/projects/0195ca00-0000-7000-8000-000000000001/'),
    });

    expect(createPageErrorMessage({ kind: 'network' })).toBe(
      "You're offline or can't reach the cloud. Reconnect to create files or folders.",
    );
  });
});
