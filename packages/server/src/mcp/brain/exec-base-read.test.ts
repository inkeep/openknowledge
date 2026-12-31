import { DOCUMENT_VERSION_RE } from '@inkeep/openknowledge-core/schemas/api';
import { describe, expect, onTestFinished, test, vi } from 'vitest';
import * as Y from 'yjs';
import { memoryStore } from '../../bash/crdt-fs.test-helper.ts';
import { setRuntimeLoggerFactory } from '../../runtime-logger.ts';
import { MAX_DOCUMENT_STATE_BYTES } from '../../storage/document-size.ts';
import {
  DUPLICATE_WINDOW_MS,
  type HistoryReadRefusal,
  QUARANTINED_PAGE_DETAIL,
} from '../../storage/providers.ts';
import { execToolConfig } from './definitions/exec.ts';
import { registeredExec } from './exec-tool.test-helper.ts';

const REWRITE = "printf 'ONE\\ntwo\\n' > plan.md";
const EARLIER = { 'plan.md': 'e1:0' };

function planStore(refusal: HistoryReadRefusal) {
  return memoryStore({ 'plan.md': 'one\ntwo\n' }, [], {
    refusedEarlierReads: { 'plan.md': refusal },
  });
}

test('reading a quarantined page whose last indexed text is behind is refused as permanent, not as a read to retry', async () => {
  const store = memoryStore({ 'plan.md': { content: 'one\ntwo\n', mirrored: false } }, [], {
    quarantinedHeads: ['plan.md'],
  });

  const result = await registeredExec(store).handler({ command: 'cat plan.md' });

  expect(result.structuredContent).toMatchObject({
    exitCode: 1,
    error: {
      code: 'document-too-large',
      retryable: false,
      message: expect.stringContaining(QUARANTINED_PAGE_DETAIL),
    },
  });
  expect(execToolConfig.outputSchema.parse(result.structuredContent).error?.message).not.toContain(
    'size limit',
  );
});

