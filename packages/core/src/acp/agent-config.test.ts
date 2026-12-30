import { expect, test } from 'vitest';
import { groupAgentConfig } from './agent-config.ts';

test('parent configs keep their relative paths and group with the tools that read them', () => {
  const paths = [
    '../../.mcp.json',
    '../opencode.json',
    '.opencode/tool/format.ts',
    '.opencode/tools/search.ts',
    '.opencode/package.json',
    '../.github/hooks/start.json',
  ];
  expect(groupAgentConfig(paths, 'opencode')).toEqual([
    {
      readers: ['OpenCode'],
      paths: paths.slice(1, 5),
      readByAgent: true,
    },
    {
      readers: ['Claude Code', 'GitHub Copilot', 'Qwen Code'],
      paths: ['../../.mcp.json'],
      readByAgent: false,
    },
    {
      readers: ['GitHub Copilot'],
      paths: ['../.github/hooks/start.json'],
      readByAgent: false,
    },
  ]);
});
