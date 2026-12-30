import { storedDocumentPath } from '@inkeep/openknowledge-core/document-path';
import { expect, test } from 'vitest';
import { BrainOpenRefusal } from '../brain-open-refusal.ts';
import { registeredExec, testExecDeps } from '../mcp/brain/exec-tool.test-helper.ts';
import type { WriteAdmission } from '../mutation-gate.ts';
import { recordingOperations } from '../operation-tracing.test-helper.ts';
import { withOperationTracing } from '../operation-tracing.ts';
import { DUPLICATE_WINDOW_MS } from '../storage/providers.ts';
import { runBrainCommand } from './brain-shell.ts';
import { inertExecCommit, refusingExecCommit } from './commit-staged.test-helper.ts';
import { ConnectionViews, rememberReads } from './connection-views.ts';
import { memoryStore } from './crdt-fs.test-helper.ts';
import { type ExecCallDeps, ExecQueue, type RemoteShell, runExecCall } from './exec-call.ts';

const attribution = { actor: 'agent-a', summary: undefined } as const;

test('exec warns when files can be missing from a folder it lists or copies', async () => {
  const store = {
    ...memoryStore({ 'img/notes.md': '# Notes\n', 'other/doc.md': 'Other\n' }, [], {
      assets: { 'other/logo.png': { byteLength: 4, contentType: 'image/png' } },
    }),
    pendingAssetPaths: () => new Set(['img/later.png', 'other/logo.png', 'other/doc.md']),
  };
  const exec = registeredExec(store);
  for (const command of [
    'find . -type f',
    'ls -R',
    'rg --files',
    'echo img/*',
    'grep -r Notes img',
  ]) {
    const result = await exec.handler({ command });
    expect(result.structuredContent, command).toMatchObject({
      exitCode: 0,
      stdout: expect.stringContaining('notes.md'),
      warnings: [{ code: 'folder_still_loading' }],
    });
    expect(result.content[0]?.text, command).toContain(
      'List the folder again in a moment, and compare a copy with it.',
    );
  }
  const copy = await exec.handler({ command: 'cp -r img backup' });
  expect(copy.structuredContent).toMatchObject({
    exitCode: 0,
    warnings: [{ code: 'folder_still_loading' }],
  });
  for (const command of ['cat img/notes.md', 'ls other']) {
    const result = await exec.handler({ command });
    expect(result.structuredContent, command).toMatchObject({ exitCode: 0 });
    expect(result.structuredContent, command).not.toHaveProperty('warnings');
  }
});

function refusingAdmission(refusal: BrainOpenRefusal): WriteAdmission {
  return {
    admitsNow: () => false,
    admit: async () => {
      throw refusal;
    },
  };
}

test('a read gets the next turn while a committed move waits for its file', async () => {
  const checking = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  const deps = {
    ...testExecDeps(),
    queue: new ExecQueue(0),
    afterExec: async () => {
      checking.resolve();
      await release.promise;
      return new Map();
    },
  };
  const move = runExecCall(deps, { command: 'mv notes.md moved.md', attribution });
  try {
    await Promise.race([checking.promise, move]);
    expect(await runExecCall(deps, { command: 'ls', attribution })).toMatchObject({ kind: 'ran' });
  } finally {
    release.resolve();
  }
  expect(await move).toMatchObject({ kind: 'ran', waiting: new Map() });
});

test('a refused command is told to wait no longer than the queue lets any command wait', async () => {
  const queue = new ExecQueue(256, 40);
  await queue.enter(() => new Promise((resolve) => setTimeout(resolve, 300)));
  const gate = Promise.withResolvers<void>();
  const running = queue.enter(() => gate.promise);
  const waiting = Array.from({ length: 60 }, () => queue.enter(async () => undefined));
  expect(queue.estimatedWaitMs()).toBeGreaterThan(2_000);

  expect(await runExecCall({ ...testExecDeps(), queue }, { command: 'ls', attribution })).toEqual({
    kind: 'busy',
    error: {
      code: 'brain-busy',
      retryable: true,
      message: expect.stringMatching(/Nothing was applied\. Retry after 1 second\.$/),
    },
  });
  gate.resolve();
  await Promise.all([running, ...waiting]);
});

