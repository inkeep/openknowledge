import type { CheckDefinition } from './types.ts';

export const bunCheck: CheckDefinition = {
  name: 'bun',
  run: async () => ({
    name: 'bun',
    status: 'pass',
    summary: 'OpenKnowledge no longer needs Bun',
  }),
};
