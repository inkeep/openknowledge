import { expect, onTestFinished, test } from 'vitest';
import { connectFetchMcpClient } from '../../client.test-helper.ts';
import { testExecDeps } from '../exec-tool.test-helper.ts';
import { createBrainMcpFetch } from '../server.ts';
import { brainCaller } from './caller.ts';

test('exec returns a thrown action refusal as a structured MCP error and matching text', async () => {
  const stale = new Error('Access changed');
  const serve = createBrainMcpFetch();
  const client = await connectFetchMcpClient(
    'https://brain.invalid/mcp',
    async (url, init) => {
      const request = new Request(String(url), init);
      return serve(request, await request.clone().json(), {
        caller: brainCaller('principal', {}),
        version: '0.0.0',
        exec: {
          ...testExecDeps(),
          shell: async () => {
            throw stale;
          },
        },
        mapActionRefusal: (error) =>
          error === stale
            ? { code: 'brain-action-stale', message: 'Check access again.', retryable: true }
            : undefined,
      });
    },
    { era: 'modern' },
  );
  onTestFinished(() => client.close());

  const result = await client.callTool({ name: 'exec', arguments: { command: 'cat notes.md' } });
  expect(result.isError).toBe(true);
  expect(result.structuredContent).toMatchObject({
    exitCode: 1,
    wrote: [],
    error: {
      code: 'brain-action-stale',
      message: 'Check access again. Nothing was applied.',
      retryable: true,
    },
  });
  expect(result.content).toEqual([
    { type: 'text', text: JSON.stringify(result.structuredContent) },
  ]);
});
