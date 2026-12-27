import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, onTestFinished, test, vi } from 'vitest';
import { inertExecCommit, noPageReplay } from '../../bash/commit-staged.test-helper.ts';
import type { StagedCommitDeps } from '../../bash/commit-staged.ts';
import { memoryStore } from '../../bash/crdt-fs.test-helper.ts';
import type { ExecCallDeps, ExecCallOutcome, ExecQueue } from '../../bash/exec-call.ts';
import { type OperationTracing, withOperationTracing } from '../../operation-tracing.ts';
import { contentPathAdmission, snapshotServerContentScope } from '../../server-content-policy.ts';
import { createSkillCatalog } from '../../skills-served/catalog.ts';
import { diskLinkFinder } from '../../symlink-finder.ts';
import { generatedToolProcedures } from './generated/binding/brain-host.ts';
import type { FederatedApiCall } from './generated/binding/types.ts';
import { cloudMcpServed } from './generated/tools/assemble.ts';
import { ACCOUNT_GENERATED_TOOLS } from './generated/tools/registry.ts';
import { createBrainMcpFetch } from './server.ts';
import { brainCaller } from './shared/caller.ts';
import { CLOUD_MCP_AGENT_GUIDE_URL } from './shared/protocol.ts';

interface RecordedSpan {
  readonly name: string;
  readonly attributes: Record<string, string | number | boolean>;
}

function recordingTracing(): { tracing: OperationTracing; spans: RecordedSpan[] } {
  const spans: RecordedSpan[] = [];
  const tracing: OperationTracing = {
    startActiveSpan(name, callback) {
      const attributes: Record<string, string | number | boolean> = {};
      spans.push({ name, attributes });
      return callback({
        setAttribute(key, value) {
          attributes[key] = value;
        },
        end() {},
      });
    },
  };
  return { tracing, spans };
}

function observedExecDeps(): { deps: ExecCallDeps; settled: () => ExecCallOutcome | undefined } {
  let outcome: ExecCallOutcome | undefined;
  const queue = {
    waitingBound: 0,
    enter: (call: () => Promise<ExecCallOutcome>) =>
      call().then((result) => {
        outcome = result;
        return result;
      }),
  } as unknown as ExecQueue;
  return {
    deps: {
      store: memoryStore({ 'seed.md': 'seed' }),
      commit: {} as never,
      findCommittedCommand: () => Promise.resolve(undefined),
      views: {} as never,
      queue,
      advise: {} as never,
    } as unknown as ExecCallDeps,
    settled: () => outcome,
  };
}

test.each([
  { host: 'local', options: {}, canceled: true },
  { host: 'Cloud', options: { cloudIdentity: true }, canceled: false },
] as const)(
  'a separate cancellation at /brain-mcp on a $host brain',
  async ({ options, canceled }) => {
    const serve = createBrainMcpFetch();
    const started = Promise.withResolvers<AbortSignal>();
    const finish = Promise.withResolvers<void>();
    const headers = new Headers({
      'content-type': 'application/json',
      accept: 'application/json, text/event-stream',
    });
    const post = (body: object) =>
      serve(
        new Request('https://brain.invalid/brain-mcp', {
          method: 'POST',
          headers,
          body: JSON.stringify(body),
        }),
        body,
        {
          ...options,
          exec: observedExecDeps().deps,
          caller: brainCaller('principal', {}),
          version: '0.0.0',
          v1: {
            projectId: 'project',
            binding: {
              served: generatedToolProcedures(),
              call: async ({ signal }) => {
                started.resolve(signal);
                await finish.promise;
                return { entries: [] };
              },
            },
          },
        },
      );
    const handshake = await post(initialize);
    await handshake.text();
    headers.set('mcp-session-id', handshake.headers.get('mcp-session-id') ?? '');
    headers.set('mcp-protocol-version', initialize.params.protocolVersion);
    const response = await post({
      jsonrpc: '2.0',
      id: 'running',
      method: 'tools/call',
      params: { name: 'trash', arguments: { op: { kind: 'list' } } },
    });
    const signal = await started.promise;
    try {
      expect(signal.aborted).toBe(false);
      const cancel = await post({
        jsonrpc: '2.0',
        method: 'notifications/cancelled',
        params: { requestId: 'running' },
      });
      expect(cancel.status).toBe(202);
      expect(signal.aborted).toBe(canceled);
    } finally {
      finish.resolve();
    }
    expect((await response.text()).length === 0).toBe(canceled);
  },
);