test('an exec save refused while the writes held during the open are still being applied says so and stays retryable', async () => {
  const result = await runExecCall(
    { ...testExecDeps(), writeAdmission: refusingAdmission(BrainOpenRefusal.applying()) },
    { command: 'echo changed > notes.md', attribution },
  );
  expect(result).toEqual({
    kind: 'busy',
    error: {
      code: 'brain-busy',
      retryable: true,
      message:
        'Not saved: this brain is still saving changes sent while it checked its files, and those did not finish while this exec waited to save. Nothing was applied. Run the same command again in a few seconds.',
    },
  });
});

test('an exec read of a file only on disk refused while the writes held during the open are still being applied says so and stays retryable', async () => {
  const result = await runExecCall(
    {
      ...testExecDeps(),
      writeAdmission: refusingAdmission(BrainOpenRefusal.applying().forRead()),
      readsAwaitOpen: async () => true,
    },
    { command: 'cat later.md', attribution },
  );
  expect(result).toEqual({
    kind: 'busy',
    error: {
      code: 'brain-busy',
      retryable: true,
      message:
        'Not run: this command reads a file or lists a folder that this brain has not finished loading from disk, because it is still saving changes sent while it checked its files, and those did not finish while this exec waited. Nothing was applied. Run the same command again in a few seconds.',
    },
  });
});

test('a page that only a discarded first try read does not count as read', async () => {
  const deps = testExecDeps();
  const call = (command: string, awaitOpen: boolean) =>
    runExecCall(
      {
        ...deps,
        writeAdmission: refusingAdmission(BrainOpenRefusal.opening().forRead()),
        readsAwaitOpen: async () => awaitOpen,
      },
      { command, attribution, connectionId: 'conn-a' },
    );
  const seen = () => deps.views.lastSeen('conn-a', storedDocumentPath('notes.md'));
  const command = 'cat later.md || cat notes.md';

  expect(await call(command, true)).toMatchObject({ kind: 'busy' });
  expect(seen()).toBeUndefined();

  expect(await call(command, false)).toMatchObject({ kind: 'ran', run: { stdout: '# Notes\n' } });
  expect(seen()).toEqual({ epoch: 'e1', seq: 1 });
});

function depsSavingRevision3(
  views: ConnectionViews,
  whileItWaits: () => void,
  store?: ReturnType<typeof memoryStore>,
): ExecCallDeps {
  const deps = testExecDeps(store);
  return {
    ...deps,
    views,
    commit: {
      ...deps.commit,
      persistence: {
        ...deps.commit.persistence,
        commitStagedWrites: async ({ writes }) => ({
          kind: 'committed',
          committed: writes.map(({ documentName }) => ({
            documentName,
            version: { epoch: 'e1', seq: 3 },
          })),
          unsettled: [],
        }),
      },
    },
    writeAdmission: {
      admitsNow: () => false,
      admit: async (write) => {
        whileItWaits();
        return write();
      },
    },
  };
}

test.each([
  { saves: 'another page', command: 'grep -q Notes notes.md && echo Ready > status.md', seq: 1 },
  { saves: 'that page', command: 'grep -q Notes notes.md && echo Ready >> notes.md', seq: 3 },
])(
  'a silent command that saves $saves keeps the limit of what was shown when that read expires while it waits',
  async ({ command, seq }) => {
    let now = 1_000;
    const views = new ConnectionViews(() => now);
    const documentPath = storedDocumentPath('notes.md');
    views.remember('conn-a', [{ documentPath, version: { epoch: 'e1', seq: 0 } }]);
    now += DUPLICATE_WINDOW_MS - 1;
    const deps = depsSavingRevision3(views, () => {
      now += 1;
      expect(views.lastSeen('conn-a', documentPath)).toBeUndefined();
    });

    const silent = await runExecCall(deps, { command, attribution, connectionId: 'conn-a' });

    expect(silent).toMatchObject({ kind: 'ran', run: { exitCode: 0, stdout: '' } });
    expect(views.lastSeen('conn-a', documentPath)).toEqual({ epoch: 'e1', seq, shownThrough: 0 });
  },
);