describe('exec input limits', () => {
  test.each([
    {
      field: 'cwd',
      message: /cwd.*4096/,
      limit: 4096,
      input: (size: number) => ({ cwd: '.'.padEnd(size, '/') }),
    },
    {
      field: 'base path',
      message: /path.*base.*4096/,
      limit: 4096,
      input: (size: number) => ({ base: { ['x'.repeat(size)]: 'e1.1' } }),
    },
    {
      field: 'cwd under /brain/',
      message: /cwd.*4096/,
      limit: 4096,
      input: (size: number) => ({ cwd: `/brain/${'.'.padEnd(size, '/')}` }),
    },
    {
      field: 'base path under /brain/',
      message: /path.*base.*4096/,
      limit: 4096,
      input: (size: number) => ({ base: { [`/brain/${'x'.repeat(size)}`]: 'e1.1' } }),
    },
    {
      field: 'base entry count',
      message: /base.*10000/,
      limit: 10_000,
      input: (size: number) => ({
        base: Object.fromEntries(Array.from({ length: size }, (_, i) => [`page${i}.md`, 'e1.1'])),
      }),
    },
    {
      field: 'base version',
      message: /version.*base.*256/,
      limit: 256,
      input: (size: number) => ({ base: { 'notes.md': `${'e'.repeat(size - 2)}.1` } }),
    },
  ])('accepts $field at $limit and refuses one more', async ({ input, limit, message }) => {
    const exec = registeredExec();
    const accepted = await exec.handler({ command: 'pwd', ...input(limit) });
    expect(accepted.structuredContent).toMatchObject({ exitCode: 0, stdout: '/brain\n' });

    const refused = await exec.handler({ command: 'pwd', ...input(limit + 1) });
    expect(refused).toMatchObject({
      isError: true,
      structuredContent: {
        exitCode: 1,
        stdout: '',
        wrote: [],
        error: { code: 'invalid-arguments', message: expect.stringMatching(message) },
      },
    });
  });

  test('refuses a long cwd before resolving a large set of base paths', async () => {
    const base = {
      ...Object.fromEntries(Array.from({ length: 4000 }, (_, i) => [String(i), 'e.1'])),
      '/elsewhere/page.md': 'e.1',
    };
    const result = await registeredExec().handler({
      command: 'true',
      cwd: 'a/'.repeat(32 * 1024),
      base,
    });
    expect(result.structuredContent).toMatchObject({
      cwd: '/brain',
      exitCode: 1,
      wrote: [],
      error: { code: 'invalid-arguments', message: expect.stringContaining('cwd') },
    });
    expect(result.structuredContent?.error).not.toMatchObject({
      message: expect.stringContaining('/elsewhere/page.md'),
    });
  });

  test.each([
    { name: 'ASCII', filler: 'b' },
    { name: 'astral-plane', filler: '😀' },
  ])(
    'a rewrite accepts the path and version a read reported for a page at the longest path in $name characters',
    async ({ filler }) => {
      const path = `${'a'.repeat(200)}/`
        .repeat(20)
        .concat(filler.repeat(4096 - 20 * 201 - 3), '.md');
      expect([...path]).toHaveLength(4096);
      const exec = registeredExec(memoryStore({ [path]: 'one\ntwo\n' }));

      const read = await exec.handler({ command: `cat ${path}` });
      expect(read.structuredContent).toMatchObject({
        enrichedPaths: [
          { path: `/brain/${path}`, version: expect.stringMatching(DOCUMENT_VERSION_RE) },
        ],
      });
      const [entry] = (
        read.structuredContent as { enrichedPaths: { path: string; version: string }[] }
      ).enrichedPaths;

      const rewrite = await exec.handler({
        command: `printf 'ONE\\ntwo\\n' > ${path}`,
        base: { [entry.path]: entry.version },
      });
      expect(rewrite.structuredContent).toMatchObject({
        exitCode: 0,
        wrote: [{ path: `/brain/${path}`, op: 'update' }],
      });
    },
  );

  test('a rewrite uses the base path relative to the working directory', async () => {
    const store = memoryStore({ 'notes/plan.md': 'one\ntwo\n' });
    const result = await registeredExec(store).handler({
      command: REWRITE,
      cwd: 'notes',
      base: { 'plan.md': 'e1.1' },
    });
    expect(result.structuredContent).toMatchObject({
      cwd: '/brain/notes',
      exitCode: 0,
      wrote: [{ path: '/brain/notes/plan.md', op: 'update' }],
    });
  });
});

describe('a rewrite whose base version the store cannot replay', () => {
  test.each([
    {
      refusal: { ok: false, reason: 'unavailable', cause: 'archive-unreachable' },
      error: {
        code: 'base-unavailable',
        retryable: true,
        message:
          "Reading the earlier version of /brain/plan.md that this command builds on failed because the brain's history is temporarily unavailable; retry the command. Nothing was applied.",
      },
    },
    ...(['gap', 'digest'] as const).map((cause) => ({
      refusal: { ok: false, reason: 'version-unreadable', cause } satisfies HistoryReadRefusal,
      error: {
        code: 'base-unreadable',
        retryable: false,
        message:
          "Refused: the base version you passed for /brain/plan.md (`e1.0`) can't be read. Read /brain/plan.md again and pass the `version` from that read as its `base`. Nothing was applied.",
      },
    })),
    {
      refusal: { ok: false, reason: 'version-unreadable', cause: 'quarantined' },
      error: { code: 'document-too-large', retryable: false },
    },
  ] satisfies readonly { refusal: HistoryReadRefusal; error: unknown }[])(
    'answers $error.code when the store refuses it as $refusal.reason',
    async ({ refusal, error }) => {
      const result = await registeredExec(planStore(refusal)).handler({
        command: REWRITE,
        base: EARLIER,
      });

      expect(result.structuredContent).toMatchObject({ exitCode: 1, stdout: '', wrote: [], error });
    },
  );

  test.each([{ '../plan.md': 'e1:0' }, { 'plan.md': 'e1:99999999999999999999' }])(
    'a base entry it cannot use refuses the whole command: %o',
    async (base) => {
      const store = planStore({ ok: false, reason: 'unavailable', cause: 'archive-unreachable' });

      const result = await registeredExec(store).handler({ command: REWRITE, base });

      expect(result.structuredContent).toMatchObject({
        exitCode: 1,
        wrote: [],
        error: { code: 'invalid-arguments' },
      });
    },
  );

  test('the same rewrite over a base the store can replay is applied', async () => {
    const store = planStore({ ok: false, reason: 'unavailable', cause: 'archive-unreachable' });

    const result = await registeredExec(store).handler({
      command: REWRITE,
      base: { 'plan.md': 'e1:1' },
    });

    expect(result.structuredContent).toMatchObject({
      exitCode: 0,
      wrote: [{ path: '/brain/plan.md', op: 'update' }],
    });
    expect(result.structuredContent?.error).toBeUndefined();
  });
});

