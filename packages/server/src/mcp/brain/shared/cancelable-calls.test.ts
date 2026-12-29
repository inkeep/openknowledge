import { expect, test, vi } from 'vitest';
import { cancelableCalls } from './cancelable-calls.ts';

const PIECE_BYTES = 64 * 1024;

const call = { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'search' } };
const request = () => new Request('https://brain.example/mcp', { method: 'POST' });

test('a large JSON answer can be read in 64 KiB pieces, and its call has ended by the time it is returned', async () => {
  const clear = vi.fn();
  const result = { text: 'x'.repeat(200_000) };

  const response = await cancelableCalls(clear)(request(), call, async () =>
    Response.json({ jsonrpc: '2.0', id: 1, result }),
  );

  expect(clear).toHaveBeenCalledOnce();
  const reader = response.body?.getReader({ mode: 'byob' });
  const pieces: Uint8Array[] = [];
  for (;;) {
    const piece = await reader?.read(new Uint8Array(PIECE_BYTES));
    if (piece === undefined || piece.done) break;
    pieces.push(piece.value);
  }
  expect(pieces[0]?.byteLength).toBe(PIECE_BYTES);
  expect(JSON.parse(Buffer.concat(pieces).toString())).toMatchObject({ result });
});

test('an event stream keeps its call open until the stream has ended', async () => {
  const clear = vi.fn();
  let events: ReadableStreamDefaultController<Uint8Array> | undefined;
  const response = await cancelableCalls(clear)(
    request(),
    call,
    async () =>
      new Response(
        new ReadableStream<Uint8Array>({
          start(controller) {
            events = controller;
          },
        }),
        { headers: { 'content-type': 'text/event-stream' } },
      ),
  );
  events?.enqueue(new TextEncoder().encode('data: {}\n\n'));
  const reader = response.body?.getReader();
  expect(new TextDecoder().decode((await reader?.read())?.value)).toBe('data: {}\n\n');
  expect(clear).not.toHaveBeenCalled();

  events?.close();

  expect((await reader?.read())?.done).toBe(true);
  await vi.waitFor(() => expect(clear).toHaveBeenCalledOnce());
});
