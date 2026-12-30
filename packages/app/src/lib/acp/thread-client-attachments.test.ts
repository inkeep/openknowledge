import { parseThreadClientFrame } from '@inkeep/openknowledge-core/acp/thread-protocol';
import { afterEach, describe, expect, onTestFinished, test, vi } from 'vitest';
import * as Y from 'yjs';
import { showPageOnScreen } from './page-on-screen';
import { AgentThreadClient } from './thread-client';

class Socket {
  static OPEN = 1;
  static instances: Socket[] = [];
  static initialReadyState = 1;
  readyState = Socket.initialReadyState;
  sent: string[] = [];
  onopen: (() => void) | null = null;
  onclose: ((event: { code: number }) => void) | null = null;
  onmessage: ((event: { data: string }) => void) | null = null;
  constructor() {
    Socket.instances.push(this);
  }
  send(raw: string): void {
    this.sent.push(raw);
  }
  close(): void {
    this.readyState = 3;
  }
}
const clients: AgentThreadClient[] = [];
function connect(maxFrameBytes?: number, brainFiles = false, shownPage = false) {
  vi.stubGlobal('WebSocket', Socket);
  const client = new AgentThreadClient();
  clients.push(client);
  client.setUrl('ws://test/collab/thread');
  const socket = Socket.instances.at(-1);
  if (socket === undefined) throw new Error('No socket');
  socket.onopen?.();
  client.receiveServerFrame(
    JSON.stringify({
      op: 'threads',
      threads: [],
      ...(maxFrameBytes === undefined
        ? {}
        : {
            attachmentCapabilities: {
              pathOnly: true,
              maxFrameBytes,
              ...(brainFiles ? { projectFiles: true } : {}),
              ...(shownPage ? { shownPage: true } : {}),
            },
          }),
    }),
  );
  socket.sent = [];
  return { client, socket };
}
afterEach(() => {
  for (const client of clients.splice(0)) client.setUrl(null);
  Socket.instances = [];
  Socket.initialReadyState = 1;
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  vi.useRealTimers();
});
test('an encoded multibyte passage over the local frame ceiling is refused without sending it', async () => {
  const { client, socket } = connect(1024 * 1024);
  const passage = '界'.repeat((700 * 1024) / 3);
  const receipt = await client.promptAndConfirm('thread', passage, [
    {
      kind: 'blob',
      name: 'passage',
      mimeType: 'text/plain',
      textPayload: true,
      data: 'x'.repeat(500 * 1024),
      sizeBytes: 500 * 1024,
    },
  ]);
  expect(receipt).toMatchObject({ kind: 'refused' });
  expect(socket.sent.map(parseThreadClientFrame).filter((frame) => frame?.op === 'prompt')).toEqual(
    [],
  );
});

test.each(['create', 'resume', 'steer'] as const)(
  'an oversized %s frame is rejected with its originating request',
  async (op) => {
    const { client, socket } = connect(1024 * 1024);
    const text = 'x'.repeat(1024 * 1024);
    if (op === 'create')
      await expect(
        client.createThread({ agent: { source: 'custom', id: 'echo' }, prompt: text }),
      ).rejects.toThrow('Message too large');
    else if (op === 'resume')
      await expect(client.resumeThread('thread', text)).rejects.toThrow('Message too large');
    else
      expect(await client.steerAndConfirm('thread', text)).toMatchObject({
        kind: 'refused',
        message: expect.stringContaining('Message too large'),
      });
    expect(socket.sent.map(parseThreadClientFrame).filter((frame) => frame?.op === op)).toEqual([]);
  },
);