test('a page that a command prints and adds to counts as shown up to what it printed, also when other connections push notes out while it waits', async () => {
  const views = new ConnectionViews(() => 0, { memberBytes: 1200 });
  const documentPath = storedDocumentPath('notes.md');
  const other = { documentPath: storedDocumentPath('other.md'), version: { epoch: 'e2', seq: 1 } };
  const deps = depsSavingRevision3(views, () => {
    for (const connection of ['conn-b', 'conn-c']) views.remember(connection, [other]);
    expect(views.lastSeen('conn-b', other.documentPath)).toBeUndefined();
  });

  const printed = await runExecCall(deps, {
    command: 'cat notes.md && echo Ready >> notes.md',
    attribution,
    connectionId: 'conn-a',
  });

  expect(printed).toMatchObject({ kind: 'ran', run: { stdout: '# Notes\n' } });
  expect(views.lastSeen('conn-a', documentPath)).toEqual({ epoch: 'e1', seq: 3, shownThrough: 1 });
});

test('a page that a command prints and renames still counts as read under its old name', async () => {
  const deps = testExecDeps();

  const renamed = await runExecCall(deps, {
    command: 'cat notes.md && mv notes.md plan.md',
    attribution,
    connectionId: 'conn-a',
  });

  expect(renamed).toMatchObject({
    kind: 'ran',
    run: {
      exitCode: 0,
      stdout: '# Notes\n',
      changes: { movedDocs: [{ from: 'notes.md', to: 'plan.md' }] },
    },
  });
  expect(deps.views.lastSeen('conn-a', storedDocumentPath('notes.md'))).toEqual({
    epoch: 'e1',
    seq: 1,
  });
});

test('pages read while a command waits do not push out how far the page it adds to was shown', async () => {
  const views = new ConnectionViews(() => 0, { sessionPaths: 3 });
  const [page, ...others] = ['notes.md', 'first.md', 'second.md'].map((path) => ({
    documentPath: storedDocumentPath(path),
    version: { epoch: 'e1', seq: 1 },
  }));
  const deps = depsSavingRevision3(
    views,
    () => views.remember('conn-a', [page, ...others]),
    memoryStore({ 'notes.md': '# Notes\n', 'other.md': '# Other\n' }),
  );

  const printed = await runExecCall(deps, {
    command: 'cat other.md && echo Ready >> notes.md',
    attribution,
    connectionId: 'conn-a',
  });

  expect(printed).toMatchObject({ kind: 'ran', run: { stdout: '# Other\n' } });
  expect(views.lastSeen('conn-a', page.documentPath)).toMatchObject({ seq: 3, shownThrough: 1 });
});

test('a page that a command read does not count as read when the save turns out to repeat an earlier one', async () => {
  const deps = testExecDeps();
  const repeated = await runExecCall(
    {
      ...deps,
      commit: {
        ...deps.commit,
        persistence: {
          ...deps.commit.persistence,
          commitStagedWrites: async () => ({
            kind: 'duplicate',
            duplicateOf: { committedAt: 0, files: 1 },
          }),
        },
      },
    },
    { command: 'cat notes.md && echo Ready > status.md', attribution, connectionId: 'conn-a' },
  );

  expect(repeated).toMatchObject({ kind: 'duplicate' });
  expect(deps.views.lastSeen('conn-a', storedDocumentPath('notes.md'))).toBeUndefined();
});