describe('exec replacing a page the command never read', () => {
  test('is refused as overwrite-unread and writes nothing', async () => {
    const exec = registeredExec(memoryStore({ 'plan.md': 'one\ntwo\n' }));

    const result = await exec.handler({ command: 'echo new > plan.md' });

    expect(result.structuredContent).toMatchObject({
      exitCode: 1,
      wrote: [],
      error: {
        code: 'overwrite-unread',
        message: expect.stringMatching(
          /First run `cat '\/brain\/plan.md'` as a command of its own.*second command.*`version` in `base`.*build the new text from the page and replace it in the same command/,
        ),
      },
    });
  });

  test('is applied once the command reads the page first', async () => {
    const exec = registeredExec(memoryStore({ 'plan.md': 'one\ntwo\n' }));

    const result = await exec.handler({ command: 'cat plan.md > /dev/null && echo new > plan.md' });

    expect(result.structuredContent).toMatchObject({
      exitCode: 0,
      wrote: [{ path: '/brain/plan.md', op: 'update' }],
    });
    expect(result.structuredContent?.error).toBeUndefined();
  });
});

describe('exec page size refusals preserve the applicable limit and remedy', () => {
  test('a source-byte refusal reports the configured byte limit', async () => {
    const store = memoryStore({}, [], { maxDocBytes: 128 });
    const result = await registeredExec(store).handler({
      command: `printf '${'x'.repeat(129)}' > page.md`,
    });
    expect(result.structuredContent).toMatchObject({
      wrote: [],
      error: {
        code: 'document-too-large',
        retryable: false,
        message: expect.stringContaining('128-byte limit'),
      },
    });
  });

  test('an encoded-state refusal uses the per-page code and gives recovery independent of source size', async () => {
    const store = memoryStore({ 'page.md': 'small' }, [], { maxDocBytes: 128 });
    const metadata = new Y.Doc();
    try {
      metadata.getMap('metadata').set('payload', 'x'.repeat(MAX_DOCUMENT_STATE_BYTES));
      store.commit('page.md', Y.encodeStateAsUpdate(metadata));
    } finally {
      metadata.destroy();
    }
    const result = await registeredExec(store).handler({ command: 'printf changed >> page.md' });
    expect(result.structuredContent).toMatchObject({
      wrote: [],
      error: {
        code: 'document-too-large',
        retryable: false,
        message: expect.stringContaining('encoded document state'),
      },
    });
    expect(result.structuredContent?.error).toMatchObject({
      message: expect.stringContaining('Copy the current content to a new page'),
    });
  });
});