test('cancelling the response stream aborts the command still running behind it', async () => {
  const { deps, settled } = observedExecDeps();
  const serve = createBrainMcpFetch();
  const body = {
    jsonrpc: '2.0',
    id: 'c1',
    method: 'tools/call',
    params: { name: 'exec', arguments: { command: 'sleep 30' } },
  };
  const request = new Request('https://project-abort-test.invalid/mcp', {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      accept: 'application/json, text/event-stream',
    },
    body: JSON.stringify(body),
  });
  const response = await serve(request, body, {
    exec: deps,
    caller: brainCaller('principal-abort-test', {}),
    version: '0.0.0',
  });

  expect(response.status).toBe(200);
  expect(settled()).toBeUndefined();
  await response.body?.cancel('client went away');

  await expect
    .poll(() => settled(), { timeout: 5_000 })
    .toMatchObject({
      kind: 'refused',
      run: { refusal: { code: 'exec-budget-exceeded' } },
    });
}, 20_000);

test('a brain tool call opens an mcp.tool span carrying the tool category', async () => {
  const { deps } = observedExecDeps();
  const serve = createBrainMcpFetch();
  const { tracing, spans } = recordingTracing();
  const body = {
    jsonrpc: '2.0',
    id: 'c2',
    method: 'tools/call',
    params: { name: 'exec', arguments: { command: 'echo refused > /.openknowledge/refused.md' } },
  };
  const request = new Request('https://project-tool-span-test.invalid/mcp', {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      accept: 'application/json, text/event-stream',
    },
    body: JSON.stringify(body),
  });
  const response = await withOperationTracing(tracing, () =>
    serve(request, body, {
      exec: deps,
      caller: brainCaller('principal-tool-span-test', {}),
      version: '0.0.0',
    }),
  );
  expect(response.status).toBe(200);
  await response.text();

  await expect
    .poll(() => spans.filter((span) => span.name === 'mcp.tool'), { timeout: 5_000 })
    .toEqual([
      expect.objectContaining({ attributes: expect.objectContaining({ 'ok.tool': 'exec' }) }),
    ]);
  expect(spans.find((span) => span.name === 'mcp.tool')?.attributes['ok.outcome']).toBe('refused');
}, 20_000);

