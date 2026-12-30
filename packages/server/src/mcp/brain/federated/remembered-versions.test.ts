import type { CallToolResult } from '@modelcontextprotocol/server';
import { afterEach, expect, test } from 'vitest';
import { memoryStore } from '../../../bash/crdt-fs.test-helper.ts';
import { DUPLICATE_WINDOW_MS } from '../../../storage/providers.ts';
import { connectFetchMcpClient } from '../../client.test-helper.ts';
import { testExecDeps } from '../exec-tool.test-helper.ts';
import { createBrainMcpFetch } from '../server.ts';
import { brainCaller } from '../shared/caller.ts';
import { shownVersionsMeta } from '../shared/shown-versions.ts';
import { forwardToolCall, toolError } from './forward.ts';
import { createFederatedMcpFetch } from './http.ts';
import { RememberedVersions } from './remembered-versions.ts';
import type { FederatedBrains, FederatedServeOptions } from './types.ts';

const opened: { close(): Promise<void> }[] = [];

afterEach(async () => {
  while (opened.length > 0) await opened.pop()?.close();
});

const brain = { id: 'id-notes', scope: 'acme', name: 'notes' };

function reachedThrough(send: (request: Request) => Promise<Response>): FederatedBrains {
  return {
    list: async () => [brain],
    call: (_brain, call) =>
      forwardToolCall(send, 'https://brain.invalid/mcp', {}, call, () =>
        toolError('brain-unavailable', 'No brain.'),
      ),
  };
}

function served(brains: FederatedBrains, options: FederatedServeOptions) {
  const serve = createFederatedMcpFetch('0.0.0');
  return async (request: Request) =>
    serve(request, await request.clone().json(), brains, {
      identity: { connectionId: request.headers.get('openknowledge-session-id') ?? undefined },
      ...options,
    });
}

function brainInCloud(files: Record<string, string> = { 'plan.md': 'one\ntwo\n' }) {
  const store = memoryStore(files);
  let exec = testExecDeps(store);
  const serve = createBrainMcpFetch();
  const host = async (request: Request) =>
    serve(request, await request.clone().json(), {
      exec,
      caller: brainCaller('alex', Object.fromEntries(request.headers)),
      project: { scope: brain.scope, name: brain.name },
      version: '0.0.0',
    });
  return {
    host,
    front: served(reachedThrough(host), { cloudHosted: true }),
    forget() {
      exec = testExecDeps(store);
    },
  };
}

async function connected(send: (request: Request) => Promise<Response>) {
  const client = await connectFetchMcpClient('https://agent.invalid/mcp', (url, init) => {
    const headers = new Headers(init?.headers);
    headers.set('openknowledge-session-id', 'agent-1');
    return send(new Request(String(url), { ...(init as RequestInit), headers }));
  });
  opened.push(client);
  return (command: string) =>
    client.callTool({ name: 'exec', arguments: { command, brain: 'acme/notes' } });
}

const REWRITE = "printf 'ONE\\n' > plan.md";

test('what a Cloud brain says it has shown passes its front server and stays between it and the background process', async () => {
  const cloud = brainInCloud();
  const remembering = await connected(
    served(reachedThrough(cloud.front), { rememberedVersions: new RememberedVersions() }),
  );
  const direct = await connected(cloud.front);
  const unforwarded = await connected(cloud.host);

  for (const exec of [remembering, direct])
    expect(await exec('cat plan.md')).toMatchObject({
      structuredContent: { stdout: 'one\ntwo\n' },
    });
  cloud.forget();

  const refused = await direct(REWRITE);
  expect(refused.structuredContent).toMatchObject({ error: { code: 'overwrite-unread' } });
  const saved = await remembering(REWRITE);
  expect(saved.structuredContent).toMatchObject({ exitCode: 0, wrote: [{ op: 'update' }] });
  const read = 'cat plan.md';
  for (const answer of [
    await direct(read),
    await unforwarded(read),
    await remembering(read),
    saved,
  ])
    expect(answer._meta).toBeUndefined();
});