describe.each([
  {
    server: 'an older server',
    maxFrameBytes: undefined,
    reads: 'as text, with no attachment kind it does not know',
  },
  { server: 'a server that reads paths', maxFrameBytes: 1024 * 1024, reads: 'as attachments' },
])('$server', ({ maxFrameBytes, reads }) => {
  test.each(['create', 'prompt', 'steer', 'resume'] as const)(
    `gets the paths of a %s ${reads}`,
    async (op) => {
      const { client, socket } = connect(maxFrameBytes);
      const parts = [
        {
          kind: 'path' as const,
          name: 'private.pdf',
          path: '/Downloads/private.pdf',
          attachmentKind: 'file' as const,
          sizeBytes: 4,
        },
      ];
      const pending =
        op === 'create'
          ? client
              .createThread({
                agent: { source: 'custom', id: 'echo' },
                prompt: 'read',
                attachments: parts,
              })
              .catch(() => null)
          : op === 'resume'
            ? client.resumeThread('thread', 'read', parts).catch(() => null)
            : op === 'steer'
              ? client.steerAndConfirm('thread', 'read', parts)
              : client.promptAndConfirm('thread', 'read', parts);
      await vi.waitFor(() =>
        expect(socket.sent.map(parseThreadClientFrame).some((frame) => frame?.op === op)).toBe(
          true,
        ),
      );
      const frame = socket.sent.map(parseThreadClientFrame).find((frame) => frame?.op === op);
      if (frame === undefined || frame === null || !('attachments' in frame))
        throw new Error('No draft frame');
      expect(frame.attachments).toEqual(maxFrameBytes === undefined ? [] : parts);
      expect('content' in frame ? frame.content : frame.prompt).toBe(
        maxFrameBytes === undefined ? 'read\n\n/Downloads/private.pdf' : 'read',
      );
      client.receiveServerFrame(
        JSON.stringify({ op: 'error', code: 'bad-frame', reqId: frame.reqId, message: 'rejected' }),
      );
      await pending;
    },
  );
});

test('the cloud frame budget admits a passage that the local budget refuses', async () => {
  const { client, socket } = connect(8 * 1024 * 1024);
  const pending = client.promptAndConfirm('thread', '界'.repeat(500_000));
  await vi.waitFor(() =>
    expect(socket.sent.map(parseThreadClientFrame).some((frame) => frame?.op === 'prompt')).toBe(
      true,
    ),
  );
  client.receiveServerFrame(
    JSON.stringify({
      op: 'threads',
      threads: [],
      attachmentCapabilities: { pathOnly: true, maxFrameBytes: 8 * 1024 * 1024 },
    }),
  );
  expect(await pending).toEqual({ kind: 'accepted' });
});

test('a socket overflow refuses the outstanding draft promptly', async () => {
  const { client, socket } = connect();
  const pending = client.promptAndConfirm('thread', 'keep this exact draft');
  await vi.waitFor(() =>
    expect(socket.sent.map(parseThreadClientFrame).some((frame) => frame?.op === 'prompt')).toBe(
      true,
    ),
  );
  socket.readyState = 3;
  socket.onclose?.({ code: 1009 });
  expect(await pending).toMatchObject({
    kind: 'refused',
    message: expect.stringContaining('Message too large'),
  });
});

test('overlapping sends keep their own refusal and acceptance receipts', async () => {
  const { client, socket } = connect();
  const first = client.promptAndConfirm('thread', 'first draft');
  const second = client.steerAndConfirm('thread', 'second draft');
  await vi.waitFor(() =>
    expect(socket.sent.map(parseThreadClientFrame).some((frame) => frame?.op === 'prompt')).toBe(
      true,
    ),
  );
  const frame = socket.sent.map(parseThreadClientFrame).find((frame) => frame?.op === 'prompt');
  if (frame?.op !== 'prompt') throw new Error('No first frame');
  client.receiveServerFrame(
    JSON.stringify({
      op: 'error',
      reqId: frame.reqId,
      code: 'bad-frame',
      message: 'first rejected',
    }),
  );
  expect(await first).toMatchObject({ kind: 'refused', message: 'first rejected' });
  await vi.waitFor(() =>
    expect(socket.sent.map(parseThreadClientFrame).some((frame) => frame?.op === 'steer')).toBe(
      true,
    ),
  );
  client.receiveServerFrame(JSON.stringify({ op: 'threads', threads: [] }));
  expect(await second).toEqual({ kind: 'accepted' });
});