test('a page that a command read does not count as read when the save goes in and the command fails afterwards', async () => {
  const saveOnly = inertExecCommit();
  const saved: unknown[] = [];
  const deps = testExecDeps(undefined, async (commit, request) => {
    saved.push(await saveOnly(commit, request));
    throw new Error('the file tree could not be repaired');
  });

  await expect(
    runExecCall(deps, {
      command: 'cat notes.md && echo Ready > status.md',
      attribution,
      connectionId: 'conn-a',
    }),
  ).rejects.toThrow();

  expect(saved).toMatchObject([{ kind: 'committed' }]);
  expect(deps.views.lastSeen('conn-a', storedDocumentPath('notes.md'))).toBeUndefined();
});

test.each([
  { earlier: 'read', version: { epoch: 'e1', seq: 1 } },
  { earlier: 'silent search', version: { epoch: 'e1', seq: 1, unshown: true } },
])(
  'a refused command does not renew the time for which an earlier $earlier counts',
  async ({ version }) => {
    let now = 1_000;
    const views = new ConnectionViews(() => now);
    views.remember('conn-a', [{ documentPath: storedDocumentPath('notes.md'), version }]);
    now += DUPLICATE_WINDOW_MS - 1;
    const deps = {
      ...testExecDeps(undefined, refusingExecCommit('duplicate', 'status.md')),
      views,
    };
    const refusalOf = async (command: string) => {
      const refused = await runExecCall(deps, {
        command,
        stdin: '# Other\n',
        attribution,
        connectionId: 'conn-a',
        refuseUnreadOverwrites: true,
      });
      return refused.kind === 'refused' ? refused.run.refusal?.code : refused.kind;
    };

    expect(await refusalOf('cat notes.md && echo Ready > status.md')).toBe('name-collision');
    expect(await refusalOf('cat > notes.md')).toBe('name-collision');
    now += 1;
    expect(await refusalOf('cat > notes.md')).toBe('overwrite-unread');
  },
);

test('a page printed again just before its earlier print expires still limits what a silent search shows while the command waits', async () => {
  let now = 1_000;
  const views = new ConnectionViews(() => now);
  const documentPath = storedDocumentPath('notes.md');
  views.remember('conn-a', [{ documentPath, version: { epoch: 'e1', seq: 1 } }]);
  now += DUPLICATE_WINDOW_MS - 1;
  const limits: unknown[] = [];
  const deps = depsSavingRevision3(views, () => {
    now += 1;
    rememberReads(
      { id: 'conn-a', views },
      {
        reads: [{ path: 'notes.md', documentPath, version: { epoch: 'e1', seq: 2 } }],
        stdout: '',
        stderr: '',
      },
      views.mark(),
      undefined,
    );
    limits.push(views.lastNoted('conn-a', documentPath));
  });

  const printed = await runExecCall(deps, {
    command: 'cat notes.md && echo Ready > status.md',
    attribution,
    connectionId: 'conn-a',
  });

  expect(printed).toMatchObject({ kind: 'ran', run: { stdout: '# Notes\n' } });
  expect(limits).toMatchObject([{ epoch: 'e1', seq: 2, shownThrough: 1 }]);
});

test.each([
  { reads: 'without output', command: 'grep -q Notes notes.md', parallel: {}, version: 'e1~u1.1' },
  { reads: 'with output', command: 'cat notes.md', parallel: { unshown: true }, version: 'e1.1' },
])(
  'the answer of a read $reads says what it showed itself, whatever a parallel command reads while it waits',
  async ({ command, parallel, version }) => {
    const views = new ConnectionViews(() => 1_000);
    const documentPath = storedDocumentPath('notes.md');
    const deps = depsSavingRevision3(views, () =>
      views.remember('conn-a', [{ documentPath, version: { epoch: 'e1', seq: 1, ...parallel } }]),
    );

    const answer = await runExecCall(deps, {
      command: `${command} && echo Ready > status.md`,
      attribution,
      connectionId: 'conn-a',
    });

    expect(answer).toMatchObject({
      kind: 'ran',
      report: { enrichedPaths: [{ path: 'notes.md', version }] },
    });
  },
);

