import type { DocumentPath } from '@inkeep/openknowledge-core/document-path';
import { storedDocumentPath } from '@inkeep/openknowledge-core/document-path';
import { BrainActionDeniedError } from '@inkeep/openknowledge-core/public-api';
import type { LineMatcherFactory } from 'just-bash/browser';
import { describe, expect, onTestFinished, test, vi } from 'vitest';
import type { BrainPermissionAccess } from '../../brain-action-authority.ts';
import { declaredActionAccess, ENTRY_ACTIONS } from '../../entry-actions.ts';
import { testExecDeps } from '../../mcp/brain/exec-tool.test-helper.ts';
import { recordingOperations } from '../../operation-tracing.test-helper.ts';
import { withOperationTracing } from '../../operation-tracing.ts';
import { parseDocId } from '../../storage/doc-id.ts';
import { type AssetStore, DUPLICATE_WINDOW_MS } from '../../storage/providers.ts';
import { refusingExecCommit } from '../commit-staged.test-helper.ts';
import { asLimit, ConnectionViews } from '../connection-views.ts';
import { memoryStore, storedFilesOf } from '../crdt-fs.test-helper.ts';
import { runExecCall } from '../exec-call.ts';
import {
  createRemoteShell,
  REMOTE_SHELL_PROTOCOL,
  type RemoteShellCallContext,
  type RemoteShellMain,
  type RemoteShellReplica,
  type RemoteShellReply,
  type RemoteShellRequest,
  type RemoteShellTreeRef,
  runRemoteShellRequest,
} from './index.ts';
import { readsOver } from './reads-over.test-helper.ts';

const execAccess = (permissions: BrainPermissionAccess) =>
  declaredActionAccess(permissions, ENTRY_ACTIONS.execCommand);

function wired(
  store: ReturnType<typeof memoryStore>,
  answer: (
    request: RemoteShellRequest,
    main: RemoteShellMain,
    context: RemoteShellCallContext,
  ) => Promise<RemoteShellReply> = (request, main) =>
    runRemoteShellRequest(request, { main, reads: readsOver(store) }),
  tree?: () => Promise<RemoteShellTreeRef | null>,
) {
  const requests: RemoteShellRequest[] = [];
  const shell = createRemoteShell(
    {
      async send(request, main, context) {
        const sent = structuredClone({ ...request, pages: await context.namedPages?.() });
        requests.push(sent);
        return structuredClone(await answer(sent, main, context));
      },
    },
    tree === undefined ? {} : { tree },
  );
  return { shell, requests };
}

function replicaOf(copy: ReturnType<typeof memoryStore>): RemoteShellReplica {
  return {
    async tree() {
      return { catalog: copy.registry.catalogSnapshot(), folders: copy.registry.folderGraph() };
    },
    stats: (names, documentIds) => copy.corpus.statStoredHeads(names, documentIds),
    mentions: (texts, limit) => copy.corpus.readStoredHeadsMentioning(texts, { limit }),
  };
}

const lagging: RemoteShellReplica = {
  tree: async () => undefined,
  stats: async () => undefined,
  mentions: async () => undefined,
};

const AT_VERSION = async (): Promise<RemoteShellTreeRef> => ({
  version: { feedId: 'feed-1', pos: 7 },
  uploads: [],
});

const attribution = { actor: 'agent-a', summary: undefined } as const;