test('an old server bad-frame without an id refuses the latest outstanding send', async () => {
  const { client, socket } = connect();
  const pending = client.promptAndConfirm('thread', 'preserve me');
  await vi.waitFor(() =>
    expect(socket.sent.map(parseThreadClientFrame).some((frame) => frame?.op === 'prompt')).toBe(
      true,
    ),
  );
  client.receiveServerFrame(
    JSON.stringify({ op: 'error', code: 'bad-frame', message: 'old server rejected frame' }),
  );
  expect(await pending).toMatchObject({ kind: 'refused', message: 'old server rejected frame' });
});

test('an unrelated roster cannot confirm a send on an acknowledgment-capable host', async () => {
  vi.useFakeTimers();
  const { client, socket } = connect(1024 * 1024);
  client.receiveServerFrame(
    JSON.stringify({
      op: 'threads',
      threads: [],
      attachmentCapabilities: {
        pathOnly: true,
        maxFrameBytes: 1024 * 1024,
        sendAcknowledgements: true,
      },
    }),
  );
  let settled = false;
  const pending = client.promptAndConfirm('thread', 'keep until acknowledged').then((result) => {
    settled = true;
    return result;
  });
  await vi.waitFor(() =>
    expect(socket.sent.map(parseThreadClientFrame).some((frame) => frame?.op === 'prompt')).toBe(
      true,
    ),
  );
  const frame = socket.sent.map(parseThreadClientFrame).find((frame) => frame?.op === 'prompt');
  if (frame?.op !== 'prompt') throw new Error('No prompt');
  client.receiveServerFrame(JSON.stringify({ op: 'threads', threads: [] }));
  await vi.advanceTimersByTimeAsync(0);
  expect(settled).toBe(false);
  client.receiveServerFrame(JSON.stringify({ op: 'message_accepted', reqId: frame.reqId }));
  expect(await pending).toEqual({ kind: 'accepted' });
});

test('a send waiting for a reconnect is delivered once the socket opens', async () => {
  const { client, socket } = connect();
  socket.readyState = 3;
  socket.onclose?.({ code: 1006 });
  Socket.initialReadyState = 0;
  const pending = client.promptAndConfirm('thread', 'draft during reconnect');
  await vi.waitFor(() => expect(Socket.instances).toHaveLength(2));
  const reconnecting = Socket.instances.at(-1);
  if (reconnecting === undefined) throw new Error('No reconnecting socket');
  expect(
    reconnecting.sent.map(parseThreadClientFrame).some((frame) => frame?.op === 'prompt'),
  ).toBe(false);
  reconnecting.readyState = 1;
  reconnecting.onopen?.();
  client.receiveServerFrame(JSON.stringify({ op: 'threads', threads: [] }));
  await vi.waitFor(() =>
    expect(
      reconnecting.sent.map(parseThreadClientFrame).filter((frame) => frame?.op === 'prompt'),
    ).toHaveLength(1),
  );
  client.receiveServerFrame(JSON.stringify({ op: 'threads', threads: [] }));
  expect(await pending).toEqual({ kind: 'accepted' });
});

test('attachment error logging contains its bounded code without the file diagnostic', () => {
  const warning = vi.spyOn(console, 'warn').mockImplementation(() => {});
  const { client } = connect();
  client.receiveServerFrame(
    JSON.stringify({
      op: 'error',
      code: 'bad-frame',
      message: '/Downloads/nonce-frame-private.pdf',
    }),
  );
  expect(warning).toHaveBeenCalledWith('[agent-threads] server error frame:', 'bad-frame');
  expect(JSON.stringify(warning.mock.calls)).not.toContain('nonce-frame-private');
});

