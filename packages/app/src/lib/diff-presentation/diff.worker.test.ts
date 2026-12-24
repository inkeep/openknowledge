import { afterAll, beforeAll, expect, test, vi } from 'vitest';
import type { DiffJob, DiffReply, WorkerMessage } from './protocol';

const replies: WorkerMessage[] = [];
let readyReply: WorkerMessage | undefined;
const scope: {
  onmessage: ((event: MessageEvent<DiffJob>) => void) | null;
  postMessage: (reply: WorkerMessage) => void;
} = { onmessage: null, postMessage: (reply) => replies.push(reply) };

beforeAll(async () => {
  vi.stubGlobal('self', scope);
  await import('./diff.worker');
  readyReply = replies[0];
});
afterAll(() => vi.unstubAllGlobals());

function run(job: DiffJob): DiffReply {
  replies.length = 0;
  if (!scope.onmessage) throw new Error('Real worker handler was not installed');
  scope.onmessage({ data: job } as MessageEvent<DiffJob>);
  const reply = replies[0];
  if (!reply || 'kind' in reply) throw new Error('Real worker did not reply to comparison');
  return reply;
}

test('the worker announces that it is ready and answers with a rendered comparison', () => {
  expect(readyReply).toEqual({ kind: 'ready' });
  const reply = run({
    mode: 'rendered',
    identity: 'small',
    before: '# Before\n',
    after: '# After\n',
  });
  expect(reply).toMatchObject({
    mode: 'rendered',
    ok: true,
    stat: { additions: 1, deletions: 1 },
  });
  if (reply.ok && reply.mode === 'rendered') expect(reply.changes.length).toBeGreaterThan(0);
});

test('a source comparison answers with its hunks and changed-line counts', () => {
  const reply = run({
    mode: 'source',
    identity: 'source',
    before: 'unchanged\nold\n',
    after: 'unchanged\nnew\n',
  });
  expect(reply).toMatchObject({
    mode: 'source',
    ok: true,
    diff: { stat: { additions: 1, deletions: 1 } },
  });
  if (reply.ok && reply.mode === 'source')
    expect(reply.diff.fileDiff.hunks.length).toBeGreaterThan(0);
});

test('a small document with too many nodes to draw is refused', () => {
  const markdown = '- item\n'.repeat(4000);
  expect(markdown.length).toBeLessThan(200_000);
  expect(run({ mode: 'rendered', identity: 'list', before: markdown, after: markdown })).toEqual({
    mode: 'rendered',
    ok: false,
    reason: 'ceiling',
  });
});

test('a document too large to compare gets a bounded excerpt near its late change', () => {
  const prefix = 'unchanged\n'.repeat(30_000);
  const reply = run({
    mode: 'source',
    identity: 'large',
    before: `${prefix}old`,
    after: `${prefix}new`,
  });
  expect(reply).toMatchObject({
    mode: 'source',
    ok: false,
    reason: 'ceiling',
    preview: { nearFirstChange: true, truncated: true },
  });
  if (!reply.ok) {
    expect(reply.preview?.before).toContain('old');
    expect(reply.preview?.after).toContain('new');
    expect(reply.preview?.before.length).toBeLessThanOrEqual(20_000);
  }
});