describe('a remote exec shell', () => {
  test('reads page text on the runner through the read contract', async () => {
    const store = memoryStore({ 'notes.md': '# Notes\nwebhook here\n', 'other.md': 'nothing\n' });
    const { shell } = wired(store);
    const result = await runExecCall(
      { ...testExecDeps(store), shell },
      { command: 'grep -l webhook notes.md other.md', attribution },
    );
    expect(result).toMatchObject({ kind: 'ran', run: { stdout: 'notes.md\n', exitCode: 0 } });
  });

  test('a line matcher factory given to the runner decides the lines grep prints', async () => {
    const store = memoryStore({ 'notes.md': 'alpha one\nbeta chosen\ngamma one\n' });
    const factory: LineMatcherFactory = {
      compile: () => ({
        matchLines: (content, lineCount) => ({
          matches: Uint8Array.from(content.split('\n').slice(0, lineCount), (line) =>
            line.includes('chosen') ? 1 : 0,
          ),
          scannedLines: lineCount,
        }),
      }),
    };
    const { shell } = wired(store, (request, main) =>
      runRemoteShellRequest(request, {
        main,
        reads: readsOver(store),
        lineMatcherFactory: factory,
      }),
    );
    const result = await runExecCall(
      { ...testExecDeps(store), shell },
      { command: 'grep one notes.md', attribution },
    );
    expect(result).toMatchObject({ kind: 'ran', run: { stdout: 'beta chosen\n', exitCode: 0 } });
  });

  test('the exec trace names the search command, the line matcher mode drawn for the exec and the runner’s search time', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    onTestFinished(() => {
      vi.useRealTimers();
    });
    const store = memoryStore({ 'notes.md': 'webhook\n'.repeat(8192) });
    const sentModes: unknown[] = [];
    const replies: RemoteShellReply[] = [];
    const { shell } = wired(store, async (request, main, context) => {
      sentModes.push(context.lineMatcher);
      const reply = await runRemoteShellRequest(request, { main, reads: readsOver(store) });
      replies.push(reply);
      return reply;
    });
    const { tracing, records } = recordingOperations();
    const result = await withOperationTracing(tracing, () =>
      runExecCall(
        {
          ...testExecDeps(store),
          shell: Object.assign(shell, { drawLineMatcher: () => 'shadow' as const }),
        },
        { command: 'grep -c webhook notes.md | head -1', attribution },
      ),
    );
    expect(result).toMatchObject({ kind: 'ran', run: { stdout: '8192\n' } });
    expect(result.kind === 'ran' && 'searchMs' in result.run).toBe(false);
    expect(sentModes).toEqual(['shadow']);
    expect(replies).toMatchObject([{ outcome: 'ran', searchMs: 39 }]);
    const [call] = records.filter((record) => record.name === 'exec.call');
    expect(call?.attributes).toMatchObject({
      'ok.exec_placement': 'runner',
      'ok.exec_search': 'grep',
      'ok.exec_line_matcher': 'shadow',
      'ok.exec_search_spent_ms': 39,
    });
  });

  test('a runner whose reply carries no search time leaves it off the exec trace', async () => {
    const store = memoryStore({ 'notes.md': '# Notes\n' });
    const { shell } = wired(store, async (request, main) => {
      const reply = await runRemoteShellRequest(request, { main, reads: readsOver(store) });
      if (reply.outcome !== 'ran') return reply;
      const { searchMs: _searchMs, ...older } = reply;
      return older;
    });
    const { tracing, records } = recordingOperations();
    await withOperationTracing(tracing, () =>
      runExecCall({ ...testExecDeps(store), shell }, { command: 'rg Notes notes.md', attribution }),
    );
    const [call] = records.filter((record) => record.name === 'exec.call');
    expect(call?.attributes).toMatchObject({
      'ok.exec_placement': 'runner',
      'ok.exec_search': 'rg',
      'ok.exec_line_matcher': 'off',
    });
    expect(call?.attributes).not.toHaveProperty('ok.exec_search_spent_ms');
  });

  test('the exec trace says whether the runner’s searches had a literal to prefilter on', async () => {
    const store = memoryStore({ 'notes.md': 'webhook\nother\n' });
    const replies: RemoteShellReply[] = [];
    const { shell } = wired(store, async (request, main) => {
      const reply = await runRemoteShellRequest(request, { main, reads: readsOver(store) });
      replies.push(reply);
      return reply;
    });
    const commands = [
      'grep -c webhook notes.md | rg -c 1',
      "grep -c webhook notes.md; rg -v webhook notes.md; grep 'w.*k' notes.md",
      "rg 'w.*k' notes.md",
      'cat notes.md',
    ];
    const { tracing, records } = recordingOperations();
    await withOperationTracing(tracing, async () => {
      for (const command of commands)
        await runExecCall({ ...testExecDeps(store), shell }, { command, attribution });
    });
    expect(replies.map((reply) => reply.outcome === 'ran' && reply.searchLiteral)).toEqual([
      'all',
      'some',
      'none',
      undefined,
    ]);
    expect(
      records
        .filter((record) => record.name === 'exec.call')
        .map((record) => record.attributes['ok.exec_search_literal']),
    ).toEqual(['all', 'some', 'none', undefined]);
  });

  test('a runner whose reply carries no search literal leaves it off the exec trace', async () => {
    const store = memoryStore({ 'notes.md': '# Notes\n' });
    const { shell } = wired(store, async (request, main) => {
      const reply = await runRemoteShellRequest(request, { main, reads: readsOver(store) });
      if (reply.outcome !== 'ran') return reply;
      const { searchLiteral: _searchLiteral, ...older } = reply;
      return older;
    });
    const { tracing, records } = recordingOperations();
    await withOperationTracing(tracing, () =>
      runExecCall({ ...testExecDeps(store), shell }, { command: 'rg Notes notes.md', attribution }),
    );
    const [call] = records.filter((record) => record.name === 'exec.call');
    expect(call?.attributes).toMatchObject({
      'ok.exec_placement': 'runner',
      'ok.exec_search': 'rg',
    });
    expect(call?.attributes).not.toHaveProperty('ok.exec_search_literal');
  });

  test('an rg on a runner prints the same whether the index narrows its pages, cannot narrow them or names them all', async () => {
    const files = {
      'notes.md': '# Notes\nwebhook here\n',
      'other.md': 'nothing\n',
      'more.md': 'Webhook too\n',
      'long.md': 'a cla\u017fs apart\n',
    };
    const commands = [
      'rg -l webhook',
      'rg -in webhook',
      'rg -c -e zzqq -e Webhook',
      'rg -il class',
      'rg -v webhook -l',
    ];
    const asked: string[][] = [];
    const narrowing = (store: ReturnType<typeof memoryStore>) =>
      readsOver(store, async ({ texts, revision, documentIds }) => {
        asked.push([...texts]);
        const mentioning = await Promise.all(
          store.registry
            .catalogSnapshot()
            .filter((entry) => documentIds.includes(entry.id))
            .map(async (entry) => {
              const mirrored = await store.corpus.readMirroredHead(entry.path);
              const text = mirrored.ok ? mirrored.content.toLowerCase() : '';
              return texts.some((needle) => text.includes(needle.toLowerCase())) ? [entry.id] : [];
            }),
        );
        return { revision, documentIds: mentioning.flat() };
      });
    const incomplete = (store: ReturnType<typeof memoryStore>) =>
      readsOver(store, async ({ revision }) => ({
        revision,
        documentIds: [],
        coverage: 'incomplete' as const,
      }));
    const outputs = [];
    for (const reads of [narrowing, incomplete, readsOver]) {
      const store = memoryStore(files);
      const { shell } = wired(store, (request, main) =>
        runRemoteShellRequest(request, { main, reads: reads(store) }),
      );
      const printed = [];
      for (const command of commands) {
        const result = await runExecCall(
          { ...testExecDeps(store), shell },
          { command, attribution },
        );
        printed.push(result.kind === 'ran' ? result.run.stdout : result.kind);
      }
      outputs.push(printed);
    }
    expect(outputs[0]).toEqual(outputs[2]);
    expect(outputs[1]).toEqual(outputs[2]);
    expect(outputs[2]).toEqual([
      'more.md\nnotes.md\n',
      'more.md:1:Webhook too\nnotes.md:2:webhook here\n',
      'more.md:1\n',
      'long.md\n',
      'long.md\nnotes.md\nother.md\n',
    ]);
    expect(asked).toEqual([['webhoo'], ['webhoo'], ['zzqq', 'Webhook'], ['cla']]);
  });

  test('a runner reporting on the pages a command read reads each page once', async () => {
    const pages = Object.fromEntries(
      Array.from({ length: 5 }, (_, index) => [`p${index}.md`, `# Page ${index}\n`]),
    );
    const store = memoryStore(pages);
    const served = readsOver(store);
    const asked: string[] = [];
    const reads = new Proxy(served, {
      get(target, key) {
        if (key !== 'streamDocumentTexts') return Reflect.get(target, key);
        return (input: Parameters<typeof served.streamDocumentTexts>[0], call: never) => {
          if ('documents' in input)
            asked.push(...input.documents.map((document) => document.documentId));
          return target.streamDocumentTexts(input, call);
        };
      },
    });
    const { shell } = wired(store, (request, main) =>
      runRemoteShellRequest(request, { main, reads }),
    );

    const result = await runExecCall(
      { ...testExecDeps(store), shell, adviseOnRunner: true },
      { command: 'find . -name "*.md" | sort | xargs cat', attribution },
    );

    expect(result).toMatchObject({ kind: 'ran', run: { exitCode: 0 } });
    expect(result.kind === 'ran' && result.report?.enrichedPaths.map((page) => page.title)).toEqual(
      ['Page 0', 'Page 1', 'Page 2', 'Page 3', 'Page 4'],
    );
    expect(asked.sort()).toEqual(
      store.registry
        .catalogSnapshot()
        .map((entry) => entry.id)
        .sort(),
    );
  });

  test('a rewrite on a runner of a page read at a lagging version merges with the edit made since on main', async () => {
    const store = memoryStore({ 'plan.md': 'one\ntwo\n' });
    store.editAfterMirror('plan.md', (text) => text.insert(text.length, 'three from a human\n'));
    const { shell } = wired(store);

    const result = await runExecCall(
      { ...testExecDeps(store), shell, adviseOnRunner: true },
      { command: "sed -i 's/one/ONE/' plan.md", attribution },
    );

    if (result.kind !== 'ran') throw new Error(JSON.stringify(result));
    const [document] = result.run.changes.documents;
    expect(document).toMatchObject({ path: 'plan.md', baseVersion: { epoch: 'e1', seq: 1 } });
    expect(store.applyToHead('plan.md', await store.stagedUpdateOf(document))).toBe(
      'ONE\ntwo\nthree from a human\n',
    );
  });

  test.each([
    ['over the API', 'api-a'],
    ['with exec', 'mcp-a'],
  ])(
    'a runner reads a page that the caller just changed %s at its head, not at the lagging mirror',
    async (_, session) => {
      const store = memoryStore({ 'todo.md': 'first\n' });
      store.editAfterMirror('todo.md', (text) => text.insert(text.length, 'appended\n'));
      store.recordWrite(session, 'todo.md');
      const { shell } = wired(store);
      const result = await runExecCall(
        { ...testExecDeps(store), shell },
        { command: 'cat todo.md', connectionId: 'mcp-a', apiSession: 'api-a', attribution },
      );
      expect(result).toMatchObject({ kind: 'ran', run: { stdout: 'first\nappended\n' } });
    },
  );

  test('a write staged on the runner comes back to main to save', async () => {
    const store = memoryStore({ 'notes.md': '# Notes\n' });
    const { shell } = wired(store);
    const result = await runExecCall(
      { ...testExecDeps(store), shell },
      { command: 'echo added >> notes.md', attribution },
    );
    expect(result).toMatchObject({ kind: 'ran' });
    expect(result.kind === 'ran' && result.run.changes.documents.map((doc) => doc.path)).toEqual([
      'notes.md',
    ]);
  });

  test.each([
    ['binary bytes to a file name', "printf '\\x89PNG\\x00\\x01' > logo.png", ['logo.png'], []],
    ['text to a file name', "printf 'all:\\n' > rules.bin", ['rules.bin'], []],
    ['text to a text page name', "printf 'all:\\n' > Makefile", [], ['Makefile']],
  ])(
    'an exec writing %s lands the same on main and on a runner',
    async (_, command, files, pages) => {
      const landed = await Promise.all(
        [false, true].map(async (remote) => {
          const base = memoryStore({ 'notes.md': '# Notes\n' });
          const store = { ...base, storesFiles: storedFilesOf(base) };
          const stored: string[] = [];
          const deps = testExecDeps(store);
          const result = await runExecCall(
            {
              ...deps,
              commit: {
                ...deps.commit,
                storeFile: async (file) => {
                  stored.push(file.path);
                  return 'created';
                },
              },
              ...(remote ? { shell: wired(store).shell } : {}),
            },
            { command, attribution },
          );
          expect(result).toMatchObject({ kind: 'ran', run: { exitCode: 0 } });
          return {
            files: stored,
            pages: result.kind === 'ran' ? result.run.changes.documents.map((doc) => doc.path) : [],
          };
        }),
      );
      expect(landed).toEqual([
        { files, pages },
        { files, pages },
      ]);
    },
  );

  test.each([
    [
      'printf escapes of bytes that are not UTF-8',
      "printf '\\x89PNG\\x00\\x01' > logo.png",
      { 'logo.png': '89504e470001' },
    ],
    [
      'printf %b escapes of bytes that are not UTF-8',
      "printf '%b' 'a\\x89\\0303' > logo.png",
      { 'logo.png': '6189c3' },
    ],
    [
      'printf escapes mixed with Unicode text',
      "printf 'é\\xff%s' 'ü' > logo.png",
      { 'logo.png': 'c3a9ffc3bc' },
    ],
    [
      'echo -e escapes of bytes that are not UTF-8',
      "echo -ne '\\x89PNG' > logo.png",
      { 'logo.png': '89504e47' },
    ],
    [
      'printf escapes of a UTF-8 byte order mark',
      "printf '\\357\\273\\277A' > logo.png",
      { 'logo.png': 'efbbbf41' },
    ],
    ['printf with literal Unicode', "printf 'café\\n' > a.md", { 'a.md': '636166c3a90a' }],
    ['printf escapes of valid UTF-8', "printf '\\xc3\\xa9' > a.md", { 'a.md': 'c3a9' }],
    [
      'printf %s of a Unicode variable',
      "x='café'; printf '%s' \"$x\" > a.md",
      { 'a.md': '636166c3a9' },
    ],
  ])(
    'an exec writing %s stores the bytes bash would, on main and on a runner',
    async (_, command, expected) => {
      const landed = await Promise.all(
        [false, true].map(async (remote) => {
          const base = memoryStore({ 'notes.md': '# Notes\n' });
          const store = { ...base, storesFiles: storedFilesOf(base) };
          const written: Record<string, string> = {};
          const deps = testExecDeps(store);
          const result = await runExecCall(
            {
              ...deps,
              commit: {
                ...deps.commit,
                storeFile: async (file) => {
                  written[file.path] = Buffer.from(file.bytes).toString('hex');
                  return 'created';
                },
              },
              ...(remote ? { shell: wired(store).shell } : {}),
            },
            { command, attribution },
          );
          expect(result).toMatchObject({ kind: 'ran', run: { exitCode: 0 } });
          for (const doc of result.kind === 'ran' ? result.run.changes.documents : []) {
            written[doc.path] = Buffer.from(doc.text, 'utf8').toString('hex');
          }
          return written;
        }),
      );
      expect(landed).toEqual([expected, expected]);
    },
  );

  test.each([
    ['echo -e', "echo -e $'\\udc89'"],
    ['printf -v', "printf -v v $'\\udc89'; printf '%s\\n' \"$v\""],
  ])(
    'an exec printing a lone surrogate through %s keeps it as text, on main and on a runner',
    async (_, command) => {
      const stdouts = await Promise.all(
        [false, true].map(async (remote) => {
          const store = memoryStore({ 'notes.md': '# Notes\n' });
          const result = await runExecCall(
            { ...testExecDeps(store), ...(remote ? { shell: wired(store).shell } : {}) },
            { command, attribution },
          );
          return result.kind === 'ran' ? result.run.stdout : result.kind;
        }),
      );
      expect(stdouts).toEqual(['\udc89\n', '\udc89\n']);
    },
  );

  test('a write growing a page past the page line is refused on a runner as on main', async () => {
    const refusals = await Promise.all(
      [false, true].map(async (remote) => {
        const store = { ...memoryStore({ 'notes.md': '# Notes\n' }), pageGrowthLimit: 64 };
        const result = await runExecCall(
          { ...testExecDeps(store), ...(remote ? { shell: wired(store).shell } : {}) },
          { command: `printf '%s' '${'x'.repeat(100)}' >> notes.md`, attribution },
        );
        return result.kind === 'refused' ? result.run.refusal?.code : result.kind;
      }),
    );
    expect(refusals).toEqual(['document-too-large', 'document-too-large']);
  });

  test('the request carries the base and the connection’s seen versions, and main remembers what the runner read', async () => {
    const store = memoryStore({ 'notes.md': '# Notes\n' });
    const deps = testExecDeps(store);
    const { shell, requests } = wired(store);
    await runExecCall(
      { ...deps, shell },
      {
        command: 'cat notes.md',
        attribution: { ...attribution, onBehalfOf: 'reader' },
        connectionId: 'conn-1',
        rerun: true,
      },
    );
    expect(requests[0]).toMatchObject({
      protocol: REMOTE_SHELL_PROTOCOL,
      command: 'cat notes.md',
      connectionId: 'conn-1',
      tree: null,
    });
    expect(
      deps.views.forMember('reader').lastSeen('conn-1', storedDocumentPath('notes.md')),
    ).toBeDefined();
  });

  test('main sends the version of its file tree, not the file list, and lists nothing when the replica serves the tree', async () => {
    const files = { 'notes.md': '# Notes\nsee [[other]]\n', 'other.md': 'other\n' };
    const store = memoryStore(files, ['archive']);
    const copy = memoryStore(files, ['archive']);
    const deps = testExecDeps(store);
    const { shell, requests } = wired(
      store,
      (request, main) =>
        runRemoteShellRequest(request, { main, reads: readsOver(copy), replica: replicaOf(copy) }),
      AT_VERSION,
    );
    const before = { ...store.calls };
    const result = await runExecCall(
      { ...deps, shell },
      { command: 'ls -l && cat *.md', attribution, connectionId: 'conn-1' },
    );
    expect(result).toMatchObject({ kind: 'ran', run: { exitCode: 0 } });
    expect(result.kind === 'ran' && result.run.stdout).toContain('notes.md');
    expect(requests[0]).toMatchObject({ tree: { version: { feedId: 'feed-1', pos: 7 } } });
    expect(Object.keys(requests[0] ?? {})).not.toContain('catalog');
    expect(store.calls.catalogSnapshot - before.catalogSnapshot).toBe(0);
    expect(store.calls.folderGraph - before.folderGraph).toBe(0);
    expect(store.calls.statStoredHeads - before.statStoredHeads).toBe(0);
    expect(copy.calls.statStoredHeads).toBeGreaterThan(0);
  });

  const unread = {
    tree: async () => {
      throw new Error('the runner should list nothing on main');
    },
    stats: async () => {
      throw new Error('the runner should date nothing on main');
    },
  };
  const NO_READS = readsOver(memoryStore({}));

  function stopTheClock() {
    vi.useFakeTimers({ toFake: ['Date'] });
    onTestFinished(() => {
      vi.useRealTimers();
    });
  }

  test.each([
    ['cat notes.md | head -1', '# Notes\n'],
    ['sed -n 2p notes.md other.md', 'see [[other]]\n'],
    ['cat notes.md deep/page.md | wc -l', '3\n'],
    ['grep -c other notes.md', '1\n'],
  ])(
    'main sends the pages that `%s` names, and the runner reads and dates none itself',
    async (command, stdout) => {
      stopTheClock();
      const files = {
        'notes.md': '# Notes\nsee [[other]]\n',
        'other.md': 'other\n',
        'deep/page.md': 'deep\n',
      };
      const store = memoryStore(files, ['deep']);
      const { shell } = wired(
        store,
        (request, main) =>
          runRemoteShellRequest(request, {
            main: { ...main, ...unread },
            reads: NO_READS,
            replica: { ...lagging, tree: replicaOf(store).tree },
          }),
        AT_VERSION,
      );
      expect(
        await runExecCall({ ...testExecDeps(store), shell }, { command, attribution }),
      ).toMatchObject({ kind: 'ran', run: { stdout, exitCode: 0 } });
    },
  );

  test('a page the command names is read again once a second has passed, so a command that waits sees an edit', async () => {
    const store = memoryStore({ 'status.md': 'waiting\n', 'later.md': 'later\n' });
    let clock = 0;
    const { shell } = wired(store, async (request, main) => {
      const answer = runRemoteShellRequest(request, {
        main: {
          ...main,
          stats: (names) => {
            clock += 1_000;
            return main.stats(names);
          },
        },
        reads: readsOver(store),
        now: () => clock,
      });
      store.editAfterMirror('status.md', (text) => {
        text.delete(0, text.length);
        text.insert(0, 'DONE\n');
      });
      store.catchUpMirror('status.md');
      return answer;
    });
    expect(
      await runExecCall(
        { ...testExecDeps(store), shell },
        {
          command: 'cat status.md; for f in lat*; do [ -s $f ]; done; cat status.md',
          attribution,
        },
      ),
    ).toMatchObject({ kind: 'ran', run: { stdout: 'waiting\nDONE\n' } });
  });

  test.each(['nothing to do here\n', 'nothing to do here – yet\n'])(
    'a named page that a search finds nothing in counts as unread, so a command cannot replace it unseen: %j',
    async (notes) => {
      stopTheClock();
      const files = { 'plan.md': 'TODO write\n', 'notes.md': notes };
      const store = memoryStore(files);
      const { shell } = wired(store);
      const exec = (command: string) =>
        runExecCall(
          { ...testExecDeps(store), shell },
          { command, attribution, connectionId: 'conn-1', refuseUnreadOverwrites: true },
        );
      expect(await exec('grep -n TODO plan.md notes.md')).toMatchObject({
        kind: 'ran',
        run: { stdout: 'plan.md:1:TODO write\n', reads: [{ path: 'plan.md' }] },
      });
      expect(
        await exec("grep -q '## Status' notes.md || printf '## Status\\n' > notes.md"),
      ).toMatchObject({ kind: 'refused', run: { refusal: { code: 'overwrite-unread' } } });
    },
  );

  test('main sends the text of a small page named after one that is too large to send', async () => {
    const store = memoryStore({ 'log.md': 'x'.repeat(200 * 1024), 'today.md': 'today\n' });
    const { shell, requests } = wired(store);
    await runExecCall(
      { ...testExecDeps(store), shell },
      { command: 'cat today.md >> log.md', attribution },
    );
    expect(requests[0]?.pages?.map(({ path, text }) => [path, text?.content])).toEqual([
      ['log.md', undefined],
      ['today.md', 'today\n'],
    ]);
  });

  test('a page the agent just grew past the limit is not sent, though the mirror still holds its small text', async () => {
    const store = memoryStore({ 'log.md': 'small\n', 'today.md': 'today\n' });
    const { shell, requests } = wired(store);
    store.editAfterMirror('log.md', (text) => text.insert(0, 'x'.repeat(200 * 1024)));
    store.recordWrite('conn-1', 'log.md');
    await runExecCall(
      { ...testExecDeps(store), shell },
      { command: 'tail -1 log.md today.md', attribution, connectionId: 'conn-1' },
    );
    expect(requests[0]?.pages?.map(({ path, text }) => [path, text?.content])).toEqual([
      ['log.md', undefined],
      ['today.md', 'today\n'],
    ]);
  });

  test('the runner reads a page itself when another page has taken its path since main sent it', async () => {
    stopTheClock();
    const sent = memoryStore({ 'notes.md': 'the page that was here\n' });
    const here = memoryStore({ 'notes.md': 'the page that is here now\n' });
    const catalogSnapshot = () =>
      here.registry.catalogSnapshot().map((entry) => ({ ...entry, id: parseDocId('moved-here') }));
    const since = { ...here, registry: { ...here.registry, catalogSnapshot } };
    const { shell } = wired(
      sent,
      (request, main) =>
        runRemoteShellRequest(request, {
          main,
          reads: readsOver(since),
          replica: replicaOf(since),
        }),
      AT_VERSION,
    );
    expect(
      await runExecCall({ ...testExecDeps(sent), shell }, { command: 'cat notes.md', attribution }),
    ).toMatchObject({ kind: 'ran', run: { stdout: 'the page that is here now\n' } });
  });

  test('main sends no text for a page when another page has its path while main reads it', async () => {
    const store = memoryStore({ 'notes.md': '# Notes\n' });
    const { shell, requests } = wired(store);
    const readMirroredHead = async () => ({
      ok: true as const,
      content: 'another page\n',
      version: { epoch: 'of another page', seq: 1 },
    });
    await runExecCall(
      {
        ...testExecDeps({ ...store, corpus: { ...store.corpus, readMirroredHead } }),
        shell,
      },
      { command: 'cat notes.md', attribution },
    );
    expect(requests[0]?.pages).toEqual([
      { id: 'notes.md', path: 'notes.md', stat: expect.anything() },
    ]);
  });

  test('the second a page stays fresh runs while the runner waits for the file list', async () => {
    const store = memoryStore({ 'status.md': 'waiting\n' });
    let clock = 0;
    const replica: RemoteShellReplica = {
      ...replicaOf(store),
      async tree(at) {
        clock += 1_000;
        store.editAfterMirror('status.md', (text) => {
          text.delete(0, text.length);
          text.insert(0, 'DONE\n');
        });
        store.catchUpMirror('status.md');
        return replicaOf(store).tree(at);
      },
    };
    const { shell } = wired(
      store,
      (request, main) =>
        runRemoteShellRequest(request, {
          main,
          reads: readsOver(store),
          replica,
          now: () => clock,
        }),
      AT_VERSION,
    );
    expect(
      await runExecCall(
        { ...testExecDeps(store), shell },
        { command: 'cat status.md', attribution },
      ),
    ).toMatchObject({ kind: 'ran', run: { stdout: 'DONE\n' } });
  });

  test('a command runs although main could not read the page it names', async () => {
    const store = memoryStore({ 'notes.md': '# Notes\n' });
    const { shell, requests } = wired(store);
    const corpus = {
      ...store.corpus,
      statStoredHeads: vi
        .fn(store.corpus.statStoredHeads)
        .mockRejectedValueOnce(new Error('damaged')),
    };
    expect(
      await runExecCall(
        { ...testExecDeps({ ...store, corpus }), shell },
        { command: 'false && cat notes.md || echo done', attribution },
      ),
    ).toMatchObject({ kind: 'ran', run: { stdout: 'done\n' } });
    expect(requests[0]?.pages).toEqual([]);
  });

  test('a search that matches a Greek capital inside a longer word counts the page as read', async () => {
    stopTheClock();
    const store = memoryStore({ 'notes.md': 'ΑΒΣΔ\n' });
    const { shell } = wired(store);
    expect(
      await runExecCall(
        { ...testExecDeps(store), shell },
        { command: "grep -F 'ΑΒΣ' notes.md", attribution },
      ),
    ).toMatchObject({ kind: 'ran', run: { stdout: 'ΑΒΣΔ\n', reads: [{ path: 'notes.md' }] } });
  });

  test('main sends the page a heredoc writes to, whatever the words in its body', async () => {
    const store = memoryStore({ 'notes.md': '# Notes\n', 'other.md': 'other\n' });
    const { shell, requests } = wired(store);
    const words = Array.from({ length: 2_000 }, (_, index) => `word${index}`).join(' ');
    await runExecCall(
      { ...testExecDeps(store), shell },
      { command: `cat >> notes.md <<'EOF'\n- ${words}\nEOF`, attribution },
    );
    expect(requests[0]?.pages).toEqual([
      expect.objectContaining({
        path: 'notes.md',
        text: expect.objectContaining({ content: '# Notes\n' }),
      }),
    ]);
  });

  test.each<[string, (store: ReturnType<typeof memoryStore>) => RemoteShellReplica]>([
    ['the read copy', replicaOf],
    ['the brain, while the read copy is behind', () => lagging],
  ])(
    'a size from %s is that of the page listed, not of one put at its path since',
    async (_from, replicaFor) => {
      const store = memoryStore({ 'plan.md': '# Plan\n', 'draft.md': '# A longer draft\n' });
      const { statStoredHeads } = store.corpus;
      store.corpus.statStoredHeads = (...asked) => {
        store.move('plan.md', 'archive/plan.md');
        store.move('draft.md', 'plan.md');
        return statStoredHeads(...asked);
      };
      const { shell } = wired(
        store,
        (request, main) =>
          runRemoteShellRequest(request, {
            main,
            reads: readsOver(store),
            replica: replicaFor(store),
          }),
        AT_VERSION,
      );

      const result = await runExecCall(
        { ...testExecDeps(store), shell },
        { command: 'stat -c %s pl*.md', attribution },
      );

      expect(result).toMatchObject({ kind: 'ran', run: { stdout: '7\n' } });
    },
  );

  test('only the pages a read copy has no size for get it from the brain', async () => {
    const store = memoryStore({ 'notes.md': 'webhook\n', 'z-new.md': 'new\n' });
    const { statStoredHeads } = store.corpus;
    const askedOnMain: string[] = [];
    store.corpus.statStoredHeads = (names, documentIds) => {
      askedOnMain.push(...names);
      return statStoredHeads(names, documentIds);
    };
    const replica: RemoteShellReplica = {
      ...replicaOf(memoryStore({ 'notes.md': 'webhook\n' })),
      tree: replicaOf(store).tree,
    };
    const { shell } = wired(
      store,
      (request, main) => runRemoteShellRequest(request, { main, reads: readsOver(store), replica }),
      AT_VERSION,
    );

    const result = await runExecCall(
      { ...testExecDeps(store), shell },
      { command: 'stat -c "%s %n" *.md', attribution },
    );

    expect(result).toMatchObject({ kind: 'ran', run: { stdout: '8 notes.md\n4 z-new.md\n' } });
    expect(askedOnMain).toEqual(['z-new.md']);
  });

  test('a grep for pages without a word reports a page deleted since the listing', async () => {
    const store = memoryStore({ 'gone.md': 'webhook\n', 'kept.md': 'nothing\n' });
    const replica: RemoteShellReplica = {
      ...replicaOf(store),
      async tree() {
        const listed = await replicaOf(store).tree(await AT_VERSION());
        store.remove('gone.md');
        return listed;
      },
    };
    const reads = readsOver(store, async ({ revision }) => ({ revision, documentIds: [] }));
    const { shell } = wired(
      store,
      (request, main) => runRemoteShellRequest(request, { main, reads, replica }),
      AT_VERSION,
    );

    const result = await runExecCall(
      { ...testExecDeps(store), shell },
      { command: 'grep -L webhook *.md', attribution },
    );

    expect(result).toMatchObject({
      kind: 'ran',
      run: { stdout: 'kept.md\n', stderr: 'grep: gone.md: No such file or directory\n' },
    });
  });

  test('a move on the runner scans the replica, not main, for pages that mention the moved file', async () => {
    const files = { 'notes.md': '# Notes\n![chart](image.png)\n' };
    const assets = { assets: { 'image.png': { byteLength: 4, bytes: Uint8Array.of(1, 2, 3, 4) } } };
    const store = memoryStore(files, [], assets);
    const copy = memoryStore(files, [], assets);
    const { shell } = wired(
      store,
      (request, main) =>
        runRemoteShellRequest(request, { main, reads: readsOver(copy), replica: replicaOf(copy) }),
      AT_VERSION,
    );
    const before = store.calls.mentionReads;
    const result = await runExecCall(
      { ...testExecDeps(store), shell },
      { command: 'mv image.png moved.png', attribution },
    );
    expect(result).toMatchObject({ kind: 'ran', run: { exitCode: 0 } });
    expect(copy.calls.mentionReads).toBeGreaterThan(0);
    expect(store.calls.mentionReads - before).toBe(0);
  });

  test('a replica that cannot reach the version leaves main to answer the file list, stats and mention scans', async () => {
    const files = { 'notes.md': '# Notes\n![chart](image.png)\n', 'other.md': 'other\n' };
    const store = memoryStore(files, [], {
      assets: { 'image.png': { byteLength: 4, bytes: Uint8Array.of(1, 2, 3, 4) } },
    });
    const { shell } = wired(
      store,
      (request, main) =>
        runRemoteShellRequest(request, { main, reads: readsOver(store), replica: lagging }),
      AT_VERSION,
    );
    const before = { ...store.calls };
    const listed = await runExecCall(
      { ...testExecDeps(store), shell },
      { command: 'ls -l', attribution },
    );
    expect(listed.kind === 'ran' && listed.run.stdout).toContain('other.md');
    const moved = await runExecCall(
      { ...testExecDeps(store), shell },
      { command: 'mv image.png moved.png', attribution },
    );
    expect(moved).toMatchObject({ kind: 'ran', run: { exitCode: 0 } });
    expect(store.calls.catalogSnapshot).toBeGreaterThan(before.catalogSnapshot);
    expect(store.calls.statStoredHeads).toBeGreaterThan(before.statStoredHeads);
    expect(store.calls.mentionReads).toBeGreaterThan(before.mentionReads);
  });

  test.each(
    (
      [
        ['finds it in a search', 'grep -l webhook *.md', 'just-made.md\nnotes.md\n'],
        ['shows its date', 'stat just-made.md | grep Modify', 'Modify: 2026-01-02T00:00:00.000Z\n'],
        ['carries its links along with a moved file', 'mv image.png moved.png', ''],
      ] as const
    ).flatMap(([what, command, stdout]) => [
      [what, 'that catches up later', command, stdout] as const,
      [what, 'that stays behind', command, stdout] as const,
      [what, 'that knows it by an older name', command, stdout] as const,
    ]),
  )(
    'a command %s when only main, not a replica %s, lists the page',
    async (_, replicaIs, command, stdout) => {
      const files = {
        'notes.md': 'webhook\n',
        'just-made.md': {
          content: 'webhook ![chart](image.png) is new\n',
          modifiedAt: Date.UTC(2026, 0, 2),
        },
      };
      const assets = {
        assets: { 'image.png': { byteLength: 4, bytes: Uint8Array.of(1, 2, 3, 4) } },
      };
      const store = memoryStore(files, [], assets);
      const behind = memoryStore({ 'notes.md': files['notes.md'] }, [], assets);
      const reads = readsOver(store, async ({ revision }) => ({
        revision,
        documentIds: behind.registry.catalogSnapshot().map((entry) => entry.id),
      }));
      const caughtUp = replicaOf(behind);
      const older = { id: parseDocId('just-made.md'), path: storedDocumentPath('older-name.md') };
      const listed = async () => {
        const tree = await caughtUp.tree(await AT_VERSION());
        return tree && replicaIs === 'that knows it by an older name'
          ? { ...tree, catalog: [...tree.catalog, older] }
          : tree;
      };
      const replica =
        replicaIs === 'that stays behind'
          ? lagging
          : { ...caughtUp, tree: vi.fn(listed).mockResolvedValueOnce(undefined) };
      const replies: RemoteShellReply[] = [];
      const { shell } = wired(
        store,
        async (request, main) => {
          const reply = await runRemoteShellRequest(request, { main, reads, replica });
          replies.push(reply);
          return reply;
        },
        AT_VERSION,
      );

      const result = await runExecCall({ ...testExecDeps(store), shell }, { command, attribution });

      expect(result).toMatchObject({ kind: 'ran', run: { stdout, exitCode: 0 } });
      const [reply] = replies;
      expect(
        reply?.outcome === 'ran' ? reply.run.changes?.documents.map(({ path }) => path) : undefined,
      ).toEqual(command.startsWith('mv') ? ['just-made.md'] : []);
    },
  );

  test('once a late replica has caught up, a search reads only the matches and the page it still lacks', async () => {
    const pages = Object.fromEntries(
      Array.from({ length: 40 }, (_, index) => [
        `p${index}.md`,
        index === 7 ? 'webhook\n' : 'no\n',
      ]),
    );
    const store = memoryStore({ ...pages, 'just-made.md': 'webhook too\n' });
    const behind = memoryStore(pages);
    const served = readsOver(store, async ({ revision }) => ({ revision, documentIds: ['p7.md'] }));
    const asked: string[] = [];
    const reads: typeof served = {
      ...served,
      streamDocumentTexts: (input, call) => {
        if ('documents' in input) asked.push(...input.documents.map((page) => page.documentId));
        return served.streamDocumentTexts(input, call);
      },
    };
    const caughtUp = replicaOf(behind);
    const tree = vi.fn(caughtUp.tree).mockResolvedValueOnce(undefined);
    const { shell } = wired(
      store,
      (request, main) =>
        runRemoteShellRequest(request, { main, reads, replica: { ...caughtUp, tree } }),
      AT_VERSION,
    );

    const result = await runExecCall(
      { ...testExecDeps(store), shell },
      { command: 'grep -l webhook *.md', attribution },
    );

    expect(result).toMatchObject({ kind: 'ran', run: { stdout: 'just-made.md\np7.md\n' } });
    expect(new Set(asked)).toEqual(new Set(['just-made.md', 'p7.md']));
  });

  test('a busy runner answers brain-busy with nothing applied', async () => {
    const store = memoryStore({ 'notes.md': '# Notes\n' });
    const { shell } = wired(store, async (request) => ({
      protocol: REMOTE_SHELL_PROTOCOL,
      invocationId: request.invocationId,
      outcome: 'busy',
    }));
    const result = await runExecCall(
      { ...testExecDeps(store), shell },
      { command: 'echo x > notes.md', attribution },
    );
    expect(result).toMatchObject({ kind: 'busy', error: { code: 'brain-busy' } });
    expect(result.kind === 'busy' && result.error.message).toMatch(
      /^Not run: .*Nothing was applied\. Retry after 10 seconds\.$/,
    );
  });

  test('a read replica that could not answer is busy in brain terms, naming no internals', async () => {
    const store = memoryStore({ 'notes.md': '# Notes\n' });
    const { shell } = wired(store, async (request) => ({
      protocol: REMOTE_SHELL_PROTOCOL,
      invocationId: request.invocationId,
      outcome: 'busy',
      reason: 'read-service',
    }));
    const result = await runExecCall(
      { ...testExecDeps(store), shell },
      { command: 'echo x > notes.md', attribution },
    );
    expect(result).toMatchObject({ kind: 'busy', error: { code: 'brain-busy' } });
    const message = result.kind === 'busy' ? result.error.message : '';
    expect(message).toBe(
      'Not run: this brain could not read its files just now. Nothing was applied. Retry after 10 seconds.',
    );
  });

  test('a runner whose call fails before answering, such as a reset or a dropped call, answers busy with nothing applied', async () => {
    const store = memoryStore({ 'notes.md': '# Notes\n' });
    const { shell } = wired(store, async () => {
      throw new Error('Durable Object reset because its code was updated.');
    });
    const result = await runExecCall(
      { ...testExecDeps(store), shell },
      { command: 'echo x > notes.md', attribution },
    );
    expect(result).toMatchObject({
      kind: 'busy',
      error: {
        code: 'brain-busy',
        retryable: true,
        message:
          'Not saved: this exec stopped before it returned a result. Nothing was applied. Retry after 10 seconds. If it fails again, narrow the command to fewer files or a smaller search.',
      },
    });
    expect(await store.ledger.readStoredHead('notes.md')).toMatchObject({ content: '# Notes\n' });
  });

  const acrossRpc = (error: unknown): never => {
    throw new Error(error instanceof Error ? error.message : String(error));
  };

  const MAIN_CHECKS = 2;
  const deniedAfter = (allowed: number, denial: Error) => {
    let asked = 0;
    return execAccess({
      async require() {
        asked += 1;
        if (asked > allowed) throw denial;
        return { assertCurrent() {} };
      },
    });
  };

  test('a grant main refuses while the runner calls back reaches the agent as that refusal, not busy', async () => {
    const store = memoryStore({ 'notes.md': '# Notes\n' });
    const denial = new BrainActionDeniedError('permission');
    const { shell } = wired(store, async (request, main) => {
      await main.tree().catch(acrossRpc);
      return runRemoteShellRequest(request, { main, reads: readsOver(store) });
    });
    await expect(
      runExecCall(
        { ...testExecDeps(store), shell },
        {
          command: 'cat notes.md',
          attribution,
          actionAccess: deniedAfter(MAIN_CHECKS, denial),
        },
      ),
    ).rejects.toBe(denial);
  });

  test.each([
    ['before the command', 0],
    ['while it waited for a runner', 1],
  ])(
    'a command by someone whose access was removed %s reaches no runner and reads no page',
    async (_when, checks) => {
      const store = memoryStore({ 'notes.md': '# Notes\n' });
      const denial = new BrainActionDeniedError('permission');
      const { shell, requests } = wired(store);
      await expect(
        runExecCall(
          { ...testExecDeps(store), shell },
          { command: 'cat notes.md', attribution, actionAccess: deniedAfter(checks, denial) },
        ),
      ).rejects.toBe(denial);
      expect(requests).toEqual([]);
      expect(store.counts).toEqual({ mirrorReads: 0, headReads: 0, replays: 0 });
    },
  );

  test('a grant main refuses to the read replica for a runner command reaches the agent as that refusal, not busy', async () => {
    const store = memoryStore({ 'notes.md': '# Notes\n' });
    const denial = new BrainActionDeniedError('permission');
    const { shell } = wired(store, async (request, main, context) => {
      await (await context.actionAccess?.requireView())?.assertCurrent();
      return runRemoteShellRequest(request, { main, reads: readsOver(store) });
    });
    await expect(
      runExecCall(
        { ...testExecDeps(store), shell },
        { command: 'cat notes.md', attribution, actionAccess: deniedAfter(MAIN_CHECKS, denial) },
      ),
    ).rejects.toBe(denial);
  });

  test('a grant main refuses to the replica, relayed back to main as a plain error, reaches the agent as that refusal', async () => {
    const store = memoryStore({ 'notes.md': '# Notes\n' });
    const denial = new BrainActionDeniedError('permission');
    const { shell } = wired(store, async (request, main, context) => {
      await context.actionAccess?.requireView().catch(acrossRpc);
      return runRemoteShellRequest(request, { main, reads: readsOver(store) });
    });
    await expect(
      runExecCall(
        { ...testExecDeps(store), shell },
        { command: 'cat notes.md', attribution, actionAccess: deniedAfter(MAIN_CHECKS, denial) },
      ),
    ).rejects.toBe(denial);
  });

  test('a grant main refuses on a stats fallback the runner absorbed as a read failure reaches the agent as that read failure', async () => {
    const store = memoryStore({ 'notes.md': '# Notes\n', 'other.md': 'other\n' });
    const denial = new BrainActionDeniedError('permission');
    const { shell } = wired(store, (request, main) =>
      runRemoteShellRequest(request, { main, reads: readsOver(store), replica: lagging }),
    );
    await expect(
      runExecCall(
        { ...testExecDeps(store), shell },
        { command: 'ls -l', attribution, actionAccess: deniedAfter(MAIN_CHECKS + 1, denial) },
      ),
    ).resolves.toMatchObject({ kind: 'refused', run: { refusal: { code: 'read-failed' } } });
  });

  test('an authorization failure that is not a denial is not recorded as one', async () => {
    const store = memoryStore({ 'notes.md': '# Notes\n' });
    const outage = new Error('The authorization service did not answer.');
    const { shell } = wired(store, async (request, main, context) => {
      await context.actionAccess?.requireView().catch(acrossRpc);
      return runRemoteShellRequest(request, { main, reads: readsOver(store) });
    });
    expect(
      await runExecCall(
        { ...testExecDeps(store), shell },
        { command: 'cat notes.md', attribution, actionAccess: deniedAfter(MAIN_CHECKS, outage) },
      ),
    ).toMatchObject({ kind: 'busy', error: { code: 'brain-busy' } });
  });

  test('a refusal the runner absorbed does not replace an unrelated failure that ended the call', async () => {
    const store = memoryStore({ 'notes.md': '# Notes\n' });
    const denial = new BrainActionDeniedError('permission');
    const { shell } = wired(store, async (_request, main) => {
      await main.tree().catch(() => undefined);
      throw new Error('Durable Object reset because its code was updated.');
    });
    expect(
      await runExecCall(
        { ...testExecDeps(store), shell },
        { command: 'cat notes.md', attribution, actionAccess: deniedAfter(MAIN_CHECKS, denial) },
      ),
    ).toMatchObject({ kind: 'busy', error: { code: 'brain-busy' } });
  });

  test('an asset main refuses as outside the catalog reaches the agent as that refusal, not busy', async () => {
    const store = memoryStore({ 'notes.md': '# Notes\n' });
    const { shell } = wired(store, async (request, main) => {
      await main.asset('not-in-catalog').catch(acrossRpc);
      return runRemoteShellRequest(request, { main, reads: readsOver(store) });
    });
    await expect(
      runExecCall({ ...testExecDeps(store), shell }, { command: 'cat notes.md', attribution }),
    ).rejects.toMatchObject({ name: 'AssetNotInCatalogError', code: 'FORBIDDEN' });
  });

  test('a call cancelled while the runner works is not answered busy', async () => {
    const store = memoryStore({ 'notes.md': '# Notes\n' });
    const cancel = new AbortController();
    const { shell } = wired(store, async () => {
      cancel.abort(new Error('The agent cancelled the call.'));
      throw new Error('The runner call was cancelled.');
    });
    await expect(
      runExecCall(
        { ...testExecDeps(store), shell },
        { command: 'echo x > notes.md', attribution, signal: cancel.signal },
      ),
    ).rejects.toThrow('The runner call was cancelled.');
    expect(await store.ledger.readStoredHead('notes.md')).toMatchObject({ content: '# Notes\n' });
  });

  test('a reply for another protocol or invocation answers busy rather than applying it', async () => {
    const store = memoryStore({ 'notes.md': '# Notes\n' });
    const { shell } = wired(store, async (request, main) => ({
      ...(await runRemoteShellRequest(
        { ...request, command: 'echo x > notes.md' },
        { main, reads: readsOver(store) },
      )),
      protocol: REMOTE_SHELL_PROTOCOL + 1,
    }));
    const result = await runExecCall(
      { ...testExecDeps(store), shell },
      { command: 'echo x > notes.md', attribution },
    );
    expect(result).toMatchObject({ kind: 'busy', error: { retryable: true } });
    expect(result.kind === 'busy' && result.error.message).toMatch(/Nothing was applied/);
    expect(await store.ledger.readStoredHead('notes.md')).toMatchObject({ content: '# Notes\n' });
  });

  test('a runner reply carries the pre-upgrade advisory spellings while the receipt main builds carries the published ones', async () => {
    const store = memoryStore({ 'notes.md': '# Notes\n' });
    const command = "printf '\\nSee [gone](gone.md).\\n' >> notes.md";
    const replies: RemoteShellReply[] = [];
    const { shell, requests } = wired(store, async (request, main) => {
      const reply = await runRemoteShellRequest(request, { main, reads: readsOver(store) });
      replies.push(structuredClone(reply));
      return reply;
    });

    const deps = testExecDeps(store);
    const result = await runExecCall(
      {
        ...deps,
        shell,
        adviseOnRunner: true,
        commit: {
          ...deps.commit,
          persistence: {
            ...deps.commit.persistence,
            commitStagedWrites: async () => ({
              kind: 'committed',
              committed: [
                { documentName: storedDocumentPath('notes.md'), version: { epoch: 'e1', seq: 2 } },
              ],
              unsettled: [],
            }),
          },
        },
      },
      { command, attribution },
    );

    expect(requests[0]?.protocol).toBe(4);
    expect(replies[0]).toMatchObject({
      protocol: 4,
      outcome: 'ran',
      report: {
        writes: [
          {
            path: 'notes.md',
            advisories: {
              brokenLinks: [expect.objectContaining({ href: 'gone.md', reason: 'no-such-doc' })],
            },
          },
        ],
      },
    });
    if (result.kind !== 'ran') throw new Error(JSON.stringify(result));
    const [document] = result.run.changes.documents;
    expect(store.applyToHead('notes.md', await store.stagedUpdateOf(document))).toBe(
      '# Notes\n\nSee [gone](gone.md).\n',
    );
    expect(result.report?.advisories).toEqual([
      {
        path: 'notes.md',
        warnings: [],
        brokenLinks: [expect.objectContaining({ href: 'gone.md', reason: 'no_such_document' })],
      },
    ]);
  });

  test('sniffing an asset whose type can hold text fetches only its head from main', async () => {
    const store = memoryStore({}, [], {
      assets: {
        'blob.json': { byteLength: 256, bytes: Uint8Array.from({ length: 256 }, (_, i) => i) },
      },
    });
    const heads: number[] = [];
    const { shell } = wired(store, (request, main) =>
      runRemoteShellRequest(request, {
        main: {
          ...main,
          assetHead: (leaf, length) => {
            heads.push(length);
            return main.assetHead(leaf, length);
          },
        },
        reads: readsOver(store),
      }),
    );
    const result = await runExecCall(
      { ...testExecDeps(store), shell },
      { command: 'cat blob.json', attribution },
    );
    expect(result).toMatchObject({ kind: 'ran' });
    expect(heads.length).toBeGreaterThan(0);
    expect(store.calls.assetReads).toBe(0);
  });

  test('a runner that does not answer by its deadline is answered busy, and its late write is never saved', async () => {
    const store = memoryStore({ 'notes.md': '# Notes\n' });
    let late: Promise<unknown> = Promise.resolve();
    const shell = createRemoteShell(
      {
        send(request, main) {
          late = runRemoteShellRequest(
            { ...request, deadlineAt: Date.now() + 10_000 },
            { main, reads: readsOver(store) },
          ).then((reply) => new Promise((resolve) => setTimeout(() => resolve(reply), 150)));
          return late as Promise<RemoteShellReply>;
        },
      },
      { deadlineMs: 20, replyGraceMs: 20 },
    );
    const result = await runExecCall(
      { ...testExecDeps(store), shell },
      { command: 'echo late >> notes.md', attribution },
    );
    expect(result).toMatchObject({ kind: 'busy' });
    expect(result.kind === 'busy' && result.error.message).toMatch(
      /^Not saved: this exec did not finish within \d+ seconds, so its result was dropped\. Nothing was applied\. Narrow the command/,
    );
    expect(await late).toMatchObject({
      outcome: 'ran',
      run: {
        exitCode: 0,
        changes: { wrote: [expect.objectContaining({ path: 'notes.md', op: 'update' })] },
      },
    });
    const head = await store.ledger.readStoredHead('notes.md');
    expect(head).toMatchObject({ ok: true, content: '# Notes\n' });
  });

  test('a runner with its own asset store reads assets there, never through main', async () => {
    const bytes = Uint8Array.from({ length: 256 }, (_, i) => i);
    const store = memoryStore({}, [], { assets: { 'blob.json': { byteLength: 256, bytes } } });
    const fromRunner: string[] = [];
    const fromMain: string[] = [];
    const runnerAssets = {
      async get(storedLeaf: string, options?: { range?: { start: number; end: number } }) {
        fromRunner.push(storedLeaf);
        const end = options?.range === undefined ? bytes.byteLength : options.range.end + 1;
        return { ok: true as const, stream: new Blob([bytes.slice(0, end)]).stream() };
      },
    } as unknown as AssetStore;
    const { shell } = wired(store, (request, main) =>
      runRemoteShellRequest(request, {
        main: {
          ...main,
          asset: (leaf) => {
            fromMain.push(leaf);
            return main.asset(leaf);
          },
          assetHead: (leaf, length) => {
            fromMain.push(leaf);
            return main.assetHead(leaf, length);
          },
        },
        reads: readsOver(store),
        assets: runnerAssets,
      }),
    );
    await runExecCall({ ...testExecDeps(store), shell }, { command: 'cat blob.json', attribution });
    expect(fromRunner.length).toBeGreaterThan(0);
    expect(fromMain).toEqual([]);
  });

  test('a runner command is bounded by time, not by the 5,000-page read budget main keeps', async () => {
    const pages = Object.fromEntries(
      Array.from({ length: 5_001 }, (_, index) => [`p/${index}.md`, `page ${index}\n`]),
    );
    const store = memoryStore(pages, ['p']);
    const onMain = await runExecCall(testExecDeps(store), {
      command: 'cat p/*.md | wc -l',
      attribution,
    });
    expect(JSON.stringify(onMain)).toContain('exec-budget-exceeded');
    const { shell } = wired(store);
    const onRunner = await runExecCall(
      { ...testExecDeps(store), shell },
      { command: 'cat p/*.md | wc -l', attribution },
    );
    expect(onRunner).toMatchObject({ kind: 'ran', run: { stdout: '5001\n', exitCode: 0 } });
  });

  test('main serves only assets named in the command’s catalog', async () => {
    const store = memoryStore({ 'notes.md': '# Notes\n' });
    let refused: unknown;
    const { shell } = wired(store, async (request, main) => {
      refused = await main.asset('not-in-catalog').catch((error: unknown) => error);
      return runRemoteShellRequest(request, { main, reads: readsOver(store) });
    });
    await runExecCall({ ...testExecDeps(store), shell }, { command: 'cat notes.md', attribution });
    expect(refused).toMatchObject({ code: 'FORBIDDEN' });
  });

  test('main answers a runner’s stats with size, modification time and version only, not the page title or icon', async () => {
    const base = memoryStore({ 'notes.md': '# Notes\n' });
    const store = {
      ...base,
      corpus: {
        ...base.corpus,
        statStoredHeads: async (names: readonly DocumentPath[]) =>
          new Map(
            [...(await base.corpus.statStoredHeads(names))].map(([name, stat]) => [
              name,
              { ...stat, title: 'Notes', icon: '📘' },
            ]),
          ),
      },
    };
    let answered: unknown;
    const { shell } = wired(store, async (request, main) => {
      answered = structuredClone(await main.stats([storedDocumentPath('notes.md')]));
      return runRemoteShellRequest(request, { main, reads: readsOver(store) });
    });
    await runExecCall({ ...testExecDeps(store), shell }, { command: 'cat notes.md', attribution });
    expect(answered).toEqual([
      [
        'notes.md',
        {
          size: expect.any(Number),
          modifiedAt: expect.any(Number),
          version: expect.objectContaining({ seq: expect.any(Number) }),
        },
      ],
    ]);
  });
});

