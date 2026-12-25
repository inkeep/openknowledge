import { parseCloudBrainId } from '@inkeep/openknowledge-core/names';
import { afterAll, afterEach, beforeAll, expect, test, vi } from 'vitest';
import { clientPersistenceDbName } from '@/editor/client-persistence';
import { noteUploadAttempt, noteUploadFailed } from '@/editor/image-upload/upload-breadcrumbs';
import { localBrainScope } from '@/editor/stored-names.test-helper';
import { describeConsoleCall, MESSAGE_CHARS, scannedTextLength } from './diagnostic-entry';
import { SIGNED_IN_ACCOUNT } from './signed-in-cloud-page.test-helper';

const NAME_LABEL = /^name-[0-9a-f]{16}$/;

let brainScope: typeof import('../brain-scope');
let recorder: typeof import('./recorder');

beforeAll(async () => {
  vi.resetModules();
  brainScope = await import('../brain-scope');
  recorder = await import('./recorder');
});

afterEach(() => {
  vi.restoreAllMocks();
});

afterAll(() => {
  vi.resetModules();
});

function recordedLog(...args: unknown[]) {
  const entry = describeConsoleCall('warn', args, 0, recorder.documentNames);
  if (entry.kind !== 'log') throw new Error('a console call is recorded as a log entry');
  return entry;
}

function showBrain(id: string): void {
  brainScope.switchBrainScope({ brainPath: null });
  brainScope.enterBrain({
    brain: {
      host: 'cloud',
      account: SIGNED_IN_ACCOUNT,
      workspaceId: 'wsp_9z8y',
      brainId: parseCloudBrainId(id) ?? expect.unreachable('the brain id parses'),
    },
    name: 'notes',
  });
}

test('a name the app puts into a message, an error or a structured log is withheld', () => {
  const documentPath = 'clients/Quarterly Secret Plan';
  const id = recorder.documentNames.id(documentPath);

  expect(recordedLog(`[syncPromise] ${documentPath} resolved in 12ms`)).toMatchObject({
    message: `[syncPromise] ${id} resolved in 12ms`,
  });

  const refusal = recordedLog(
    '[provider-pool] could not switch',
    new Error(`Cannot setActive — "${documentPath}" is not open`),
  );
  expect(refusal).toMatchObject({
    message: `[provider-pool] could not switch Error: Cannot setActive — "${id}" is not open`,
    stack: expect.stringContaining(id),
  });
  expect(JSON.stringify(refusal)).not.toContain('Quarterly');

  expect(
    recordedLog(
      JSON.stringify({
        event: 'ok-live-edit-refused',
        documentPath,
        reason: 'read-only',
        note: `refused for ${documentPath}`,
      }),
    ),
  ).toEqual({
    at: 0,
    kind: 'log',
    level: 'warn',
    message: 'ok-live-edit-refused',
    fields: { event: 'ok-live-edit-refused', doc: id, reason: 'read-only', note: '[string:41]' },
  });
});

test('an upload keeps its id, entry and route readable, but not its file or folder name', () => {
  const info = vi.spyOn(console, 'info').mockImplementation(() => {});
  const attempt = noteUploadAttempt(
    new File(['png'], 'Quarterly Secret Plan.png', { type: 'image/png' }),
    'file-tree',
    { targetFolder: 'clients/acme' },
  );
  noteUploadFailed(attempt, { route: 'cloud', reason: 'refused', status: 413 });

  const uploads = info.mock.calls.map((args) => recordedLog(...args));

  expect(uploads).toEqual([
    expect.objectContaining({
      message: 'ok-upload-attempt',
      fields: expect.objectContaining({
        uploadId: attempt.id,
        entry: 'file-tree',
        assetName: '[string:25]',
        targetFolder: '[string:12]',
      }),
    }),
    expect.objectContaining({
      message: 'ok-upload-failed',
      fields: expect.objectContaining({
        uploadId: attempt.id,
        route: 'cloud',
        reason: 'refused',
        status: 413,
      }),
    }),
  ]);
  expect(JSON.stringify(uploads)).not.toMatch(/Quarterly|acme/);
});

test('a name is withheld only as a whole word, and operational values are kept', () => {
  const id = recorder.documentNames.id('todo/plan');

  expect(
    recordedLog('[sync] replanned todo/plan, planning 2 items, plan', {
      phase: 'plan',
      reason: 'todo/plan is gone',
    }),
  ).toMatchObject({
    message: `[sync] replanned ${id}, planning 2 items, ${id} [object]`,
    fields: { phase: 'plan', reason: '[string:17]' },
  });
});