test('skill and resource methods trace under their own rpc category', async () => {
  const store = memoryStore({
    '.claude/skills/pdf/SKILL.md': '---\nname: pdf\ndescription: Fill PDF forms.\n---\n',
  });
  const uri = 'skill://12345678-1234-4234-8234-123456789012/.claude/skills/pdf/SKILL.md';
  const modernMeta = {
    'io.modelcontextprotocol/protocolVersion': '2026-07-28',
    'io.modelcontextprotocol/clientInfo': { name: 'trace-probe', version: '0.0.0' },
    'io.modelcontextprotocol/clientCapabilities': {},
  };
  const posts: [string, object, boolean][] = [
    ['server/discover', {}, true],
    ['skills/list', {}, false],
    ['skills/get', { uri }, false],
    ['resources/list', {}, false],
    ['resources/templates/list', {}, false],
    ['resources/read', { uri }, false],
    ['skills/unknown', {}, false],
  ];
  const { tracing, spans } = recordingTracing();
  const serve = createBrainMcpFetch();
  for (const [method, params, modern] of posts) {
    const body = {
      jsonrpc: '2.0',
      id: method,
      method,
      params: modern ? { ...params, _meta: modernMeta } : params,
    };
    const response = await withOperationTracing(tracing, () =>
      serve(
        new Request('https://project-rpc-span-test.invalid/mcp', {
          method: 'POST',
          headers: {
            'content-type': 'application/json',
            accept: 'application/json, text/event-stream',
            ...(modern && { 'mcp-method': method, 'mcp-protocol-version': '2026-07-28' }),
          },
          body: JSON.stringify(body),
        }),
        body,
        {
          exec: { store } as unknown as ExecCallDeps,
          caller: brainCaller('principal-rpc-span-test', {}),
          version: '0.0.0',
          skills: {
            projectId: '12345678-1234-4234-8234-123456789012',
            catalog: createSkillCatalog(store),
          },
        },
      ),
    );
    await response.text();
  }
  expect(
    spans.filter((span) => span.name === 'mcp.dispatch').map((span) => span.attributes['ok.rpc']),
  ).toEqual([
    'server/discover',
    'skills/list',
    'skills/get',
    'resources/list',
    'resources/templates/list',
    'resources/read',
    'other',
  ]);
});

async function callTool(
  name: string,
  args: Record<string, unknown>,
  project?: { scope: string; name: string },
  overrides: Partial<ExecCallDeps> = {},
) {
  const deps = { ...observedExecDeps().deps, ...overrides } as ExecCallDeps;
  let entered = false;
  const exec = {
    ...deps,
    queue: {
      ...deps.queue,
      enter: ((call: () => Promise<ExecCallOutcome>) => {
        entered = true;
        return deps.queue.enter(call);
      }) as ExecQueue['enter'],
    },
  } as ExecCallDeps;
  const body = {
    jsonrpc: '2.0',
    id: 'p1',
    method: 'tools/call',
    params: { name, arguments: args },
  };
  const request = new Request('https://project-selector-test.invalid/mcp', {
    method: 'POST',
    headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream' },
    body: JSON.stringify(body),
  });
  const response = await createBrainMcpFetch()(request, body, {
    exec,
    caller: brainCaller('principal-selector-test', {}),
    project,
    version: '0.0.0',
  });
  return { text: await response.text(), ran: () => entered };
}

test.each([
  ['a short name for another brain', 'wine', { scope: 'acme', name: 'beer' }],
  ['a qualified name in another scope', 'other/beer', { scope: 'acme', name: 'beer' }],
  ['any name, where the host does not know its own', 'beer', undefined],
])('exec refuses %s before running anything', async (_, selector, project) => {
  const { text, ran } = await callTool('exec', { command: 'echo hi', brain: selector }, project);
  expect(text).toContain('unknown-brain');
  expect(ran()).toBe(false);
});

test.each(['beer', 'acme/beer', undefined])(
  'exec serves its own brain for %j',
  async (selector) => {
    const { text, ran } = await callTool(
      'exec',
      { command: 'echo hi', ...(selector === undefined ? {} : { brain: selector }) },
      { scope: 'acme', name: 'beer' },
    );
    expect(text).not.toMatch(/unknown-(brain|project)/);
    expect(ran()).toBe(true);
  },
);

test('exec refuses the earlier selector name `project` before running anything', async () => {
  const { text, ran } = await callTool(
    'exec',
    { command: 'echo hi', project: 'beer' },
    { scope: 'acme', name: 'beer' },
  );
  expect(text).toContain('`exec` does not take `project`, the earlier name of `brain`.');
  expect(ran()).toBe(false);
});

test('a registered brain tool refuses another brain', async () => {
  const { text } = await callTool(
    'exec',
    { command: 'ls', brain: 'wine' },
    { scope: 'acme', name: 'beer' },
  );
  expect(text).toContain('unknown-brain');
  expect(text).toContain('acme/beer');
});