test.each([
  { order: 'after the answer with the old page', oldEndsFirst: true, refused: false },
  { order: 'before the answer with the old page', oldEndsFirst: false, refused: false },
  {
    order: 'after the command that read the old page is refused',
    oldEndsFirst: true,
    refused: true,
  },
])(
  'a page put in the place of another counts as read when its text comes $order',
  async ({ oldEndsFirst, refused }) => {
    const views = new ConnectionViews(() => 0);
    const documentPath = storedDocumentPath('notes.md');
    const replacementRead = Promise.withResolvers<void>();
    const replacementStarted = Promise.withResolvers<void>();
    const oldWaits = Promise.withResolvers<void>();
    const oldSaves = Promise.withResolvers<void>();
    const readsReplacement: RemoteShell = async (input) => {
      const { connection } = input;
      const since = connection?.views.mark();
      replacementStarted.resolve();
      await replacementRead.promise;
      const run = await runBrainCommand({ ...input, connection: undefined });
      const reads = [{ path: 'notes.md', documentPath, version: { epoch: 'e2', seq: 1 } }];
      if (connection) rememberReads(connection, { ...run, reads }, since, undefined);
      return run;
    };
    const call = (deps: ExecCallDeps, command: string) =>
      runExecCall(
        { ...deps, views },
        { command, attribution: { ...attribution, onBehalfOf: 'ada' }, connectionId: 'conn-a' },
      );

    const replacement = call({ ...testExecDeps(), shell: readsReplacement }, 'cat notes.md');
    await replacementStarted.promise;
    const old = call(
      {
        ...testExecDeps(
          undefined,
          refused ? refusingExecCommit('duplicate', 'status.md') : undefined,
        ),
        writeAdmission: {
          admitsNow: () => false,
          admit: async (write) => {
            oldWaits.resolve();
            await oldSaves.promise;
            return write();
          },
        },
      },
      'cat notes.md && echo Ready > status.md',
    );
    await Promise.race([oldWaits.promise, old]);

    const endings = [
      async () => {
        oldSaves.resolve();
        expect(await old).toMatchObject({ kind: refused ? 'refused' : 'ran' });
      },
      async () => {
        replacementRead.resolve();
        expect(await replacement).toMatchObject({ kind: 'ran', run: { stdout: '# Notes\n' } });
      },
    ];
    for (const end of oldEndsFirst ? endings : endings.toReversed()) await end();

    expect(views.forMember('ada').lastSeen('conn-a', documentPath)).toEqual({
      epoch: 'e2',
      seq: 1,
    });
  },
);

function execCallSpans(records: ReturnType<typeof recordingOperations>['records']) {
  return records
    .filter((record) => record.name === 'exec.call')
    .map((record) => ({
      outcome: record.attributes['ok.outcome'],
      refusal: record.attributes['ok.refusal'],
      awaitedOpen: record.attributes['ok.exec_awaited_open'],
      searchSpent: record.attributes['ok.exec_search_spent_ms'],
      exceptions: record.exceptions.length,
    }));
}

test('an exec save refused because the brain failed its open check is traced as refused, not busy', async () => {
  const { tracing, records } = recordingOperations();
  const result = await withOperationTracing(tracing, () =>
    runExecCall(
      { ...testExecDeps(), writeAdmission: refusingAdmission(BrainOpenRefusal.failed()) },
      { command: 'echo changed > notes.md', attribution },
    ),
  );
  expect(result).toMatchObject({ kind: 'busy', error: { code: 'brain-open-failed' } });
  expect(execCallSpans(records)).toEqual([
    {
      outcome: 'refused',
      refusal: 'brain-open-failed',
      awaitedOpen: undefined,
      searchSpent: 0,
      exceptions: 0,
    },
  ]);
});

