export const ROUND_READS = {
  test: './browser-compat.test.ts',
  reads:
    'all that the agent registry loads, where a Node built-in or the server package would break the renderer',
  roots: ['packages/core/src/agent-registry/index.ts'],
};
