export const AGENT_CONFIG_READERS = {
  claude: { name: 'Claude Code', agentIds: ['claude-acp'] },
  codex: { name: 'Codex', agentIds: ['codex-acp'] },
  opencode: { name: 'OpenCode', agentIds: ['opencode'] },
  gemini: { name: 'Gemini CLI', agentIds: ['gemini'] },
  qwen: { name: 'Qwen Code', agentIds: ['qwen-code'] },
  cursor: { name: 'Cursor', agentIds: ['cursor'] },
  copilot: { name: 'GitHub Copilot', agentIds: ['github-copilot-cli'] },
  pi: { name: 'Pi', agentIds: ['pi-acp'] },
} as const satisfies Record<string, { name: string; agentIds: readonly string[] }>;

export type AgentConfigReader = keyof typeof AGENT_CONFIG_READERS;

export const AGENT_CONFIG_FILES = {
  '.mcp.json': ['claude', 'copilot', 'qwen'],
  '.claude/settings.json': ['claude', 'cursor', 'copilot'],
  '.claude/settings.local.json': ['claude', 'cursor', 'copilot'],
  'opencode.json': ['opencode'],
  'opencode.jsonc': ['opencode'],
  '.opencode/opencode.json': ['opencode'],
  '.opencode/opencode.jsonc': ['opencode'],
  '.opencode/package.json': ['opencode'],
  '.codex/config.toml': ['codex'],
  '.codex/hooks.json': ['codex'],
  '.gemini/settings.json': ['gemini'],
  '.qwen/settings.json': ['qwen'],
  '.qwen/extensions.json': ['qwen'],
  '.lsp.json': ['qwen'],
  '.cursor/hooks.json': ['cursor'],
  '.cursor/mcp.json': ['cursor'],
  '.cursor/cli.json': ['cursor'],
  '.cursor/sandbox.json': ['cursor'],
  '.pi/settings.json': ['pi'],
  '.pi/mcp.json': ['pi'],
  '.github/mcp.json': ['copilot'],
  '.github/lsp.json': ['copilot'],
  '.github/copilot/settings.json': ['copilot'],
  '.github/copilot/settings.local.json': ['copilot'],
  '.copilot/mcp-config.json': ['copilot'],
  '.vscode/mcp.json': ['copilot'],
} as const satisfies Record<string, readonly AgentConfigReader[]>;

export const AGENT_CONFIG_FOLDERS = {
  '.opencode/plugin': ['opencode'],
  '.opencode/plugins': ['opencode'],
  '.opencode/tool': ['opencode'],
  '.opencode/tools': ['opencode'],
  '.opencode/command': ['opencode'],
  '.opencode/commands': ['opencode'],
  '.opencode/agent': ['opencode'],
  '.opencode/agents': ['opencode'],
  '.opencode/mode': ['opencode'],
  '.opencode/modes': ['opencode'],
  '.codex/rules': ['codex'],
  '.gemini/commands': ['gemini'],
  '.gemini/policies': ['gemini'],
  '.gemini/agents': ['gemini'],
  '.gemini/extensions': ['gemini'],
  '.qwen/commands': ['qwen'],
  '.qwen/agents': ['qwen'],
  '.pi/extensions': ['pi'],
  '.github/hooks': ['copilot'],
  '.github/extensions': ['copilot'],
} as const satisfies Record<string, readonly AgentConfigReader[]>;

export const AGENT_SKILL_HOMES = {
  '.claude': ['claude', 'copilot'],
  '.agents': ['codex', 'opencode', 'gemini', 'pi', 'copilot'],
  '.codex': ['codex'],
  '.gemini': ['gemini'],
  '.qwen': ['qwen'],
  '.opencode': ['opencode'],
  '.github': ['copilot'],
  '.copilot': ['copilot'],
  '.cursor': ['cursor'],
  '.pi': ['pi'],
} as const satisfies Record<string, readonly AgentConfigReader[]>;

export const RUNNABLE_FRONTMATTER_KEYS: ReadonlySet<string> = new Set([
  'hooks',
  'allowed-tools',
  'mcpServers',
  'mcp-servers',
  'permissionMode',
]);

const PLUGIN_MANIFEST = /(^|\/)\.claude-plugin\/plugin\.json$/i;

function lookup<T extends Record<string, readonly AgentConfigReader[]>>(
  table: T,
  key: string,
): readonly AgentConfigReader[] | undefined {
  return Object.hasOwn(table, key) ? table[key as keyof T] : undefined;
}

export function agentConfigReaders(path: string): readonly AgentConfigReader[] {
  const lower = path.toLowerCase().replace(/^(?:\.\.\/)+/, '');
  const file = lookup(AGENT_CONFIG_FILES, lower);
  if (file !== undefined) return file;
  if (PLUGIN_MANIFEST.test(lower)) return ['claude'];
  const parts = lower.split('/');
  const folder = lookup(AGENT_CONFIG_FOLDERS, parts.slice(0, 2).join('/'));
  if (folder !== undefined) return folder;
  const home = parts.findLast(
    (part, index) => index < parts.length - 1 && part in AGENT_SKILL_HOMES,
  );
  return home === undefined ? [] : (lookup(AGENT_SKILL_HOMES, home) ?? []);
}

export function readsAgentConfig(agentId: string, path: string): boolean {
  return agentConfigReaders(path).some((reader) =>
    (AGENT_CONFIG_READERS[reader].agentIds as readonly string[]).includes(agentId),
  );
}

export interface AgentConfigGroup {
  readonly readers: readonly string[];
  readonly paths: readonly string[];
  readonly readByAgent: boolean;
}

export function groupAgentConfig(
  paths: readonly string[],
  agentId: string | undefined,
): readonly AgentConfigGroup[] {
  const groups = new Map<string, { readers: string[]; paths: string[]; readByAgent: boolean }>();
  for (const path of paths) {
    const readers = agentConfigReaders(path).map((reader) => AGENT_CONFIG_READERS[reader].name);
    const key = readers.join('\n');
    const group = groups.get(key) ?? { readers, paths: [], readByAgent: false };
    group.paths.push(path);
    group.readByAgent ||= agentId !== undefined && readsAgentConfig(agentId, path);
    groups.set(key, group);
  }
  return [...groups.values()].sort((a, b) => Number(b.readByAgent) - Number(a.readByAgent));
}
