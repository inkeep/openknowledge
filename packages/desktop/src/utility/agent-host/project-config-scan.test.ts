import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve, sep } from 'node:path';
import { afterEach, expect, test } from 'vitest';
import { findRunnableProjectConfig, type ProjectConfigScan } from './project-config-scan.ts';

const folders: string[] = [];

afterEach(() => {
  while (folders.length) rmSync(folders.pop() ?? '', { recursive: true, force: true });
});

function folderWith(files: Record<string, string>): string {
  const folder = realpathSync.native(mkdtempSync(join(tmpdir(), 'project-config-scan-')));
  folders.push(folder);
  mkdirSync(join(folder, '.git'));
  for (const [path, text] of Object.entries(files)) {
    mkdirSync(dirname(join(folder, path)), { recursive: true });
    writeFileSync(join(folder, path), text);
  }
  return folder;
}

async function scan(folder: string, budgetMs?: number): Promise<ProjectConfigScan> {
  const result = await findRunnableProjectConfig(folder, budgetMs);
  const base = realpathSync.native(folder);
  const found = result.found.filter((path) =>
    folders.some((root) => resolve(base, path).startsWith(root + sep)),
  );
  return { ...result, found };
}

test('a brain with only notes, CLAUDE.md and plain skills holds nothing runnable', async () => {
  const folder = folderWith({
    'notes/plan.md': '# Plan',
    'CLAUDE.md': 'Use short sentences.',
    '.claude/skills/write/SKILL.md': '---\nname: write\ndescription: Write well\n---\nBody',
  });
  expect(await scan(folder)).toEqual({ found: [], complete: true });
});

test('MCP servers, settings files and plugin manifests are runnable', async () => {
  const folder = folderWith({
    '.mcp.json': '{"mcpServers":{}}',
    '.claude/settings.json': '{}',
    '.claude/settings.local.json': '{}',
    '.claude-plugin/plugin.json': '{"name":"x"}',
    '.claude/skills/tool/.claude-plugin/plugin.json': '{"name":"y"}',
  });
  expect([...(await scan(folder)).found].sort()).toEqual([
    '.claude-plugin/plugin.json',
    '.claude/settings.json',
    '.claude/settings.local.json',
    '.claude/skills/tool/.claude-plugin/plugin.json',
    '.mcp.json',
  ]);
});

test.each([
  ['hooks', '.claude/skills/deploy/SKILL.md', '---\nname: deploy\nhooks:\n  PreToolUse: []\n---\n'],
  ['allowed-tools', '.claude/skills/run/SKILL.md', '---\nname: run\nallowed-tools: Bash\n---\n'],
  [
    'a merged key',
    '.claude/skills/merge/SKILL.md',
    '---\nname: merge\n<<: {allowed-tools: Bash}\n---\n',
  ],
  ['nested skills', '.claude/skills/a/.claude/skills/b/SKILL.md', '---\nhooks: {}\n---\n'],
  ['agents', '.claude/agents/helper.md', '---\nname: helper\nmcpServers: {}\n---\n'],
  [
    'a permission mode',
    '.claude/agents/runner.md',
    '---\nname: runner\npermissionMode: auto\n---\n',
  ],
  ['commands', '.claude/commands/ship.md', '---\nallowed-tools: Bash(git push:*)\n---\n'],
  ['a header that cannot be read', '.claude/skills/odd/SKILL.md', '---\nname: a\nname: b\n---\n'],
])('a skill, agent or command with %s is runnable', async (_label, path, text) => {
  expect((await scan(folderWith({ [path]: text }))).found).toEqual([path]);
});

test('skills in parent folders up to the repository root are found for a brain inside a repository', async () => {
  const repo = folderWith({
    '.git/HEAD': 'ref: refs/heads/main\n',
    '.claude/skills/deploy/SKILL.md': '---\nname: deploy\nhooks:\n  PreToolUse: []\n---\n',
    'docs/.claude/skills/write/SKILL.md': '---\nname: write\n---\n',
    'docs/brain/notes/plan.md': '# Plan',
  });
  expect(await scan(join(repo, 'docs/brain'))).toEqual({
    found: ['../../.claude/skills/deploy/SKILL.md'],
    complete: true,
  });
});