test('a first cloud send waits for the host budget and attachment capabilities', async () => {
  vi.useFakeTimers();
  vi.stubGlobal('WebSocket', Socket);
  const client = new AgentThreadClient();
  clients.push(client);
  client.setUrl('ws://cloud/collab/thread');
  const socket = Socket.instances.at(-1);
  if (socket === undefined) throw new Error('No socket');
  socket.onopen?.();
  const pending = client
    .createThread({ agent: { source: 'custom', id: 'echo' }, prompt: 'x'.repeat(1_500_000) })
    .catch((error: unknown) => error);
  await vi.advanceTimersByTimeAsync(0);
  expect(
    socket.sent.map(parseThreadClientFrame).filter((frame) => frame?.op === 'create'),
  ).toHaveLength(0);
  client.receiveServerFrame(
    JSON.stringify({
      op: 'threads',
      threads: [],
      attachmentCapabilities: { pathOnly: true, maxFrameBytes: 8 * 1024 * 1024 },
    }),
  );
  await vi.advanceTimersByTimeAsync(0);
  const create = socket.sent.map(parseThreadClientFrame).find((frame) => frame?.op === 'create');
  expect(create?.op).toBe('create');
  if (create?.op !== 'create') throw new Error('No create frame');
  client.receiveServerFrame(
    JSON.stringify({
      op: 'error',
      code: 'bad-frame',
      reqId: create.reqId,
      message: 'test rejection',
    }),
  );
  await pending;
});

test('a same-URL reconnect waits for its own legacy handshake before sending paths', async () => {
  const { client, socket } = connect(1024 * 1024);
  client.receiveServerFrame(
    JSON.stringify({
      op: 'threads',
      threads: [],
      attachmentCapabilities: {
        pathOnly: true,
        maxFrameBytes: 1048576,
        sendAcknowledgements: true,
      },
    }),
  );
  const originalRoster = client.getInitialRosterThreadIds();
  socket.close();
  socket.onclose?.({ code: 1006 });
  const receipt = client.promptAndConfirm('thread', 'read', [
    {
      kind: 'path',
      path: '/Downloads/reconnect.pdf',
      name: 'reconnect.pdf',
      attachmentKind: 'file',
      sizeBytes: 4,
    },
  ]);
  await vi.waitFor(() => expect(Socket.instances).toHaveLength(2));
  const next = Socket.instances[1];
  if (next === undefined) throw new Error('No replacement socket');
  next.onopen?.();
  await Promise.resolve();
  await Promise.resolve();
  expect(next.sent.map(parseThreadClientFrame).filter((frame) => frame?.op === 'prompt')).toEqual(
    [],
  );
  client.receiveServerFrame(JSON.stringify({ op: 'threads', threads: [] }));
  await vi.waitFor(() =>
    expect(next.sent.map(parseThreadClientFrame).some((frame) => frame?.op === 'prompt')).toBe(
      true,
    ),
  );
  expect(
    next.sent.map(parseThreadClientFrame).find((frame) => frame?.op === 'prompt'),
  ).toMatchObject({ content: 'read\n\n/Downloads/reconnect.pdf', attachments: [] });
  client.receiveServerFrame(JSON.stringify({ op: 'threads', threads: [] }));
  expect(await receipt).toEqual({ kind: 'accepted' });
  expect(client.getInitialRosterThreadIds()).toBe(originalRoster);
});

async function sentAttachments(
  client: AgentThreadClient,
  socket: Socket,
  parts: Parameters<AgentThreadClient['promptAndConfirm']>[2],
) {
  const pending = client.promptAndConfirm('thread', 'read', parts);
  await vi.waitFor(() =>
    expect(socket.sent.map(parseThreadClientFrame).some((frame) => frame?.op === 'prompt')).toBe(
      true,
    ),
  );
  const frame = socket.sent.map(parseThreadClientFrame).find((frame) => frame?.op === 'prompt');
  if (frame === undefined || frame === null || !('attachments' in frame))
    throw new Error('No draft frame');
  client.receiveServerFrame(
    JSON.stringify({ op: 'error', code: 'bad-frame', reqId: frame.reqId, message: 'rejected' }),
  );
  await pending;
  return frame.attachments;
}

const brainParts = [
  { kind: 'project-file' as const, path: 'notes/index.md', name: 'index', open: true as const },
  { kind: 'project-file' as const, path: 'plans/roadmap.md', name: 'roadmap' },
];