test.each([
  { kind: 'list', answer: { entries: [] } },
  { kind: 'empty', answer: { removed: 0, failed: 0 } },
])(
  'a trash $kind call reaches the brain trash API, so a CLI forwarded to a gateway can do what the app does',
  async ({ kind, answer }) => {
    const { deps } = observedExecDeps();
    const calls: FederatedApiCall[] = [];
    const body = {
      jsonrpc: '2.0',
      id: 't1',
      method: 'tools/call',
      params: { name: 'trash', arguments: { op: { kind } } },
    };
    const request = new Request('https://project-trash-call.invalid/mcp', {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        accept: 'application/json, text/event-stream',
      },
      body: JSON.stringify(body),
    });
    const response = await createBrainMcpFetch()(request, body, {
      exec: deps,
      caller: brainCaller('principal-trash-call', {}),
      version: '0.0.0',
      v1: {
        projectId: 'project',
        binding: {
          served: generatedToolProcedures(),
          call: async (call) => {
            calls.push(call);
            return answer;
          },
        },
      },
      comments: {} as never,
      uploads: {} as never,
    });
    const text = await response.text();

    expect(text).not.toContain('not found');
    expect(calls.map(({ path, input }) => ({ path, input }))).toEqual([
      {
        path: ['brains', 'trash', kind],
        input: expect.objectContaining({ brainId: 'project' }),
      },
    ]);
  },
);

test('every brain tool, search included, carries the one shared brain selector', async () => {
  const { deps } = observedExecDeps();
  const body = { jsonrpc: '2.0', id: 'l1', method: 'tools/list', params: {} };
  const request = new Request('https://project-selector-list.invalid/mcp', {
    method: 'POST',
    headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream' },
    body: JSON.stringify(body),
  });
  const response = await createBrainMcpFetch()(request, body, {
    exec: deps,
    caller: brainCaller('principal-selector-list', {}),
    version: '0.0.0',
    v1: {
      projectId: 'project',
      binding: { served: generatedToolProcedures(), call: async () => ({}) },
    },
    comments: {} as never,
    uploads: {} as never,
  });
  const text = await response.text();
  const json = JSON.parse(text.slice(text.indexOf('{'), text.lastIndexOf('}') + 1)) as {
    result: { tools: { name: string; inputSchema: { properties: Record<string, unknown> } }[] };
  };
  const tools = json.result.tools;
  expect(tools.map((tool) => tool.name).sort()).toEqual(
    [
      'comments',
      'exec',
      'links',
      'properties',
      'read_asset',
      'search',
      'settings',
      'skill_registry',
      'skills',
      'trash',
      'upload',
      'versions',
    ].sort(),
  );
  const selectors = tools
    .filter(({ name }) => !ACCOUNT_GENERATED_TOOLS.some((tool) => tool === name))
    .map((tool) => JSON.stringify(tool.inputSchema.properties.brain));
  expect(new Set(selectors).size).toBe(1);
  expect(selectors[0]).toContain('scope/name');
});

interface ListedTool {
  readonly name: string;
  readonly description: string;
  readonly inputSchema: unknown;
  readonly annotations: { readonly openWorldHint?: boolean };
}

async function servedMcp(
  served: ReadonlySet<string>,
  body: unknown,
  host: { readonly cloudIdentity?: true } = {},
) {
  const { deps } = observedExecDeps();
  const calls: FederatedApiCall[] = [];
  const response = await createBrainMcpFetch()(
    new Request('https://served-tools.invalid/mcp', {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        accept: 'application/json, text/event-stream',
      },
      body: JSON.stringify(body),
    }),
    body,
    {
      exec: deps,
      caller: brainCaller('principal-served-tools', {}),
      version: '0.0.0',
      ...host,
      v1: {
        projectId: 'project',
        binding: {
          served,
          call: async (call) => {
            calls.push(call);
            return { name: 'normal', path: '.claude/skills/normal/SKILL.md' };
          },
        },
      },
      comments: {} as never,
      uploads: {} as never,
    },
  );
  const text = await response.text();
  return { calls, json: JSON.parse(text.slice(text.indexOf('{'), text.lastIndexOf('}') + 1)) };
}