test('once its read is forgotten a rewrite needs the earlier base and merges a later edit', async () => {
  vi.useFakeTimers({ toFake: ['Date'] });
  onTestFinished(() => void vi.useRealTimers());
  const store = memoryStore({ 'plan.md': 'one\ntwo\n' });
  const exec = registeredExec(
    store,
    undefined,
    undefined,
    undefined,
    {
      persistence: {
        replayStoredState: store.replayStoredState,
        commitStagedWrites: async ({ writes }) => {
          const committed = writes.map(({ documentName, update }) => {
            store.commit(documentName, update);
            return { documentName, version: { epoch: 'e1', seq: store.log(documentName).length } };
          });
          return { kind: 'committed', committed, unsettled: [] };
        },
      },
    },
    { caller: () => ({ actor: 'agent-a', onBehalfOf: 'alex', session: 's', connectionId: 's' }) },
  );

  const read = await exec.handler({ command: 'cat plan.md' });
  expect(read.structuredContent).toMatchObject({
    exitCode: 0,
    enrichedPaths: [{ path: '/brain/plan.md', version: 'e1.1' }],
  });
  vi.setSystemTime(Date.now() + DUPLICATE_WINDOW_MS);
  store.editAfterMirror('plan.md', (text) => text.insert(text.length, 'three\n'));
  const miss = await exec.handler({ command: REWRITE });
  expect(miss.structuredContent).toMatchObject({
    exitCode: 1,
    wrote: [],
    error: { code: 'overwrite-unread', retryable: false },
  });
  expect(store.headText('plan.md')).toBe('one\ntwo\nthree\n');
  const recovered = await exec.handler({ command: REWRITE, base: { 'plan.md': 'e1.1' } });
  expect(recovered.structuredContent).toMatchObject({
    exitCode: 0,
    wrote: [{ path: '/brain/plan.md', op: 'update' }],
  });
  expect(store.headText('plan.md')).toBe('ONE\ntwo\nthree\n');
  const next = await exec.handler({ command: "printf 'ONE\\nTWO\\nthree\\n' > plan.md" });
  expect(next.structuredContent).toMatchObject({ exitCode: 0 });
  expect(store.headText('plan.md')).toBe('ONE\nTWO\nthree\n');
});

test('a read of more than 50 files says its versions follow the order of the reads, not of the output', async () => {
  const names = Array.from({ length: 51 }, (_, index) => `n${index + 10}.md`);
  const files = memoryStore(Object.fromEntries(names.map((name) => [name, 'one\n'])));
  const { promise: othersRead, resolve: lastOther } = Promise.withResolvers<void>();
  let others = 0;
  const store = {
    ...files,
    corpus: {
      ...files.corpus,
      readMirroredHead: async (name: string) => {
        if (name === names[0]) await othersRead;
        else if (++others === names.length - 1) lastOther();
        return files.corpus.readMirroredHead(name);
      },
    },
  };

  const result = await registeredExec(store).handler({ command: 'wc -l *.md' });

  const read = result.structuredContent as {
    readonly stdout: string;
    readonly enrichedPaths: readonly { readonly path: string }[];
    readonly warnings: readonly unknown[];
  };
  expect(read.stdout.split('\n')[0]).toContain(names[0]);
  expect(read.enrichedPaths).toHaveLength(50);
  expect(read.enrichedPaths.map(({ path }) => path)).not.toContain(`/brain/${names[0]}`);
  expect(read.warnings).toEqual([
    {
      code: 'exec_enrichment_omitted',
      detail:
        'This command read 51 files; enrichedPaths lists 50 of them, in the order they were read, which can differ from the order of the output. Match them by path, and read the others again for their versions.',
    },
  ]);
});