test('a page read among more than 200 can still be rewritten after the brain forgot it', async () => {
  const names = Array.from(
    { length: 210 },
    (_, page) => `page-${String(page).padStart(3, '0')}.md`,
  );
  const cloud = brainInCloud(Object.fromEntries(names.map((name) => [name, 'one\ntwo\n'])));
  const exec = await connected(
    served(reachedThrough(cloud.front), { rememberedVersions: new RememberedVersions() }),
  );
  await exec('cat *.md');
  cloud.forget();

  const saved = await exec("printf 'ONE\\n' > page-000.md");

  expect(saved.structuredContent).toMatchObject({ exitCode: 0, wrote: [{ op: 'update' }] });
});

const agent = { session: 'agent-1', brainId: 'id-notes' };
const answer = (shown: Record<string, string>): CallToolResult => ({
  content: [],
  _meta: shownVersionsMeta(shown),
});

test('a command takes along every version that this agent was told in this brain in the last five minutes', () => {
  let now = 0;
  const versions = new RememberedVersions(() => now);
  versions.remember(agent, answer({ '/brain/old.md': 'e1.1' }));
  now += 1;
  versions.remember(agent, answer({ '/brain/a.md': 'e1.1', '/brain/x/b.md': 'e1~1.4' }));
  versions.remember({ ...agent, session: 'agent-2' }, answer({ '/brain/theirs.md': 'e1.1' }));
  versions.remember({ ...agent, brainId: 'id-other' }, answer({ '/brain/there.md': 'e1.1' }));

  now += DUPLICATE_WINDOW_MS - 1;
  expect(versions.toldTo(agent, "sed -i 's/a/b/' *.md")).toEqual({
    '/brain/a.md': 'e1.1',
    '/brain/x/b.md': 'e1~1.4',
  });
  now += 1;
  expect(versions.toldTo(agent, 'cat a.md')).toBeUndefined();
});

test.each([
  { later: 'e1.3', known: 'e1.3', what: 'shows the page again' },
  { later: 'e1~1.3', known: 'e1~1.3', what: 'shows it up to an older version' },
  { later: 'e1~u2.3', known: 'e1~1.3', what: 'shows nothing' },
  { later: 'e1.0', known: 'e1.1', what: 'arrives late' },
  { later: 'e2~u1.1', known: undefined, what: 'is about a new page at that path' },
])('an answer that $what turns version 1 into $known', ({ later, known }) => {
  const versions = new RememberedVersions();
  versions.remember(agent, answer({ '/brain/a.md': 'e1.1' }));
  versions.remember(agent, answer({ '/brain/a.md': later }));

  expect(versions.toldTo(agent, 'true')).toEqual(known ? { '/brain/a.md': known } : undefined);
});

test.each([
  { later: 'e1.3', what: 'shows the page again', isStillKnown: true },
  { later: 'e1.1', what: 'arrives late', isStillKnown: false },
])(
  'an answer that $what keeps version 3 for five more minutes: $isStillKnown',
  ({ later, isStillKnown }) => {
    let now = 0;
    const versions = new RememberedVersions(() => now);
    versions.remember(agent, answer({ '/brain/a.md': 'e1.3' }));
    now += DUPLICATE_WINDOW_MS - 1;
    versions.remember(agent, answer({ '/brain/a.md': later }));
    now += 1;

    expect(versions.toldTo(agent, 'true') !== undefined).toBe(isStillKnown);
  },
);

test('a command takes along at most 200 versions, of the pages it names first and then the ones told last', () => {
  const versions = new RememberedVersions();
  for (let page = 0; page < 210; page += 1)
    versions.remember(agent, answer({ [`/brain/page-${page}.md`]: 'e1.1' }));

  const sent = Object.keys(versions.toldTo(agent, 'cat page-3.md') ?? {});

  expect(sent).toHaveLength(200);
  expect(sent.slice(0, 2)).toEqual(['/brain/page-3.md', '/brain/page-209.md']);
  expect(sent).not.toContain('/brain/page-9.md');
});