async function servedTools(
  served: ReadonlySet<string>,
  host: { readonly cloudIdentity?: true } = {},
) {
  const { json } = await servedMcp(served, { jsonrpc: '2.0', id: 1, method: 'tools/list' }, host);
  const tools = (json as { result: { tools: ListedTool[] } }).result.tools;
  return {
    names: tools.map(({ name }) => name),
    skills: tools.find(({ name }) => name === 'skills'),
  };
}

async function skillImport(served: ReadonlySet<string>) {
  return servedMcp(served, {
    jsonrpc: '2.0',
    id: 1,
    method: 'tools/call',
    params: {
      name: 'skills',
      arguments: { op: { kind: 'import', source: 'acme/normal' } },
    },
  });
}

test('the hosted Cloud MCP host lists no skill registry, skill import or reimport, and refuses an import without calling the API', async () => {
  const served = cloudMcpServed(generatedToolProcedures());
  const { names, skills } = await servedTools(served);
  expect(names).not.toContain('skill_registry');
  expect(skills?.annotations.openWorldHint).toBe(false);
  expect(skills?.description).not.toMatch(/skills\.sh|github|\bimport\b|reimport|skill_registry/i);
  expect(JSON.stringify(skills?.inputSchema)).not.toMatch(/"const":"(import|reimport)"/);
  expect(JSON.stringify(skills?.inputSchema)).toContain('"const":"revert"');
  const { calls, json } = await skillImport(served);
  expect(json.result.structuredContent).toEqual({
    error: {
      code: 'not-implemented',
      message: expect.stringContaining('Skills Studio'),
      retryable: false,
    },
  });
  expect(calls).toEqual([]);
});

test('the hosted Cloud MCP host refuses a skill registry call from an older client, naming Skills Studio and running nothing', async () => {
  const { calls, json } = await servedMcp(cloudMcpServed(generatedToolProcedures()), {
    jsonrpc: '2.0',
    id: 1,
    method: 'tools/call',
    params: { name: 'skill_registry', arguments: { op: { kind: 'search', q: 'review' } } },
  });
  expect(json.error).toEqual(
    expect.objectContaining({
      message: expect.stringMatching(
        /^`skill_registry` is not available on this connection, so nothing ran\. .*Skills Studio/,
      ),
      data: { code: 'unknown-tool', retryable: false, appliedNothing: true },
    }),
  );
  expect(calls).toEqual([]);
});

test('a local host serving every procedure keeps the skill registry and skill import', async () => {
  const served = generatedToolProcedures();
  const { names, skills } = await servedTools(served);
  expect(names).toContain('skill_registry');
  expect(skills?.annotations.openWorldHint).toBe(true);
  expect(skills?.description).toContain('`import` fetches a skill from skills.sh or GitHub');
  expect(JSON.stringify(skills?.inputSchema)).toContain('"const":"import"');
  const { calls, json } = await skillImport(served);
  expect(json.result.structuredContent).toEqual({
    name: 'normal',
    path: '.claude/skills/normal/SKILL.md',
  });
  expect(calls.map(({ path }) => path.join('.'))).toEqual(['brains.skills.import']);
});

const initialize = {
  jsonrpc: '2.0',
  id: 1,
  method: 'initialize',
  params: {
    protocolVersion: '2025-06-18',
    capabilities: {},
    clientInfo: { name: 'raw', version: '0' },
  },
};