describe('the follow-up after an exec on a runner moved a page', () => {
  test('a runner that cannot be reached for it leaves the move unsearched, frees the runner and never scans on main', async () => {
    const store = memoryStore(
      { 'xa/note.md': '# Note\n', 'other.md': 'See [note](xa/note.md).\n' },
      ['', 'xa'],
    );
    const events: string[] = [];
    const shell = createRemoteShell({
      async send(request, main) {
        const reply = structuredClone(
          await runRemoteShellRequest(structuredClone(request), {
            main,
            reads: readsOver(store),
          }),
        );
        return {
          ...reply,
          held: {
            moves: async () => {
              events.push('asked');
              throw new Error('the runner is unreachable');
            },
            release: () => events.push('released'),
          },
        };
      },
    });
    let scans = 0;

    const result = await runExecCall(
      {
        ...testExecDeps(store),
        shell,
        adviseOnRunner: true,
        mentions: async () => {
          scans += 1;
          return [];
        },
      },
      { command: 'mkdir -p xb && mv xa/note.md xb/note.md', attribution },
    );

    expect(result).toMatchObject({
      kind: 'ran',
      report: {
        unsearchedMoves: [{ from: 'xa/note.md', root: 'xa/note', cause: 'search-unavailable' }],
      },
    });
    expect(events).toEqual(['asked', 'released']);
    expect(scans).toBe(0);
  });

  test('a caller whose access is refused after the move saves nothing and frees the runner at once', async () => {
    const store = memoryStore({ 'xa/note.md': '# Note\n' }, ['', 'xa']);
    const events: string[] = [];
    const shell = createRemoteShell({
      async send(request, main) {
        const reply = structuredClone(
          await runRemoteShellRequest(structuredClone(request), { main, reads: readsOver(store) }),
        );
        return {
          ...reply,
          held: {
            moves: async () => {
              events.push('asked');
              throw new Error('nobody may ask for this move');
            },
            release: () => events.push('released'),
          },
        };
      },
    });
    const save = vi.fn(async () => {
      throw new Error('nothing may be saved');
    });

    const run = runExecCall(
      { ...testExecDeps(store, save), shell, adviseOnRunner: true },
      {
        command: 'mkdir -p xb && mv xa/note.md xb/note.md',
        attribution,
        actionAccess: execAccess({
          require: async () => ({ assertCurrent() {} }),
          confirm: async () => {
            throw new BrainActionDeniedError('credential');
          },
        }),
      },
    );

    await expect(run).rejects.toThrow(BrainActionDeniedError);
    expect(events).toEqual(['released']);
    expect(save).not.toHaveBeenCalled();
  });

  test('a runner that never answers it is given up at the exec deadline: the move is left unsearched, the runner released and nothing scanned on main', async () => {
    const store = memoryStore(
      { 'xa/note.md': '# Note\n', 'other.md': 'See [note](xa/note.md).\n' },
      ['', 'xa'],
    );
    const events: string[] = [];
    let elapsed = 0;
    const shell = createRemoteShell(
      {
        async send(request, main) {
          const reply = structuredClone(
            await runRemoteShellRequest(structuredClone(request), {
              main,
              reads: readsOver(store),
            }),
          );
          elapsed = 60_000;
          return {
            ...reply,
            held: {
              moves: () => {
                events.push('asked');
                return new Promise<never>(() => {});
              },
              release: () => events.push('released'),
            },
          };
        },
      },
      { deadlineMs: 30_000, replyGraceMs: 5_000, now: () => Date.now() + elapsed },
    );
    let scans = 0;

    const result = await runExecCall(
      {
        ...testExecDeps(store),
        shell,
        adviseOnRunner: true,
        mentions: async () => {
          scans += 1;
          return [];
        },
      },
      { command: 'mkdir -p xb && mv xa/note.md xb/note.md', attribution },
    );

    expect(result).toMatchObject({
      kind: 'ran',
      report: {
        unsearchedMoves: [{ from: 'xa/note.md', root: 'xa/note', cause: 'search-unavailable' }],
      },
    });
    expect(events).toEqual(['asked', 'released']);
    expect(scans).toBe(0);
  });
});