describe('what a version in an answer says the agent has not seen', () => {
  const PLAN = '/brain/plan.md';

  function brainWith(files: Record<string, string>) {
    const store = memoryStore(files);
    const started = (connectionId?: string) => {
      const { handler } = registeredExec(
        store,
        undefined,
        undefined,
        undefined,
        {
          persistence: {
            replayStoredState: store.replayStoredState,
            commitStagedWrites: async ({ writes }) => ({
              kind: 'committed',
              committed: writes.map(({ documentName, update }) => {
                store.commit(documentName, update);
                const seq = store.log(documentName).length;
                return { documentName, version: { epoch: 'e1', seq } };
              }),
              unsettled: [],
            }),
          },
        },
        {
          caller: () => ({
            actor: 'agent-a',
            onBehalfOf: 'alex',
            session: 's',
            ...(connectionId === undefined ? {} : { connectionId }),
          }),
        },
      );
      return handler;
    };
    return { store, started };
  }

  test('after a second excerpt the returned version protects edits across a restart', async () => {
    const { store, started } = brainWith({ 'plan.md': 'one\ntwo\n' });
    const tool = started('s');
    const excerpt = { command: 'head -1 plan.md' };
    expect((await tool(excerpt)).structuredContent).toMatchObject({
      enrichedPaths: [{ version: 'e1.1' }],
    });
    store.editAfterMirror('plan.md', (text) => text.insert(text.length, 'three\n'));
    store.catchUpMirror('plan.md');
    const answer = await tool(excerpt);
    const [entry] = execToolConfig.outputSchema.parse(answer.structuredContent).enrichedPaths;
    await started('s')({ command: REWRITE, base: { [PLAN]: entry.version } });
    expect(store.headText('plan.md')).toBe('ONE\ntwo\nthree\n');
  });

  test.each([
    ['head -1', 'restart', 'ONE\ntwo\nthree\nfour\n'],
    ['cat', 'restart', 'ONE\ntwo\nfour\n'],
    ['cat', 'same session', 'ONE\ntwo\nthree\nfour\n'],
  ])('%s then head keep separate limits (%s)', async (first, session, expected) => {
    const { store, started } = brainWith({ 'plan.md': 'one\ntwo\n' });
    const tool = started('s');
    await tool({ command: 'cat plan.md' });
    store.editAfterMirror('plan.md', (text) => text.insert(text.length, 'three\n'));
    store.catchUpMirror('plan.md');
    store.editAfterMirror('plan.md', (text) => text.insert(text.length, 'four\n'));
    const mirror = store.corpus.readMirroredHead;
    store.corpus.readMirroredHead = async (name) => {
      const read = await mirror(name);
      store.catchUpMirror(name);
      return read;
    };
    const answer = await tool({ command: `${first} plan.md && head -1 plan.md` });
    const [entry] = execToolConfig.outputSchema.parse(answer.structuredContent).enrichedPaths;
    if (session === 'restart')
      await started('s')({ command: REWRITE, base: { [PLAN]: entry.version } });
    else await tool({ command: "printf 'ONE\\ntwo\\nthree\\n' > plan.md" });
    expect(store.headText('plan.md')).toBe(expected);
  });

  test.each(['echo done', 'grep -n ONE plan.md'])(
    'an edit from an older copy followed by %s keeps the version limit across a restart',
    async (status) => {
      const { store, started } = brainWith({ 'plan.md': 'one\ntwo\n' });
      store.editAfterMirror('plan.md', (text) => text.insert(text.length, 'three\n'));
      const result = await started('s')({ command: `sed -i 's/one/ONE/' plan.md && ${status}` });
      const [entry] = execToolConfig.outputSchema.parse(result.structuredContent).enrichedPaths;
      await started('s')({
        command: "printf 'ONE\\nTWO\\n' > plan.md",
        base: { [PLAN]: entry.version },
      });
      expect(store.headText('plan.md')).toBe('ONE\nTWO\nthree\n');
    },
  );

  test('a count on first contact keeps the ordinary version in the answer', async () => {
    const { started } = brainWith({ 'plan.md': 'one\ntwo\n' });
    const answer = await started('s')({ command: 'wc -l plan.md' });
    expect(answer.structuredContent).toMatchObject({
      enrichedPaths: [{ version: 'e1.1' }],
    });
  });

  const callers = [
    { caller: 'with a session', connectionId: 's' },
    { caller: 'without a session', connectionId: undefined },
  ];

  test.each(callers)(
    'an edit without output that names the version read keeps later words, $caller',
    async ({ connectionId }) => {
      const { store, started } = brainWith({ 'plan.md': 'one\ntwo\n' });
      store.editAfterMirror('plan.md', (text) => text.insert(text.length, 'theirs\n'));

      const edited = await started(connectionId)({
        command: "sed -i 's/one/1/' plan.md",
        base: { [PLAN]: 'e1.1' },
      });
      expect(edited.structuredContent).toMatchObject({
        enrichedPaths: [{ path: PLAN, version: 'e1~1.3' }],
      });

      const rewritten = await started(connectionId)({
        command: "printf '1\\nTWO\\n' > plan.md",
        base: { [PLAN]: 'e1~1.3' },
      });
      expect(rewritten.structuredContent).toMatchObject({ exitCode: 0 });
      expect(store.headText('plan.md')).toBe('1\nTWO\ntheirs\n');
    },
  );

  test.each(
    callers.flatMap((caller) => [
      { ...caller, does: 'searches without output', command: 'grep -q one', version: 'e1~1.2' },
      {
        ...caller,
        does: 'prints and edits',
        command: "cat plan.md && sed -i 's/one/1/'",
        version: 'e1.3',
      },
    ]),
  )(
    'a command that $does says how much of a newer page it showed, $caller',
    async ({ connectionId, command, version }) => {
      const { store, started } = brainWith({ 'plan.md': 'one\ntwo\n' });
      store.editAfterMirror('plan.md', (text) => text.insert(text.length, 'theirs\n'));
      store.catchUpMirror('plan.md');

      const answer = await started(connectionId)({
        command: `${command} plan.md`,
        base: { [PLAN]: 'e1.1' },
      });

      expect(answer.structuredContent).toMatchObject({ enrichedPaths: [{ path: PLAN, version }] });
    },
  );

  test.each(callers)(
    'an edit that prints a status keeps its limit after a restart, $caller',
    async ({ connectionId }) => {
      const { store, started } = brainWith({ 'plan.md': 'one\ntwo\n' });
      store.editAfterMirror('plan.md', (text) => text.insert(text.length, 'theirs\n'));
      store.catchUpMirror('plan.md');

      const answer = await started(connectionId)({
        command: "sed -i 's/one/1/' plan.md && echo done",
        base: { [PLAN]: 'e1.1' },
      });
      expect(answer.structuredContent).toMatchObject({
        stdout: 'done\n',
        enrichedPaths: [{ path: PLAN, version: 'e1~1.3' }],
      });
      const rewrite = await started(connectionId)({
        command: "printf '1\\nMINE\\n' > plan.md",
        base: { [PLAN]: 'e1~1.3' },
      });
      expect(rewrite.structuredContent).toMatchObject({ exitCode: 0 });
      expect(store.headText('plan.md')).toBe('1\nMINE\ntheirs\n');
    },
  );

  test('an excerpt after a restart cannot erase the limit on a named edit', async () => {
    const { store, started } = brainWith({ 'plan.md': 'one\ntwo\n' });
    store.editAfterMirror('plan.md', (text) => text.insert(text.length, 'theirs\n'));
    store.catchUpMirror('plan.md');
    await started('s')({ command: "sed -i 's/one/1/' plan.md", base: { [PLAN]: 'e1.1' } });
    store.catchUpMirror('plan.md');

    const again = started('s');
    const excerpt = await again({ command: 'grep two plan.md' });
    expect(excerpt.structuredContent).toMatchObject({ stdout: 'two\n' });
    const rewritten = await again({
      command: "printf '1\\nMINE\\n' > plan.md",
      base: { [PLAN]: 'e1~1.3' },
    });
    expect(rewritten.structuredContent).toMatchObject({ exitCode: 0 });
    expect(store.headText('plan.md')).toBe('1\nMINE\ntheirs\n');
  });

  test.each([
    'cat other.md\nhead -n 1 plan.md',
    'cat blank.md\nsed -n 99p plan.md',
    'cat "$(sed -n /zebra/p plan.md; echo blank.md)"',
  ])(
    'a cat with another command beside it does not show the rest of a page: %j',
    async (command) => {
      const { store, started } = brainWith({
        'plan.md': 'one\ntwo\n',
        'other.md': 'other\n',
        'blank.md': '',
      });
      const exec = started('s');
      await exec({ command: 'cat plan.md' });
      store.editAfterMirror('plan.md', (text) => text.insert(text.length, 'theirs\n'));
      store.catchUpMirror('plan.md');
      await exec({ command });

      await exec({ command: "printf 'one\\nMINE\\n' > plan.md" });

      expect(store.headText('plan.md')).toBe('one\nMINE\ntheirs\n');
    },
  );

  test('two edits that each take out one line of two may leave the page blank', async () => {
    const { store, started } = brainWith({ 'plan.md': 'one\ntwo' });
    const exec = started('s');
    await exec({ command: 'cat plan.md' });
    store.editAfterMirror('plan.md', (text) => text.delete('one\n'.length, 'two'.length));
    store.catchUpMirror('plan.md');
    await exec({ command: 'grep -q . plan.md' });

    const written = await exec({ command: "printf '\\ntwo' > plan.md" });

    expect(written.structuredContent).toMatchObject({ exitCode: 0 });
    expect(store.headText('plan.md').trim()).toBe('');
  });

  test('a rewrite from a version shown in part leaves out what somebody else took out', async () => {
    const { store, started } = brainWith({ 'plan.md': 'one\ntwo\nthree\nfour\n' });
    store.editAfterMirror('plan.md', (text) => text.delete('one\ntwo\n'.length, 'three\n'.length));
    store.catchUpMirror('plan.md');
    const exec = started('s');
    await exec({ command: "sed -i 's/one/1/' plan.md", base: { [PLAN]: 'e1.1' } });

    const rewritten = await exec({
      command: "printf '1\\nMINE\\nthree\\nfour\\n' > plan.md",
      base: { [PLAN]: 'e1~1.3' },
    });

    expect(rewritten.structuredContent).toMatchObject({ exitCode: 0 });
    expect(store.headText('plan.md')).toBe('1\nMINE\nfour\n');
  });

  test('a rewrite from a version shown in part is refused when somebody else emptied the page', async () => {
    const { store, started } = brainWith({ 'plan.md': 'one\ntwo\nthree\nfour\n' });
    store.editAfterMirror('plan.md', (text) => text.delete(0, text.length));
    store.catchUpMirror('plan.md');
    const exec = started('s');
    await exec({ command: "sed -i 's/one/1/' plan.md", base: { [PLAN]: 'e1.1' } });

    const rewritten = await exec({
      command: "printf '1\\nMINE\\nthree\\nfour\\n' > plan.md",
      base: { [PLAN]: 'e1~1.3' },
    });

    expect(rewritten.structuredContent).toMatchObject({
      error: {
        code: 'brain-changed',
        message: expect.stringMatching(
          /command of its own.*second command.*build the new text from the page/,
        ),
      },
    });
    expect(store.headText('plan.md')).toBe('');
  });

  describe('a page that somebody has emptied since the agent read it', () => {
    const text = 'one\ntwo\n';

    async function emptied() {
      const { store, started } = brainWith({ 'plan.md': text, 'backup.md': text });
      const tool = started('s');
      await tool({ command: 'cat plan.md' });
      store.editAfterMirror('plan.md', (page) => page.delete(0, page.length));
      store.catchUpMirror('plan.md');
      return { store, started, tool };
    }

    test.each([
      'cp backup.md plan.md',
      'cat backup.md > plan.md',
      'tee plan.md < backup.md > /dev/null',
    ])('is filled by %s once the agent has read it', async (command) => {
      const { store, tool } = await emptied();
      await tool({ command: 'cat plan.md' });

      const restored = await tool({ command });

      expect(restored.structuredContent).toMatchObject({ exitCode: 0 });
      expect(store.headText('plan.md')).toBe(text);
    });

    test.each(callers)(
      'is filled by a write that names the version of that read, $caller',
      async ({ connectionId }) => {
        const { store, started } = await emptied();
        const again = started(connectionId);
        const read = await again({ command: 'cat plan.md', base: { [PLAN]: 'e1.1' } });
        expect(read.structuredContent).toMatchObject({
          stdout: '',
          enrichedPaths: [{ path: PLAN, version: 'e1.2' }],
        });

        await again({ command: 'cp backup.md plan.md', base: { [PLAN]: 'e1.2' } });

        expect(store.headText('plan.md')).toBe(text);
      },
    );

    test.each([
      'cat plan.md > /dev/null',
      'cat plan.md > /dev/null && echo done',
      "sed -i 's/one/1/' plan.md",
      'grep -q . plan.md',
      'wc -c plan.md',
      'cat plan.md backup.md',
      'ls',
    ])('is not written over after %s until the agent has read it', async (check) => {
      const { store, tool } = await emptied();
      await tool({ command: check });

      const refused = await tool({ command: 'mv backup.md plan.md' });

      expect(refused.structuredContent).toMatchObject({
        error: {
          code: 'overwrite-unread',
          message: expect.stringContaining(
            "First run `cat '/brain/plan.md'` as a command of its own",
          ),
        },
      });
      expect(store.headText('plan.md')).toBe('');

      await tool({ command: 'cat plan.md' });
      await tool({ command: 'mv backup.md plan.md' });
      expect(store.headText('plan.md')).toBe(text);
    });

    test('keeps what somebody types on it meanwhile beside the text put back', async () => {
      const { store, tool } = await emptied();
      await tool({ command: 'cat plan.md' });
      store.editAfterMirror('plan.md', (page) => page.insert(0, 'theirs\n'));
      store.catchUpMirror('plan.md');

      await tool({ command: 'cp backup.md plan.md' });

      expect(store.headText('plan.md').split('\n').toSorted()).toEqual([
        '',
        'one',
        'theirs',
        'two',
      ]);
    });
  });

  test('a page read without output and moved in one command says so under its new path', async () => {
    const { started } = brainWith({ 'plan.md': 'one\ntwo\n' });

    const moved = await started('s')({ command: 'cat plan.md > /dev/null && mv plan.md new.md' });

    expect(moved.structuredContent).toMatchObject({
      enrichedPaths: [{ path: '/brain/new.md', version: 'e1~u1.1' }],
    });
  });

  test('a version whose limit is above the version itself is refused', async () => {
    const { started } = brainWith({ 'plan.md': 'one\ntwo\n' });

    const refused = await started('s')({
      command: "printf 'ONE\\n' > plan.md",
      base: { [PLAN]: 'e1~4.1' },
    });

    expect(refused.structuredContent).toMatchObject({ error: { code: 'invalid-arguments' } });
  });
});