test('a Cloud brain host points agents at the agent guide, and a local brain host sends no instructions', async () => {
  const served = new Set(generatedToolProcedures());
  const cloud = await servedMcp(served, initialize, { cloudIdentity: true });
  expect(CLOUD_MCP_AGENT_GUIDE_URL).toBe('https://openknowledge.com/docs/ai-tools/agent-guide.md');
  expect((cloud.json as { result: { instructions?: string } }).result.instructions).toContain(
    'https://openknowledge.com/docs/ai-tools/agent-guide.md',
  );
  const local = await servedMcp(served, initialize);
  expect((local.json as { result: { instructions?: string } }).result.instructions).toBeUndefined();
});

test('a local brain host serving get offers brains, and a Cloud brain host does not', async () => {
  const served = new Set([...generatedToolProcedures(), 'brains.get']);
  expect((await servedTools(served)).names).toContain('brains');
  expect((await servedTools(served, { cloudIdentity: true })).names).not.toContain('brains');
});

test('a Cloud brain host refusing the earlier names points at its one brain, not at a tool it does not serve', async () => {
  const served = new Set(generatedToolProcedures());
  const renamed = await servedMcp(
    served,
    {
      jsonrpc: '2.0',
      id: 1,
      method: 'tools/call',
      params: { name: 'projects', arguments: {} },
    },
    { cloudIdentity: true },
  );
  const renamedError = (renamed.json as { error: { message: string; data?: unknown } }).error;
  expect(renamedError.message).toContain('serves one brain');
  expect(renamedError.message).not.toContain('Call `brains`');
  expect(renamedError.data).toEqual({
    code: 'unknown-tool',
    retryable: false,
    appliedNothing: true,
  });

  for (const [tool, args] of [
    ['exec', { command: 'ls', project: 'notes' }],
    ['exec', { command: 'ls', cwd: '/project/notes' }],
    ['exec', { command: 'cat a.md', base: { '/project/a.md': 'a:1' } }],
    ['search', { query: 'notes', project: 'notes' }],
  ] as const) {
    const refused = await servedMcp(
      served,
      {
        jsonrpc: '2.0',
        id: 1,
        method: 'tools/call',
        params: { name: tool, arguments: args },
      },
      { cloudIdentity: true },
    );
    const text = (refused.json as { result: { content: { text?: string }[] } }).result.content
      .map((block) => block.text ?? '')
      .join('\n');
    expect(text, `${tool} ${JSON.stringify(args)}`).toContain('serves one brain');
    expect(text, `${tool} ${JSON.stringify(args)}`).not.toContain('Call `brains`');
  }
});

test('a local brain host describes only the brains ops it serves and refuses the others without calling its API', async () => {
  const served = new Set([...generatedToolProcedures(), 'brains.get']);
  const { json: listed } = await servedMcp(served, { jsonrpc: '2.0', id: 1, method: 'tools/list' });
  const brains = (listed as { result: { tools: ListedTool[] } }).result.tools.find(
    ({ name }) => name === 'brains',
  );
  expect(brains?.description).toContain("`get` reads this brain's details");
  expect(brains?.description).not.toContain('Without `op` it lists brains');
  for (const kind of ['list', 'create', 'transfer']) {
    const { calls, json } = await servedMcp(served, {
      jsonrpc: '2.0',
      id: 1,
      method: 'tools/call',
      params: { name: 'brains', arguments: { op: { kind } } },
    });
    expect(json.result.structuredContent).toEqual({
      error: {
        code: 'not-implemented',
        message: expect.stringMatching(
          new RegExp(
            `^\`${kind}\` is not available on this connection, so nothing ran\\. .*\`brains\``,
          ),
        ),
        retryable: false,
      },
    });
    const advice = (json.result.structuredContent as { error: { message: string } }).error.message;
    if (kind === 'list') expect(advice).toContain('`openknowledge mcp`');
    else expect(advice).not.toContain('`openknowledge mcp`');
    expect(calls).toEqual([]);
  }
});

function execError(text: string): { code: string; message: string } {
  const json = JSON.parse(text.slice(text.indexOf('{'), text.lastIndexOf('}') + 1)) as {
    result: { structuredContent: { error: { code: string; message: string } } };
  };
  return json.result.structuredContent.error;
}