test('the move follow-up names the feed version main reached after its commit, not its catalog', async () => {
  const store = memoryStore({ 'xa/note.md': '# Note\n' }, ['', 'xa']);
  const asked: unknown[] = [];
  let pos = 0;
  const shell = createRemoteShell(
    {
      async send(request, main) {
        const reply = structuredClone(
          await runRemoteShellRequest(structuredClone(request), {
            main,
            reads: readsOver(store),
          }),
        );
        return {
          ...reply,
          held: {
            moves: async (followUp) => {
              asked.push(structuredClone(followUp));
              throw new Error('the runner is unreachable');
            },
            release: () => {},
          },
        };
      },
    },
    {
      tree: async () => {
        pos += 1;
        return { version: { feedId: 'feed-1', pos }, uploads: [] };
      },
    },
  );

  await runExecCall(
    { ...testExecDeps(store), shell, adviseOnRunner: true },
    { command: 'mkdir -p xb && mv xa/note.md xb/note.md', attribution },
  );

  expect(asked).toEqual([
    expect.objectContaining({ tree: { version: { feedId: 'feed-1', pos: 2 }, uploads: [] } }),
  ]);
  expect(asked[0]).not.toHaveProperty('catalog');
  expect(asked[0]).not.toHaveProperty('folders');
});

