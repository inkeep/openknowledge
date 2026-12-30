import { afterEach, expect, test, vi } from 'vitest';
import type { FederatedBrains, FederatedServeOptions } from './types.ts';

const ready = vi.hoisted(() => ({ text: undefined as string | undefined }));
vi.mock('./ready-cloud-tools.generated.ts', () => ({
  get READY_CLOUD_TOOLS() {
    return ready.text;
  },
}));

afterEach(() => {
  ready.text = undefined;
  vi.resetModules();
});

const brains = {
  list: async () => [],
  call: async () => ({ content: [] }),
  callApi: async () => ({ content: [] }),
} satisfies FederatedBrains;

const MODERN = '2026-07-28';

async function listed(
  version: string,
  options: FederatedServeOptions = { cloudHosted: true },
): Promise<string> {
  const { createFederatedMcpFetch } = await import('./http.ts');
  const body = {
    jsonrpc: '2.0',
    id: 7,
    method: 'tools/list',
    params:
      version === MODERN
        ? {
            _meta: {
              'io.modelcontextprotocol/protocolVersion': version,
              'io.modelcontextprotocol/clientInfo': { name: 'test', version: '1' },
              'io.modelcontextprotocol/clientCapabilities': {},
            },
          }
        : {},
  };
  const response = await createFederatedMcpFetch('1.2.3')(
    new Request('https://app.example/mcp', {
      method: 'POST',
      headers: {
        accept: 'application/json, text/event-stream',
        'content-type': 'application/json',
        'mcp-method': 'tools/list',
        'mcp-protocol-version': version,
      },
      body: JSON.stringify(body),
    }),
    body,
    brains,
    options,
  );
  expect(response.status).toBe(200);
  return `${response.headers.get('content-type')}\n${await response.text()}`;
}

const toolsIn = (answer: string): string =>
  JSON.stringify(JSON.parse(answer.slice(answer.indexOf('{'))).result.tools);

test.each(['2025-06-18', MODERN])(
  'a prepared tool list gives the same answer, byte for byte, to a %s client',
  async (version) => {
    const named = {
      cloudHosted: true as const,
      projectIndex: async () => [{ name: 'field-notes' }],
    };
    const built = await listed(version);
    const builtNamed = await listed(version, named);
    vi.resetModules();
    ready.text = toolsIn(built);
    expect(await listed(version)).toBe(built);
    expect(await listed(version, named)).toBe(builtNamed);
    expect(builtNamed).toContain('field-notes');
    expect(built).not.toContain('field-notes');
  },
);

test('a prepared tool list is not used on this computer, where the tools are others', async () => {
  ready.text = '[]';
  expect(toolsIn(await listed(MODERN, {}))).toContain('"exec"');
  expect(toolsIn(await listed(MODERN))).toBe('[]');
});