test('a failed comparison leaves the limit where it was', async () => {
  const store = planStore({ ok: false, reason: 'unavailable', cause: 'archive-unreachable' });
  store.editAfterMirror('plan.md', (text) => text.insert(text.length, 'three\n'));
  store.catchUpMirror('plan.md');
  const answer = await registeredExec(store).handler({
    command: 'grep three plan.md',
    base: { 'plan.md': 'e1.1' },
  });
  expect(answer.structuredContent).toMatchObject({
    stdout: 'three\n',
    enrichedPaths: [{ version: 'e1~1.2' }],
  });
});

test('a complete read gives a usable base even if earlier history is unavailable', async () => {
  const store = planStore({ ok: false, reason: 'unavailable', cause: 'archive-unreachable' });
  store.editAfterMirror('plan.md', (text) => text.insert(text.length, 'three\n'));
  store.catchUpMirror('plan.md');
  const answer = await registeredExec(store).handler({
    command: 'cat -n plan.md',
    base: { 'plan.md': 'e1.1' },
  });
  expect(answer.structuredContent).toMatchObject({ enrichedPaths: [{ version: 'e1.2' }] });
});

test.each([false, true])('history failure keeps the limit (overload %s)', async (overloaded) => {
  const warn = vi.fn();
  const previous = setRuntimeLoggerFactory(() => ({
    warn,
    info: vi.fn(),
    error: vi.fn(),
    debug: vi.fn(),
  }));
  onTestFinished(() => {
    setRuntimeLoggerFactory(previous);
  });
  const store = memoryStore({ 'plan.md': 'one\ntwo\n' });
  store.editAfterMirror('plan.md', (text) => text.insert(text.length, 'three\n'));
  store.catchUpMirror('plan.md');
  const err = Object.assign(new Error('history unavailable'), { overloaded });
  vi.spyOn(store.ledger, 'readStoredTextAt').mockRejectedValueOnce(err);
  const result = await registeredExec(store).handler({
    command: 'grep one plan.md',
    base: { 'plan.md': 'e1.1' },
  });
  expect(result.structuredContent).toMatchObject({
    stdout: 'one\n',
    enrichedPaths: [{ version: 'e1~1.2' }],
  });
  if (overloaded) expect(warn).not.toHaveBeenCalled();
  else
    expect(warn).toHaveBeenCalledWith(
      expect.objectContaining({ err, docName: 'plan.md', version: { epoch: 'e1', seq: 1 } }),
      expect.any(String),
    );
});