test('a server without brain-file support gets mentions as files and no open page', async () => {
  const { client, socket } = connect(1024 * 1024);
  expect(await sentAttachments(client, socket, brainParts)).toEqual([
    { kind: 'file', path: 'plans/roadmap.md', name: 'roadmap' },
  ]);
});

test('a server that supports brain files gets them unchanged', async () => {
  const { client, socket } = connect(1024 * 1024, true);
  expect(await sentAttachments(client, socket, brainParts)).toEqual(brainParts);
});

test('the open page is offered only while the connected host delivers it', () => {
  expect(connect(1024 * 1024).client.getDeliversOpenFile()).toBe(false);
  expect(connect().client.getDeliversOpenFile()).toBe(false);
  expect(connect(1024 * 1024, true).client.getDeliversOpenFile()).toBe(true);
});

test('every message about the page on screen says which version of it was shown', async () => {
  const document = new Y.Doc();
  document.getText('source').insert(0, 'text');
  onTestFinished(
    showPageOnScreen({
      path: 'notes/index.md',
      provider: { document, isSynced: true, unsyncedChanges: 0 },
    }),
  );
  const sendAll = async ({ client, socket }: ReturnType<typeof connect>, path: string) => {
    const page = { kind: 'project-file' as const, path, name: 'page', open: true as const };
    client.prompt('thread', 'read', [page]);
    client.steer('thread', 'read', [page]);
    client
      .createThread({ agent: { source: 'custom', id: 'echo' }, prompt: 'read', documentPath: path })
      .catch(() => undefined);
    await vi.waitFor(() => expect(socket.sent).toHaveLength(3));
    return socket.sent
      .map(parseThreadClientFrame)
      .map((frame) => (frame !== null && 'shownPage' in frame ? frame.shownPage : undefined));
  };
  const version = { path: 'notes/index.md', version: expect.any(String) };
  expect(await sendAll(connect(1024 * 1024, true, true), 'notes/index.md')).toEqual([
    version,
    version,
    version,
  ]);
  const nothing = [undefined, undefined, undefined];
  expect(await sendAll(connect(1024 * 1024, true, true), 'plans/roadmap.md')).toEqual(nothing);
  expect(await sendAll(connect(1024 * 1024, true), 'notes/index.md')).toEqual(nothing);
});

test('older servers strip refIndex and get numbered path lines while comment-request servers keep refIndex', async () => {
  const numbered = [
    { kind: 'project-file' as const, path: '$old.md', name: '$old', refIndex: 1 },
    { kind: 'folder' as const, path: 'team$west', name: 'team$west', refIndex: 2 },
  ];
  const older = connect(1024 * 1024, true);
  older.client.prompt('thread', 'Compare [attached file 1] in [attached folder 2]', numbered);
  await vi.waitFor(() => expect(older.socket.sent).toHaveLength(1));
  const olderFrame = parseThreadClientFrame(older.socket.sent[0] ?? '');
  expect(olderFrame).toMatchObject({
    op: 'prompt',
    content:
      'Compare [attached file 1] in [attached folder 2]\n\nAttached file [1]: $old.md\nAttached folder [2]: team$west',
    attachments: [
      { kind: 'project-file', path: '$old.md', name: '$old' },
      { kind: 'folder', path: 'team$west', name: 'team$west' },
    ],
  });

  const newer = connect(1024 * 1024, true);
  newer.client.receiveServerFrame(
    JSON.stringify({
      op: 'threads',
      threads: [],
      attachmentCapabilities: {
        pathOnly: true,
        projectFiles: true,
        commentRequests: true,
        maxFrameBytes: 1024 * 1024,
      },
    }),
  );
  newer.client.prompt('thread', 'Compare [attached file 1] in [attached folder 2]', numbered);
  await vi.waitFor(() => expect(newer.socket.sent).toHaveLength(1));
  const newerFrame = parseThreadClientFrame(newer.socket.sent[0] ?? '');
  expect(newerFrame).toMatchObject({
    op: 'prompt',
    content: 'Compare [attached file 1] in [attached folder 2]',
    attachments: numbered,
  });
});