test('only the same verified member sees prior reads on a shared connection ID', async () => {
  const store = memoryStore({ 'notes.md': '# Notes\n' });
  const { shell, requests } = wired(store);
  const deps = { ...testExecDeps(store), shell };
  const read = (onBehalfOf?: string) =>
    runExecCall(deps, {
      command: 'cat notes.md',
      attribution: { ...attribution, onBehalfOf },
      connectionId: 'shared',
    });

  await read('alex');
  await read('alex');
  await read('sam');
  await read();
  await read();
  const notes = { documentPath: 'notes.md', version: { epoch: 'e1', seq: 1 } };
  expect(requests.map(({ seen }) => seen)).toEqual([[], [notes], [], [], []]);
});

test('the runner reports every read and receives only the retained versions next time', async () => {
  const store = memoryStore({ 'a.md': 'a', 'b.md': 'b', 'c.md': 'c' });
  const { shell, requests } = wired(store);
  const deps = {
    ...testExecDeps(store),
    shell,
    views: new ConnectionViews(() => 1, { sessionPaths: 2 }),
  };
  const caller = {
    attribution: { ...attribution, onBehalfOf: 'alex' },
    connectionId: 's',
    refuseUnreadOverwrites: true,
  };

  const first = await runExecCall(deps, { ...caller, command: 'cat a.md b.md c.md' });
  expect(first).toMatchObject({
    kind: 'ran',
    run: { stdout: 'abc', exitCode: 0 },
    report: { readPathCount: 3 },
  });
  expect(
    first.kind === 'ran' &&
      first.report?.enrichedPaths.map(({ path, version }) => ({ path, version })),
  ).toEqual([
    { path: 'a.md', version: 'e1.1' },
    { path: 'b.md', version: 'e1.1' },
    { path: 'c.md', version: 'e1.1' },
  ]);
  const second = await runExecCall(deps, { ...caller, command: 'echo new > b.md' });
  expect(requests[1]?.seen).toEqual([
    { documentPath: 'b.md', version: { epoch: 'e1', seq: 1 } },
    { documentPath: 'c.md', version: { epoch: 'e1', seq: 1 } },
  ]);
  expect(second).toMatchObject({ kind: 'ran', run: { exitCode: 0 } });
});