test('an exec write over the 8 MiB pipe limit names the file, the limit and uploading it', async () => {
  const { text } = await callTool('exec', {
    command: 'cat > big.bin',
    stdin: 'q'.repeat(9 * 1024 * 1024),
  });

  const error = execError(text);
  expect(error.code).toBe('output-too-large');
  expect(error.message).toContain('/brain/big.bin');
  expect(error.message).toContain('8 MiB');
  expect(error.message).toContain('uploading it');
  expect(error.message).not.toContain('Output exceeded 512 KiB');
}, 30_000);

test('more than 8 MiB through a pipe keeps the pipe advice and names no file', async () => {
  const { text } = await callTool('exec', {
    command: 'cat | wc -c',
    stdin: 'q'.repeat(9 * 1024 * 1024),
  });

  const error = execError(text);
  expect(error.code).toBe('output-too-large');
  expect(error.message).toContain('Output exceeded 512 KiB, or more than 8 MiB passed through');
  expect(error.message).not.toContain('/brain');
}, 30_000);

test('an exec write to a credentials file names it and says what to do when it holds none', async () => {
  const { text } = await callTool('exec', { command: 'echo KEY=1 > .envrc' });

  const error = execError(text);
  expect(error.code).toBe('secret-path');
  expect(error.message).toContain('/brain/.envrc names a credentials file');
  expect(error.message).toContain(
    'If this file holds no credentials, write it under another name.',
  );
}, 30_000);

test.each([
  ['a Windows drive target', 'C:/Users/x/key'],
  ['a backslash-led target', '\\\\server\\share'],
])(
  'an exec link refused for %s names the target and the rule',
  async (_label, target) => {
    const { text } = await callTool('exec', { command: `ln -s '${target}' l` });

    const error = execError(text);
    expect(error.code).toBe('outside-brain');
    expect(error.message).toContain(`/brain/l would link to ${target}, outside the brain`);
  },
  30_000,
);

test.each([
  ['a new link to a credentials file', 'ln -s .env alias.png', 'secret-path', 'alias.png', '.env'],
  ['a new link into a reserved folder', 'ln -s __file__/s x', 'reserved-path', 'x', '__file__/s'],
  [
    'a link moved where its target escapes',
    'mkdir -p a/b && ln -s ../../t.md a/b/link.md && mv a/b/link.md link.md',
    'outside-brain',
    'link.md',
    '../../t.md',
  ],
  [
    'a link carried by a folder move where its target escapes',
    'mkdir -p a/b && ln -s ../../t.md a/b/link.md && mv a/b c',
    'outside-brain',
    'c/link.md',
    '../../t.md',
  ],
  [
    'a link moved where its target is reserved',
    'mkdir -p a/b && ln -s __file__/state a/b/link.md && mv a/b/link.md link.md',
    'reserved-path',
    'link.md',
    '__file__/state',
  ],
  [
    'a link whose target a later link turns into a credentials file',
    'mkdir -p .config/gh && ln -s y/hosts.yml x && ln -s .config/gh y',
    'secret-path',
    'x',
    'y/hosts.yml',
  ],
  ['a new link to itself', 'ln -s self self', 'symlink-loop', 'self', 'self'],
  [
    'a new page link to a folder',
    'mkdir d && ln -s d page.md',
    'symlink-kind-mismatch',
    'page.md',
    'd',
  ],
])(
  'an exec refusal of %s names the link and its target as the cause',
  async (_label, command, code, link, target) => {
    const { text } = await callTool('exec', { command });

    const error = execError(text);
    expect(error.code).toBe(code);
    expect(error.message).toContain(`/brain/${link} would link to ${target}`);
    expect(error.message).not.toMatch(/nested brain|under another name|is reserved;/);
  },
  30_000,
);

