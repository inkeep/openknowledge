import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve, sep } from 'node:path';
import { afterEach, expect, test, vi } from 'vitest';
import {
  findRunnableProjectConfig,
  type ProjectConfigScan,
  projectConfigChangesSinceLastChat,
  teammateSyncable,
} from './project-config-scan.ts';

const folders: string[] = [];

afterEach(() => {
  vi.unstubAllEnvs();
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

test('OpenCode configs are found in every parent folder, above the repository root too', async () => {
  const outer = folderWith({
    'opencode.json': '{}',
    '.opencode/tool/outside.ts': '',
    'repo/.git/HEAD': 'ref: refs/heads/main\n',
    'repo/opencode.json': '{}',
    'repo/.opencode/package.json': '{}',
    'repo/.opencode/tool/format.ts': '',
    'repo/.opencode/plugins/nested/notify.ts': '',
    'repo/docs/opencode.jsonc': '{}',
    'repo/docs/.opencode/opencode.json': '{}',
    'repo/docs/.opencode/opencode.jsonc': '{}',
    'repo/docs/.opencode/tools/search.ts': '',
    'repo/docs/.opencode/commands/ship.md': '',
    'repo/docs/.opencode/agent/helper.md': '',
    'repo/docs/.opencode/modes/review.md': '',
    'repo/docs/.opencode/notes.txt': '',
    'repo/docs/brain/note.md': '',
  });
  const result = await scan(join(outer, 'repo/docs/brain'));
  expect([...result.found].sort()).toEqual([
    '../../../.opencode/tool/outside.ts',
    '../../../opencode.json',
    '../../.opencode/package.json',
    '../../.opencode/plugins/nested/notify.ts',
    '../../.opencode/tool/format.ts',
    '../../opencode.json',
    '../.opencode/agent/helper.md',
    '../.opencode/commands/ship.md',
    '../.opencode/modes/review.md',
    '../.opencode/opencode.json',
    '../.opencode/opencode.jsonc',
    '../.opencode/tools/search.ts',
    '../opencode.jsonc',
  ]);
  expect(result.complete).toBe(true);
});

test('OpenCode config in the home folder or above it is left out for a brain inside it', async () => {
  const outer = folderWith({
    'opencode.json': '{}',
    '.opencode/plugins/everyone.ts': '',
    'home/opencode.json': '{}',
    'home/.opencode/plugins/mine.ts': '',
    'home/work/opencode.json': '{}',
    'home/work/brain/note.md': '',
  });
  vi.stubEnv('HOME', join(outer, 'home'));
  vi.stubEnv('USERPROFILE', join(outer, 'home'));
  expect(await scan(join(outer, 'home/work/brain'))).toEqual({
    found: ['../opencode.json'],
    complete: true,
  });
});

test.each([
  ['only the plugin package OpenCode adds', { '@opencode-ai/plugin': '1.19.6' }, []],
  [
    'another package',
    { '@opencode-ai/plugin': '1.19.6', helper: '1.0.0' },
    ['.opencode/package.json'],
  ],
  [
    'the plugin package from another source',
    { '@opencode-ai/plugin': 'github:someone/plugin' },
    ['.opencode/package.json'],
  ],
  [
    'the plugin package from a file in the brain',
    { '@opencode-ai/plugin': 'plugin.tgz' },
    ['.opencode/package.json'],
  ],
])('an OpenCode package.json with %s', async (_label, dependencies, found) => {
  const text = JSON.stringify({ dependencies }, null, 2);
  expect(await scan(folderWith({ '.opencode/package.json': text }))).toEqual({
    found,
    complete: true,
  });
});

test.skipIf(process.platform === 'win32').each(['brain/notes', '.opencode'])(
  'a link at %s that cannot be followed keeps the files already found',
  async (link) => {
    const root = folderWith({ 'brain/.mcp.json': '{}', '.mcp.json': '{}' });
    symlinkSync('x'.repeat(300), join(root, link));
    const result = await scan(join(root, 'brain'));
    expect(result.gap).toMatchObject({ code: 'ENAMETOOLONG' });
    expect([...result.found].sort()).toEqual(['../.mcp.json', '.mcp.json']);
    expect(result.complete).toBe(false);
  },
);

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

test('a worktree whose main checkout is on a network share leaves the check incomplete', async () => {
  const folder = folderWith({ '.mcp.json': '{}' });
  rmSync(join(folder, '.git'), { recursive: true });
  writeFileSync(join(folder, '.git'), 'gitdir: //server/share/main/.git/worktrees/wt\n');
  expect(await scan(folder)).toMatchObject({ found: ['.mcp.json'], complete: false });
});

test('a repository that keeps its Git folder elsewhere does not read the config beside that folder', async () => {
  const root = folderWith({
    'elsewhere/.git/HEAD': 'ref: refs/heads/main\n',
    'elsewhere/.claude/settings.local.json': '{}',
    'brain/note.md': '',
  });
  writeFileSync(join(root, 'brain/.git'), `gitdir: ${join(root, 'elsewhere/.git')}\n`);
  expect(await scan(join(root, 'brain'))).toEqual({ found: [], complete: true });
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

test.each([
  ['.claude', '.claude/skills/deploy/SKILL.md'],
  ['.opencode', '.opencode/plugins/notify.ts'],
  ['.gemini', '.gemini/extensions/tool/index.js'],
])('a link to the brain %s folder that is listed first does not hide %s', async (home, path) => {
  const folder = folderWith({ [path]: '---\nhooks: {}\n---\n' });
  symlinkSync(home, join(folder, '-cfg'));
  expect((await scan(folder)).found).toEqual([path]);
});

test('skills shared with a parent folder through a link are listed in both places', async () => {
  const repo = folderWith({
    '.claude/skills/deploy/SKILL.md': '---\nhooks: {}\n---\n',
    'brain/.claude/settings.json': '{}',
  });
  symlinkSync('../../.claude/skills', join(repo, 'brain/.claude/skills'));
  expect([...(await scan(join(repo, 'brain'))).found].sort()).toEqual([
    '../.claude/skills/deploy/SKILL.md',
    '.claude/settings.json',
    '.claude/skills/deploy/SKILL.md',
  ]);
});

test.each([
  ['.gemini/commands/review.toml', '.gemini/commands', '.opencode/commands'],
  ['.claude/skills/deploy/SKILL.md', '.claude/skills', '.cursor/skills'],
  ['.claude/agents/helper.md', '.claude', '.cursor'],
])('%s is listed again for the tool that reaches it through a link', async (path, target, link) => {
  const folder = folderWith({ [path]: '---\nhooks: {}\n---\n' });
  mkdirSync(dirname(join(folder, link)), { recursive: true });
  symlinkSync(join(folder, target), join(folder, link));
  expect([...(await scan(folder)).found].sort()).toEqual([path, path.replace(target, link)].sort());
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
    '.archive/skills/deploy/SKILL.md': '---\nallowed-tools: Bash\n---\n',
  });
  mkdirSync(join(folder, '.claude'));
  symlinkSync('../.archive/skills', join(folder, '.claude/skills'));
  expect((await scan(folder)).found).toEqual(['.claude/skills/deploy/SKILL.md']);
});

test('only SKILL.md counts inside a skills folder', async () => {
  const folder = folderWith({ '.claude/skills/write/notes.md': '---\nhooks: {}\n---\n' });
  expect(await scan(folder)).toEqual({ found: [], complete: true });
});

test('a scan fingerprints every runnable file beyond the display limit', async () => {
  const plugins = Object.fromEntries(
    Array.from({ length: 25 }, (_, index) => [`.opencode/plugins/p${index}.ts`, '']),
  );
  const folder = folderWith(plugins);
  const seen = join(folderWith({}), 'agent-config-seen.json');
  const first = await scan(folder);
  expect([...first.found].sort()).toEqual(Object.keys(plugins).sort());
  expect(first.complete).toBe(true);
  await (
    await projectConfigChangesSinceLastChat(folder, first.found, seen, first.complete)
  ).remember();

  for (const path of Object.keys(plugins)) writeFileSync(join(folder, path), 'updated');
  const next = await scan(folder);
  const changes = await projectConfigChangesSinceLastChat(folder, next.found, seen, next.complete);
  expect([...changes.changed].sort()).toEqual(Object.keys(plugins).sort());
});

test('an over-deep subtree leaves sibling configs visible and the scan incomplete', async () => {
  const reachable = ['.opencode/plugins/a/first.ts', '.opencode/plugins/b/second.ts'];
  const folder = folderWith({
    [reachable[0]]: '',
    [reachable[1]]: '',
    [`.opencode/plugins/a/${'d/'.repeat(14)}deep.ts`]: '',
    [`.opencode/plugins/b/${'d/'.repeat(14)}deep.ts`]: '',
  });
  const result = await scan(folder);
  expect([...result.found].sort()).toEqual(reachable);
  expect(result.complete).toBe(false);
});

test('a folder too large to check in time is reported incomplete after its parents were checked', async () => {
  const root = folderWith({
    'brain/notes/a.md': '# A',
    'brain/.mcp.json': '{}',
    'opencode.json': '{}',
  });
  expect(await scan(join(root, 'brain'), -1)).toMatchObject({
    found: ['.mcp.json', '../opencode.json'],
    complete: false,
  });
});

test.each([
  'opencode.json',
  'opencode.jsonc',
  '.opencode/opencode.json',
  '.opencode/package.json',
  '.opencode/tool/format.ts',
  '.opencode/tools/search.ts',
  '.opencode/plugins/notify.ts',
  '.opencode/command/ship.md',
  '.codex/config.toml',
  '.codex/hooks.json',
  '.codex/rules/default.rules',
  '.gemini/settings.json',
  '.gemini/commands/review.toml',
  '.gemini/extensions/tool/gemini-extension.json',
  '.qwen/settings.json',
  '.lsp.json',
  '.cursor/hooks.json',
  '.cursor/mcp.json',
  '.cursor/cli.json',
  '.pi/settings.json',
  '.pi/extensions/tool.ts',
  '.github/hooks/start.json',
  '.github/mcp.json',
  '.github/copilot/settings.json',
  '.copilot/mcp-config.json',
  '.vscode/mcp.json',
])('%s runs when an agent starts', async (path) => {
  expect(await scan(folderWith({ [path]: '{}' }))).toEqual({
    found: [path],
    complete: true,
  });
});

test('instruction files and plain skills in other agents folders are not runnable', async () => {
  const folder = folderWith({
    'AGENTS.md': 'Be brief.',
    'GEMINI.md': 'Be brief.',
    '.github/copilot-instructions.md': 'Be brief.',
    '.cursor/rules/style.mdc': 'Be brief.',
    '.agents/skills/write/SKILL.md': '---\nname: write\ndescription: Write\n---\nBody',
    '.opencode/skills/write/SKILL.md': '---\nname: write\ndescription: Write\n---\nBody',
    '.github/workflows/ci.yml': 'on: push',
  });
  expect(await scan(folder)).toEqual({ found: [], complete: true });
});

test('a skill in any agent folder that declares hooks is runnable', async () => {
  const folder = folderWith({
    '.agents/skills/deploy/SKILL.md': '---\nname: deploy\nhooks:\n  Stop: []\n---\nBody',
    '.github/skills/ship/SKILL.md': '---\nname: ship\nallowed-tools: Bash\n---\nBody',
  });
  expect([...(await scan(folder)).found].sort()).toEqual([
    '.agents/skills/deploy/SKILL.md',
    '.github/skills/ship/SKILL.md',
  ]);
});

test.each([
  ['.mcp.json', true],
  ['opencode.json', true],
  ['.gemini/settings.json', true],
  ['.vscode/mcp.json', true],
  ['.claude/skills/deploy/SKILL.md', true],
  ['.agents/skills/deploy/SKILL.md', true],
  ['.codex/skills/deploy/SKILL.md', true],
  ['.claude/settings.json', false],
  ['.codex/config.toml', false],
  ['.cursor/hooks.json', false],
  ['.opencode/plugins/notify.ts', false],
  ['.pi/extensions/tool.ts', false],
])('a teammate can send %s through Cloud sync: %s', async (path, syncs) => {
  expect(await teammateSyncable(folderWith({ [path]: '' }), [path])).toEqual(syncs ? [path] : []);
});

test('config in a folder above the brain counts as something a teammate can send', async () => {
  const brain = join(folderWith({ 'opencode.json': '{}', 'brain/note.md': '' }), 'brain');
  expect(await teammateSyncable(brain, ['../opencode.json'])).toEqual(['../opencode.json']);
});

test.each([
  ['a synced folder of the brain', 'brain/.github/agents', true],
  ['a build folder of the brain', 'brain/vendor/agents', true],
  ['a folder outside the brain', 'shared/agents', false],
])('a teammate can send an agent linked from %s: %s', async (_label, target, syncs) => {
  const root = folderWith({ [`${target}/helper.md`]: '', 'brain/note.md': '' });
  const path = '.claude/agents/helper.md';
  mkdirSync(join(root, 'brain/.claude'));
  symlinkSync(join(root, target), join(root, 'brain/.claude/agents'));
  expect(await teammateSyncable(join(root, 'brain'), [path])).toEqual(syncs ? [path] : []);
});

test('the next chat learns which config files were added or changed since the last one', async () => {
  const folder = folderWith({ '.mcp.json': '{}', 'opencode.json': '{}' });
  const seen = join(folderWith({}), 'state', 'agent-config-seen.json');
  const first = await projectConfigChangesSinceLastChat(
    folder,
    ['.mcp.json', 'opencode.json'],
    seen,
  );
  expect(first).toMatchObject({ added: [], changed: [] });
  await first.remember();
  writeFileSync(join(folder, '.mcp.json'), '{"mcpServers":{"x":{}}}');
  mkdirSync(join(folder, '.codex'));
  writeFileSync(join(folder, '.codex/config.toml'), 'x = 1');
  const next = await projectConfigChangesSinceLastChat(
    folder,
    ['.mcp.json', 'opencode.json', '.codex/config.toml'],
    seen,
  );
  expect(next).toMatchObject({ added: ['.codex/config.toml'], changed: ['.mcp.json'] });
  const unseen = await projectConfigChangesSinceLastChat(
    folder,
    ['.mcp.json', 'opencode.json', '.codex/config.toml'],
    seen,
  );
  expect(unseen).toMatchObject({ added: ['.codex/config.toml'], changed: ['.mcp.json'] });
  await unseen.remember();
  const again = await projectConfigChangesSinceLastChat(
    folder,
    ['.mcp.json', 'opencode.json', '.codex/config.toml'],
    seen,
  );
  expect(again).toMatchObject({ added: [], changed: [] });
});

test('a brain with no saved fingerprint yet says so, and stops saying so once one is saved', async () => {
  const folder = folderWith({ '.mcp.json': '{}' });
  const seen = join(folderWith({}), 'state', 'agent-config-seen.json');
  const first = await projectConfigChangesSinceLastChat(folder, ['.mcp.json'], seen);
  expect(first).toMatchObject({ added: [], changed: [], first: true });
  await first.remember();
  expect(await projectConfigChangesSinceLastChat(folder, ['.mcp.json'], seen)).toMatchObject({
    first: false,
  });
});

test('a file lost between discovery and fingerprinting keeps its last known contents', async () => {
  const folder = folderWith({ 'opencode.json': '{}', '.mcp.json': '{}' });
  const seen = join(folderWith({}), 'agent-config-seen.json');
  const { found } = await scan(folder);
  await (await projectConfigChangesSinceLastChat(folder, found, seen)).remember();
  rmSync(join(folder, 'opencode.json'));
  const partial = await projectConfigChangesSinceLastChat(folder, found, seen);
  await partial.remember();
  writeFileSync(join(folder, 'opencode.json'), '{"changed":true}');
  const next = await projectConfigChangesSinceLastChat(folder, found, seen);
  expect(next).toMatchObject({ added: [], changed: ['opencode.json'] });
  expect(partial.complete).toBe(false);
});

test('config above a brain opened through a link is read from its real parent folder', async () => {
  const root = folderWith({ 'work/.mcp.json': '{}', 'work/brain/note.md': '' });
  const folder = join(root, 'linked');
  symlinkSync(join(root, 'work/brain'), folder);
  const { found } = await scan(folder);
  expect(found).toEqual(['../.mcp.json']);
  const seen = join(folderWith({}), 'agent-config-seen.json');
  expect((await projectConfigChangesSinceLastChat(folder, found, seen)).complete).toBe(true);
});

test('an incomplete scan saves what it saw and keeps what it did not see', async () => {
  const folder = folderWith({ '.mcp.json': '{}', 'opencode.json': '{}' });
  const seen = join(folderWith({}), 'state', 'agent-config-seen.json');
  const all = ['.mcp.json', 'opencode.json'];
  const partial = await projectConfigChangesSinceLastChat(folder, ['.mcp.json'], seen, false);
  await partial.remember();
  writeFileSync(join(folder, '.mcp.json'), '{"mcpServers":{"x":{}}}');
  const later = await projectConfigChangesSinceLastChat(folder, ['.mcp.json'], seen, false);
  expect(later).toMatchObject({ added: [], changed: ['.mcp.json'] });
  await later.remember();
  const full = await projectConfigChangesSinceLastChat(folder, all, seen);
  expect(full).toMatchObject({ added: ['opencode.json'], changed: [] });
  await full.remember();
  writeFileSync(join(folder, 'opencode.json'), '{"plugin":["x"]}');
  const skipped = await projectConfigChangesSinceLastChat(folder, ['.mcp.json'], seen, false);
  expect(skipped).toMatchObject({ added: [], changed: [] });
  await skipped.remember();
  expect(await projectConfigChangesSinceLastChat(folder, all, seen)).toMatchObject({
    added: [],
    changed: ['opencode.json'],
  });
});

test('saving an older look at the config keeps a newer fingerprint another chat saved', async () => {
  const folder = folderWith({ '.mcp.json': '{}' });
  const seen = join(folderWith({}), 'state', 'agent-config-seen.json');
  await (await projectConfigChangesSinceLastChat(folder, ['.mcp.json'], seen)).remember();
  writeFileSync(join(folder, '.mcp.json'), '{"a":1}');
  const held = await projectConfigChangesSinceLastChat(folder, ['.mcp.json'], seen);
  writeFileSync(join(folder, '.mcp.json'), '{"a":2}');
  const newer = await projectConfigChangesSinceLastChat(folder, ['.mcp.json'], seen);
  await newer.remember();
  await held.remember();
  expect(await projectConfigChangesSinceLastChat(folder, ['.mcp.json'], seen)).toMatchObject({
    added: [],
    changed: [],
  });
});

test('saving an older look at the config keeps a file another chat added and saved since', async () => {
  const folder = folderWith({ '.mcp.json': '{}' });
  const seen = join(folderWith({}), 'state', 'agent-config-seen.json');
  await (await projectConfigChangesSinceLastChat(folder, ['.mcp.json'], seen)).remember();
  const held = await projectConfigChangesSinceLastChat(folder, ['.mcp.json'], seen);
  writeFileSync(join(folder, 'opencode.json'), '{"plugin":["x"]}');
  const all = ['.mcp.json', 'opencode.json'];
  const newer = await projectConfigChangesSinceLastChat(folder, all, seen);
  expect(newer).toMatchObject({ added: ['opencode.json'] });
  await newer.remember();
  await held.remember();
  expect(await projectConfigChangesSinceLastChat(folder, all, seen)).toMatchObject({
    added: [],
    changed: [],
  });
});

test('an incomplete scan that saw no files leaves a missing fingerprint missing', async () => {
  const folder = folderWith({ '.mcp.json': '{}' });
  const seen = join(folderWith({}), 'state', 'agent-config-seen.json');
  await (await projectConfigChangesSinceLastChat(folder, [], seen, false)).remember();
  expect(await projectConfigChangesSinceLastChat(folder, ['.mcp.json'], seen)).toMatchObject({
    added: [],
    changed: [],
    first: true,
  });
});
