import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ALL_EDITOR_IDS, TOOL_FOLDER_VARIABLES } from '@inkeep/openknowledge-core';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { resolveAppSupportPath, userMcpTarget } from '../commands/editors.ts';
import { cloudSkillDir } from '../integrations/cloud-skill-roots.ts';
import { setShellToolFolders } from './tool-folder-env.ts';

let home: string;

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), 'ok-tool-folders-'));
  mkdirSync(join(home, 'claude'));
  for (const name of TOOL_FOLDER_VARIABLES) vi.stubEnv(name, undefined);
});

afterEach(() => {
  setShellToolFolders({});
  vi.unstubAllEnvs();
  rmSync(home, { recursive: true, force: true });
});

const configPath = (id: 'claude' | 'codex' | 'opencode') => userMcpTarget(id).configPath('', home);

it('finds a tool in the folder that the login shell names', () => {
  setShellToolFolders({
    CLAUDE_CONFIG_DIR: join(home, 'claude'),
    CODEX_HOME: join(home, 'codex'),
    XDG_CONFIG_HOME: join(home, 'xdg'),
  });
  expect(configPath('claude')).toBe(join(home, 'claude', '.claude.json'));
  expect(configPath('codex')).toBe(join(home, 'codex', 'config.toml'));
});

it('moves no Skill to a folder from the shell files', () => {
  const skills = () => ALL_EDITOR_IDS.map((id) => cloudSkillDir('user', id, home, 'openknowledge'));
  const without = skills();
  setShellToolFolders(
    Object.fromEntries(TOOL_FOLDER_VARIABLES.map((name) => [name, join(home, name)])),
  );
  expect(configPath('codex')).toBe(join(home, 'CODEX_HOME', 'config.toml'));
  expect(skills()).toEqual(without);
});

it('keeps the Skill for Claude Code in ~/.claude when the app starts with CLAUDE_CONFIG_DIR', () => {
  vi.stubEnv('CLAUDE_CONFIG_DIR', join(home, 'claude'));
  expect(configPath('claude')).toBe(join(home, 'claude', '.claude.json'));
  expect(cloudSkillDir('user', 'claude', home, 'openknowledge')).toBe(
    join(home, '.claude', 'skills', 'openknowledge'),
  );
});

it('forgets a folder that the login shell no longer names', () => {
  setShellToolFolders({ CODEX_HOME: join(home, 'codex') });
  setShellToolFolders({});
  expect(configPath('codex')).toBe(join(home, '.codex', 'config.toml'));
});

it.skipIf(process.platform !== 'linux')("leaves the app's own folder where it is", () => {
  setShellToolFolders({ XDG_CONFIG_HOME: join(home, 'xdg') });
  expect(configPath('opencode')).toBe(join(home, 'xdg', 'opencode', 'opencode.json'));
  expect(resolveAppSupportPath({ home })).toBe(join(home, '.config'));
});

it("prefers a folder from the app's own environment", () => {
  setShellToolFolders({ CODEX_HOME: join(home, 'shell') });
  vi.stubEnv('CODEX_HOME', join(home, 'app'));
  expect(configPath('codex')).toBe(join(home, 'app', 'config.toml'));
});