function nestedBrainCommit(): StagedCommitDeps {
  const root = mkdtempSync(join(tmpdir(), 'ok-exec-nested-link-'));
  onTestFinished(() => rmSync(root, { recursive: true, force: true }));
  const state = join(root, 'public', 'knowledge', '.openknowledge');
  mkdirSync(state, { recursive: true });
  writeFileSync(join(state, 'config.yml'), '');
  const findDiskLink = diskLinkFinder(root);
  return {
    findSymlink: (path) => findDiskLink(path)?.path,
    findDiskLink,
    admitContentPath: contentPathAdmission(snapshotServerContentScope(root), root),
    fileOps: {
      createDocument: noPageReplay,
      createFolder: noPageReplay,
      rename: noPageReplay,
      delete: noPageReplay,
    },
    persistence: {
      replayStoredState: noPageReplay,
      commitStagedWrites: async () => ({ kind: 'committed', committed: [], unsettled: [] }),
    },
    maxDocBytes: 1024,
    residents: { open: async () => undefined, unload: async () => {} },
    runExecCommit: inertExecCommit(),
  };
}

test.each([
  [
    'a new link',
    'ln -s ../public/knowledge/child.md a/link.md',
    {},
    'a/link.md',
    '../public/knowledge/child.md',
  ],
  [
    'a link carried by a folder move',
    'mv a/b public/c',
    { 'a/b/link.md': '../knowledge/child.md' },
    'public/c/link.md',
    '../knowledge/child.md',
  ],
  [
    'a stored link a new link redirects',
    'ln -s public via',
    { 'x.md': 'via/knowledge/child.md' },
    'x.md',
    'via/knowledge/child.md',
  ],
])(
  'an exec commit refusing %s for a target inside a nested brain names the link and its target',
  async (_label, command, links, link, target) => {
    const { text } = await callTool('exec', { command }, undefined, {
      store: memoryStore({}, ['', 'public', 'a', 'a/b'], { links }),
      commit: nestedBrainCommit(),
    });

    const error = execError(text);
    expect(error.code).toBe('outside-brain');
    expect(error.message).toContain(
      `/brain/${link} would link to ${target}, which resolves into the nested brain at /brain/public/knowledge`,
    );
    expect(error.message).toContain('Give the link another target');
    expect(error.message).not.toContain('as its own brain');
  },
  30_000,
);

test('an exec commit refusing a link placed inside a nested brain keeps the nested-brain advice', async () => {
  const { text } = await callTool('exec', { command: 'ln -s ../a public/knowledge' }, undefined, {
    store: memoryStore({}, ['', 'public', 'a', 'a/b']),
    commit: nestedBrainCommit(),
  });

  const error = execError(text);
  expect(error.code).toBe('outside-brain');
  expect(error.message).toContain(
    'Refused: /brain/public/knowledge is a nested brain, a separate brain inside this one, so this brain cannot change it. Open /brain/public/knowledge as its own brain to change it.',
  );
}, 30_000);

test('an exec link whose own name is a credentials file keeps the rename advice', async () => {
  const { text } = await callTool('exec', { command: 'ln -s missing .env' });

  const error = execError(text);
  expect(error.code).toBe('secret-path');
  expect(error.message).toContain('/brain/.env names a credentials file');
  expect(error.message).toContain(
    'If this file holds no credentials, write it under another name.',
  );
}, 30_000);

test.each([
  ['stable', 'openknowledge'],
  ['oss', 'openknowledge-oss'],
] as const)('initialize advertises the %s MCP name', async (channel, name) => {
  onTestFinished(() => {
    vi.unstubAllEnvs();
  });
  vi.stubEnv('OPENKNOWLEDGE_CHANNEL', channel);
  const served = new Set(generatedToolProcedures());
  for (const cloudIdentity of [true, undefined] as const) {
    const { json } = await servedMcp(served, initialize, { cloudIdentity });
    expect(json).toMatchObject({ result: { serverInfo: { name } } });
  }
});