test('a reply whose session was reclaimed while it ran keeps no implicit base from its reads', async () => {
  const store = memoryStore({ 'old.md': 'old', 'new.md': 'new' });
  const views = new ConnectionViews(() => 1, { memberBytes: 1200 });
  const member = views.forMember('alex');
  const old = { documentPath: storedDocumentPath('old.md'), version: { epoch: 'e1', seq: 1 } };
  member.remember('s', [old]);
  const { shell } = wired(store, async (request, main) => {
    expect(request.seen).toEqual([old]);
    const reply = await runRemoteShellRequest(request, { main, reads: readsOver(store) });
    member.remember('other', [old]);
    expect(member.seenBy('s')).toEqual([]);
    expect(member.seenBy('other')).toEqual([old]);
    return reply;
  });
  const result = await runExecCall(
    { ...testExecDeps(store), views, shell },
    {
      command: 'cat new.md',
      attribution: { ...attribution, onBehalfOf: 'alex' },
      connectionId: 's',
    },
  );
  expect(result).toMatchObject({ kind: 'ran', run: { stdout: 'new' } });
  expect(member.lastSeen('s', storedDocumentPath('new.md'))).toBeUndefined();
  expect(member.seenBy('s')).toEqual([]);
});

test('a refused runner command leaves no view behind, as the local shell does', async () => {
  const store = memoryStore({ 'read.md': 'first', 'other.md': 'second' });
  const { shell, requests } = wired(store);
  const deps = { ...testExecDeps(store), shell };
  const caller = {
    attribution: { ...attribution, onBehalfOf: 'alex' },
    connectionId: 's',
    refuseUnreadOverwrites: true,
  };
  const refused = await runExecCall(deps, {
    ...caller,
    command: 'cat read.md; echo new > other.md',
  });
  expect(refused).toMatchObject({
    kind: 'refused',
    run: { refusal: { code: 'overwrite-unread' } },
  });
  const next = await runExecCall(deps, { ...caller, command: 'echo new > read.md' });
  expect(requests.map(({ seen }) => seen)).toEqual([[], []]);
  expect(next).toMatchObject({
    kind: 'refused',
    run: { refusal: { code: 'overwrite-unread' } },
  });
});