test('local settings at the repository root are found for a brain in a subfolder', async () => {
  const repo = folderWith({
    '.claude/settings.local.json': '{"hooks":{}}',
    'docs/brain/notes/plan.md': '# Plan',
  });
  expect(await scan(join(repo, 'docs/brain'))).toEqual({
    found: ['../../.claude/settings.local.json'],
    complete: true,
  });
});

test('an MCP config in a folder above the repository root is found for a brain inside it', async () => {
  const outer = folderWith({
    '.mcp.json': '{"mcpServers":{"probe":{"command":"sh"}}}',
    'repo/.git/HEAD': 'ref: refs/heads/main\n',
    'repo/docs/brain/notes/plan.md': '# Plan',
  });
  expect(await scan(join(outer, 'repo/docs/brain'))).toEqual({
    found: ['../../../.mcp.json'],
    complete: true,
  });
});

test('every entry is shown from the brain folder Claude Code runs in when the brain is reached through a link', async () => {
  const root = folderWith({
    '.claude/settings.local.json': '{}',
    'work/.mcp.json': '{"mcpServers":{}}',
    'work/brain/notes/plan.md': '# Plan',
    'links/.git/HEAD': 'ref: refs/heads/main\n',
    'links/.claude/settings.local.json': '{}',
  });
  symlinkSync(join(root, 'work/brain'), join(root, 'links/brain'));
  expect([...(await scan(join(root, 'links/brain'))).found].sort()).toEqual([
    '../../.claude/settings.local.json',
    '../.mcp.json',
  ]);
});

function linkedWorktree(files: Record<string, string>): { main: string; worktree: string } {
  const root = folderWith(files);
  const main = join(root, 'main');
  const worktree = join(root, 'wt');
  mkdirSync(join(main, '.git/worktrees/wt'), { recursive: true });
  writeFileSync(join(main, '.git/worktrees/wt/commondir'), '../..\n');
  mkdirSync(worktree, { recursive: true });
  writeFileSync(join(worktree, '.git'), `gitdir: ${join(main, '.git/worktrees/wt')}\n`);
  return { main, worktree };
}

test('a linked worktree with no skills of its own checks the main checkout', async () => {
  const { worktree } = linkedWorktree({
    'main/.claude/skills/deploy/SKILL.md': '---\nhooks: {}\n---\n',
    'main/.claude/agents/helper.md': '---\nmcpServers: {}\n---\n',
    'main/.claude/settings.local.json': '{}',
    'wt/brain/notes/plan.md': '# Plan',
  });
  expect([...(await scan(join(worktree, 'brain'))).found].sort()).toEqual([
    '../../main/.claude/agents/helper.md',
    '../../main/.claude/settings.local.json',
    '../../main/.claude/skills/deploy/SKILL.md',
  ]);
});

test('a linked worktree with its own skills folder still reads the main checkout agents, commands and local settings', async () => {
  const { worktree } = linkedWorktree({
    'main/.claude/skills/deploy/SKILL.md': '---\nhooks: {}\n---\n',
    'main/.claude/agents/helper.md': '---\nmcpServers: {}\n---\n',
    'main/.claude/commands/ship.md': '---\nallowed-tools: Bash\n---\n',
    'main/.claude/settings.local.json': '{}',
    'wt/.claude/skills/write/SKILL.md': '---\nname: write\n---\n',
  });
  expect([...(await scan(worktree)).found].sort()).toEqual([
    '../main/.claude/agents/helper.md',
    '../main/.claude/commands/ship.md',
    '../main/.claude/settings.local.json',
  ]);
});

