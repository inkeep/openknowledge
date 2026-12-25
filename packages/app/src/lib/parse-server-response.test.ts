import { afterEach, describe, expect, onTestFinished, test, vi } from 'vitest';
import { z } from 'zod';
import { BRAIN_OPEN, type BrainOpenState, setBrainOpenState } from './brain-open-store.ts';
import { parseServerResponse, parseSuccessOrWarn } from './parse-server-response.ts';

const BUSY = {
  type: 'urn:openknowledge:error:brain-busy',
  title: 'The project is still opening.',
};

function silencedWarnings() {
  const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
  onTestFinished(() => {
    warn.mockRestore();
  });
  return warn;
}

afterEach(() => {
  setBrainOpenState(BRAIN_OPEN);
});

describe('parseServerResponse', () => {
  test('hands over the body of a success untouched', async () => {
    const body = { renamed: [{ from: 'a', to: 'b' }] };
    expect(await parseServerResponse(Response.json(body), 'unused')).toEqual({ ok: true, body });
  });

  test('a success with no JSON to read is still a success', async () => {
    silencedWarnings();
    expect(await parseServerResponse(new Response(null, { status: 204 }), 'unused')).toEqual({
      ok: true,
      body: null,
    });
  });

  test.each([
    {
      refusal: 'a refusal that names its problem',
      body: {
        type: 'urn:openknowledge:error:document-already-exists',
        title: 'Destination already exists.',
      },
      title: 'Destination already exists.',
    },
    {
      refusal: 'a refusal that names no problem',
      body: { message: 'something broke' },
      title: 'Failed to rename path',
    },
    {
      refusal: 'a refusal after the brain failed to open',
      body: {
        type: 'urn:openknowledge:error:brain-open-failed',
        title: 'The project did not finish opening.',
      },
      title: "This brain couldn't finish opening, so editing is off.",
    },
    {
      refusal: 'a busy refusal while the brain is still opening',
      opening: { phase: 'checking', done: 1, total: 10 },
      body: BUSY,
      title: 'Finishing opening. You can edit in a few seconds.',
    },
    {
      refusal: 'a busy refusal once the brain is open',
      body: BUSY,
      title: BUSY.title,
    },
  ] satisfies ReadonlyArray<{
    refusal: string;
    opening?: BrainOpenState;
    body: object;
    title: string;
  }>)('$refusal reads as "$title"', async ({ opening = BRAIN_OPEN, body, title }) => {
    setBrainOpenState(opening);
    const refused = Response.json(body, { status: 503 });
    expect(await parseServerResponse(refused, 'Failed to rename path')).toEqual({
      ok: false,
      title,
      body,
    });
  });

  test('an error that is not JSON names its HTTP status and what could not be read', async () => {
    const res = new Response('<html>Bad Gateway</html>', { status: 502 });
    expect(await parseServerResponse(res, 'unused')).toEqual({
      ok: false,
      title: expect.stringMatching(/^Server error \(HTTP 502\): .+/),
      body: null,
    });
  });

  test.each([200, 500])(
    'a %i answer whose request is cancelled mid-body rejects as cancelled and logs nothing',
    async (status) => {
      const warn = silencedWarnings();
      const cancelled = new ReadableStream({
        start(controller) {
          controller.error(new DOMException('The operation was aborted.', 'AbortError'));
        },
      });
      await expect(
        parseServerResponse(new Response(cancelled, { status }), 'unused'),
      ).rejects.toMatchObject({ name: 'AbortError' });
      expect(warn).not.toHaveBeenCalled();
    },
  );
});

test('parseSuccessOrWarn reads a body of the expected shape, and falls back with a warning on any other', () => {
  const warn = silencedWarnings();
  const schema = z.object({ renamed: z.array(z.string()) });
  const read = (body: unknown) => parseSuccessOrWarn(schema, body, 'rename-path', 'fallback');

  expect(read({ renamed: ['a', 'b'] })).toEqual({ renamed: ['a', 'b'] });
  expect(warn).not.toHaveBeenCalled();
  expect(read({ unexpected: 'shape' })).toBe('fallback');
  expect(warn).toHaveBeenCalledOnce();
});