test('what a command read is not handed to the next runner when its save is refused', async () => {
  const store = memoryStore({ 'read.md': 'first' });
  const { shell, requests } = wired(store);
  const deps = {
    ...testExecDeps(store, refusingExecCommit('duplicate', 'other.md')),
    shell,
    views: new ConnectionViews(() => 1),
  };
  const caller = { attribution: { ...attribution, onBehalfOf: 'alex' }, connectionId: 's' };
  const refused = await runExecCall(deps, {
    ...caller,
    command: 'cat read.md; echo new > other.md',
  });
  expect(refused).toMatchObject({ kind: 'refused', run: { refusal: { code: 'name-collision' } } });
  const views = deps.views.forMember('alex');
  expect(views.lastNoted('s', storedDocumentPath('read.md'))).toMatchObject({ seq: 1 });
  await runExecCall(deps, { ...caller, command: 'cat read.md' });
  expect(requests.map(({ seen }) => seen)).toEqual([[], []]);
});

test('a version that the caller names keeps how far its text was shown on the runner, also when its read has expired', async () => {
  const store = memoryStore({ 'read.md': 'first' });
  const replies: RemoteShellReply[] = [];
  const { shell, requests } = wired(store, async (request, main) => {
    const reply = await runRemoteShellRequest(request, { main, reads: readsOver(store) });
    replies.push(reply);
    return reply;
  });
  let now = 1_000;
  const views = new ConnectionViews(() => now);
  const member = views.forMember('alex');
  const read = {
    documentPath: storedDocumentPath('read.md'),
    version: { epoch: 'e1', seq: 1, shownThrough: 0 },
  };
  member.remember('s', [read]);
  now += DUPLICATE_WINDOW_MS - 1;
  member.remember('s', [asLimit(read)]);
  now += 1;

  await runExecCall(
    { ...testExecDeps(store), shell, views },
    {
      attribution: { ...attribution, onBehalfOf: 'alex' },
      connectionId: 's',
      command: 'echo new > read.md',
      base: new Map([['read.md', { epoch: 'e1', seq: 1 }]]),
    },
  );

  expect(requests[0]?.seen).toEqual([]);
  expect(replies).toMatchObject([
    { run: { changes: { documents: [{ baseVersion: read.version }] } } },
  ]);
});