test('two documents that share a last path segment keep their own labels', () => {
  const nested = recorder.documentNames.id('folder/README');
  const top = recorder.documentNames.id('README');

  expect(top).not.toBe(nested);
  expect(recorder.documentNames.id('folder/README')).toBe(nested);
  expect(recorder.documentNames.redact('README then folder/README')).toBe(`${top} then ${nested}`);
});

test('a name inside an encoded store name, or used as a field name, is withheld', () => {
  const names = ['roadmap', 'clients/Quarterly Secret Plan'];
  for (const documentPath of names) {
    recorder.noteDocumentName(documentPath);
    const store = clientPersistenceDbName({
      storageScope: localBrainScope(),
      branch: 'main',
      documentPath,
    });
    expect(store).toContain(encodeURIComponent(documentPath));
    expect(
      JSON.stringify(
        recordedLog(`[ProviderPool] IDB delete failed for ${store}:`, new Error('blocked')),
      ),
    ).not.toMatch(/roadmap|Quarterly|Secret/);
  }

  expect(
    recordedLog('sizes', {
      roadmap: 3,
      'clients/Quarterly Secret Plan': 4,
      'An Unseen Page Title': 5,
    }).fields,
  ).toEqual({
    ...Object.fromEntries(names.map((name, at) => [recorder.documentNames.id(name), at + 3])),
    '[key-2]': 5,
  });
});

test('a page name that contains percent escapes is withheld in the form the text takes', () => {
  for (const documentPath of ['plans/Roadmap%2026', 'budget/Spend%Ad review']) {
    const id = recorder.documentNames.id(documentPath);
    expect(recordedLog(`could not show ${documentPath}`).message).toBe(`could not show ${id}`);
  }
});

test('a name cut by the length bound is not kept in part', () => {
  const longName = `archive/${'a-very-long-folder-name/'.repeat(8)}minutes`;
  recorder.noteDocumentName(longName);
  recorder.noteDocumentName('clients/Quarterly Secret Plan');
  const scanned = scannedTextLength(MESSAGE_CHARS);
  const filler = `${longName} `.repeat(Math.ceil(scanned / (longName.length + 1)));
  const cutAt = scanned - 'clients/Quarterly'.length;

  const { message } = recordedLog(
    `${filler.slice(0, cutAt)}clients/Quarterly Secret Plan ${'tail '.repeat(4000)}`,
  );

  expect(message).toMatch(/…\[truncated\]$/);
  expect(message).not.toMatch(/Quarterly|very-long-folder/);
});

test('a structured message too long to scan whole is recorded as clipped text', () => {
  const huge = { event: 'ok-bulk', reason: 'timeout', note: 'n'.repeat(200_000) };

  const entry = recordedLog(JSON.stringify(huge));

  expect(entry).toMatchObject({
    message: expect.stringMatching(/^\{"event":"ok-bulk".*…\[truncated\]$/),
  });
  expect(entry).not.toHaveProperty('fields');
});

test('a document is named by a hash of its name until it syncs, then by its stable id until the brain is left', () => {
  const lineage = 'b7d0f7d2-5d3c-4a51-9f39-0d6f0f6c5e21';
  const name = 'plans/Zebra Launch';
  showBrain('3f2504e0-4f89-41d3-9a0c-0305e82c3301');
  const hashed = recorder.documentNames.id(name);
  expect(hashed).toMatch(NAME_LABEL);
  expect(recorder.documentNames.id('plans/Zebra Launch 2')).not.toBe(hashed);

  recorder.noteDocumentLineage(name, lineage, brainScope.getBrainScopeGeneration());
  expect(recorder.documentNames.redact(`${name} resolved`)).toBe(`${lineage} resolved`);
  expect(recorder.documentNames.id(name)).toBe(lineage);

  showBrain('6fa459ea-ee8a-4ca4-894e-db77e160355e');
  expect(recorder.documentNames.redact(`${name} resolved`)).toBe(`${hashed} resolved`);
  expect(recorder.documentNames.id(name)).toBe(hashed);
});

test('a name still in use stays withheld after 5,000 other names were seen', () => {
  const live = 'live/Quarterly Secret Plan';
  const id = recorder.documentNames.id(live);
  const see = (from: number, to: number) => {
    for (let page = from; page < to; page += 1) recorder.documentNames.id(`seen/page-${page}`);
  };
  see(0, 4_999);
  recorder.documentNames.id(live);
  see(4_999, 5_000);

  expect(recorder.documentNames.redact(`${live} resolved`)).toBe(`${id} resolved`);
  expect(recorder.documentNames.redact('seen/page-0 resolved')).toBe('seen/page-0 resolved');
});