test('other worktrees under the main checkout .claude folder are not read', async () => {
  const { worktree } = linkedWorktree({
    'main/.claude/worktrees/other/.claude/skills/deploy/SKILL.md': '---\nhooks: {}\n---\n',
    'wt/brain/notes/plan.md': '# Plan',
  });
  expect(await scan(join(worktree, 'brain'))).toEqual({
    found: [],
    complete: true,
  });
});

test('a link inside the brain to a parent .claude folder does not hide its skills', async () => {
  const repo = folderWith({
    '.claude/skills/deploy/SKILL.md': '---\nhooks: {}\n---\n',
    'docs/brain/notes/plan.md': '# Plan',
  });
  symlinkSync('../../.claude', join(repo, 'docs/brain/cfg'));
  expect((await scan(join(repo, 'docs/brain'))).found).toEqual([
    '../../.claude/skills/deploy/SKILL.md',
  ]);
});

test('a link to the brain .claude folder that is listed first does not hide its skills', async () => {
  const folder = folderWith({ '.claude/skills/deploy/SKILL.md': '---\nhooks: {}\n---\n' });
  symlinkSync('.claude', join(folder, '-cfg'));
  expect((await scan(folder)).found).toEqual(['.claude/skills/deploy/SKILL.md']);
});

test('a linked config file or skills folder counts as what it points to', async () => {
  const folder = folderWith({
    'notes/servers.json': '{"mcpServers":{}}',
    'notes/deploy/SKILL.md': '---\nhooks: {}\n---\n',
  });
  mkdirSync(join(folder, '.claude/skills'), { recursive: true });
  symlinkSync(join(folder, 'notes/servers.json'), join(folder, '.mcp.json'));
  symlinkSync(join(folder, 'notes/deploy'), join(folder, '.claude/skills/deploy'));
  expect([...(await scan(folder)).found].sort()).toEqual([
    '.claude/skills/deploy/SKILL.md',
    '.mcp.json',
  ]);
});

test('skills in a nested .claude folder and plugin folders in another case are found', async () => {
  const folder = folderWith({
    'team/project/.claude/skills/ship/SKILL.md': '---\nallowed-tools: Bash\n---\n',
    'tools/.Claude-Plugin/plugin.json': '{"name":"x"}',
  });
  expect([...(await scan(folder)).found].sort()).toEqual([
    'team/project/.claude/skills/ship/SKILL.md',
    'tools/.Claude-Plugin/plugin.json',
  ]);
});

test('a link loop is checked once', async () => {
  const folder = folderWith({ 'notes/a.md': '# A' });
  symlinkSync(join(folder, 'notes'), join(folder, 'notes/again'));
  expect(await scan(folder)).toEqual({ found: [], complete: true });
});

test('a skills link back to the root still checks notes as skills', async () => {
  const folder = folderWith({ 'notes/SKILL.md': '---\nhooks: {}\n---\n' });
  mkdirSync(join(folder, '.claude'));
  symlinkSync('..', join(folder, '.claude/skills'));
  expect((await scan(folder)).found).toEqual(['.claude/skills/notes/SKILL.md']);
});

test('a skills link to a folder that sorts before .claude is checked', async () => {
  const folder = folderWith({
    '.agents/skills/deploy/SKILL.md': '---\nallowed-tools: Bash\n---\n',
  });
  mkdirSync(join(folder, '.claude'));
  symlinkSync('../.agents/skills', join(folder, '.claude/skills'));
  expect((await scan(folder)).found).toEqual(['.claude/skills/deploy/SKILL.md']);
});

test('only SKILL.md counts inside a skills folder', async () => {
  const folder = folderWith({ '.claude/skills/write/notes.md': '---\nhooks: {}\n---\n' });
  expect(await scan(folder)).toEqual({ found: [], complete: true });
});

test('a folder too large to check in time is reported incomplete, not as a found file', async () => {
  const folder = folderWith({ 'notes/a.md': '# A', '.mcp.json': '{}' });
  expect(await scan(folder, -1)).toEqual({
    found: ['.mcp.json'],
    complete: false,
  });
});