test('an exec that waits for the open is traced as one call that ran and says it waited', async () => {
  const { tracing, records } = recordingOperations();
  let opened = false;
  const admission: WriteAdmission = {
    admitsNow: () => opened,
    admit: async (write) => {
      opened = true;
      return write();
    },
  };
  const result = await withOperationTracing(tracing, () =>
    runExecCall(
      { ...testExecDeps(), writeAdmission: admission, readsAwaitOpen: async () => !opened },
      { command: 'cat later.md', attribution },
    ),
  );
  expect(result).toMatchObject({ kind: 'ran', run: { exitCode: 1 } });
  expect(execCallSpans(records)).toEqual([
    { outcome: 'ran', refusal: undefined, awaitedOpen: true, searchSpent: 0, exceptions: 0 },
  ]);
});

test.for([
  [
    'still opening',
    BrainOpenRefusal.opening(),
    'brain-busy',
    { outcome: 'busy', refusal: undefined },
  ],
  [
    'after a failed check',
    BrainOpenRefusal.failed(),
    'brain-open-failed',
    { outcome: 'refused', refusal: 'brain-open-failed' },
  ],
] as const)(
  'an exec whose wait for the open is refused %s is traced as one call with the refusal it answered and no search time from the pass it threw away',
  async ([, refusal, code, traced]) => {
    const { tracing, records } = recordingOperations();
    const result = await withOperationTracing(tracing, () =>
      runExecCall(
        {
          ...testExecDeps(),
          writeAdmission: refusingAdmission(refusal.forRead()),
          readsAwaitOpen: async () => true,
        },
        { command: 'cat later.md', attribution },
      ),
    );
    expect(result).toMatchObject({ kind: 'busy', error: { code } });
    expect(execCallSpans(records)).toEqual([
      { ...traced, awaitedOpen: true, searchSpent: undefined, exceptions: 0 },
    ]);
  },
);

test('an exec asked to limit its writes refuses a command that writes 101 pages', async () => {
  const command = 'for i in $(seq 1 101); do echo x > "p$i.md"; done';

  const limited = await runExecCall(testExecDeps(), {
    command,
    attribution,
    limitWrittenFiles: true,
  });
  const unlimited = await runExecCall(testExecDeps(), { command, attribution });

  expect(limited).toMatchObject({ kind: 'refused', run: { refusal: { code: 'too-many-files' } } });
  expect(unlimited).toMatchObject({ kind: 'ran' });
});

test.each(['cat', 'head -1'])(
  'a save that runs %s credits the print only once the reply is ready',
  async (reader) => {
    const views = new ConnectionViews(() => 1);
    const documentPath = storedDocumentPath('notes.md');
    const version = { epoch: 'e1', seq: 1, shownThrough: 0 };
    views.remember('conn-a', [{ documentPath, version }]);
    const deps = depsSavingRevision3(views, () => {}, memoryStore({ 'notes.md': 'one\ntwo\n' }));
    const seen = () => views.lastSeen('conn-a', documentPath);
    let pending: ReturnType<typeof seen>;
    const result = await runExecCall(
      {
        ...deps,
        afterExec: async () => {
          pending = seen();
          return new Map();
        },
      },
      {
        command: `${reader} notes.md && echo Ready >> notes.md`,
        attribution,
        connectionId: 'conn-a',
      },
    );

    expect(result.kind).toBe('ran');
    expect(pending).toEqual(version);
    expect(seen()).toMatchObject(
      reader === 'cat' ? { seq: 3, shownThrough: 1 } : { seq: 3, shownThrough: 0 },
    );
  },
);

test('cancelling a reply during settlement leaves its page unread', async () => {
  const cancel = new AbortController();
  const deps = depsSavingRevision3(new ConnectionViews(), () => {});
  const result = await runExecCall(
    {
      ...deps,
      afterExec: async () => {
        cancel.abort();
        return new Map();
      },
    },
    {
      command: 'cat notes.md && echo Ready > status.md',
      connectionId: 'conn-a',
      attribution,
      signal: cancel.signal,
    },
  );
  expect(result.kind).toBe('ran');
  expect(deps.views.lastSeen('conn-a', storedDocumentPath('notes.md'))).toBeUndefined();
});