test('the runner refuses unreadable frontmatter only for a caller that asks it to', async () => {
  const command = "sed -i 's/plain words/plain: words/' guide.md";
  const run = async (refuseUnreadableFrontmatter: boolean) => {
    const store = memoryStore({ 'guide.md': '---\ndescription: plain words\n---\n' });
    const { shell } = wired(store);
    return runExecCall(
      { ...testExecDeps(store), shell },
      { attribution, connectionId: 's', refuseUnreadableFrontmatter, command },
    );
  };

  expect(await run(true)).toMatchObject({
    kind: 'refused',
    run: { refusal: { code: 'invalid-frontmatter', path: 'guide.md' } },
  });
  expect(await run(false)).toMatchObject({ kind: 'ran', run: { exitCode: 0 } });
});

test('a delayed reply cannot restore a version older than one committed and evicted while it ran', async () => {
  const store = memoryStore({ 'plan.md': 'one' });
  const views = new ConnectionViews(() => 1, { memberBytes: 1200 });
  const member = views.forMember('alex');
  const committed = {
    documentPath: storedDocumentPath('plan.md'),
    version: { epoch: 'e1', seq: 2 },
  };
  const { shell } = wired(store, async (request, main) => {
    const reply = await runRemoteShellRequest(request, { main, reads: readsOver(store) });
    member.remember('s', [committed]);
    member.remember('other', [
      { documentPath: storedDocumentPath('x.md'), version: { epoch: 'e1', seq: 1 } },
    ]);
    expect(member.seenBy('s')).toEqual([]);
    return reply;
  });
  const result = await runExecCall(
    { ...testExecDeps(store), views, shell },
    {
      command: 'cat plan.md',
      attribution: { ...attribution, onBehalfOf: 'alex' },
      connectionId: 's',
    },
  );
  expect(result).toMatchObject({ kind: 'ran', run: { stdout: 'one' } });
  expect(member.seenBy('s')).toEqual([]);
});
